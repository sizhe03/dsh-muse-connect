"""Offline tests against the bundled FastAPI handlers and actual pool. No login."""
import asyncio
import os
import sys
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

home = tempfile.TemporaryDirectory(prefix="muse-offline-bridge-")
os.environ.update(MUSE2API_HOME=home.name, MUSE2API_HOME_DIR=home.name,
                  MUSE2API_PROFILE_ROOT=home.name, MUSE2API_CONCURRENCY="1",
                  MUSE2API_KEY="offline-fixture")
sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "vendor/bridge/muse2api"))
import app as bridge
import pi_native as pi
from fastapi import HTTPException

models = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/models")
pool, slot = bridge.ACCOUNT_POOL, bridge.GEN_LOCK
valid = {"available_models": [{"id": "auto/auto"}]}

class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.aid = self._testMethodName
        bridge.store.accounts[:] = [{"id": self.aid, "cookies": {"fixture": "dummy"}, "enabled": True}]
        self.engine = self.enterContext(patch.multiple(bridge.engine, start=lambda: None,
            ensure_page=lambda *a, **k: object(), close_current_page=lambda: None,
            refresh=lambda *a, **k: None, read_cookies=lambda: {},
            quota=lambda *a, **k: {"found": True, "weekly_used_pct": 1}))
        self.enterContext(patch.object(pi,"wait_gateway",return_value=True))
        self.rpc = self.enterContext(patch.object(pi,"gw_call",return_value=valid))

    def tearDown(self):
        self.assertFalse(pool.busy_accounts)
        self.assertFalse(pool.holders)
        self.assertFalse(slot.locked())

    def test_remove_rejects_active_lease_then_forgets_account(self):
        pool.acquire(account_id=self.aid, tag="turn")
        try:
            with self.assertRaises(HTTPException) as busy:
                bridge.del_account(self.aid)
            self.assertEqual(busy.exception.status_code, 409)
            self.assertIsNotNone(bridge.store.get_account(self.aid))
        finally:
            pool.release(self.aid)
        bridge._PROXY_TEST_RECEIPTS[self.aid] = {"fixture": True}
        self.assertTrue(bridge.del_account(self.aid)["deleted"])
        self.assertNotIn(self.aid, bridge._PROXY_TEST_RECEIPTS)
        self.assertIsNone(bridge.store.get_account(self.aid))
        with self.assertRaises(HTTPException) as missing:
            bridge.del_account(self.aid)
        self.assertEqual(missing.exception.status_code, 404)

    def test_failed_acquisition_is_not_cached_or_released_by_non_owner(self):
        pool.acquire(account_id=self.aid, tag="turn")
        try:
            with patch.object(pool,"acquire", side_effect=bridge.MuseGenerationError("busy")):
                with self.assertRaises(HTTPException) as err:
                    models()
                self.assertGreaterEqual(err.exception.status_code, 500)
            self.assertEqual(pool.holder(self.aid)[0],"turn")
        finally:
            pool.release(self.aid)
        self.assertEqual(models(),valid)
        self.assertEqual(models(),valid)
        self.assertEqual(self.rpc.call_count,1)

    def test_empty_or_malformed_catalog_retries_and_accounts_are_isolated(self):
        for value in (None, {}, {"available_models":[]}, {"available_models":[{}]}):
            self.rpc.return_value=value
            with self.assertRaises(HTTPException) as err:
                models()
            self.assertEqual(err.exception.status_code,502)
        self.rpc.return_value=valid
        self.assertEqual(models(),valid)
        bridge.store.accounts[0]["id"] = "second"
        self.rpc.return_value={"available_models":[{"id":"other"}]}
        self.assertEqual(models(),self.rpc.return_value)
        self.assertEqual(self.rpc.call_count,6)

    def test_parallel_catalog_and_real_test_handler_use_one_slot(self):
        started, release = threading.Event(), threading.Event()
        def slow(*args):
            started.set()
            self.assertTrue(release.wait(3))
            return valid
        self.rpc.side_effect=slow
        with ThreadPoolExecutor(10) as executor:
            loads=[executor.submit(models) for _ in range(8)]
            self.assertTrue(started.wait(2))
            self.assertEqual(pool.holder(self.aid)[0],"page:models")
            waiting=threading.Event()
            original=pool.cond.wait
            def wait(*a,**kw):
                waiting.set()
                return original(*a,**kw)
            with patch.object(pool.cond,'wait',side_effect=wait):
                check=executor.submit(asyncio.run,bridge.test_account(self.aid))
                self.assertTrue(waiting.wait(2))
                release.set()
                result=check.result(5)
            self.assertTrue(result["ok"])
            self.assertGreater(result["quota"]["checked_at"],0)
            self.assertTrue(all(f.result(2)==valid for f in loads))
        self.assertEqual(self.rpc.call_count,1)
        self.assertEqual(bridge.store.accounts[0].get("use_count",0),0)

    def test_busy_timeout_holds_no_slot_and_reports_holder(self):
        pool.acquire(account_id=self.aid,tag="turn")
        try:
            with self.assertRaises(HTTPException) as err:
                with bridge._account_operation(self.aid,tag="test",wait_s=.04,need_slot=True):
                    self.fail()
            self.assertEqual(err.exception.status_code,409)
            self.assertEqual(err.exception.headers,{"X-Muse-Lease":"turn","X-Muse-Waited":"1"})
            self.assertFalse(slot.locked())
        finally:
            pool.release(self.aid)
        self.assertTrue(asyncio.run(bridge.test_account(self.aid))["ok"])

    def test_slot_wait_does_not_hold_account(self):
        with slot:
            with self.assertRaises(HTTPException) as err:
                with bridge._account_operation(self.aid,tag="test",wait_s=.04,need_slot=True):
                    self.fail()
            self.assertEqual(err.exception.headers["X-Muse-Lease"],"browser_slots")
            self.assertFalse(pool.busy_accounts)

    def test_page_cleanup_failure_releases_both_resources(self):
        with patch.object(bridge.engine,"close_current_page",side_effect=RuntimeError("fixture")):
            with self.assertRaises(HTTPException):
                models()
        self.assertEqual(models(),valid)
        self.assertEqual(self.rpc.call_count,2)

    def test_late_worker_cannot_populate_cache_or_release_early(self):
        started, release, done = threading.Event(), threading.Event(), threading.Event()
        def slow(*args):
            started.set()
            release.wait(3)
            return valid
        self.rpc.side_effect=slow
        finish=pool.release
        def signal(aid):
            finish(aid)
            done.set()
        with patch.object(pool,"release",side_effect=signal), patch.object(threading.Thread,"join",lambda *a: started.wait(2)):
            try:
                with self.assertRaises(HTTPException) as err:
                    models()
                self.assertEqual(err.exception.status_code,504)
                self.assertEqual(pool.holder(self.aid)[0],"page:models")
            finally:
                release.set()
                self.assertTrue(done.wait(3))
        self.rpc.side_effect=None
        self.assertEqual(models(),valid)
        self.assertEqual(self.rpc.call_count,2)

    def test_test_session_success_does_not_overwrite_quota_on_error(self):
        bridge.store.accounts[0]["quota"]={"checked_at":123}
        with patch.object(bridge.engine,"quota",side_effect=RuntimeError("fixture")):
            result=asyncio.run(bridge.test_account(self.aid))
        self.assertTrue(result["ok"])
        self.assertTrue(result["quota_error"])
        self.assertEqual(bridge.store.accounts[0]["quota"]["checked_at"],123)

