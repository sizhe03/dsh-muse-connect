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

    def test_two_concurrent_turns_have_distinct_account_liveness_and_cancellation(self):
        bridge.store.accounts.append({"id":"second","cookies":{"fixture":"b"},"enabled":True})
        turn = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/turn")
        registry = pi.HOSTS_REG["reg"]
        entered, release = threading.Barrier(3), threading.Event()
        hosts = {}
        def reserve(reg, sid, client, prompt, tid, make, wait_s, accounts):
            kind, host = reg.reserve(sid, client, prompt, tid, make, accounts)
            if kind == "account_busy":
                return kind, host
            hosts[prompt] = host
            host.ops.cookies, host.ops.exp = host.ops.acc["cookies"], None
            try:
                self.assertEqual(list(host.ops.stream(host, prompt)), [prompt])
                host.last_status = "cancelled" if host.stop_stream.is_set() else "completed"
                host.ops.after_turn(host)
            finally:
                reg.release(host)
            return "new", host
        def chat(cookies, prompt, *args, **kw):
            entered.wait(5)
            self.assertTrue(release.wait(5))
            local = bridge.engine._ensure_local()
            self.assertEqual(local.first_token_timeout, int(prompt))
            self.assertEqual(local.idle_timeout, int(prompt)+5)
            self.assertEqual(local.activity_fn(), hosts[prompt].ops.state["last_ev"])
            self.assertEqual(kw["stop_event"].is_set(), prompt == "40")
            yield prompt
        def run(n):
            return turn({"prompt":str(n),"node":{"node_id":str(n)},"first_token_timeout":n,"idle_timeout":n+5})
        with patch.object(pi, "start_or_busy", reserve), patch.object(bridge.engine, "chat_stream", chat), ThreadPoolExecutor(2) as threads:
            futures = [threads.submit(run, n) for n in (40, 75)]
            try:
                entered.wait(5)
                self.assertEqual(len(registry.accounts), 2)
                self.assertEqual(run(100).status_code, 503)
                hosts["40"].stop_stream.set()
            finally:
                release.set()
            for future in futures:
                self.assertEqual(future.result(8).status_code, 200)
        self.assertFalse(registry.accounts)
        for key, host in hosts.items():
            acc = bridge.store.get_account(host.account_id)
            self.assertEqual(acc["use_count"], 1)
            self.assertEqual(acc["recent_turns"][0]["status"], "cancelled" if key == "40" else "completed")

    def test_images_are_inline_bounded_and_checked_before_account_reservation(self):
        route = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/turn/images")
        png = "data:image/png;base64,iVBORw0KGgo="
        pi.validate_images([png])
        with patch.object(pi, "start_or_busy") as start:
            for images in ([], [png]*5, ["file:///private"], ["https://invalid/"], [png.replace("png","jpeg")], [png+"!"]):
                with self.assertRaises(HTTPException):
                    route({"prompt":"image","images":images})
            start.assert_not_called()

    def test_rerender_does_not_repeat_the_same_stream_prefix(self):
        snapshots = [(0, "", False), (1, "你好", True), (1, "你", True), (1, "你好", True)]
        snapshots += [(1, "你好！", False)] * 12
        with patch.object(bridge.engine, "_poll_chat", side_effect=snapshots), patch.object(bridge.engine, "_send"), patch("time.sleep"):
            self.assertEqual(list(bridge.engine._chat_stream_turn("test", 5, threading.Event())), ["你好", "！"])

    def test_explicit_usage_only_for_current_assistant(self):
        e = {"event_name":"message.assistant","payload":{"session_id":"s","usage":{"credits_used":0.125,"output_tokens":42,"note":"secret","input_tokens":-1}}}
        self.assertEqual(pi.assistant_usage([e],"s"), {"credits_used":0.125,"output_tokens":42})
        self.assertEqual(pi.assistant_usage([e,e],"s"), {})
        self.assertEqual(pi.assistant_usage([e],"other"), {})

    def test_quota_delta_only_for_same_window(self):
        import time
        for reset, delta in (("same", 4), ("other", None)):
            bridge.store.accounts[0]["quota"] = {"checked_at":int(time.time())-60,"weekly_reset":"same","weekly_used_pct":3}
            with patch.object(bridge.engine,"quota",return_value={"found":True,"weekly_reset":reset,"weekly_used_pct":7}):
                result = asyncio.run(bridge.test_account(self.aid))
            self.assertEqual(result["quota"].get("weekly_delta"), delta)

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
    def test_maintenance_timeout_limits_socket_and_restores_it_after_failure(self):
        from unittest.mock import Mock
        import cdp
        client = cdp.CDP.__new__(cdp.CDP)
        client._lock, client._id, client.timeout = threading.Lock(), 0, 180
        client.ws = Mock(connected=True)
        client.ws.gettimeout.return_value = 180
        client.ws.recv.side_effect = [cdp.websocket.WebSocketTimeoutException(), '{"id":1}', '{"id":2,"result":{}}']
        with self.assertRaises(TimeoutError):
            client.send("Runtime.evaluate",timeout=3)
        calls = [item.args[0] for item in client.ws.settimeout.call_args_list]
        self.assertTrue(all(0 < v <= 3 for v in calls[:-1]))
        self.assertEqual(calls[-1], 180)
        self.assertEqual(client.send("Runtime.evaluate",timeout=3)["id"],2)
        with client._lock, self.assertRaises(TimeoutError):
            client.send("Runtime.evaluate",timeout=.01)
        self.assertEqual(client.ws.send.call_count,2)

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

    def test_startup_survives_45s_then_reaps_before_prompt(self):
        with patch.object(pi, "start_or_busy", return_value=("busy",{})) as start:
            turn_route({"prompt":"fixture","node":{"node_id":"test"}})
            factory = start.call_args.args[5]
        _, host = self.reg.reserve(None,"owner","fixture","reap",factory,accounts=bridge.store.accounts)
        self.reg.reap_once(host.started + 46)
        self.assertFalse(host.closed.is_set())
        self.reg.reap_once(host.started + host.cfg["start_deadline"] + 1)
        self.assertTrue(host.closed.is_set())
        self.assertTrue(host.stop_stream.is_set())
        self.assertEqual(host.out.get_nowait()["code"],"device_setup_failed")
        self.assertIsNone(self.reg.get_turn("reap"))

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

    def test_zero_grace_closes_immediately_and_releases_account(self):
        from unittest.mock import Mock
        ops = Mock()
        ops.stream.return_value = iter(["ok"])
        ops.status.return_value = "completed"
        ops.reply.return_value = None
        cfg = dict(cap=30, grace=0, watch=.01, cancel_wait=.03, status_timeout=1, reaper_slack=60)
        kind, host = self.reg.reserve("grace-session", "owner", "fixture", "grace-turn",
                                      lambda a: pi.ThreadHost(self.reg, ops, "owner", cfg, session_id="grace-session"),
                                      accounts=bridge.store.accounts)
        self.assertEqual(kind, "new")
        host.start("fixture")
        self.assertTrue(host.cleanup_done.wait(2))
        self.assertEqual(host.state, "closed")
        self.assertFalse(self.reg.open_hosts())
        self.assertFalse(self.reg.accounts)


