import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SetupService, setupRoute, SETUP_PATH } from '../setup.js';

const cfg = { home: 'C:\\muse-home', baseUrl: 'http://127.0.0.1:18620', apiKey: 'test-key', protected: true, backendDir: 'C:\\muse-home\\bridge\\muse2api' };

test('settings status exposes only safe bridge, account count, model and login state', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/admin/accounts' && req.headers.authorization === 'Bearer test-key') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ accounts: [{ id: 'acc-1234', label: 'Personal', enabled: true, ok: true, use_count: 3, last_used: 1234.5, cookies: { hatch_sess: 'SECRET-COOKIE' }, cookies_exp: { hatch_sess: 999 }, quota: { raw: '通用\nMeta 账户\n使用情况\n免费版\n周限额重置时间:12月26日\n已使用 1%\n额外的使用额度\n从不过期\n已使用 0%(剩余 19 亿个词元)\n升级', weekly_used_pct: 1, found: true, checked_at: 1797684438 } }, { id: 'acc-5678', label: 'Fresh', enabled: true, ok: null, use_count: 0, last_used: null }], stats: {} })); return; }
    if (req.url === '/pi/v1/models' && req.headers.authorization === 'Bearer test-key') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ selected_model: 'auto/auto', available_models: [{ id: 'auto/auto' }] })); return; }
    res.writeHead(401); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const config = { ...cfg, baseUrl: `http://127.0.0.1:${server.address().port}` };
    const service = new SetupService(config, { status: async () => ({ running: true, healthy: true, httpStatus: 200, accounts: 1 }) });
    const view = await service.inspect();
    assert.equal(view.versions.match, null);
    assert.deepEqual(view.bridge, { url: config.baseUrl, running: true, healthy: true, httpStatus: 200, accounts: 1 });
    assert.deepEqual(view.models, ['auto/auto']); assert.equal(view.selectedModel, 'auto/auto');
    assert.equal(view.keyProtected, true); assert.equal(view.login.running, false);
    assert.deepEqual(view.accounts, [{ id: 'acc-1234', label: 'Personal', enabled: true, ok: true, useCount: 3, lastUsed: 1234.5, quota: { plan: '免费版', weeklyUsedPct: 1, weeklyReset: '12月26日', extraUsedPct: 0, extraLeft: '19 亿个词元', extraExpires: 'never', checkedAt: 1797684438 } }, { id: 'acc-5678', label: 'Fresh', enabled: true, ok: null, useCount: 0, lastUsed: null, quota: null }]);
    const text = JSON.stringify(view);
    assert.equal(text.includes('test-key'), false); assert.equal(text.includes('hatch_sess'), false); assert.equal(text.includes('cookies'), false); assert.equal(text.includes('SECRET-COOKIE'), false); assert.equal(text.includes('Meta 账户'), false); assert.equal(text.includes('升级'), false);
  } finally { server.close(); await once(server, 'close'); }
});

test('settings actions start, stop and manage one isolated login child', async () => {
  const calls = [];
  let status = { running: false, healthy: false, httpStatus: 0, accounts: 0 };
  let loginExit = null;
  const removed = [];
  const service = new SetupService(cfg, {
    status: async () => status,
    start: async c => { calls.push(['start', c === cfg]); status = { running: true, healthy: true, httpStatus: 200, accounts: 0 }; },
    stop: async c => { calls.push(['stop', c === cfg]); status = { running: false, healthy: false, httpStatus: 0, accounts: null }; },
    spawnLogin: (c, onExit) => { calls.push(['login', c === cfg]); loginExit = onExit; return {}; },
    removeAccount: async (c, id) => { calls.push(['remove', c === cfg, id]); },
    setEnabled: async (c, id, enabled) => { calls.push(['enabled', c === cfg, id, enabled]); },
    testAccount: async (c, id) => { calls.push(['test', c === cfg, id]); return { ok: true, message: '会话有效' }; },
  });
  await assert.rejects(service.change({ action: 'login' }), /bridge_offline/);
  await service.change({ action: 'refresh' });
  await service.change({ action: 'start' });
  await service.change({ action: 'login' });
  let view = await service.inspect();
  assert.equal(view.login.running, true);
  await assert.rejects(service.change({ action: 'login' }), /busy/);
  loginExit(0, null);
  view = await service.inspect();
  assert.equal(view.login.running, false); assert.equal(view.login.last.ok, true);
  await service.change({ action: 'remove-account', id: 'acc-1234' });
  await assert.rejects(service.change({ action: 'remove-account', id: 'bad id!' }), /invalid/);
  await assert.rejects(service.change({ action: 'remove-account', id: 'acc-1234', extra: 1 }), /invalid/);
  await service.change({ action: 'stop' });
  await service.change({ action: 'start' });
  await service.change({ action: 'set-account-enabled', id: 'acc-1234', enabled: false });
  await service.change({ action: 'test-account', id: 'acc-1234' });
  view = await service.inspect();
  assert.deepEqual(view.lastTest, { id: 'acc-1234', at: view.lastTest.at, ok: true, message: '会话有效' });
  await assert.rejects(service.change({ action: 'set-account-enabled', id: 'acc-1234', enabled: 'yes' }), /invalid/);
  await assert.rejects(service.change({ action: 'set-account-enabled', id: 'acc-1234', enabled: false, extra: 1 }), /invalid/);
  await service.change({ action: 'stop' });
  for (const bad of [null, [], {}, { action: 'start', extra: 1 }, { action: 'shell' }, { action: 1 }]) await assert.rejects(service.change(bad), /invalid/);
  assert.deepEqual(calls, [['start', true], ['login', true], ['remove', true, 'acc-1234'], ['stop', true], ['start', true], ['enabled', true, 'acc-1234', false], ['test', true, 'acc-1234'], ['stop', true]]);
});

