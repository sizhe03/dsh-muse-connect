import test from 'node:test';
import childProcess from 'node:child_process';
import { powershellHosts, systemTool } from '../src/windows.js';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { protectSecret, unprotectSecret, DPAPI_SCHEMA } from '../src/dpapi.js';
import { loadConfig } from '../src/config.js';
import { bridgeUpgradeCheck, defaultChromium, rotateBridgeLog, tailFile, bridgeEnv, upsertEnv, writeBridgeEnv, pidAlive } from '../src/bridge.js';

test('browser discovery covers user installs, custom system roots and explicit overrides', t => {
  const root = mkdtempSync(join(tmpdir(), 'muse-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ProgramFiles: join(root, 'Programs'), 'ProgramFiles(x86)': join(root, 'Programs x86'), LOCALAPPDATA: join(root, 'Local') };
  assert.equal(defaultChromium(env), '');
  const edge = join(env.ProgramFiles, 'Microsoft', 'Edge', 'Application');
  mkdirSync(edge, { recursive: true });
  writeFileSync(join(edge, 'msedge.exe'), '');
  assert.equal(defaultChromium(env), join(edge, 'msedge.exe'));
  const chrome = join(env.LOCALAPPDATA, 'Google', 'Chrome', 'Application');
  mkdirSync(chrome, { recursive: true });
  writeFileSync(join(chrome, 'chrome.exe'), '');
  assert.equal(defaultChromium(env), join(chrome, 'chrome.exe'));
  assert.equal(defaultChromium({ ...env, MUSE_CONNECT_CHROMIUM: join(edge, 'msedge.exe') }), join(edge, 'msedge.exe'));
});

test('upgrade preflight distinguishes an idle stopped bridge from an active turn', async t => {
  const home = mkdtempSync(join(tmpdir(), 'muse-upgrade-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backendDir = join(home, 'backend'); mkdirSync(join(backendDir, 'data'), { recursive: true });
  writeFileSync(join(backendDir, 'version.json'), JSON.stringify({ version: '1.6.17' }));
  writeFileSync(join(backendDir, 'app.py'), '');
  mkdirSync(join(home, 'bridge'), { recursive: true });
  writeFileSync(join(home, 'bridge', 'install.json'), JSON.stringify({ version: '0.2.0-alpha.20' }));
  writeFileSync(join(backendDir, 'data', 'accounts.json'), JSON.stringify({ schema: 'dsh-muse-connect/accounts/dpapi-user/v1', protected: 'opaque' }));
  const cfg = { home, backendDir, baseUrl: 'http://127.0.0.1:1', apiKey: 'test-key' };
  t.mock.method(globalThis, 'fetch', async url => {
    throw new Error('bridge stopped');
  });
  let check = await bridgeUpgradeCheck(cfg, '0.2.0-alpha.21');
  assert.deepEqual(check.reasons, []);
  assert.equal(check.ready, true);
  assert.equal(check.safeToStop, true);
  assert.equal(check.versionMatch, false);
  let hosts = [{ session_id: 's' }];
  let healthy = true;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.endsWith('/admin/accounts')) return healthy ? Response.json({ accounts: [] }) : new Response(null,{status:503});
    if (url.endsWith('/pi/v1/hosts')) return Response.json(hosts);
    if (url.endsWith('/admin/status')) return Response.json({ browser_running: true });
    throw new Error('unknown');
  });
  writeFileSync(join(home, 'bridge.pid'), String(process.pid));
  check = await bridgeUpgradeCheck(cfg, '0.2.0-alpha.21');
  assert.deepEqual(check.reasons, ['active_turns']);
  assert.equal(check.ready, false);
  assert.equal(check.safeToStop, false);
  hosts = {};
  assert.deepEqual((await bridgeUpgradeCheck(cfg)).reasons, ['hosts_unavailable']);
  healthy = false;
  assert.deepEqual((await bridgeUpgradeCheck(cfg)).reasons, ['bridge_unhealthy']);
  rmSync(join(home, 'bridge.pid'));
  healthy = true;
  assert.deepEqual((await bridgeUpgradeCheck(cfg)).reasons, ['unmanaged_listener']);
  writeFileSync(join(backendDir, 'data', 'accounts.json'), '{');
  assert.ok((await bridgeUpgradeCheck(cfg)).reasons.includes('account_file_invalid'));
});

test('DPAPI uses only standard locations and falls back on timeout', {skip: process.platform !== 'win32'}, t => {
  const env = { ...process.env, MUSE_CONNECT_NO_DPAPI: '0', MUSE_CONNECT_POWERSHELL: 'other.exe', PATH: '.' };
  const hosts = powershellHosts();
  assert.ok(hosts.length >= 2);
  assert.equal(hosts.at(-1), systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'));
  const calls = [];
  const stdout = 'DSH_MUSE_DPAPI:YWJj';
  t.mock.method(childProcess, 'spawnSync', (exe, args, options) => {
    calls.push(exe);
    assert.match(exe, /^[a-z]:\\/i);
    assert.doesNotMatch(exe, /other\.exe/i);
    assert.equal(args.includes('test-secret'), false);
    assert.equal(options.input.trim(), Buffer.from('test-secret').toString('base64'));
    if (exe === hosts.at(-1)) return {status: 0, stdout};
    return {error: Object.assign(new Error('timeout'), {code:'ETIMEDOUT'})};
  });
  assert.deepEqual(protectSecret('test-secret', env), {schema:DPAPI_SCHEMA, protected:'YWJj'});
  assert.deepEqual(calls, hosts);
});

test('DPAPI rejects failed helpers and non-canonical output without plaintext fallback', {skip: process.platform !== 'win32'}, t => {
  const env = {...process.env, MUSE_CONNECT_NO_DPAPI:'0'};
  for (const result of [
    {status:1, stdout:'DSH_MUSE_DPAPI:YWJj'},
    {status:0, stdout:'DSH_MUSE_DPAPI:YWJj!'},
    {status:0, stdout:'DSH_MUSE_DPAPI:YWJj\nDSH_MUSE_DPAPI:YWJj'},
    {status:0, stdout:''},
  ]) {
    const mock=t.mock.method(childProcess,'spawnSync',()=>result);
    assert.throws(()=>protectSecret('test-secret',env),/DPAPI returned/);
    assert.equal(mock.mock.callCount(),powershellHosts().length);
    mock.mock.restore();
  }
});

test('DPAPI protects and unprotects the bridge key without storing plaintext', () => {
  if (process.platform !== 'win32') return;
  const secret = 'm2a_dpapi_roundtrip_' + 'x'.repeat(16);
  const record = protectSecret(secret);
  assert.equal(record.schema, DPAPI_SCHEMA);
  assert.equal(record.plain, undefined);
  assert.equal(JSON.stringify(record).includes(secret), false);
  assert.equal(unprotectSecret(record), secret);
  assert.notEqual(protectSecret(secret).protected, record.protected, 'DPAPI should use a fresh salt each time');
});

test('loadConfig reads legacy plaintext, DPAPI records and environment overrides', () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-config-'));
  try {
    const env = { ...process.env, MUSE_CONNECT_HOME: home };
    for (const key of ['MUSE_CONNECT_CONFIG', 'MUSE_CONNECT_BRIDGE_KEY', 'MUSE_CONNECT_BRIDGE_URL']) delete env[key];
    writeFileSync(join(home, 'provider.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:18620', apiKey: 'legacy-key', backendDir: 'B' }));
    assert.equal(loadConfig(env).apiKey, 'legacy-key');
    assert.equal(loadConfig(env).protected, false);
    if (process.platform === 'win32') {
      writeFileSync(join(home, 'provider.json'), JSON.stringify({ baseUrl: 'http://127.0.0.1:18620', apiKeyProtected: protectSecret('sealed-key') }));
      const cfg = loadConfig(env);
      assert.equal(cfg.apiKey, 'sealed-key');
      assert.equal(cfg.protected, true);
      assert.equal(readFileSync(join(home, 'provider.json'), 'utf8').includes('sealed-key'), false);
      const overridden = loadConfig({ ...env, MUSE_CONNECT_BRIDGE_KEY: 'override' });
      assert.equal(overridden.apiKey, 'override');
      assert.equal(overridden.protected, false);
    }
    assert.throws(() => loadConfig({ ...env, MUSE_CONNECT_BRIDGE_URL: 'https://muse.ai' }), /loopback/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('bridge env stays loopback and .env updates preserve unrelated settings', () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-bridge-env-'));
  try {
    const backendDir = join(home, 'backend'); mkdirSync(backendDir);
    writeFileSync(join(backendDir, 'app.py'), '# fixture\n');
    const cfg = { home, backendDir, baseUrl: 'http://127.0.0.1:18621', apiKey: 'm2a_test', cdpPort: 19221, chromiumPath: 'C:\\Chrome\\chrome.exe', pythonPath: '' };
    const env = bridgeEnv(cfg, { PI_NATIVE_FIRST_BYTE_TIMEOUT: '200' });
    assert.equal(env.MUSE2API_HOST, '127.0.0.1');
    assert.equal(env.MUSE2API_PORT, '18621');
    assert.equal(env.MUSE2API_KEY, 'm2a_test');
    assert.equal(env.MUSE2API_CDP_PORT, '19221');
    assert.equal(env.MUSE2API_PROFILE_ROOT, join(home, 'bridge-profiles'));
    assert.equal(env.PI_NATIVE_FIRST_BYTE_TIMEOUT, '200');
    assert.equal(env.PI_NATIVE_TURN_TIMEOUT, '1800');
    const merged = upsertEnv('KEEP=one\nMUSE2API_PORT=1\n# note\nMUSE2API_PORT=2\n', env);
    assert.match(merged, /^KEEP=one$/m);
    assert.match(merged, /^# note$/m);
    assert.equal((merged.match(/^MUSE2API_PORT=/gm) || []).length, 1);
    assert.match(merged, /^MUSE2API_PORT=18621$/m);
    writeFileSync(join(backendDir, '.env'), 'KEEP=one\n MUSE2API_KEY = old-secret\nMUSE2API_KEY=duplicate-secret\n');
    const file = writeBridgeEnv(cfg);
    const text = readFileSync(file, 'utf8');
    assert.match(text, /^KEEP=one$/m);
    assert.doesNotMatch(text, /MUSE2API_KEY|old-secret|duplicate-secret|m2a_test/);
    assert.equal(env.MUSE_CONNECT_MANAGED, '1');
    assert.equal(pidAlive(0), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('partial lines cannot leak tokens across the log read boundary', () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-log-'));
  try {
    const file = join(home, 'bridge.log');
    assert.equal(tailFile(file), '');
    writeFileSync(file, 'Authorization: Bearer ' + 'x'.repeat(70000) + 'SECRET\nMUSE2API_KEY=private\n最后一行');
    assert.equal(tailFile(file), 'MUSE2API_KEY=<redacted>\n最后一行');
    writeFileSync(file, 'y'.repeat(70000));
    assert.equal(tailFile(file), '');
    writeFileSync(file, Array.from({length:200}, (_,i) => String(i)).join('\n'));
    assert.equal(tailFile(file).split('\n').length,100);
    assert.equal(tailFile(file,3),'199');
  } finally { rmSync(home,{recursive:true,force:true}); }
});

test('startup log rotation replaces just one backup at 8 MiB', () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-log-'));
  try {
    const file = join(home, 'bridge.log');
    rotateBridgeLog(file);
    writeFileSync(file, 'small');
    rotateBridgeLog(file);
    assert.equal(tailFile(file),'small');
    writeFileSync(file+'.1','old');
    writeFileSync(file, Buffer.alloc(8*1024*1024));
    rotateBridgeLog(file);
    assert.equal(tailFile(file),'');
    assert.equal(readFileSync(file+'.1').length, 8*1024*1024);
  } finally { rmSync(home,{recursive:true,force:true}); }
});
