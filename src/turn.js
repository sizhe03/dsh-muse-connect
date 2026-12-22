import { redact } from './redact.js';
import { excerpt } from './prompt.js';
import { turnBudgets } from './config.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
// One persistent Muse turn backed by pi-native SSE. The turn survives across DSH model calls
// while DSH executes tool calls and sends their results back.

function abortReason(signal) {
  return signal?.reason instanceof Error ? signal.reason : new Error('DSH request aborted');
}

function bridgeFailure(cause, phase) {
  const reason = phase === 'connect' ? '无法连接 Muse 本地桥。'
    : phase === 'result' ? '向 Muse 本地桥提交工具结果时连接中断。'
    : '与 Muse 本地桥的连接中断。';
  const error = new Error(reason + '请打开「设置 → Muse Connect」，若显示「未运行」，点击「启动桥」。本轮不会自动重发。', { cause });
  error.code = 'MUSE_BRIDGE_DISCONNECTED';
  return error;
}

export class MuseTurn {
  constructor(config, { prompt, images = [], node = null, model = null, debug = () => {} }) {
    this.config = config;
    this.budgets = turnBudgets(config);
    this.progressKey = null;
    this.timers = new Map();
    this.prompt = prompt;
    this.images = images;
    this.hasImages = images.length > 0;
    this.node = node;
    this.model = model;
    this.debug = (event, fields) => debug(event, fields && JSON.parse(JSON.stringify(fields,
      (_, value) => typeof value === 'string' ? redact(value, config.apiKey) : value)));
    this.queue = [];
    this.waiter = null;
    this.closed = false;
    this.finished = false;
    this.error = null;
    this.status = null;
    this.sessionId = null;
    this.streamText = '';
    this.historyText = '';
    this.historyFrames = 0;
    this.pending = new Map();
    this.seenCalls = new Set();
    this.receipts = new Set();
    this.startedAt = Date.now();
    this.requestController = new AbortController();
    this.cancelRequested = false;
    this.cancelPromise = null;
    this.clientId = 'dsh-muse-connect-' + randomUUID();
    this.turnId = null;
    this.submitting = false;
    this.offAbort = null;
    this.failurePhase = null;
    this.nodeWarningCount = 0;
  }

  _push(event) {
    this.queue.push(event);
    if (this.waiter) { const wake = this.waiter; this.waiter = null; wake(); }
  }

  _headers(extra = {}) {
    return { authorization: `Bearer ${this.config.apiKey}`, ...extra };
  }

  // The DSH signal outlives a model step while DSH runs a requested tool.
  bindSignal(signal, onStop) {
    this.offAbort?.();
    this.offAbort = null;
    if (!signal) return;
    const stop = () => {
      onStop();
      void this.cancel();
    };
    if (signal.aborted) { stop(); return; }
    signal.addEventListener('abort', stop, { once: true });
    this.offAbort = () => signal.removeEventListener('abort', stop);
  }

  _arm(phase, ms) {
    if (this.finished || this.cancelRequested || this.error) return;
    clearTimeout(this.timers.get(phase));
    const timer = setTimeout(() => {
      if (phase.startsWith('receipt:')) {
        const error = new Error('Muse tool receipt timeout. Check tool effects before retrying.');
        error.code = 'MUSE_RECEIPT_TIMEOUT';
        error.phase = phase;
        this._fail(error);
        return;
      }
      this.debug('turn_timeout', { phase, ms });
      const error = new Error('Muse ' + phase + ' timeout after ' + ms + ' ms');
      error.code = phase === 'idle' ? 'MUSE_IDLE_TIMEOUT' : 'MUSE_TURN_TIMEOUT';
      error.phase = phase;
      this._fail(error);
    }, ms);
    this.timers.set(phase, timer);
  }

  _clearTimers() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  _fail(error) {
    if (this.error || this.finished || this.cancelRequested) return;
    this.error = error;
    this.failurePhase = error.phase || null;
    // Never hand a queued command to DSH after losing its owner or deadline.
    this.queue.length = 0;
    this._push({ type: 'error' });
    this.cleanup = this.cancel().then(confirmed => {
      if (!confirmed) error.message += error.code === 'MUSE_BRIDGE_DISCONNECTED'
        ? '无法确认远端任务是否已停止。' : ' (remote cancellation unconfirmed)';
      if (error.code === 'MUSE_BRIDGE_DISCONNECTED' && this.seenCalls.size) {
        error.message += '工具可能已执行，请先检查结果，避免重复操作。';
      }
      return confirmed;
    });
  }