cancel_route = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/thread/cancel")
turn_route = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/turn")

class BudgetTests(unittest.TestCase):
    def test_request_overrides_short_bridge_default(self):
        with patch.dict(os.environ, {"PI_NATIVE_TURN_TIMEOUT": "300"}):
            for node in (True, False):
                budgets = pi.timeouts(dict(timeout=1800, first_token_timeout=180, idle_timeout=180), node)
                self.assertEqual((budgets["turn"], budgets["first_byte"], budgets["idle"]), (1800,180,180))

class CancelTests(unittest.TestCase):
    def setUp(self):
        self.aid = "offline-turn"
        bridge.store.accounts[:] = [{"id":self.aid, "cookies":{"fixture":"dummy"}, "enabled":True}]
        self.reg = pi.HOSTS_REG["reg"]
        self.addCleanup(self.reg.close_all)
        self.enterContext(patch.multiple(bridge.engine, start=lambda:None,
            ensure_page=lambda *a,**kw:object(), _close_page=lambda:None))
        self.enterContext(patch.object(pi,"wait_gateway",return_value=True))

    def test_cancel_during_pool_wait_without_touching_other_lease(self):
        pool.acquire(account_id=self.aid,tag="page:models")
        try:
            reply = turn_route({"prompt":"fixture", "client_id":"one"})
            tid = reply.headers["x-muse-turn-id"]
            for bad in ({"client_id":"another","turn_id":tid},{"client_id":"one","turn_id":"old"}):
                with self.assertRaises(HTTPException) as err:
                    cancel_route(bad)
                self.assertEqual(err.exception.status_code,404)
            result=cancel_route({"client_id":"one","turn_id":tid})
            self.assertTrue(result["cancelled"] and result["released"])
            self.assertEqual(result["status"],"cancelled")
            self.assertEqual(pool.holder(self.aid)[0],"page:models")
            self.assertFalse(self.reg.open_hosts())
        finally:
            pool.release(self.aid)

    def test_cancel_after_send_waits_for_status_and_account_cleanup(self):
        self.check_running_cancel("interrupted",True)

    def test_running_remote_is_never_confirmed(self):
        self.check_running_cancel("running",False)

    def check_running_cancel(self, terminal, expected):
        from unittest.mock import Mock
        ready=threading.Event()
        ops=Mock()
        def begin(host):
            pool.acquire(account_id=self.aid,tag="turn")
        def stream(host,prompt):
            host.set_session("offline-session")
            ready.set()
            host.stop_stream.wait(2)
            return iter(())
        ops.open.side_effect=begin
        ops.stream.side_effect=stream
        ops.status.return_value=terminal
        ops.cancel.return_value={"cancelled":True}
        ops.reply.return_value=None
        ops.release_account.side_effect=lambda host:pool.release(self.aid)
        cfg=dict(cap=30,grace=20,watch=.01,cancel_wait=.03,status_timeout=1,reaper_slack=60)
        kind,h=self.reg.reserve(None,"owner","fixture","known-turn",
             lambda a:pi.ThreadHost(self.reg,ops,"owner",cfg),accounts=bridge.store.accounts)
        self.assertEqual(kind,"new")
        h.start("fixture")
        self.assertTrue(ready.wait(2))
        result=cancel_route({"turn_id":"known-turn","client_id":"owner"})
        self.assertEqual(result["cancelled"],expected)
        self.assertEqual(result["cancel_unconfirmed"],not expected)
        self.assertTrue(result["released"])
        self.assertFalse(pool.busy_accounts)
        self.assertFalse(self.reg.open_hosts())
        ops.cancel.assert_called_once_with(h,"offline-session")
        self.assertEqual(pool.acquire(account_id=self.aid,timeout=.1)["id"],self.aid)
        pool.release(self.aid)

    def test_stale_cancel_does_not_stop_successor(self):
        from unittest.mock import Mock
        h=pi.ThreadHost(self.reg,Mock(),"new-owner",dict(cap=30,grace=1,watch=.01))
        h.tid="successor"
        answer=h.request_cancel(owner="old-owner",expected_tid="prior")
        self.assertTrue(answer["mismatch"])
        self.assertFalse(h.cancel_req.is_set())


class LinkTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import Mock
        self.host = Mock(stop_stream=threading.Event())
        self.link = pi.NodeLink({"node_id": "fixture"})
        self.call = self.enterContext(patch.object(pi, "gw_call", return_value={}))
        self.clock = self.enterContext(patch.object(pi.time, "monotonic", return_value=100.0))

    def test_initial_registration_starts_quiet_window(self):
        self.assertTrue(self.link.open(None, self.host, 7))
        self.call.assert_called_once_with(None,"node.register",self.link.node,timeout=7)
        self.clock.return_value += 3.99
        self.link.tick(None,self.host)
        self.assertEqual(self.call.call_count,1)

    def test_initial_deadline_aborts_before_prompt(self):
        def fail(*a,**k):
            self.clock.return_value += 5
            raise TimeoutError("private-fixture")
        self.call.side_effect = fail
        with self.assertRaisesRegex(RuntimeError,"prompt not sent"):
            self.link.open(None,self.host,5)
        self.host.emit.assert_called_once_with({"type":"node","registered":False,"error":"timeout"})

    def test_transient_probe_then_normal_cadence_and_recovery(self):
        error=RuntimeError("private-fixture: noise connection has no active stream")
        self.call.side_effect=[error,error,{},{}]
        self.link.tick(None,self.host)
        self.assertEqual(self.link.due,101)
        self.clock.return_value=100.9
        self.link.tick(None,self.host)
        self.assertEqual(self.call.call_count,1)
        self.clock.return_value=101
        self.link.tick(None,self.host)
        self.assertEqual(self.link.due,105)
        self.clock.return_value=105
        self.link.tick(None,self.host)
        self.assertEqual(self.link.failures,0)
        events=[c.args[0] for c in self.host.emit.call_args_list]
        self.assertEqual([e["type"] for e in events],["warning","warning","node_recovered"])
        self.assertEqual(events[0]["phase"],"register")
        self.assertNotIn("private-fixture",str(events))
        self.assertEqual(events[2]["failures"],2)

    def test_heartbeat_failure_is_distinct_and_does_not_spin(self):
        self.call.side_effect=[{},TimeoutError("private-fixture")]
        self.link.tick(None,self.host)
        self.link.tick(None,self.host)
        event=self.host.emit.call_args.args[0]
        self.assertEqual((event["phase"],event["reason"],event["retry_s"]),("heartbeat","timeout",4))
        self.assertEqual(self.call.call_count,2)

    def test_cancel_between_register_and_heartbeat(self):
        self.call.side_effect=lambda *a,**k:self.host.stop_stream.set()
        self.link.tick(None,self.host)
        self.link.tick(None,self.host)
        self.assertEqual(self.call.call_count,1)
        self.assertFalse(self.link.open(None,self.host,10))
        self.host.emit.assert_not_called()

    def test_real_pump_prioritizes_queued_result_and_does_not_replay(self):
        from queue import Queue
        from unittest.mock import Mock
        turn=next(r.endpoint for r in bridge.app.routes if r.path=="/pi/v1/turn")
        account={"id":"fixture","cookies":{"dummy":"test"}}
        with patch.object(bridge.store,"accounts",[account]),patch.object(pi,"start_or_busy",return_value=("busy",{})) as start:
            turn({"node":self.link.node,"prompt":"fixture"})
            ops=start.call_args.args[5](account).ops
        ops.page=Mock()
        ops.page.js.return_value="[]"
        ops.link=self.link
        self.host.results=Queue()
        self.host.results.put({"request_id":"once","payload":"ok"})
        self.call.side_effect=[{"resolved":True},RuntimeError("no active stream"),{},{}]
        ops.pump(self.host)
        self.clock.return_value+=1
        ops.pump(self.host)
        self.assertEqual([c.args[1] for c in self.call.call_args_list],
                         ["nodes.invoke_result","node.register","node.register","node.heartbeat"])
        self.assertEqual([c.args[0]["type"] for c in self.host.emit.call_args_list],
                         ["invoke_ack","warning","node_recovered"])


class DeliveryTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import Mock
        from types import SimpleNamespace
        import base64
        self.out = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.host = SimpleNamespace(streamed="A", cancel_req=threading.Event(), closed=threading.Event())
        self.blob = b"RIFF0000WEBP" + b"x" * 1050000
        self.item = dict(mime="image/webp", byte_len=len(self.blob), path="sandbox://workspace/imagine_media/cat.webp")
        self.event = dict(event_name="delta.presentation",payload=dict(
            role="assistant",session_id="s",kind="image",data=dict(images=[self.item])))
        self.user = {"event_name":"message.user"}
        self.events = [self.user, dict(event_name="message.assistant",payload={"content":"A"}),
                       dict(event_name="message.assistant",payload={"content":"B"}),self.event]
        self.reads = []
        def gateway(page,method,params):
            if method=="chat.history":
                return {"chat_events":self.events}
            self.assertEqual(method,"fs.read")
            self.assertEqual(params["path"],"workspace/imagine_media/cat.webp")
            self.reads.append(params["offset"])
            part=self.blob[params["offset"]:params["offset"]+params["len"]]
            return dict(len=len(part),data_base64=base64.b64encode(part).decode(),
                        eof=params["offset"]+len(part)==len(self.blob))
        self.enterContext(patch.object(pi,"gw_call",side_effect=gateway))
        self.ops=Mock()
        self.ops.stream.return_value=iter(["A"])
        self.ops.reply.side_effect=lambda h,s: self.reply(h)

    def reply(self,h=None):
        return pi.reply_after_last_user(None,"s",host=h or self.host,output_dir=self.out)

    def run_host(self,states):
        self.ops.status.side_effect=states
        h=pi.ThreadHost(pi.HOSTS_REG["reg"],self.ops,"owner",dict(cap=20,watch=.001),session_id="s")
        h._turn("fixture")
        return list(h.out.queue)

    def test_running_then_confirmed_with_late_attachment(self):
        self.events.append(self.event)
        frames=self.run_host(["running","running","completed"])
        self.assertEqual(self.ops.status.call_count,3)
        self.assertEqual([r["type"] for r in frames],["start","text","text_done","final_text","done"])
        self.assertEqual(frames[-1]["status"],"completed")
        self.assertTrue(frames[-2]["text"].startswith("A\n\nB"))
        self.assertEqual(frames[-2]["text"].count("图片已保存"),1)
        self.assertEqual(self.reads,[0,1048576])
        self.reply()
        self.assertEqual([f.read_bytes() for f in self.out.iterdir()],[self.blob])

    def test_unknown_remote_state_never_reports_success(self):
        frames=self.run_host([None]*5)
        self.assertEqual(frames[-1]["code"],"state_unknown")
        self.assertFalse(self.reads)

    def test_history_and_other_threads_are_not_saved(self):
        import copy
        other=copy.deepcopy(self.event)
        other["payload"]["session_id"]="other"
        self.assertEqual(pi.reply_after_last_user(None,"s"),"A\n\nB")
        self.events.extend([self.user,other])
        self.reply()
        self.assertFalse(self.reads)

    def test_invalid_paths_and_oversize_rejected_before_read(self):
        for path in ("sandbox://workspace/../secret","https://example.org/a","workspace/%2e%2e/a","C:\\file"):
            self.item["path"]=path
            with self.assertRaises(ValueError):self.reply()
        self.item.update(path="workspace/a",byte_len=129*1024*1024)
        with self.assertRaises(ValueError):self.reply()
        self.assertFalse(self.reads)

    def test_incomplete_transfer_reports_error_and_leaves_no_file(self):
        self.item["byte_len"]+=1
        frames=self.run_host(["completed"])
        self.assertEqual(frames[-1]["code"],"delivery_unconfirmed")
        self.assertFalse(list(self.out.iterdir()))

    def test_cancelled_download_and_invalid_signature_do_not_publish(self):
        self.host.cancel_req.set()
        with self.assertRaises(InterruptedError):self.reply()
        self.assertFalse(self.reads)
        self.host.cancel_req.clear()
        self.blob=b"x"*len(self.blob)
        with self.assertRaises(ValueError):self.reply()
        self.assertFalse(list(self.out.iterdir()))

    def test_existing_modified_file_is_not_replaced(self):
        self.reply()
        path=next(self.out.iterdir())
        path.write_bytes(b"x"*len(self.blob))
        with self.assertRaises(ValueError):self.reply()
        self.assertEqual(path.read_bytes(),b"x"*len(self.blob))


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        home.cleanup()
