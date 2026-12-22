import { invalidateCatalog, readCatalog } from './src/catalog.js';
// Local settings-card backend: read-only status plus explicit bridge start/stop and
// isolated Chrome login. Only the authenticated local DSH Web session may call it.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tailFile, bridgeHealth, startBridge, stopBridge, bridgeStatus } from './src/bridge.js';

export const SETUP_PATH = '/plugins/dsh-muse-connect/setup';
const loopback = value => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(value);

function local(req) {
  const { host, origin } = req.headers;
  if (!loopback(req.socket.localAddress) || !loopback(req.socket.remoteAddress)) return false;
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host || '')) return false;
  return !origin || origin === 'http://' + host || origin === 'https://' + host;
}

function defaultLogin(config, onExit) {
  const script = fileURLToPath(new URL('./scripts/login.mjs', import.meta.url));
  const child = spawn(process.execPath, [script, '--timeout', '300', '--label', 'dsh-settings'], {
    env: { ...process.env, MUSE_CONNECT_HOME: config.home }, stdio: 'ignore', windowsHide: true,
  });
  let settled = false;
  const finish = (code, signal) => { if (settled) return; settled = true; onExit(code, signal); };
  child.once('exit', (code, signal) => finish(code, signal));
  child.once('error', error => finish(-1, String(error?.message || error)));
  return child;
}

async function defaultRemoveAccount(config, id) {
  const res = await fetch(`${config.baseUrl}/admin/accounts/${encodeURIComponent(id)}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${config.apiKey}` }, signal: AbortSignal.timeout(30000),
  });
  if (res.status === 409) throw new Error('busy_account');
  if (res.status === 404) throw new Error('not_found');
  if (!res.ok) throw new Error('action');
}