  _progress() {
    this._arm('idle', this.budgets.idleTimeoutMs);
  }

  start() {
    this.debug('turn_start', { nodeId: this.node?.node_id || null });
    const { queueTimeoutMs, idleTimeoutMs, requestTimeoutMs } = this.budgets;
    const queueEnd = performance.now() + queueTimeoutMs;
    this._arm('queue', queueTimeoutMs);
    (async () => {
      try {
        const body = { prompt: this.prompt, ...(this.images.length ? { images: this.images } : {}), client_id: this.clientId, first_token_timeout: Math.ceil(idleTimeoutMs / 1000), idle_timeout: Math.ceil(idleTimeoutMs / 1000), timeout: Math.ceil(requestTimeoutMs / 1000), settle_timeout: 20 };
        // Structured steps are independent requests. Ask the bundled bridge to
        // release the account immediately instead of holding its native grace
        // window for a follow-up device turn that will never arrive.
        if (this.config.toolTransport === 'structured') body.grace_timeout = 0;
        if (this.node) body.node = this.node;
        if (this.model) body.model = this.model;
        let res = null;
        for (let attempt = 0; ; attempt++) {
          this.submitting = true;
          res = await fetch(`${this.config.baseUrl}/pi/v1/turn${this.images.length ? '/images' : ''}`, {
            method: 'POST', headers: this._headers({ 'content-type': 'application/json' }), body: JSON.stringify(body), signal: this.requestController.signal,
          });
          this.submitting = false;
          if (res.ok) {
            this.images = [];
            delete body.images;
            this._clearTimers();
            this._arm('turn', requestTimeoutMs);
            this.turnId = res.headers.get('x-muse-turn-id') || null;
            this._progress();
            break;
          }
          if (this.images.length && res.status === 404) throw new Error('本机桥不支持图片输入，请先执行 bridge upgrade');
          const detail = (await res.text()).slice(0, 400);
          // The bridge holds a released account for a short grace period between threads.
          // account_busy is returned before any prompt is accepted, so waiting and retrying
          // the POST is safe; every other error is surfaced without resending.
          let parsed = null; try { parsed = JSON.parse(detail); } catch {}
          const retryAfter = Number(parsed?.retry_after_s);
          const retryDelayMs = Number.isFinite(retryAfter) ? Math.ceil(retryAfter * 1000) + 250 : Infinity;
          // Only a rejected, unaccepted POST can be retried. Do not spend the active turn budget.
          if (res.status === 503 && parsed?.error === 'account_busy' && retryAfter > 0 && retryAfter <= 60) {
            if (performance.now() + retryDelayMs >= queueEnd) throw new Error('Muse account_busy: queue budget exhausted');
            this.debug('account_busy_wait', { attempt: attempt + 1, retryAfter });
            await delay(retryDelayMs, undefined, { signal: this.requestController.signal });
            if (this.requestController.signal.aborted) throw new Error('Muse turn request aborted while waiting for account');
            continue;
          }
          throw new Error(`Muse bridge HTTP ${res.status}`);
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '', eventName = '', dataLines = [];
        const frame = () => {
          if (!dataLines.length) { eventName = ''; return; }
          const raw = dataLines.join('\n'); dataLines = []; const type = eventName || 'message'; eventName = '';
          let data; try { data = JSON.parse(raw); } catch { return; }
          if (this.cancelRequested || this.finished || this.error) return;
          if (type === 'activity' || type === 'tool') {
            const key = JSON.stringify([type, data.id, data.status, data.index, data.finished]);
            if ((data.id || data.status) && key !== this.progressKey) { this.progressKey = key; this._progress(); }
          }
          else if (type === 'node') this.debug('node', { registered: data.registered, error: data.error || null });
          else if (type === 'node_recovered') this.debug('node_recovered', { failures: Number(data.failures) });
          else if (type === 'session') {
            if (data.session_id && !this.sessionId) {
              this.sessionId = data.session_id;
              this._progress();
              this.debug('session_ready');
            }
          }
          else if (type === 'invoke') {
            const ev = { turnId: data.turn_id, requestId: data.request_id, command: data.command, params: data.params && typeof data.params === 'object' ? data.params : {}, timeoutMs: data.timeout_ms };
            if (!ev.requestId || !ev.command || this.seenCalls.has(ev.requestId)) return;
            this.seenCalls.add(ev.requestId);
            this._progress();
            this.pending.set(ev.requestId, ev);
            this.debug('invoke', { requestId: ev.requestId, command: ev.command, timeoutMs: ev.timeoutMs });
            this._push({ type: 'invoke', ...ev });
          } else if (type === 'text' || type === 'text_done') {
            const delta = typeof data.delta === 'string' ? data.delta :
              typeof data.text === 'string' && data.text.startsWith(this.streamText) ? data.text.slice(this.streamText.length) : '';
            if (!delta) return;
            this._progress();
            if (!this.streamText) this.debug('text_started');
            this.streamText += delta;
            this._push({ type: 'text', delta });
          }
          else if (type === 'final_text') {
            this.historyFrames++;
            this.historyText = typeof data.text === 'string' ? data.text : '';
          }
          else if (type === 'invoke_ack') {
            this.debug('invoke_ack', { requestId: data.request_id, response: data.response ? { resolved: data.response.resolved === true, submission_status: data.response.submission_status } : null });
            const reply = data.response;
            if (reply?.resolved === false || reply?.submission_status === 'stale_request') {
              this._fail(new Error('Muse rejected the tool result. The tool may already have run. Check its effects before retrying.'));
              return;
            }
            if (!this.receipts.has(data.request_id)) return;
            if (reply?.resolved !== true || (reply.submission_status && reply.submission_status !== 'completed')) {
              this._fail(new Error('Muse did not confirm tool delivery. Check tool effects before retrying.'));
              return;
            }
            const key = 'receipt:' + data.request_id;
            clearTimeout(this.timers.get(key));
            this.timers.delete(key);
            this.receipts.delete(data.request_id);
            this._progress();
          }
          else if (type === 'done') {
            if (this.receipts.size || this.pending.size) {
              this._fail(new Error('Muse ended with missing tool receipts. Check tool effects before retrying.'));
              return;
            }
            this.status = data.status || null;
            this.finished = true;
            this._clearTimers();
            this.debug('done', { status: this.status, elapsedMs: Date.now() - this.startedAt });
            this._push({ type: 'done' });
          } else if (type === 'error') {
            const code = /^[a-z_]{1,48}$/i.test(data.code || '') ? data.code : 'upstream_error';
            const failure = new Error(`${code}: ${redact(data.message || 'Muse upstream error', this.config.apiKey).slice(0, 300)}`);
            if (data.held === true || code.endsWith('_timeout')) { this._fail(failure); return; }
            this.error = failure;
            this.debug('upstream_error', { code, phase: data.phase || null });
            this._push({ type: 'error' });
          } else if (type === 'warning') {
            const message = String(data.message || '');
            this.debug('warning', { message: message.slice(0, 200) });
            if (/^node\.(?:register|heartbeat) failed: /.test(message)) {
              this.nodeWarningCount += 1;
              this.debug('node_warning', { count: this.nodeWarningCount, message: message.slice(0, 200) });
            }
            if (this.receipts.size && message.startsWith('nodes.invoke_result failed')) {
              this._fail(new Error('Muse tool delivery failed. Check tool effects before retrying.'));
            }
          }
        };
        try {
          while (true) {
            const { value, done } = await reader.read().catch(cause => { throw bridgeFailure(cause, 'stream'); });
            buffer += decoder.decode(value, { stream: !done });
            if (done && buffer) buffer += '\n';
            let i;
            while ((i = buffer.search(/[\r\n]/)) >= 0) {
              if (!done && i === buffer.length - 1 && buffer[i] === '\r') break;
              const line = buffer.slice(0, i);
              buffer = buffer.slice(i + (buffer.startsWith('\r\n', i) ? 2 : 1));
              if (line === '') frame();
              else if (line.startsWith('event:')) eventName = line.slice(6).trim();
              else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
            }
            if (done) break;
          }
          frame();
        } finally {
          try { reader.releaseLock(); } catch {}
        }
        if (!this.finished && !this.cancelRequested && !this.error) this._fail(bridgeFailure(undefined, 'stream'));
      } catch (error) {
        if (!this.cancelRequested && !this.error) {
          this.debug('pump_error', { message: String(error?.message || error).slice(0, 200) });
          if (this.submitting) this._fail(bridgeFailure(error, 'connect'));
          else if (this.turnId || this.sessionId || error.code === 'MUSE_BRIDGE_DISCONNECTED') this._fail(error);
          else { this.error = error; this._push({ type: 'error' }); }
        }
      } finally {
        this._clearTimers();
        this.offAbort?.(); this.offAbort = null;
        this.closed = true;
        this._push({ type: '__closed' });
      }
    })();
  }

  async postResult(invocation, ok, text) {
    if (this.error) { await this.cleanup; throw this.error; }
    if (this.cancelRequested || this.finished || this.closed) throw new Error('Muse turn is no longer active');
    if (this.receipts.has(invocation.requestId)) throw new Error('Tool result already submitted');
    const clean = excerpt(String(text ?? ''), this.config.maxToolResultChars ?? 64000);
    // The SSE receipt can arrive before the HTTP POST resolves.
    this.pending.delete(invocation.requestId);
    this.receipts.add(invocation.requestId);
    this._arm('receipt:' + invocation.requestId, this.budgets.receiptTimeoutMs);
    const result = ok
      ? { ok: true, payload: { result: clean } }
      : { ok: false, error: clean || 'DSH tool failed', code: 'tool_error' };
    this.debug('post_result', { requestId: invocation.requestId, ok });
    let res;
    try {
      res = await fetch(`${this.config.baseUrl}/pi/v1/invoke_result`, {
        method: 'POST', headers: this._headers({ 'content-type': 'application/json' }),
        body: JSON.stringify({ turn_id: invocation.turnId, request_id: invocation.requestId, ...result }),
        signal: AbortSignal.any([this.requestController.signal, AbortSignal.timeout(30000)]),
      });
    } catch (error) {
      if (!this.cancelRequested && error instanceof TypeError) this._fail(bridgeFailure(error, 'result'));
      await this.cleanup;
      throw this.error || error;
    }
    this._progress();
    if (!res.ok) throw new Error(`Muse bridge rejected tool result (HTTP ${res.status})`);
  }

  cancel() {
    if (this.cancelPromise) return this.cancelPromise;
    if (this.finished) return Promise.resolve(false);
    this.cancelRequested = true;
    this._clearTimers();
    this.offAbort?.(); this.offAbort = null;
    this.cancelPromise = this._cancel();
    return this.cancelPromise;
  }

  async _cancel() {
    const target = this.turnId || this.submitting
      ? { client_id: this.clientId, ...(this.turnId ? { turn_id: this.turnId } : {}) }
      : this.sessionId ? { session_id: this.sessionId } : null;
    this.requestController.abort(new Error('cancelled by DSH'));
    if (!target) { this.debug('cancel_unconfirmed', { reason: 'no_session' }); return false; }
    try {
      const res = await fetch(`${this.config.baseUrl}/pi/v1/thread/cancel`, {
        method: 'POST', headers: this._headers({ 'content-type': 'application/json' }),
        body: JSON.stringify(target), signal: AbortSignal.timeout(this.budgets.cancelTimeoutMs),
      });
      if (res.ok) this.debug('cancel_sent', { httpStatus: res.status });
      const reply = await res.json().catch(() => null);
      const confirmed = res.ok && reply?.cancelled === true && reply.cancel_unconfirmed !== true && (!target.client_id || reply.released === true) && ['completed', 'interrupted', 'cancelled', 'canceled', 'failed', 'error', 'idle'].includes(reply.status);
      this.debug(confirmed ? 'cancel_confirmed' : 'cancel_unconfirmed', { httpStatus: res.status });
      return confirmed;
    } catch { this.debug('cancel_unconfirmed', { reason: 'network' }); return false; }
  }

  async next(signal) {
    if (signal?.aborted) { void this.cancel(); throw abortReason(signal); }
    while (!this.queue.length && !this.closed) {
      await new Promise(resolve => {
        let settled = false;
        const finish = () => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); if (this.waiter === wake) this.waiter = null; resolve(); };
        const wake = () => finish();
        const onAbort = () => { finish(); };
        this.waiter = wake;
        signal?.addEventListener('abort', onAbort, { once: true });
      });
      if (signal?.aborted) { void this.cancel(); throw abortReason(signal); }
    }
    if (this.error) { await this.cleanup; return { type: 'error' }; }
    return this.queue.shift() || { type: '__closed' };
  }

  get finalText() {
    // DSH deltas are append-only. Never replay a differing history snapshot.
    return this.historyText.startsWith(this.streamText) ? this.historyText : this.streamText;
  }

  async failureInfo() {
    const confirmed = this.cleanup ? await this.cleanup : false;
    return {
      confirmed,
      phase: this.failurePhase || this.error?.phase || null,
      code: this.error?.code || null,
      nodeWarnings: this.nodeWarningCount,
      pending: this.pending.size,
      receipts: this.receipts.size,
      toolCalls: this.seenCalls.size,
    };
  }
}
