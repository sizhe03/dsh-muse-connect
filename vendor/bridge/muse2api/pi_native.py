"""Pi-native endpoints for muse2api (branch `pi-native`).

Exposes Muse's *agent* surface instead of an OpenAI-compatible facade:

  GET  /pi/v1/models            live catalogue from the gateway RPC `model.get`
  POST /pi/v1/turn              SSE stream of one Muse turn: text deltas + tool/activity events
  POST /pi/v1/fs/list           gateway `fs.list` on the Muse workspace VM
  POST /pi/v1/fs/read           gateway `fs.read` (base64) on the Muse workspace VM

How it works: muse.ai's web app talks to the user's cloud VM ("hatch") over a
Noise-encrypted WebSocket. The decrypted gateway client is reachable inside the
page at `window.__hatchEarlyGatewayRuntimeState.activeRuntime.getSnapshot()`
(`sendRequest(method, params)` / `onEvent(name, cb)`). We drive the headless
Chrome page that muse2api already controls, call RPCs through that client, and
tap decrypted gateway events by hooking `TextDecoder.prototype.decode`.
"""
from __future__ import annotations

import json
from concurrent.futures import Future
import queue
import threading
import time
import uuid
from datetime import datetime


def _ts(v) -> float | None:
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")).timestamp()
    except Exception:
        return None

from fastapi import Body, Depends, HTTPException
from fastapi.responses import JSONResponse, StreamingResponse

from pi_host import Registry, ThreadHost, sse_from_host, start_or_busy
from pi_media import finish_reply
from engine import _sniff_mime
import base64


def validate_images(images):
    if not isinstance(images, list) or not 1 <= len(images) <= 4:
        raise HTTPException(400, "expected 1-4 image attachments")
    total = 0
    for image in images:
        if not isinstance(image, str) or len(image) > 11184850:
            raise HTTPException(400, "invalid image size")
        header, _, payload = image.partition(",")
        if header not in ("data:image/png;base64", "data:image/jpeg;base64",
                          "data:image/gif;base64", "data:image/webp;base64"):
            raise HTTPException(400, "expected an inline image")
        try:
            raw = base64.b64decode(payload, validate=True)
        except ValueError:
            raise HTTPException(400, "invalid image data") from None
        total += len(raw)
        if len(raw) > 8 * 1024**2 or total > 20 * 1024**2 or _sniff_mime(raw) != header[5:-7]:
            raise HTTPException(400, "invalid image type or size")


def assistant_usage(events, sid):
    # Only accept counters attached to a single assistant response in this turn.
    replies = [e.get("payload") or {} for e in events if e.get("event_name") == "message.assistant"
               and (e.get("payload") or {}).get("session_id", sid) == sid]
    if len(replies) != 1:
        return {}
    usage = replies[0].get("usage")
    if not isinstance(usage, dict):
        return {}
    return {key: usage[key] for key in ("input_tokens", "output_tokens", "total_tokens", "credits_used")
            if type(usage.get(key)) in (float, int) and 0 <= usage[key] <= 10**12
            and (key == "credits_used" or isinstance(usage[key], int))}


HOSTS_REG: dict = {}

GW = "window.__hatchEarlyGatewayRuntimeState.activeRuntime.getSnapshot()"

# Idempotent in-page tap: keeps every decrypted gateway *event* frame in a ring buffer.
TAP_JS = r"""(function(){
  if (window.__piTap) return 'present';
  window.__piTap = [];
  var d = TextDecoder.prototype.decode;
  TextDecoder.prototype.decode = function(){
    var r = d.apply(this, arguments);
    try {
      if (r && r.length > 20 && ((r.charCodeAt(0) === 123 && r.indexOf('"type":"event"') !== -1) || r.indexOf('invoke') !== -1)) {
        window.__piTap.push(r);
        if (window.__piTap.length > 3000) window.__piTap.splice(0, 1000);
      }
    } catch (e) {}
    return r;
  };
  return 'installed';
})()"""

DRAIN_JS = "(function(){var t=window.__piTap||[];window.__piTap=[];return JSON.stringify(t);})()"

# Retain one batch until Python acknowledges it on the next poll. If CDP
# times out after evaluating JS, the device request is still available.
POLL_JS = """(ack=>{
  const batch = window.__piBatch;
  if (batch && batch.id !== ack) return JSON.stringify(batch);
  window.__piBatch = null;
  if (!window.__piTap?.length) return null;
  window.__piBatch = {id: crypto.randomUUID(), frames: window.__piTap};
  window.__piTap = [];
  return JSON.stringify(window.__piBatch);
})"""

import os


def _envf(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name) or default)
    except ValueError:
        return default


# Timeouts (seconds). Env wins; a /pi/v1/turn body may override per turn.
#   connect:    page/gateway ready + node.register
#   first_byte: max silence (no text AND no gateway event / device call) before Muse's first text
#   idle:       max gap between text chunks / events once text has started
#   turn:       hard cap for one turn
#   heartbeat:  interval of SSE ": keep-alive" comments while nothing else is sent
def timeouts(body: dict, node: bool) -> dict:
    return {
        "connect": float(body.get("connect_timeout") or _envf("PI_NATIVE_CONNECT_TIMEOUT", 40 if node else 20)),
        "first_byte": float(body.get("first_token_timeout") or body.get("first_byte_timeout")
                            or _envf("PI_NATIVE_FIRST_BYTE_TIMEOUT" if node else "PI_NATIVE_FIRST_BYTE_TIMEOUT_CHAT",
                                     900 if node else 60)),
        "idle": float(body.get("idle_timeout") or _envf("PI_NATIVE_IDLE_TIMEOUT", 300)),
        "turn": float(body.get("timeout") or _envf("PI_NATIVE_TURN_TIMEOUT", 3600 if node else 600)),
        "heartbeat": max(1.0, _envf("PI_NATIVE_HEARTBEAT", 10)),
    }