async function defaultSetEnabled(config, id, enabled) {
  const res = await fetch(`${config.baseUrl}/admin/accounts/${encodeURIComponent(id)}`, {
    method: 'PATCH', headers: { authorization: `Bearer ${config.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ enabled }), signal: AbortSignal.timeout(30000),
  });
  if (res.status === 404) throw new Error('not_found');
  if (!res.ok) throw new Error('action');
}

async function defaultTestAccount(config, id) {
  const deadline = Date.now() + 30000;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(config.baseUrl + '/admin/accounts/' + encodeURIComponent(id) + '/test', {
      method: 'POST', headers: { authorization: 'Bearer ' + config.apiKey }, signal: AbortSignal.timeout(180000),
    });
    if (res.status === 404) throw new Error('not_found');
    const data = await res.json().catch(() => ({}));
    // New bridges have already waited. Retry only immediate conflicts from older bridges.
    if (res.status === 409) {
      if (res.headers.get('x-muse-waited') === '1' || attempt >= 14 || Date.now() + 2000 > deadline) {
        throw new Error('busy_account');
      }
      await new Promise(resolve => setTimeout(resolve, 2000));
      continue;
    }
    if (!res.ok) throw new Error('action');
    const ok = data.ok === true;
    const updated = ok && !data.quota_error && data.quota?.found === true && Number(data.quota?.checked_at) > 0;
    return { ok, message: ok ? '会话有效' : '检测未通过', quotaUpdated: updated };
  }
}

function summarizeQuota(quota) {
  if (!quota || typeof quota !== 'object' || quota.found === false) return null;
  const raw = typeof quota.raw === 'string' ? quota.raw : '';
  const lines = raw.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const out = { plan: null, weeklyUsedPct: null, weeklyReset: null, extraUsedPct: null, extraLeft: null, extraExpires: null, checkedAt: quota.checked_at != null && Number.isFinite(Number(quota.checked_at)) ? Number(quota.checked_at) : null };
  const usageAt = lines.findIndex(l => /^(使用情况|用量|使用量|Usage)$/i.test(l));
  if (usageAt >= 0) { const next = lines[usageAt + 1]; if (next && next.length <= 40 && !/%/.test(next) && !/重置|额度/.test(next)) out.plan = next; }
  if (out.plan === null) out.plan = lines.find(l => l.length <= 40 && /免费版|Free plan|付费|Plus|Pro|Premium/i.test(l)) || null;
  for (const line of lines) { const m = line.match(/(?:周限额重置时间|Weekly limit resets? on)[:：]?\s*(.+)$/i); if (m) { out.weeklyReset = m[1].trim(); break; } }
  if (quota.weekly_used_pct != null && Number.isFinite(Number(quota.weekly_used_pct))) out.weeklyUsedPct = Number(quota.weekly_used_pct);
  const extraAt = lines.findIndex(l => /额外的使用额度|额外.*额度|Additional|Extra tokens/i.test(l));
  if (out.weeklyUsedPct === null) {
    for (const line of (extraAt >= 0 ? lines.slice(0, extraAt) : lines)) { const m = line.match(/已使用\s*(\d+(?:\.\d+)?)\s*%/); if (m) { out.weeklyUsedPct = Number(m[1]); break; } }
  }
  if (extraAt >= 0) {
    for (const line of lines.slice(extraAt + 1)) {
      if (out.extraExpires === null && /从不过期|永不过期|Never expires/i.test(line)) out.extraExpires = 'never';
      const m = line.match(/已使用\s*(\d+(?:\.\d+)?)\s*%\s*(?:\(([^)]+)\))?/);
      if (m) { out.extraUsedPct = Number(m[1]); if (m[2]) out.extraLeft = m[2].trim().replace(/^(?:剩余|剩餘|剩余量)\s*/, '').slice(0, 80); break; }
    }
  }
  if (Number.isFinite(quota.weekly_delta) && quota.weekly_delta >= 0 && quota.weekly_delta <= 100) out.weeklyDelta = quota.weekly_delta;
  if (out.extraUsedPct === null && quota.extra_used_pct != null && Number.isFinite(Number(quota.extra_used_pct))) out.extraUsedPct = Number(quota.extra_used_pct);
  if (!out.extraLeft && typeof quota.extra_left === 'string') out.extraLeft = quota.extra_left.slice(0, 80);
  if (out.extraExpires === null && quota.extra_expires === 'never') out.extraExpires = 'never';
  if (out.plan === null && out.weeklyUsedPct === null && out.extraUsedPct === null) return null;
  return out;
}

export function safeAccount(account) {
  const recent = Array.isArray(account?.recent_turns) ? account.recent_turns.slice(-20).filter(r => Number.isSafeInteger(r?.at)).map(r => {
    const safe = { status: ['completed', 'interrupted', 'cancelled', 'failed'].includes(r.status) ? r.status : 'unknown' };
    for (const key of ['tool_requests', 'tool_acks', 'tool_errors']) {
      if (Number.isSafeInteger(r[key]) && r[key] >= 0) safe[key] = r[key];
    }
    for (const key of ['at', 'duration_ms', 'input_chars', 'output_bytes', 'images', 'input_tokens', 'output_tokens', 'total_tokens', 'credits_used']) {
      if (Number.isFinite(r[key]) && r[key] >= 0 && r[key] <= 1e12) safe[key] = r[key];
    }
    return safe;
  }).reverse() : [];
  return {
    id: String(account?.id || ''), label: String(account?.label || 'Muse').slice(0, 80),
    enabled: account?.enabled !== false, ok: account?.ok === true ? true : account?.ok === false ? false : null,
    useCount: Math.max(0, Number(account?.use_count) || 0), lastUsed: account?.last_used == null || !Number.isFinite(Number(account.last_used)) ? null : Number(account.last_used),
    quota: summarizeQuota(account?.quota),
    ...(recent.length ? { recentTurns: recent } : {}),
  };
}

export class SetupService {
  constructor(config, { health = bridgeHealth, start = startBridge, stop = stopBridge, status = bridgeStatus, spawnLogin = defaultLogin, removeAccount = defaultRemoveAccount, setEnabled = defaultSetEnabled, testAccount = defaultTestAccount } = {}) {
    this.config = config; this.health = health; this.start = start; this.stop = stop; this.status = status; this.spawnLogin = spawnLogin; this.removeAccount = removeAccount; this.setEnabled = setEnabled; this.testAccount = testAccount;
    this.login = null; this.lastLogin = null; this.lastTest = null; this.checks = new Set(); this.version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  }

  async inspect({ cachedOnly = false } = {}) {
    const cfg = this.config;
    const bridge = await this.status(cfg);
    if (!bridge.healthy) this.lastTest = null;
    let models = [], selectedModel = null, catalogError = null, accounts = [];
    if (bridge.healthy && bridge.accounts > 0) {
      try {
        const res = await fetch(`${cfg.baseUrl}/admin/accounts`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(15000) });
        if (res.ok) { const data = await res.json(); accounts = (Array.isArray(data.accounts) ? data.accounts : []).map(safeAccount).filter(a => a.id); }
      } catch {}
      const scope = accounts.filter(a => a.enabled).map(a => a.id).sort().join(',');
      if (scope) {
        try {
          const catalog = await readCatalog(cfg, { scope, maxAge: 30000, cachedOnly: cachedOnly || this.checks.size > 0 });
          if (catalog) { models = catalog.models.map(m => m.id); selectedModel = catalog.selected; }
        } catch (error) { catalogError = String(error?.message || error).slice(0, 120); }
      } else if (accounts.length) invalidateCatalog(cfg);
    } else invalidateCatalog(cfg);
    return {
      version: this.version,
      toolTransport: cfg.toolTransport === 'structured' ? 'structured' : 'native',
      bridge: { url: cfg.baseUrl, running: bridge.running, healthy: bridge.healthy, httpStatus: bridge.httpStatus, accounts: bridge.accounts },
      versions: {
        plugin: this.version, installed: bridge.installedVersion || null, bridge: bridge.bridgeVersion || null,
        match: bridge.installedVersion ? bridge.installedVersion === this.version : null,
      },
      models, selectedModel, catalogError, accounts, accountsEnabled: accounts.length ? accounts.filter(a => a.enabled).length : bridge.accounts, logs: { tail: tailFile(join(cfg.home, 'bridge.log'), 12000), file: join(cfg.home, 'bridge.log') },
      keyProtected: cfg.protected, backendDir: cfg.backendDir || null, loginSupported: Boolean(cfg.backendDir), lastTest: this.lastTest,
      login: this.login ? { running: true, startedAt: this.login.startedAt } : { running: false, last: this.lastLogin },
    };
  }

  async change(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
    const keys = Object.keys(body);
    if (typeof body.action !== 'string') throw new Error('invalid');
    const action = body.action;
    if (action === 'remove-account') {
      if (keys.sort().join(',') !== 'action,id' || typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(body.id)) throw new Error('invalid');
      const current = await this.status(this.config);
      if (!current.healthy) throw new Error('bridge_offline');
      try {
        await this.removeAccount(this.config, body.id);
        invalidateCatalog(this.config);
        if (this.lastTest?.id === body.id) this.lastTest = null;
      }
      catch (error) { const code = String(error?.message || error); throw new Error(['not_found', 'busy_account'].includes(code) ? code : 'action'); }
      return;
    }
    if (action === 'set-account-enabled') {
      if (keys.sort().join(',') !== 'action,enabled,id' || typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(body.id) || typeof body.enabled !== 'boolean') throw new Error('invalid');
      const current = await this.status(this.config);
      if (!current.healthy) throw new Error('bridge_offline');
      try { await this.setEnabled(this.config, body.id, body.enabled); invalidateCatalog(this.config); }
      catch (error) { const code = String(error?.message || error); throw new Error(code === 'not_found' ? 'not_found' : 'action'); }
      return;
    }
    if (action === 'test-account') {
      if (keys.sort().join(',') !== 'action,id' || typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{4,80}$/.test(body.id)) throw new Error('invalid');
      const current = await this.status(this.config);
      if (!current.healthy) throw new Error('bridge_offline');
      if (this.checks.has(body.id)) throw new Error('busy_account');
      this.checks.add(body.id);
      this.lastTest = null;
      try {
        const result = await this.testAccount(this.config, body.id);
        this.lastTest = { id: body.id, at: new Date().toISOString(), ok: Boolean(result?.ok), message: String(result?.message || '').slice(0, 240) };
        if (typeof result?.quotaUpdated === 'boolean') this.lastTest.quotaUpdated = result.quotaUpdated;
      } catch (error) { const code = String(error?.message || error); throw new Error(['not_found', 'busy_account'].includes(code) ? code : 'action'); }
      finally { this.checks.delete(body.id); }
      return;
    }
    if (keys.length !== 1 || keys[0] !== 'action') throw new Error('invalid');
    if (action === 'refresh') return;
    if (action === 'start') { await this.start(this.config); invalidateCatalog(this.config); this.lastTest = null; return; }
    if (action === 'stop') { await this.stop(this.config); invalidateCatalog(this.config); this.lastTest = null; return; }
    if (action === 'login') {
      if (this.login) throw new Error('busy');
      if (!this.config.backendDir) throw new Error('unavailable');
      const current = await this.status(this.config);
      if (!current.healthy) throw new Error('bridge_offline');
      this.login = { startedAt: new Date().toISOString() };
      try {
        this.spawnLogin(this.config, (code, signal) => {
          this.login = null;
          invalidateCatalog(this.config);
          this.lastLogin = { finishedAt: new Date().toISOString(), ok: code === 0, code: Number.isInteger(code) ? code : -1, signal: signal || null };
        });
      } catch (error) { this.login = null; throw new Error('unavailable'); }
      return;
    }
    throw new Error('invalid');
  }
}

export function setupRoute(service) {
  return { kind: 'exact', path: SETUP_PATH, auth: 'required', async handler(req, res, peer) {
    const reply = (status, data) => { res.statusCode = status; res.setHeader('content-type', 'application/json; charset=utf-8'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(data)); };
    if (peer?.signal?.aborted !== false) return reply(401, { error: 'auth' });
    if (!local(req)) return reply(403, { error: 'local' });
    if (req.method !== 'GET' && req.method !== 'POST') return reply(405, { error: 'invalid' });
    let body;
    if (req.method === 'POST') {
      if (req.headers['x-muse-setup'] !== '1' || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) return reply(415, { error: 'invalid' });
      try {
        const chunks = []; let size = 0;
        for await (const chunk of req) { if ((size += chunk.length) > 1024) return reply(413, { error: 'invalid' }); chunks.push(chunk); }
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch { return reply(400, { error: 'invalid' }); }
      try { await service.change(body); }
      catch (error) {
        const code = String(error?.message || error);
        if (code === 'invalid') return reply(400, { error: code });
        if (['busy', 'unavailable', 'bridge_offline', 'not_found', 'busy_account'].includes(code)) return reply(409, { error: code });
        return reply(500, { error: 'action' });
      }
    }
    try { return reply(200, await service.inspect({ cachedOnly: req.method === 'POST' && ['start', 'test-account', 'set-account-enabled', 'remove-account'].includes(body?.action) })); }
    catch { return reply(500, { error: 'status' }); }
  } };
}

export function registerSetup(ctx, config) {
  const service = new SetupService(config);
  ctx.inject(['webServer', 'connection'], web => {
    const server = web.get('webServer');
    web.effect(() => server.register(setupRoute(service)));
  });
  return service;
}
