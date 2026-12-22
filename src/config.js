import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DPAPI_SCHEMA, unprotectSecret } from './dpapi.js';

const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;

// Old explicit requestTimeoutMs values remain hard safety caps.
export function turnBudgets(values = {}) {
  const ms = (key, fallback) => {
    const n = Number(values[key] ?? fallback);
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new RangeError('Invalid ' + key);
    return n;
  };
  return {
    // pi_host.request_cancel waits up to 45 s for cleanup. Allow time for the HTTP reply.
    cancelTimeoutMs: ms('cancelTimeoutMs', 50000),
    receiptTimeoutMs: ms('receiptTimeoutMs', 45000),
    queueTimeoutMs: ms('queueTimeoutMs', 300000),
    idleTimeoutMs: ms('idleTimeoutMs', 180000),
    requestTimeoutMs: ms('requestTimeoutMs', 1800000),
  };
}

function charLimit(value, fallback) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function dataHome(env = process.env) {
  return env.MUSE_CONNECT_HOME || env.MUSE_DESKTOP_ROOT || join(homedir(), '.dsh-muse-connect');
}

/**
 * Read the Alpha provider configuration. Environment variables override the JSON file.
 * The bridge URL is restricted to loopback so credentials never travel to a remote host.
 */
export function loadConfig(env = process.env) {
  const home = dataHome(env);
  const file = env.MUSE_CONNECT_CONFIG || join(home, 'provider.json');
  let stored = {};
  if (existsSync(file)) {
    try { stored = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error(`dsh-muse-connect: cannot parse ${file}`); }
  }
  const baseUrl = String(env.MUSE_CONNECT_BRIDGE_URL || stored.baseUrl || 'http://127.0.0.1:18620').replace(/\/+$/, '');
  if (!LOOPBACK.test(baseUrl)) throw new Error('dsh-muse-connect: bridge URL must be a loopback HTTP URL');
  const override = String(env.MUSE_CONNECT_BRIDGE_KEY || '').trim();
  let storedKey = override || stored.apiKey || '';
  let keyProtected = false;
  if (!storedKey && stored.apiKeyProtected) {
    try {
      storedKey = unprotectSecret(stored.apiKeyProtected, env);
      keyProtected = stored.apiKeyProtected.schema === DPAPI_SCHEMA && typeof stored.apiKeyProtected.plain !== 'string';
    }
    catch { throw new Error('dsh-muse-connect: cannot unprotect the stored bridge key (DPAPI). Run `dsh-muse-connect init` again.'); }
  }
  const apiKey = String(storedKey || '').trim();
  if (!apiKey) throw new Error('dsh-muse-connect: bridge API key is not configured. Run `dsh-muse-connect init` first.');
  // Structured transport is the reliable default on real Muse web sessions.
  // Native device calls remain available as an explicit compatibility option.
  const toolTransport = env.MUSE_CONNECT_TOOL_TRANSPORT || stored.toolTransport || 'structured';
  if (!['native','structured'].includes(toolTransport)) throw new Error('Invalid toolTransport');
  return Object.freeze({
    home, file, baseUrl, apiKey, toolTransport,
    provider: stored.provider || 'muse',
    displayName: stored.displayName || 'Muse（个人版）',
    nodeId: stored.nodeId || 'dsh-muse-connect',
    nodeDisplayName: stored.nodeDisplayName || 'DSH Muse Connect',
    ...turnBudgets(stored),
    toolTimeoutMs: Number(stored.toolTimeoutMs) || 300000,
    maxHistoryChars: charLimit(stored.maxHistoryChars, 24000),
    maxSystemChars: charLimit(stored.maxSystemChars, 16000),
    maxToolResultChars: charLimit(stored.maxToolResultChars, 64000),
    backendDir: stored.backendDir || '',
    pythonPath: stored.pythonPath || '',
    chromiumPath: stored.chromiumPath || '',
    cdpPort: Number(stored.cdpPort) || 19220,
    protected: keyProtected,
  });
}