def summarize(v, n: int = 160) -> str:
    t = v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    t = " ".join(t.split())
    return t if len(t) <= n else t[:n] + "…"


def session_status(page, sid: str, timeout: float = 10) -> dict:
    """Muse thread state via gateway `sessions.get {id}` -> status running|completed|interrupted|...
    Needs the page: the gateway is reachable only through the page's Noise-encrypted websocket."""
    r = gw_call(page, "sessions.get", {"id": sid}, timeout=timeout) or {}
    return {"status": r.get("status"), "updated_at_ms": r.get("updated_at_ms"), "snippet": r.get("snippet")}


def reply_after_last_user(page, sid: str, *, host=None, output_dir=None, usage=None) -> str | None:
    h = gw_call(page, "chat.history", {"session_id": sid}) or {}
    allev = h.get("chat_events") or []
    last_user = max((i for i, e in enumerate(allev) if e.get("event_name") == "message.user"), default=-1)
    current = allev[last_user + 1:] if last_user >= 0 else []
    if usage is not None:
        usage.update(assistant_usage(current, sid))
    return finish_reply(current, sid, host, output_dir, lambda req: gw_call(page, "fs.read", req))


INTERESTING = ("activity.", "sessions.updated", "chat.", "message.", "fs.", "tool")


def gw_call(page, method: str, params: dict, timeout: float = 30):
    expr = ("(async()=>{try{const g=%s;return JSON.stringify({ok:true,r:await g.sendRequest(%s,%s)})}"
            "catch(e){return JSON.stringify({ok:false,e:String(e)})}})()") % (
        GW, json.dumps(method), json.dumps(params))
    raw = page.js(expr, await_promise=True, timeout=timeout)
    d = json.loads(raw or '{"ok":false,"e":"no result"}')
    if not d.get("ok"):
        raise RuntimeError(d.get("e"))
    return d.get("r")


def wait_gateway(page, timeout: float = 20) -> bool:
    end = time.time() + timeout
    while time.time() < end:
        try:
            if page.js("(function(){var s=window.__hatchEarlyGatewayRuntimeState;var r=s&&s.activeRuntime;return !!(r&&r.getSnapshot().isConnected)})()"):
                return True
        except Exception:
            pass
        time.sleep(0.2)
    return False


def link_reason(exc):
    message = str(exc).lower()
    if "no active stream" in message:
        return "stream_unavailable"
    if "node" in message and "this connection" in message:
        return "connection_changed"
    if isinstance(exc, TimeoutError) or "timeout" in message or "timed out" in message:
        return "timeout"
    return "gateway_error"


class NodeLink:
    """One link per held browser page. The pump owns all maintenance after open."""
    def __init__(self, node):
        self.node = node
        self.due = 0.0
        self.failures = 0
        self.bound = False

    def _register(self, page, timeout):
        reply = gw_call(page, "node.register", self.node, timeout=timeout)
        if not isinstance(reply, dict) or (reply.get("node_id", self.node["node_id"]) != self.node["node_id"]
                or reply.get("ok") is False or reply.get("status") in ("rejected", "denied", "error")):
            raise RuntimeError("gateway did not register this device")
        self.bound = True

    def _heartbeat(self, page, timeout):
        beat = gw_call(page, "node.heartbeat", {"node_id": self.node["node_id"]}, timeout=timeout)
        if not isinstance(beat, dict) or beat.get("ok") is not True:
            raise RuntimeError("heartbeat rejected")

    def open(self, page, host, budget):
        end = time.monotonic() + budget
        # On cold pages the gateway may replace its initial stream ~15s after
        # registration. Probe through initialization without sending the task.
        warm_until = None
        reason = "timeout"
        while not host.stop_stream.is_set():
            left = end - time.monotonic()
            if left <= 0:
                host.emit({"type": "node", "registered": False, "error": reason})
                raise RuntimeError(f"Muse device registration failed ({reason}); prompt not sent")
            try:
                self._register(page, min(left, 10))
                if warm_until is None:
                    warm_until = time.monotonic() + min(16, budget / 2)
                while True:
                    if host.stop_stream.wait(min(4, max(0, end - time.monotonic()))):
                        return False
                    left = end - time.monotonic()
                    if left <= 0:
                        raise TimeoutError()
                    self._heartbeat(page, min(4, left))
                    if time.monotonic() >= warm_until:
                        break
            except Exception as exc:
                self.bound = False
                reason = link_reason(exc)
                host.stop_stream.wait(min(0.5, max(0, end - time.monotonic())))
                continue
            self.due = time.monotonic() + 4
            if host.stop_stream.is_set():
                return False
            host.emit({"type": "node", "registered": True, "error": None})
            return True
        return False

    def tick(self, page, host):
        if time.monotonic() < self.due or host.stop_stream.is_set():
            return
        phase = "register"
        try:
            if not self.bound:
                self._register(page, 3)
            if host.stop_stream.is_set():
                return
            phase = "heartbeat"
            self._heartbeat(page, 3)
        except Exception as exc:
            self.bound = False
            if host.stop_stream.is_set():
                return
            self.failures += 1
            reason = link_reason(exc)
            # One early probe for transient stream loss. Never loop or replay a tool.
            delay = 1 if self.failures == 1 and reason in ("stream_unavailable", "connection_changed") else 4
            self.due = time.monotonic() + delay
            host.emit({"type": "warning", "message": f"node.{phase} failed: {reason}",
                       "phase": phase, "reason": reason, "failures": self.failures, "retry_s": delay})
            return
        self.due = time.monotonic() + 4
        if self.failures:
            host.emit({"type": "node_recovered", "failures": self.failures})
            self.failures = 0