test('settings logs are bounded to recent lines and redact keys, cookies and bearer tokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-setup-log-'));
  try {
    writeFileSync(join(home, 'bridge.log'), ['INFO old', 'INFO GET /pi/v1/models', 'm2a_abcdef0123456789abcdef0123456789', 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz', 'hatch_sess=secret-cookie-value', 'INFO newest'].join('\n'));
    const service = new SetupService({ ...cfg, home }, { status: async () => ({ running: false, healthy: false, httpStatus: 0, accounts: 0 }) });
    const view = await service.inspect();
    assert.match(view.logs.tail, /m2a_<redacted>/); assert.match(view.logs.tail, /Authorization: <redacted>/); assert.match(view.logs.tail, /hatch_sess=<redacted>/);
    assert.equal(view.logs.tail.includes('abcdef0123456789'), false); assert.equal(view.logs.tail.includes('secret-cookie-value'), false); assert.match(view.logs.tail, /INFO newest/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('settings route requires local authenticated explicit JSON POST and rejects unknown input', async () => {
  const actions = [];
  const service = new SetupService(cfg, {
    status: async () => ({ running: true, healthy: true, httpStatus: 200, accounts: 0 }),
    start: async () => { actions.push('start'); }, stop: async () => { actions.push('stop'); }, spawnLogin: () => { actions.push('login'); return {}; }, removeAccount: async (c, id) => { actions.push('remove:' + id); }, setEnabled: async (c, id, enabled) => { actions.push('enabled:' + id + ':' + enabled); }, testAccount: async (c, id) => { actions.push('test:' + id); return { ok: false, message: '会话失效' }; },
  });
  const route = setupRoute(service);
  assert.equal(route.path, SETUP_PATH); assert.equal(route.auth, 'required');
  async function request(body, { peer = true, remoteAddress = '127.0.0.1', headers = {}, method = 'POST' } = {}) {
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, { method, socket: { localAddress: '127.0.0.1', remoteAddress }, headers: { host: '127.0.0.1:3100', origin: 'http://127.0.0.1:3100', 'content-type': 'application/json', 'x-muse-setup': '1', ...headers } });
    const res = { setHeader() {}, end(data) { this.data = JSON.parse(data); } };
    await route.handler(req, res, peer ? { signal: new AbortController().signal } : null); return res;
  }
  assert.equal((await request(null, { peer: false })).statusCode, 401);
  assert.equal((await request(null, { remoteAddress: '192.0.2.1' })).statusCode, 403);
  assert.equal((await request(null, { headers: { origin: 'http://localhost:3101' } })).statusCode, 403);
  assert.equal((await request(null, { headers: { 'x-muse-setup': '' } })).statusCode, 415);
  assert.equal((await request({ action: 'x'.repeat(1024) })).statusCode, 413);
  assert.equal((await request({ action: 'start', url: 'https://remote' })).statusCode, 400);
  assert.equal((await request({ action: 'shell' })).statusCode, 400);
  assert.equal((await request({ action: 'remove-account', id: 'bad id!' })).statusCode, 400);
  assert.deepEqual(actions, []);
  assert.equal((await request(null, { method: 'GET' })).statusCode, 200);
  const started = await request({ action: 'start' });
  assert.equal(started.statusCode, 200); assert.equal(started.data.bridge.running, true);
  assert.equal((await request({ action: 'stop' })).statusCode, 200);
  assert.equal((await request({ action: 'remove-account', id: 'acc-1234' })).statusCode, 200);
  assert.equal((await request({ action: 'set-account-enabled', id: 'acc-1234', enabled: false })).statusCode, 200);
  assert.equal((await request({ action: 'set-account-enabled', id: 'acc-1234', enabled: 'no' })).statusCode, 400);
  const tested = await request({ action: 'test-account', id: 'acc-1234' });
  assert.equal(tested.statusCode, 200); assert.equal(tested.data.lastTest.ok, false); assert.equal(tested.data.lastTest.message, '会话失效');
  assert.deepEqual(actions, ['start', 'stop', 'remove:acc-1234', 'enabled:acc-1234:false', 'test:acc-1234']);
});

test('client module registers the Muse settings card and package exposes it to DSH Web', () => {
  const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  assert.match(client, /window\.__ModuleLoader__\.load/); assert.match(client, /'settings\.section'/); assert.match(client, /'plugins\.bundle\.config'/); assert.match(client, /\/plugins\/dsh-muse-connect\/setup/);
  assert.match(client, /x-muse-setup/); assert.match(client, /打开登录窗口/);
  assert.match(client, /remove-account/); assert.match(client, /确认移除/); assert.match(client, /最近桥日志/);
  assert.match(client, /set-account-enabled/); assert.match(client, /test-account/); assert.match(client, /检测中/);
  assert.match(client, /周额度已用/); assert.match(client, /额外额度/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.exports['./client'], './client.js'); assert.equal(pkg.dsh.client.platform, 'web'); assert.ok(pkg.files.includes('client.js')); assert.ok(pkg.files.includes('setup.js'));
});
