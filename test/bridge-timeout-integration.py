"""Real Node fetch + Python FastAPI SSE, cancellation endpoint, registry and account pool.
Only the Muse browser/gateway operations are simulated. No browser or real account.
"""
import os
from urllib.request import Request, urlopen
from urllib.error import HTTPError
import socket
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from unittest.mock import Mock, patch

sys.dont_write_bytecode = True

import uvicorn

ROOT = Path(__file__).resolve().parents[1]
CLIENT = """
import assert from 'node:assert/strict';
import {createMuseAdapter} from './src/adapter.js';
const events=[];
const adapter=createMuseAdapter({
  baseUrl:'http://127.0.0.1:'+process.argv[1],apiKey:'offline-fixture',
  idleTimeoutMs:450,queueTimeoutMs:5000,requestTimeoutMs:4500,nodeId:'fixture'
},{debug:name=>events.push(name)});
async function run(text){
  const output=[];
  for await(const e of adapter.stream({sessionId:'same',tools:[],messages:[{role:'user',content:text}]})){
    if(e.type==='text-delta')output.push(e.text);
  }
  return output.join('');
}
await assert.rejects(run('wait'),/idle timeout/);
assert.equal(events.filter(e=>e==='cancel_confirmed').length,1);
assert.equal(events.includes('cancel_unconfirmed'),false);
assert.equal(await run('resume'),'RECOVERED');
assert.equal(events.filter(e=>e==='turn_start').length,2);
await adapter.close();
console.log(JSON.stringify({confirmed:true,recovered:true,events}));
"""

with tempfile.TemporaryDirectory(prefix="muse-timeout-fixture-") as home:
    os.environ.update(MUSE2API_HOME=home, MUSE2API_HOME_DIR=home, MUSE2API_PROFILE_ROOT=home,
                      MUSE_CONNECT_MANAGED="1", MUSE2API_CORS_ORIGINS="https://example.org", MUSE2API_CONCURRENCY="1", MUSE2API_KEY="offline-fixture", PI_NATIVE_HOLD_GRACE="0.1")
    sys.path.insert(0, str(ROOT / "vendor/bridge/muse2api"))
    import app as bridge
    import pi_native as pi
    pool = bridge.ACCOUNT_POOL
    reg = pi.HOSTS_REG["reg"]
    bridge.store.accounts[:] = [{"id":"offline-timeout","cookies":{"fixture":"dummy"},"enabled":True}]
    host_class = pi.ThreadHost
    counts = {"open":0,"release":0,"cancel":0}

    released_twice = threading.Event()

    def build_host(registry, original, owner, cfg, *args, **kwargs):
        ops = Mock()
        def acquire(host):
            assert not pool.busy_accounts
            pool.acquire(account_id="offline-timeout",timeout=.1,tag="turn")
            counts["open"] += 1
        def stream(host, prompt):
            host.set_session("fixture-" + str(counts["open"]))
            if prompt.endswith("wait"):
                assert host.stop_stream.wait(4)
            else:
                yield "RECOVERED"
        def cancel(host, session):
            counts["cancel"] += 1
            return {"cancelled":True}
        def release(host):
            pool.release("offline-timeout")
            counts["release"] += 1
            if counts["release"] == 2:
                released_twice.set()
        ops.open.side_effect = acquire
        ops.stream.side_effect = stream
        ops.release_account.side_effect = release
        ops.cancel.side_effect = cancel
        ops.reply.return_value = None
        ops.status.side_effect = lambda host, sid: "interrupted" if host.cancel_req.is_set() else "completed"
        return host_class(registry, ops, owner, cfg, *args, **kwargs)

    server = uvicorn.Server(uvicorn.Config(bridge.app,lifespan="off",access_log=False,log_level="error"))
    with socket.socket() as sock, patch.object(pi,"ThreadHost",build_host):
        sock.bind(("127.0.0.1",0))
        port = sock.getsockname()[1]
        worker = threading.Thread(target=server.run,kwargs={"sockets":[sock]},daemon=True)
        worker.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(.02)
            assert server.started
            base = f"http://127.0.0.1:{port}"
            for path, method, authorized, expected in [
                ("/admin/accounts", "OPTIONS", False, 405),
                ("/admin/accounts", "GET", False, 401),
                ("/admin/accounts", "GET", True, 200),
                ("/admin/apikey/rotate", "POST", True, 409),
                ("/admin/repo/push", "POST", True, 403),
                ("/admin/repo/pull", "POST", True, 403),
            ]:
                headers = {"Origin": "https://example.org"}
                if method == "OPTIONS":
                    headers["Access-Control-Request-Method"] = "GET"
                if authorized:
                    headers["Authorization"] = "Bearer offline-fixture"
                try:
                    response = urlopen(Request(base + path, headers=headers, method=method), timeout=3)
                except HTTPError as exc:
                    response = exc
                with response:
                    assert response.status == expected, (method, path, response.status)
                    assert "Access-Control-Allow-Origin" not in response.headers
            subprocess.run(["node","--input-type=module","-e",CLIENT,str(port)],cwd=ROOT,check=True,timeout=15)
            # Pool release can be visible before the callback updates its counters.
            assert released_twice.wait(2), dict(counts)
            for _ in range(100):
                if not reg.open_hosts() and not pool.busy_accounts:
                    break
                time.sleep(.02)
            assert counts == {"open":2,"release":2,"cancel":1}, counts
            assert not reg.open_hosts() and not pool.busy_accounts
            print("PASS",counts,"remaining hosts=0, leases=0")
        finally:
            server.should_exit = True
            worker.join(5)
            reg.close_all()