def normalize(ev: dict):
    """Turn raw gateway events into Pi-facing records. Yields dicts."""
    name = ev.get("event") or ""
    p = ev.get("payload") or {}
    if name == "activity.updated":
        det = p.get("details") or {}
        if p.get("type") == "goal":
            goal = det.get("goal") or {}
            yield {"type": "activity", "id": p.get("message_id"), "title": p.get("title"),
                   "subtitle": p.get("subtitle"), "status": p.get("status"),
                   "status_title": p.get("status_title"),
                   "finished": bool(det.get("finish_status")),
                   "finish": det.get("finish_status"), "finish_message": det.get("finish_message"),
                   "goal_name": goal.get("name"), "timestamp": p.get("timestamp")}
            for a in det.get("goal_actions") or []:
                yield {"type": "tool", "id": a.get("id"), "call_id": a.get("subject_id"),
                       "kind": a.get("kind"), "index": a.get("action_index"),
                       "icon": a.get("icon"), "title": a.get("title"), "subtitle": a.get("subtitle"),
                       "report": a.get("report"), "status": a.get("status"),
                       "agent_depth": a.get("agent_depth"), "created_at": a.get("created_at"),
                       "goal_id": p.get("message_id")}
        else:
            # standalone activity (file_created, web_search, ...): treat as a tool event
            yield {"type": "tool", "id": p.get("message_id"), "call_id": p.get("message_id"),
                   "kind": p.get("type"), "icon": p.get("type"), "title": p.get("title"),
                   "subtitle": p.get("subtitle") or p.get("status_title"),
                   "report": json.dumps(det, ensure_ascii=False) if det else None,
                   "status": (p.get("status") or "").upper(), "details": det,
                   "tool": det.get("tool"), "timestamp": p.get("timestamp")}
    elif name == "sessions.updated":
        s = p.get("session") or {}
        yield {"type": "session", "change": p.get("change"), "session_id": s.get("session_id") or p.get("session_id"),
               "status": s.get("status"), "title": s.get("title")}
    else:
        if any(name.startswith(x) for x in INTERESTING):
            yield {"type": "raw", "event": name, "payload": p}