class LinkTests(unittest.TestCase):
    def setUp(self):
        from unittest.mock import Mock
        self.host = Mock(stop_stream=threading.Event())
        self.link = pi.NodeLink({"node_id": "fixture"})
        self.call = self.enterContext(patch.object(pi, "gw_call", return_value={"ok": True}))
        self.clock = self.enterContext(patch.object(pi.time, "monotonic", return_value=100.0))
        def advance(seconds):
            self.clock.return_value += seconds
            return self.host.stop_stream.is_set()
        self.wait = self.enterContext(patch.object(self.host.stop_stream, "wait", side_effect=advance))

    def test_initial_registration_starts_quiet_window(self):
        self.assertTrue(self.link.open(None, self.host, 7))
        self.assertEqual([c.args[1] for c in self.call.call_args_list], ["node.register", "node.heartbeat"])
        self.wait.assert_called_once_with(4)
        self.clock.return_value += 3.99
        self.link.tick(None,self.host)
        self.assertEqual(self.call.call_count,2)

    def test_startup_reconnect_must_be_confirmed_before_dispatch(self):
        self.call.side_effect=[{},RuntimeError("stream closed"),{},{"ok":True},{"ok":True}]
        self.assertTrue(self.link.open(None,self.host,18))
        self.assertEqual([c.args[1] for c in self.call.call_args_list], ["node.register","node.heartbeat"]*2+["node.heartbeat"])
        self.host.emit.assert_called_once_with({"type":"node","registered":True,"error":None})

    def test_late_stream_replacement_blocks_dispatch_until_rebound(self):
        self.call.side_effect = [{}, *[{"ok":True}]*3, RuntimeError("gateway connection changed"), {}, {"ok":True}]
        self.assertTrue(self.link.open(None,self.host,40))
        self.assertEqual(self.clock.return_value,120.5)
        self.assertEqual([c.args[1] for c in self.call.call_args_list],
                         ["node.register"] + ["node.heartbeat"]*4 + ["node.register","node.heartbeat"])
        self.host.emit.assert_called_once_with({"type":"node","registered":True,"error":None})

    def test_stop_during_startup_never_reports_ready(self):
        self.wait.side_effect = lambda t: True
        self.assertFalse(self.link.open(None,self.host,10))
        self.host.emit.assert_not_called()

    def test_healthy_link_only_beats_then_rebinds_after_rejected_heartbeat(self):
        self.call.side_effect = [{"node_id":"fixture"}, {"ok":True}, {"ok":True}, {"ok":False}, {"node_id":"fixture"}, {"ok":True}]
        self.assertTrue(self.link.open(None,self.host,7))
        for _ in range(3):
            self.clock.return_value += 4
            self.link.tick(None,self.host)
        self.assertEqual([c.args[1] for c in self.call.call_args_list],
                         ["node.register","node.heartbeat","node.heartbeat","node.heartbeat","node.register","node.heartbeat"])
        self.assertEqual([c.args[0]["type"] for c in self.host.emit.call_args_list],
                         ["node","warning","node_recovered"])

    def test_registration_cannot_bind_to_a_different_device(self):
        self.call.return_value = {"node_id":"older-device", "status":"connected"}
        with self.assertRaises(RuntimeError):
            self.link._register(None, 1)
        self.assertFalse(self.link.bound)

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
        self.call.side_effect=[error,error,{},{"ok":True}]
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

    def test_connection_change_gets_one_early_rebind_not_an_invocation_retry(self):
        self.link.bound = True
        self.call.side_effect = [RuntimeError("node not on this connection"), {}, {"ok":True}]
        self.link.tick(None,self.host)
        self.assertEqual(self.link.due,101)
        self.assertEqual(self.host.emit.call_args.args[0]["reason"],"connection_changed")
        self.clock.return_value += 1
        self.link.tick(None,self.host)
        self.assertEqual([c.args[1] for c in self.call.call_args_list],
                         ["node.heartbeat","node.register","node.heartbeat"])
        self.assertEqual(self.link.due,105)

    def test_cancel_between_register_and_heartbeat(self):
        self.call.side_effect=lambda *a,**k:self.host.stop_stream.set()
        self.link.tick(None,self.host)
        self.link.tick(None,self.host)
        self.assertEqual(self.call.call_count,1)
        self.assertFalse(self.link.open(None,self.host,10))
        self.host.emit.assert_not_called()

    def test_poll_retries_unacknowledged_batch_and_then_advances(self):
        import subprocess
        script = """
          const window = {__piTap: ['one']};
          const assert = require('node:assert/strict');
          const poll = """ + pi.POLL_JS + """;
          const first = JSON.parse(poll(null));
          window.__piTap.push('two');
          assert.deepEqual(JSON.parse(poll(null)),first);
          const second = JSON.parse(poll(first.id));
          assert.deepEqual(second.frames,['two']);
          assert.deepEqual(JSON.parse(poll(first.id)),second);
          assert.equal(poll(second.id),null);
        """
        subprocess.run(["node", "-e", script], check=True, timeout=10)

    def test_drain_recovers_lost_response_and_counts_only_this_device_once(self):
        import json
        from unittest.mock import Mock
        turn = next(r.endpoint for r in bridge.app.routes if r.path == "/pi/v1/turn")
        account = {"id":"fixture","cookies":{"dummy":"test"}}
        with patch.object(bridge.store,"accounts",[account]),patch.object(pi,"start_or_busy",return_value=("busy",{})) as start:
            turn({"node":self.link.node,"prompt":"fixture"})
            ops = start.call_args.args[5](account).ops
        def frame(node):
            return json.dumps({"method":"node.invoke.request","params":{"node_id":node,"request_id":"once",
                "command":"probe","params":{"arg":"a\u2028b"}}},ensure_ascii=False)
        batch = json.dumps({"id":"first","frames":['{"type":"event","event":"activity.updated","payload":1}',
            frame("other"),frame("fixture"),frame("fixture")]})
        ops.page = Mock()
        ops.page.js.side_effect = ["present",TimeoutError(), "present",batch, "present",None]
        self.host.note_invoke.side_effect = [True,False]
        for _ in range(3):
            ops._drain(self.host)
        calls = ops.page.js.call_args_list
        self.assertEqual(calls[1],calls[3])
        self.assertTrue(calls[5].args[0].endswith('("first")'))
        self.assertEqual(self.host.emit.call_count,1)
        self.assertEqual(self.host.emit.call_args.args[0]["params"]["arg"],"a\u2028b")
        self.assertEqual(ops.usage["tool_requests"],1)
        self.call.side_effect = [{"resolved":True},{"resolved":True,"submission_status":"stale_request"}]
        ops._send_result(self.host,{"request_id":"once","ok":False,"error":"denied"})
        ops._send_result(self.host,{"request_id":"late","ok":True})
        self.assertIs(self.call.call_args.args[0],ops.page)
        self.assertEqual(ops.usage,dict(tool_requests=1,tool_errors=1,tool_acks=1))

    def test_real_pump_prioritizes_queued_result_and_does_not_replay(self):
        from queue import Queue
        from unittest.mock import Mock
        turn=next(r.endpoint for r in bridge.app.routes if r.path=="/pi/v1/turn")
        account={"id":"fixture","cookies":{"dummy":"test"}}
        with patch.object(bridge.store,"accounts",[account]),patch.object(pi,"start_or_busy",return_value=("busy",{})) as start:
            turn({"node":self.link.node,"prompt":"fixture"})
            ops=start.call_args.args[5](account).ops
        ops.page=Mock()
        ops.page.js.return_value=None
        ops.link=self.link
        self.host.results=Queue()
        self.host.results.put({"request_id":"once","payload":"ok"})
        self.call.side_effect=[{"resolved":True},RuntimeError("no active stream"),{},{"ok":True}]
        ops.pump(self.host)
        self.clock.return_value+=1
        ops.pump(self.host)
        self.assertEqual([c.args[1] for c in self.call.call_args_list],
                         ["nodes.invoke_result","node.register","node.register","node.heartbeat"])
        self.assertTrue(all(c.args[0] is ops.page for c in self.call.call_args_list))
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
