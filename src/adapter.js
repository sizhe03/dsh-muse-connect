import { randomBytes, randomUUID } from 'node:crypto';
import { planInstructions, parsePlan, preventReplay } from './structured.js';
import { imageTarget, readImages } from './images.js';
import { readCatalog } from './catalog.js';
import { buildMusePrompt, textOf, userRequest } from './prompt.js';
import { toolsToCommands, decodeToolArguments, fitToolBudget, toolCatalogForPrompt } from './tool-schema.js';
import { MuseTurn } from './turn.js';

const FALLBACK_MODEL = Object.freeze({ id: 'auto/auto', provider: 'auto', model: 'auto', display_name: 'Auto', context_window_tokens: 350000 });

function modelName(displayName, model) {
  return `${displayName} · ${model.display_name || model.id}`;
}

export function createMuseAdapter(config, { resolveAttachments, debug = (...args) => { if (process.env.MUSE_CONNECT_DEBUG === '1') console.error('[dsh-muse-connect]', ...args); } } = {}) {
  const turns = new Map();
  const reading = new Map();
  async function resolveModel(provider, model) {
    let info = null;
    try { info = (await readCatalog(config)).models.find(m => m.id === model) || null; } catch (error) { debug('catalog_unavailable', String(error?.message || error).slice(0, 120)); }
    if (!info && model !== 'muse' && model !== 'auto') info = FALLBACK_MODEL.id === model ? FALLBACK_MODEL : { id: model, display_name: model, context_window_tokens: 350000 };
    if (!info) info = FALLBACK_MODEL;
    return {
      provider, id: model || info.id, name: modelName(config.displayName, info),
      inputModalities: resolveAttachments ? ['text', 'image'] : ['text'], context: { contextWindow: Number(info.context_window_tokens) || 350000 }, defaultMaxTokens: 32768,
    };
  }

  async function* streamAux(opts) {
    const prompt = buildMusePrompt(opts, { nodeId: config.nodeId, nodeDisplayName: config.nodeDisplayName, toolCatalog: '', maxHistoryChars: config.maxHistoryChars, maxSystemChars: config.maxSystemChars, maxToolResultChars: config.maxToolResultChars });
    const turn = new MuseTurn(config, { prompt, node: null, debug });
    turn.start();
    let idx = 0;
    while (true) {
      const ev = await turn.next(opts.signal);
      if (ev.type === 'error' || ev.type === '__closed') {
        if (!turn.finished) throw turn.error || new Error('Muse auxiliary request ended without a response');
      }
      if (ev.type === 'done' || ev.type === '__closed') {
        if (turn.status && turn.status !== 'completed') throw turn.error || new Error(`Muse auxiliary turn ended with ${turn.status}`);
        const text = turn.finalText;
        if (!text) throw turn.error || new Error('Muse returned no text');
        yield { type: 'block-start', index: idx, blockType: 'text' };
        yield { type: 'text-delta', index: idx, text };
        yield { type: 'block-end', index: idx, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      // Auxiliary requests never expose device tools.
      if (ev.type === 'invoke') { try { await turn.postResult(ev, false, 'Tool use is disabled for this auxiliary request.'); } catch {} }
    }
  }

  async function* stream(opts) {
    opts?.signal?.throwIfAborted();
    if (opts?.purpose) { yield* streamAux(opts); return; }
    const key = opts?.sessionId || opts?.session?.id || 'default';
    let state = turns.get(key);
    const messages = Array.isArray(opts?.messages) ? opts.messages : [];
    const hasPendingResult = state && messages.some(m => m?.role === 'tool' && state.turn.pending.has(m.toolCallId));
    if (reading.has(key) || (state && !hasPendingResult)) {
      if (!reading.has(key) && state && !hasPendingResult && (state.turn.closed || state.turn.finished || state.turn.error)) {
        turns.delete(key);
        state = undefined;
      } else {
        throw new Error('同一会话已有请求正在执行');
      }
    }
    const latest = messages.findLast(m => userRequest(m) || m?.role === 'assistant' || m?.role === 'tool');
    const content = !state && latest?.role === 'user' && latest.content;
    const blocks = Array.isArray(content) ? content.filter(b => b?.type === 'image') : [];
    let images = [];
    if (blocks.length) {
      const pending = new AbortController();
      reading.set(key, pending);
      try {
        const signal = opts.signal ? AbortSignal.any([opts.signal, pending.signal]) : pending.signal;
        images = await readImages(blocks, resolveAttachments?.(), signal);
        signal.throwIfAborted();
      } finally { reading.delete(key); }
    }
    const makeState = (input, recoveryNote = '') => {
      const tools = Array.isArray(input?.tools) ? input.tools : [];
      const timed = tools.filter(t => t && t.name && Number.isFinite(Number(t.timeoutMs))).map(t => `${t.name}=${Number(t.timeoutMs)}`);
      if (timed.length) debug('tool_budgets', { configured: config.toolTimeoutMs, tools: timed.join(',') });
      const { commands, entries } = toolsToCommands(tools, { timeoutMs: config.toolTimeoutMs });
      const hasTools = Object.keys(commands).length > 0;
      // Keep concurrent devices distinguishable even in selectors showing only
      // display names. Never route to an older node with the same base name.
      const suffix = randomBytes(6).toString('hex');
      const nodeId = config.nodeId + '-' + suffix;
      const nodeDisplayName = (config.nodeDisplayName || 'DSH Muse Connect') + ' ' + suffix;
      const planId = hasTools && config.toolTransport === 'structured' ? randomUUID() : null;
      const plan = planId ? planInstructions(planId, tools) : '';
      let prompt = buildMusePrompt(input, { nodeId, nodeDisplayName, plan, toolCatalog: hasTools && !plan ? toolCatalogForPrompt(tools) : '', maxHistoryChars: config.maxHistoryChars, maxSystemChars: config.maxSystemChars, maxToolResultChars: config.maxToolResultChars });
      if (recoveryNote) prompt += `\n\n--- Recovery note ---\n${recoveryNote}`;
      const node = hasTools && !plan ? { node_id: nodeId, display_name: nodeDisplayName, platform: 'windows', commands_v2: commands } : null;
      const requested = input?.model && input.model !== 'muse' && input.model !== 'auto' ? input.model : null;
      return { turn: new MuseTurn(config, { prompt, images, node, model: requested, debug }), entries, planId, recoveries: 0 };
    };
    if (!state) {
      state = makeState(opts);
      turns.set(key, state);
      state.turn.start();
    }
    const forget = () => { if (turns.get(key) === state) turns.delete(key); };
    state.turn.bindSignal(opts?.signal, forget);

    // Deliver DSH tool results to the pending Muse device invocations.
    for (const msg of messages) {
      if (msg?.role !== 'tool' || !state.turn.pending.has(msg.toolCallId)) continue;
      const invocation = state.turn.pending.get(msg.toolCallId);
      const text = textOf(msg.content);
      try { await state.turn.postResult(invocation, !msg.isError, text); }
      catch (error) {
        forget();
        await state.turn.cancel();
        throw state.turn.error || error;
      }
    }

    // Text block indices are local to a DSH step. The Muse stream spans steps.
    let idx = 0, text = '', handedOff = false;
    function* append(delta) {
      if (!delta) return;
      if (!text) yield { type: 'block-start', index: idx, blockType: 'text' };
      opts.signal?.throwIfAborted();
      text += delta;
      yield { type: 'text-delta', index: idx, text: delta };
    }
    function* closeText() {
      if (text) yield { type: 'block-end', index: idx++, block: { type: 'text', text } };
    }
    try {
      while (true) {
        const ev = await state.turn.next(opts?.signal);
        if (ev.type === 'text') {
          if (!state.planId) yield* append(ev.delta);
          continue;
        }
        if (ev.type === 'invoke') {
          if (state.planId) throw new Error('Unexpected device call in structured mode');
          let call;
          try { call = decodeToolArguments(ev.command, ev.params, state.entries); }
          catch (error) {
            // Invalid or unknown device command: report the failure back to Muse, never execute it.
            try { await state.turn.postResult(ev, false, error.message); }
            catch (delivery) { forget(); await state.turn.cancel(); throw state.turn.error || delivery; }
            continue;
          }
          call = fitToolBudget(ev.command, call, state.entries, ev.timeoutMs);
          yield* closeText();
          opts.signal?.throwIfAborted();
          debug('tool_call', { id: ev.requestId, name: call.name });
          yield { type: 'block-start', index: idx, blockType: 'tool-call' };
          yield { type: 'tool-call-delta', index: idx, id: ev.requestId, name: call.name, argumentsDelta: call.arguments };
          yield { type: 'block-end', index: idx, block: { type: 'tool-call', id: ev.requestId, name: call.name, arguments: call.arguments } };
          handedOff = true;
          yield { type: 'finish', reason: { kind: 'tool-calls' } };
          return;
        }
        if (ev.type === 'error') {
          const info = await state.turn.failureInfo();
          opts.signal?.throwIfAborted();
          // Text already yielded to DSH cannot be retracted when starting from scratch.
          const canRecover = !state.planId && !state.turn.streamText && turns.get(key) === state && info.code === 'MUSE_IDLE_TIMEOUT' && info.phase === 'idle'
            && info.nodeWarnings > 0 && info.confirmed
            && info.pending === 0 && info.receipts === 0 && info.toolCalls === 0
            && !state.turn.hasImages && state.recoveries < 1;
          if (canRecover) {
            debug('idle_recovery_start', { nodeWarnings: info.nodeWarnings, recovery: state.recoveries + 1 });
            const next = makeState(opts, 'The previous Muse attempt was cancelled after an idle timeout following a transient device-node warning. No tool call was accepted. Continue the current user request from scratch.');
            next.recoveries = state.recoveries + 1;
            state = next;
            turns.set(key, state);
            state.turn.bindSignal(opts.signal, forget);
            opts.signal?.throwIfAborted();
            state.turn.start();
            debug('idle_recovery_ready', { recovery: state.recoveries });
            continue;
          }
          debug('idle_recovery_skip', { code: info.code, phase: info.phase, confirmed: info.confirmed, nodeWarnings: info.nodeWarnings, pending: info.pending, receipts: info.receipts, toolCalls: info.toolCalls, recoveries: state.recoveries });
          forget();
          throw state.turn.error || new Error('Muse upstream error');
        }
        if (ev.type === 'done' || ev.type === '__closed') {
          if (!state.turn.finished) {
            forget();
            throw state.turn.error || new Error('Muse bridge closed before the turn completed');
          }
          if (state.turn.status !== 'completed') throw state.turn.error || new Error(`Muse turn ended with ${state.turn.status || 'unknown'}`);
          if (state.planId) {
            opts.signal?.throwIfAborted();
            if (state.turn.historyFrames !== 1) throw new Error('Muse 工具计划缺少唯一的最终回执，已停止。');
            const plan = parsePlan(state.turn.historyText, state.planId, state.entries);
            if (plan.text) {
              yield* append(plan.text);
              yield* closeText();
              opts.signal?.throwIfAborted();
              debug('structured_answer', { chars: plan.text.length });
              forget();
              yield { type: 'finish', reason: { kind: 'stop' } };
              return;
            }
            preventReplay(plan, messages);
            const id = 'dsh-' + randomUUID();
            debug('structured_call', { id, name: plan.name });
            yield { type: 'block-start', index: idx, blockType: 'tool-call' };
            opts.signal?.throwIfAborted();
            yield { type: 'tool-call-delta', index: idx, id, name: plan.name, argumentsDelta: plan.arguments };
            opts.signal?.throwIfAborted();
            yield { type: 'block-end', index: idx, block: { type: 'tool-call', id, ...plan } };
            forget();
            yield { type: 'finish', reason: { kind: 'tool-calls' } };
            return;
          }
          forget();
          const full = state.turn.finalText;
          if (state.turn.node && /^node_invoke_timeout:\s*Invoke timed out after \d+ms\s*$/mi.test(`${state.turn.historyText || ''}\n${state.turn.streamText || ''}`)) {
            if (state.turn.seenCalls.size) throw new Error('Muse 后续设备调用超时。此前的工具可能已经执行，请核对 DSH 工具记录和实际结果，避免重复操作。');
            throw new Error('Muse 设备调用超时，本轮未收到 DSH 工具请求。请检查现有结果，确认后再重试。');
          }
          if (!full) throw new Error('Muse returned no final text');
          yield* append(full.slice(state.turn.streamText.length));
          yield* closeText();
          opts.signal?.throwIfAborted();
          debug('final_text', { chars: full.length });
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
      }
    } finally {
      // Early iterator.return() must release the turn even without an AbortSignal.
      if (!handedOff) {
        forget();
        if (!state.turn.finished && !state.turn.closed) void state.turn.cancel();
      }
    }
  }

  return {
    providerInfo(provider) { return { id: provider, name: config.displayName }; },
    providerRetryPolicy() { return Object.freeze({ mode: 'normal', maxRetries: 0, retryableCodes: Object.freeze([]), initialDelayMs: 700, maxDelayMs: 8000, jitterRatio: 0.2 }); },
    // Mirror LlmAdapter defaults. DSH queries pricing during text-only model switches.
    imageRequestPricing() { return undefined; },
    imageRequestTarget(_provider, _model, image) {
      return imageTarget(image);
    },
    async listModels(provider) {
      let catalog;
      try { catalog = await readCatalog(config); } catch { catalog = { models: [FALLBACK_MODEL] }; }
      return catalog.models.map(m => ({ provider, id: m.id, name: modelName(config.displayName, m), description: `个人版 Muse 账号模型（网关标识 ${m.id}）`, inputModalities: resolveAttachments ? ['text', 'image'] : ['text'] }));
    },
    resolveModel,
    async prepareCall(provider, model) {
      const resolved = await resolveModel(provider, model);
      return { model: resolved, stream: options => stream({ ...options, model: options?.model ?? resolved.id }) };
    },
    stream,
    async close() {
      for (const pending of reading.values()) pending.abort();
      const active = [...turns.values()];
      turns.clear();
      await Promise.all(active.map(state => state.turn.cancel()));
    },
  };
}