def register(app, g):
    """g = app.py globals (engine, store, ACCOUNT_POOL, GEN_LOCK, auth, ...)."""
    engine = g["engine"]; store = g["store"]; POOL = g["ACCOUNT_POOL"]
    GEN_LOCK = g["GEN_LOCK"]; auth = g["auth"]; CFG = g["CFG"]; log = g["log"]
    renew = g["_renew_and_persist"]; sync_cookies = g["_sync_cookies"]
    model_cache: dict = {}
    model_loads: dict = {}
    model_lock = threading.Lock()

    @app.post("/pi/v1/invoke_result")
    def pi_invoke_result(body: dict = Body(...), _=Depends(auth)):
        reg = HOSTS_REG.get("reg")
        h = reg.get_turn(body.get("turn_id")) if reg else None
        if h is None or h.closed.is_set():
            raise HTTPException(404, "unknown or finished turn")
        ok, why = h.accept_result(body)
        if not ok:
            log.warning("pi_host %s", json.dumps({"event": "result_rejected", "turn_id": body.get("turn_id"),
                                                  "request_id": body.get("request_id"), "reason": why}))
            return JSONResponse(status_code=409, content={"ok": False, "error": why})
        return {"ok": True}


    def with_page(fn, timeout=120, *, acc=None, tag="page"):
        """Keep the lease until its owning worker has finished cleaning up."""
        if acc is None:
            acc = store.pick_account(rotate=False, preferred_id=getattr(engine, "current_acc_id", None))
        if not acc:
            raise HTTPException(400, "no Muse account imported in muse2api")
        aid = acc["id"]
        out = {}
        deadline = time.monotonic() + timeout
        def worker():
            held = slot = False
            try:
                selected = POOL.acquire(account_id=aid, timeout=timeout, tag=tag)
                held = True
                slot = GEN_LOCK.acquire(timeout=max(0, deadline - time.monotonic()))
                if not slot:
                    raise TimeoutError("no free browser slot")
                engine.start()
                page = engine.ensure_page(selected["cookies"], selected.get("cookies_exp"), account_id=aid)
                if not wait_gateway(page):
                    raise TimeoutError("gateway connection timed out")
                out["r"] = fn(page)
            except Exception as exc:
                out["e"] = exc
            finally:
                try:
                    if slot:
                        engine.close_current_page()
                except Exception as exc:
                    out.setdefault("e", exc)
                finally:
                    if slot:
                        GEN_LOCK.release()
                    if held:
                        POOL.release(aid)
        t = threading.Thread(target=worker, daemon=True)
        t.start()
        t.join(timeout + 30)
        if t.is_alive():
            log.warning("page timeout tag=%s holder=%s", tag, POOL.holder(aid)[0])
            raise HTTPException(504, "page worker timed out")
        if "e" in out:
            exc = out["e"]
            log.warning("page failed tag=%s error=%s holder=%s", tag, type(exc).__name__, POOL.holder(aid)[0])
            raise HTTPException(504 if isinstance(exc, TimeoutError) else 502, "page operation failed") from exc
        if "r" not in out:
            raise HTTPException(502, "page worker ended unexpectedly")
        return out["r"]

    @app.post("/pi/v1/rpc")
    def pi_rpc(body: dict = Body(...), _=Depends(auth)):
        """Debug (PI_NATIVE_DEBUG_RPC=1): run raw gateway RPCs in one page session and return results + tapped events."""
        import os
        if os.environ.get("PI_NATIVE_DEBUG_RPC") != "1":
            raise HTTPException(404, "debug rpc disabled (set PI_NATIVE_DEBUG_RPC=1)")
        calls = body.get("calls") or []
        listen = float(body.get("listen") or 0)
        def fn(p):
            p.js(TAP_JS); out = []
            for c in calls:
                if c.get("sleep"):
                    time.sleep(float(c["sleep"])); continue
                if c.get("js"):
                    out.append({"js": p.js(c["js"], await_promise=True, timeout=60)}); continue
                try:
                    out.append({"ok": True, "r": gw_call(p, c["method"], c.get("params") or {})})
                except Exception as e:  # noqa: BLE001
                    out.append({"ok": False, "e": str(e)})
            time.sleep(listen)
            evs = []
            for fr in json.loads(p.js(DRAIN_JS) or "[]"):
                for line in fr.splitlines():
                    try: evs.append(json.loads(line))
                    except Exception: pass
            return {"results": out, "events": evs}
        return with_page(fn, timeout=int(listen) + 120)

    @app.post("/pi/v1/thread/state")
    def pi_thread_state(body: dict = Body(...), _=Depends(auth)):
        """{session_id} -> {status, reply?}. status comes from gateway sessions.get (running|completed|interrupted)."""
        sid = body.get("session_id")
        if not sid:
            raise HTTPException(400, "session_id required")
        h = HOSTS_REG["reg"].get(sid) if HOSTS_REG.get("reg") else None
        if h is not None:
            try:
                st = {"status": h.ops.status(h, sid)} if h.page_open else {"status": "running" if h.busy else h.last_status}
            except Exception as e:  # noqa: BLE001
                st = {"status": None, "error": str(e)}
            st.update(h.info(body.get("client_id")))
            log.info("pi_thread_state %s", json.dumps({"session_id": sid, "status": st.get("status"), "held": True}))
            return st
        def fn(p):
            st = session_status(p, sid)
            st["held"] = False
            if st["status"] and st["status"] != "running" and body.get("with_reply", True):
                try:
                    st["reply"] = reply_after_last_user(p, sid)
                except Exception as e:  # noqa: BLE001
                    st["reply_error"] = str(e)
            return st
        r = with_page(fn, timeout=60)
        log.info("pi_thread_state %s", json.dumps({"session_id": sid, "status": r.get("status")}))
        return r

    @app.post("/pi/v1/thread/cancel")
    def pi_thread_cancel(body: dict = Body(...), _=Depends(auth)):
        """{session_id} -> gateway chat.cancel {session_id} -> {cancelled, message_id, status}."""
        sid = body.get("session_id")
        # A new DSH request has a unique owner before Muse supplies a session id.
        # Never fall through to a session-only gateway request on an owner mismatch.
        if "client_id" in body or "turn_id" in body:
            owner, tid = body.get("client_id"), body.get("turn_id")
            if not isinstance(owner, str) or not owner or (tid is not None and not isinstance(tid, str)):
                raise HTTPException(400, "invalid cancellation identity")
            candidates = [host for host in REG.open_hosts() if host.owner == owner
                          and (tid is None or host.tid == tid)]
            if len(candidates) != 1:
                raise HTTPException(404, "unknown or finished turn")
            h = candidates[0]
            result = h.request_cancel(wait=True, owner=owner, expected_tid=tid or h.tid)
            if result.get("mismatch"):
                raise HTTPException(409, "turn changed")
            log.info("pi_cancel_result confirmed=%s released=%s status=%s cancel_unconfirmed=%s",
                     result["cancelled"], result["released"], result["status"], result["cancel_unconfirmed"])
            return result
        if not sid:
            raise HTTPException(400, "session_id required")
        h = HOSTS_REG["reg"].get(sid) if HOSTS_REG.get("reg") else None
        if h is not None:
            r = h.request_cancel(wait=True)
            log.warning("pi_thread_cancel %s", json.dumps({"session_id": sid, "held": True, **r}))
            return r
        def fn(p):
            r = gw_call(p, "chat.cancel", {"session_id": sid}, timeout=20) or {}
            time.sleep(1.5)
            return {"cancelled": bool(r.get("cancelled")), "message_id": r.get("message_id"),
                    "status": session_status(p, sid)["status"]}
        r = with_page(fn, timeout=60)
        log.warning("pi_thread_cancel %s", json.dumps({"session_id": sid, **r}))
        return r

    @app.get("/pi/v1/models")
    def pi_models(refresh: bool = False, _=Depends(auth)):
        acc = store.pick_account(rotate=False, preferred_id=getattr(engine, "current_acc_id", None),
                                 record_use=False)
        if not acc:
            raise HTTPException(400, "no Muse account imported in muse2api")
        key = acc["id"]
        with model_lock:
            cached = model_cache.get(key)
            if not refresh and cached and time.monotonic() - cached[0] < 3600:
                return cached[1]
            pending = model_loads.get(key)
            leader = pending is None
            if leader:
                pending = model_loads[key] = Future()
        if not leader:
            try:
                return pending.result(timeout=65)
            except TimeoutError as exc:
                raise HTTPException(504, "model catalog wait timed out") from exc
        try:
            result = with_page(lambda p: gw_call(p, "model.get", {}), timeout=30,
                               acc=acc, tag="page:models")
            models = result.get("available_models") if isinstance(result, dict) else None
            if not isinstance(models, list) or not models or not all(
                    isinstance(m, dict) and isinstance(m.get("id"), str) and m["id"].strip() for m in models):
                raise HTTPException(502, "invalid model catalog")
            with model_lock:
                model_cache[key] = (time.monotonic(), result)
            pending.set_result(result)
            return result
        except Exception as exc:
            pending.set_exception(exc)
            raise
        finally:
            with model_lock:
                model_loads.pop(key, None)

    @app.post("/pi/v1/fs/list")
    def pi_fs_list(body: dict = Body(...), _=Depends(auth)):
        path = (body.get("path") or "").lstrip("/")
        recursive = bool(body.get("recursive"))
        max_entries = int(body.get("max_entries") or 2000)
        def fn(p):
            if not recursive:
                return gw_call(p, "fs.list", {"path": path})
            out, stack = [], [path]
            while stack and len(out) < max_entries:
                cur = stack.pop()
                r = gw_call(p, "fs.list", {"path": cur})
                for e in r.get("entries") or []:
                    rel = (cur + "/" + e["name"]).lstrip("/")
                    e = dict(e, path=rel); out.append(e)
                    if e.get("type") == "directory" and not e["name"].startswith("."):
                        stack.append(rel)
            return {"path": path, "entries": out, "truncated": bool(stack)}
        return with_page(fn)

    @app.post("/pi/v1/fs/read")
    def pi_fs_read(body: dict = Body(...), _=Depends(auth)):
        paths = body.get("paths") or [body.get("path")]
        max_bytes = int(body.get("max_bytes") or 8 * 1024 * 1024)
        def fn(p):
            res = []
            for path in paths:
                path = (path or "").lstrip("/"); chunks = []; off = 0
                try:
                    while off < max_bytes:
                        r = gw_call(p, "fs.read", {"path": path, "offset": off, "len": 1048576})
                        chunks.append(r.get("data_base64") or ""); off += int(r.get("len") or 0)
                        if r.get("eof") or not r.get("len"):
                            break
                    import base64
                    data = b"".join(base64.b64decode(c) for c in chunks)
                    res.append({"path": path, "size": len(data), "data_base64": base64.b64encode(data).decode()})
                except Exception as e:  # noqa: BLE001
                    res.append({"path": path, "error": str(e)})
            return {"files": res}
        return with_page(fn)

    @app.post("/pi/v1/fs/write")
    def pi_fs_write(body: dict = Body(...), _=Depends(auth)):
        """Batch gateway `fs.write`: {files:[{path, text | data_base64}]} (paths relative to /home/hatch)."""
        files = body.get("files") or []
        def fn(p):
            res = []
            for f in files:
                path = (f.get("path") or "").lstrip("/")
                if not path or ".." in path.split("/"):
                    res.append({"path": path, "error": "bad path"}); continue
                prm = {"path": path, "overwrite": True, "append": False, "create_parent": True}
                if f.get("data_base64") is not None:
                    prm["data_base64"] = f["data_base64"]
                else:
                    prm["text"] = f.get("text") or ""
                try:
                    r = gw_call(p, "fs.write", prm)
                    res.append({"path": path, "bytes": (r or {}).get("bytes_written")})
                except Exception as e:  # noqa: BLE001
                    res.append({"path": path, "error": str(e)})
            return {"files": res}
        return with_page(fn, timeout=300)

    @app.post("/pi/v1/fs/delete")
    def pi_fs_delete(body: dict = Body(...), _=Depends(auth)):
        paths = body.get("paths") or ([body["path"]] if body.get("path") else [])
        def fn(p):
            res = []
            for path in paths:
                path = (path or "").lstrip("/")
                if not path.startswith("workspace/") or ".." in path.split("/"):
                    res.append({"path": path, "error": "only paths under workspace/ may be deleted"}); continue
                try:
                    gw_call(p, "fs.delete", {"path": path, "recursive": bool(body.get("recursive"))})
                    res.append({"path": path, "deleted": True})
                except Exception as e:  # noqa: BLE001
                    res.append({"path": path, "error": str(e)})
            return {"files": res}
        return with_page(fn)

    @app.post("/pi/v1/node/unpair")
    def pi_node_unpair(body: dict = Body(...), _=Depends(auth)):
        return with_page(lambda p: gw_call(p, "node.unpair", {"node_id": body.get("node_id")}))

    # ------------------------------------------------------------------ thread hosts
    REG = Registry(log)
    HOSTS_REG["reg"] = REG

    @app.on_event("shutdown")
    def _pi_hosts_shutdown():
        REG.close_all("muse2api shutdown")

    def host_cfg(TO, body=None):
        # hold cap: max time one turn may keep the page/device/account (watcher cancels, reaper backs it up)
        grace = _envf("PI_NATIVE_HOLD_GRACE", 10)
        requested = (body or {}).get("grace_timeout")
        if requested is not None:
            try:
                requested = float(requested)
                if 0 <= requested <= 60:
                    grace = requested
            except (TypeError, ValueError):
                pass
        return {"cap": _envf("PI_NATIVE_HOLD_CAP", TO["turn"]), "watch": _envf("PI_NATIVE_WATCH_INTERVAL", 3),
                "grace": grace, "heartbeat": TO["heartbeat"],
                "reaper_slack": _envf("PI_NATIVE_REAPER_SLACK", 60), "cancel_wait": _envf("PI_NATIVE_CANCEL_WAIT", 30),
                "status_timeout": _envf("PI_NATIVE_STATUS_TIMEOUT", 10),
                # Opening includes the account lease, browser login readiness,
                # gateway connection and registration. Keep the turn cap intact.
                "start_deadline": min(TO["turn"], _envf("PI_NATIVE_START_DEADLINE", TO["connect"] + 120))}

    class RealOps:
        """Page operations for a ThreadHost, backed by muse2api's engine (runs on the host thread)."""

        def __init__(self, body, TO, acc):
            self.body, self.TO, self.acc = body, TO, acc
            self.node = body.get("node")
            self.page = None; self.ctx_id = None; self.prev_model = None
            self.state = {"goal_seen": False, "goal_done": False, "last_ev": time.time(), "events": 0,
                          "bytes": 0, "last_invoke": None, "last_result": None}
            self.t_turn = time.time()
            self.usage = {}
            self.batch_ack = None
            self.page_lock = threading.RLock()

        def open(self, host):
            acc_id = self.acc["id"]; cookies = self.acc["cookies"]; exp = self.acc.get("cookies_exp")
            if POOL.acquire(account_id=acc_id, timeout=host.cfg["start_deadline"], tag="turn",
                            cancel_event=host.stop_stream) is None:
                return
            with host._close_lock:
                if host.closed.is_set():
                    POOL.release(acc_id)
                    return
                self.pool_held = True
                self.acc_id = acc_id
            deadline = host.started + host.cfg["start_deadline"]
            while not host.stop_stream.is_set():
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError("connect_timeout: no free browser slot")
                if GEN_LOCK.acquire(timeout=min(0.25, left)):
                    with host._close_lock:
                        if host.closed.is_set():
                            GEN_LOCK.release()
                            return
                        self.gen_held = True
                    break
            if host.stop_stream.is_set():
                return
            fresh = renew(acc_id, wake_vm=True)
            if fresh:
                cookies = fresh["cookies"]; exp = fresh.get("cookies_exp")
            self.cookies, self.exp = cookies, exp
            if host.stop_stream.is_set():
                return
            engine.start()
            engine._ensure_local().device_listener = TAP_JS if self.node else None
            page = engine.ensure_page(cookies, exp, account_id=acc_id)
            self.page = page; self.ctx_id = engine.current_context_id
            if host.stop_stream.is_set():
                return
            sid = host.session
            if sid:
                page.send("Page.navigate", {"url": f"https://muse.ai/thread/{sid}"})
                time.sleep(1.0)
                engine._wait_ws_ready(page, timeout=self.TO["connect"])
            if not wait_gateway(page, timeout=self.TO["connect"]):
                host.emit({"type": "warning", "message": f"Muse gateway not ready after {self.TO['connect']:.0f}s (connect timeout); continuing"})
            page.js(TAP_JS)
            if self.node:
                self.link = NodeLink(self.node)
                if not self.link.open(self.page, host, self.TO["connect"]):
                    return
            page.js(DRAIN_JS, timeout=3)  # Ignore account snapshots received before dispatch.
            return acc_id

        def _model(self, host):
            model = self.body.get("model")
            if not model:
                return
            try:
                pm = (gw_call(self.page, "model.get", {}) or {}).get("selected_model")
                if pm != model and self.prev_model is None:
                    self.prev_model = pm
                r = gw_call(self.page, "model.set", {"model": model})
                host.emit({"type": "model", "selected": (r or {}).get("selected_model"), "display_name": (r or {}).get("display_name")})
            except Exception as e:  # noqa: BLE001
                host.emit({"type": "warning", "message": f"model.set failed: {e}"})

        # pump: node keep-alive, invoke results, gateway events (runs for the whole host lifetime)
        def pump(self, host):
            if self.page is None or host.stop_stream.is_set():
                return
            # Deliver queued results before spending time on periodic gateway calls.
            while True:
                try:
                    res = host.results.get_nowait()
                except queue.Empty:
                    break
                self._send_result(host, res)
            self._drain(host)
            if self.node and host.results.empty():
                self.link.tick(self.page, host)

        def _send_result(self, host, res):
            ok = bool(res.get("ok", True)); payload = res.get("payload")
            inner = {"ok": ok}
            if ok:
                inner["payload_json"] = json.dumps(payload, ensure_ascii=False)
            else:
                inner["error"] = {"code": res.get("code") or "tool_error", "message": str(res.get("error") or "failed")}
            self.state["last_result"] = {"request_id": res.get("request_id"), "ok": ok, "result": summarize(payload if ok else res.get("error"))}
            if not ok:
                self.usage["tool_errors"] = self.usage.get("tool_errors", 0) + 1
            self.state["last_ev"] = time.time()
            try:
                r = gw_call(self.page, "nodes.invoke_result", {"request_id": res["request_id"], "node_id": self.node["node_id"], "result": inner}, timeout=20)
                if isinstance(r, dict) and r.get("resolved") is True and r.get("submission_status") in (None, "completed"):
                    self.usage["tool_acks"] = self.usage.get("tool_acks", 0) + 1
                host.emit({"type": "invoke_ack", "request_id": res["request_id"], "response": r})
            except Exception as e:  # noqa: BLE001
                host.emit({"type": "warning", "message": f"nodes.invoke_result failed: {e}"})

        def _drain(self, host):
            st, node, body = self.state, self.node, self.body
            page, ack = self.page, self.batch_ack
            try:
                page.js(TAP_JS, timeout=3)
                raw = page.js(POLL_JS + "(" + json.dumps(ack) + ")", timeout=3)
                if not raw:
                    return
                batch = json.loads(raw)
                frames = batch["frames"]
                if not isinstance(frames, list) or not isinstance(batch["id"], str):
                    return
            except Exception:
                return
            for fr in frames:
                if not isinstance(fr, str):
                    continue
                for line in fr.split("\n"):
                    try:
                        ev = json.loads(line)
                    except Exception:
                        continue
                    if isinstance(ev, dict) and ev.get("method") == "node.invoke.request":
                        pr = ev.get("params") or {}
                        if node and isinstance(pr, dict) and pr.get("node_id") == node.get("node_id"):
                            rid = pr.get("request_id") or ev.get("id")
                            if not isinstance(rid, str) or not rid:
                                continue
                            if not host.note_invoke(rid):
                                continue      # same call id already forwarded this turn (re-attach / replay)
                            self.usage["tool_requests"] = self.usage.get("tool_requests", 0) + 1
                            host.emit({"type": "invoke", "turn_id": host.tid, "request_id": rid,
                                       "command": pr.get("command"), "params": pr.get("params") or {}, "timeout_ms": pr.get("timeout_ms")})
                            st["last_ev"] = time.time(); st["events"] += 1
                            st["last_invoke"] = {"request_id": rid, "command": pr.get("command"),
                                                 "args": summarize(pr.get("params") or {}), "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}
                        continue
                    if not isinstance(ev, dict) or ev.get("type") != "event":
                        continue
                    if node and ev.get("event") == "node.connected" and self.link.bound:
                        # Recheck the binding after a stream handover. Do not
                        # re-register a healthy device or delay queued results.
                        self.link.due = min(self.link.due, time.monotonic() + 1)
                    if body.get("debug_events"):
                        host.emit({"type": "raw_event", "event": ev.get("event"), "payload": ev.get("payload")})
                    try:
                        records = list(normalize(ev))
                    except (AttributeError, KeyError, TypeError, ValueError):
                        continue  # A malformed activity must not block a later device call.
                    for rec in records:
                        ts = _ts(rec.get("created_at") or rec.get("timestamp"))
                        if rec["type"] in ("tool", "activity") and ts is not None and ts < self.t_turn - 5:
                            continue
                        if rec["type"] == "session" and rec.get("session_id"):
                            if rec["change"] == "created" or not host.session:
                                host.set_session(rec["session_id"])
                        if rec["type"] == "activity":
                            st["goal_seen"] = True; st["goal_done"] = rec["finished"]
                        st["last_ev"] = time.time(); st["events"] += 1
                        host.emit(rec)
            self.batch_ack = batch["id"]

        def stream(self, host, prompt):
            self.t_turn = time.time()
            self.state.update({"goal_seen": False, "goal_done": False, "last_ev": time.time(), "bytes": 0})
            self._model(host)
            if host.stop_stream.is_set():
                host.last_status = "cancelled"
                return
            refs = self.body.pop("images", None)
            self.usage = {"at": int(self.t_turn), "input_chars": len(prompt), "images": len(refs or [])}
            if self.node:
                self.usage.update(tool_requests=0, tool_acks=0, tool_errors=0)
            local = engine._ensure_local()
            local.first_token_timeout = self.TO["first_byte"]
            local.idle_timeout = self.TO["idle"]
            local.activity_fn = (lambda: self.state["last_ev"]) if self.node else None
            try:
                for chunk in engine.chat_stream(self.cookies, prompt, self.exp, int(self.TO["turn"]),
                                                account_id=self.acc["id"], stop_event=host.stop_stream,
                                                reference_images=refs):
                    self.state["bytes"] += len(chunk.encode())
                    yield chunk
            finally:
                if not host.session:
                    try:
                        href = self.page.js("location.pathname") or ""
                        if href.startswith("/thread/") and href != "/thread/new":
                            host.set_session(href.split("/")[2])
                    except Exception:
                        pass

        def settle(self, host):
            settle = float(self.body.get("settle_timeout") or 45)
            t_end = time.time() + settle; first_quiet = time.time() + 6
            while time.time() < t_end and not host.cancel_req.is_set():
                if self.state["goal_done"] and time.time() - self.state["last_ev"] > 1.5:
                    break
                if not self.state["goal_seen"] and time.time() > first_quiet:
                    break
                time.sleep(0.4)
            if not host.session:
                try:
                    href = self.page.js("location.pathname") or ""
                    if href.startswith("/thread/") and href != "/thread/new":
                        host.set_session(href.split("/")[2])
                except Exception:
                    pass

        def status(self, host, sid):
            # HTTP-level deadline on the gateway call itself; ThreadHost._status adds a thread deadline on top
            return session_status(self.page, sid, timeout=host.cfg.get("status_timeout", 10))["status"]

        def cancel(self, host, sid):
            return gw_call(self.page, "chat.cancel", {"session_id": sid}, timeout=20)

        def reply(self, host, sid):
            # State queries and auxiliary prompts must not write files.
            if not self.node or host.last_status != "completed" or host.cancel_req.is_set():
                return reply_after_last_user(self.page, sid, usage=self.usage)
            return reply_after_last_user(self.page, sid, host=host, usage=self.usage,
                                         output_dir=os.environ.get("MUSE_CONNECT_OUTPUT_DIR") or CFG.media_dir)

        def after_turn(self, host):
            if self.prev_model and self.body.get("restore_model", True):
                try:
                    gw_call(self.page, "model.set", {"model": self.prev_model})
                except Exception:
                    pass
                self.prev_model = None
            if "at" in self.usage:
                self.usage.update(status=host.last_status, output_bytes=self.state["bytes"],
                                  duration_ms=max(0, round((time.time() - self.t_turn) * 1000)))
                account = store.get_account(self.acc["id"])
                if account:
                    recent = list(account.get("recent_turns") or [])[-19:]
                    store.update_account(self.acc["id"], recent_turns=recent + [self.usage],
                                         last_used=self.usage["at"], use_count=(account.get("use_count") or 0) + 1)
                self.usage = {}
            store.mark(self.acc["id"], True, "")
            try:
                sync_cookies(self.acc["id"])
            except Exception:
                pass

        def error_details(self, host):
            s = self.state
            return {"bytes_received": s["bytes"], "events_received": s["events"],
                    "last_invoke": s["last_invoke"], "last_result": s["last_result"]}

        def close_page(self, host):
            # may run on the reaper thread: close by handle, not via the engine's thread-local page
            try:
                if self.page is not None:
                    self.page.close()
            except Exception:
                pass
            try:
                if self.ctx_id and engine.browser:
                    engine.browser.send("Target.disposeBrowserContext", {"browserContextId": self.ctx_id})
                    with engine._contexts_lock:
                        engine._active_contexts.discard(self.ctx_id)
            except Exception:
                pass
            self.page = None
            if threading.current_thread() is host.thread:
                try:
                    engine._close_page()   # page created by ensure_page() but open() failed before we kept it
                except Exception:
                    pass
                try:
                    engine.page = None; engine.current_context_id = None; engine.current_acc_id = None
                except Exception:
                    pass
                engine._ensure_local().activity_fn = None
                engine._ensure_local().device_listener = None
            if getattr(self, "gen_held", False):
                self.gen_held = False; GEN_LOCK.release()

        def release_account(self, host):
            if getattr(self, "pool_held", False):
                self.pool_held = False; POOL.release(self.acc["id"])

    @app.post("/pi/v1/turn/images")
    def pi_image_turn(body: dict = Body(...), _=Depends(auth)):
        if "images" not in body:
            raise HTTPException(400, "missing images")
        return pi_turn(body, _)

    @app.post("/pi/v1/turn")
    def pi_turn(body: dict = Body(...), _=Depends(auth)):
        if "images" in body:
            if body.get("session_id"):
                raise HTTPException(400, "images require a new turn")
            validate_images(body["images"])
        prompt = (body.get("prompt") or "").strip()
        if not prompt:
            raise HTTPException(400, "prompt is empty")
        session_id = body.get("session_id")
        client_id = body.get("client_id")
        TO = timeouts(body, bool(body.get("node")))
        tid = "turn-" + uuid.uuid4().hex[:12]
        # candidate accounts: in-memory snapshot (no file I/O); the actual pick happens inside reserve()
        pref = getattr(engine, "current_acc_id", None)
        cands = [a for a in list(store.accounts) if a.get("enabled", True) and a.get("cookies")]
        with POOL.cond:
            busy = set(POOL.busy_accounts)
        cands.sort(key=lambda a: (a.get("ok") is False, a["id"] in busy, a["id"] != pref))
        if not cands:
            raise HTTPException(400, "no Muse account imported in muse2api")
        kind, h = start_or_busy(REG, session_id, client_id, prompt, tid,
                                lambda acc: ThreadHost(REG, RealOps(body, TO, acc), client_id, host_cfg(TO, body), log, session_id=session_id),
                                wait_s=TO["connect"] + 120, accounts=cands)
        if kind == "account_busy":
            log.warning("pi_host %s", json.dumps({"event": "account_busy_rejected", "session_id": session_id, **h}))
            return JSONResponse(status_code=503, content={**h, "message": "the Muse account is busy with another thread; retry later"},
                                headers={"Retry-After": str(h["retry_after_s"])})
        if kind == "unavailable":
            log.warning("pi_host %s", json.dumps({"event": "state_unknown_rejected", **h}))
            return JSONResponse(status_code=503, content=h)
        if kind == "busy":
            log.warning("pi_host %s", json.dumps({"event": "busy_rejected", **h}))
            return JSONResponse(status_code=409, content={**h, "message": "Muse thread already has a turn in flight"})
        if kind == "reuse":
            log.warning("pi_host %s", json.dumps({"event": "page_reused", "session_id": session_id, "turn_id": tid}))
        return StreamingResponse(sse_from_host(h, TO["heartbeat"]), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "X-Muse-Turn-Id": tid})

    @app.post("/pi/v1/thread/attach")
    def pi_thread_attach(body: dict = Body(...), _=Depends(auth)):
        """Re-attach to a held thread whose request timed out: streams buffered + live records (incl. invokes)."""
        h = REG.get(body.get("session_id"))
        if h is None:
            raise HTTPException(404, "thread is not held by muse2api")
        if body.get("client_id") != h.owner:
            return JSONResponse(status_code=409, content={"error": "thread_busy", "owner_is_you": False,
                                                          "message": "thread is held for another client"})
        TO = timeouts(body, True)
        log.warning("pi_host %s", json.dumps({"event": "attached", "session_id": h.session, "turn_id": h.tid}))
        return StreamingResponse(sse_from_host(h, TO["heartbeat"], first={"type": "start", "turn_id": h.tid, "attached": True}),
                                 media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    @app.get("/pi/v1/hosts")
    def pi_hosts(_=Depends(auth)):
        return [{"session_id": h.session, **h.info(None), "age_s": round(time.monotonic() - h.started, 1)} for h in REG.open_hosts()]
