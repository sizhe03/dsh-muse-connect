import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { upgradeBridge } from '../src/upgrade.js';

const version = '0.2.0';
const windows = { skip: process.platform !== 'win32' };
const read = file => readFileSync(file, 'utf8');
function fixture(t, count = 2) {
  const home = mkdtempSync(join(tmpdir(), 'muse-upgrade-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backendDir = join(home, 'bridge', 'muse2api');
  const file = join(home, 'provider.json');
  const manifest = join(home, 'bridge', 'install.json');
  const accounts = join(backendDir, 'data', 'accounts.json');
  mkdirSync(join(backendDir, 'data'), { recursive: true });
  writeFileSync(accounts, JSON.stringify({ schema: 'dsh-muse-connect/accounts/dpapi-user/v1', protected: 'opaque' }));
  writeFileSync(file, JSON.stringify({ backendDir, pythonPath: 'old-python', custom: 12 }));
  writeFileSync(manifest, '{"version":"0.2.0-alpha.21"}\n');
  const original = [file, manifest, accounts].map(read);
  const cfg = { home, file, backendDir, baseUrl: 'http://127.0.0.1:18620', cdpPort: 19220 };
  const calls = [];
  const role = c => c.home !== home ? 'stage' : c.backendDir === backendDir ? 'old' : 'final';
  const ops = {
    bridgeUpgradeCheck: async () => ({ ready: true, safeToStop: true, reasons: [], running: true, accounts: count }),
    installBridge: ({ backendDir, version }) => {
      calls.push('install');
      return { backendDir, pythonPath: 'new-python', manifest: { version, backendDir } };
    },
    startBridge: async (c, options) => {
      options?.onSpawn(101);
      calls.push('start-' + role(c));
      return { health: { ok: true, body: { accounts: Array(count).fill({}) } } };
    },
    stopBridge: c => { calls.push('stop-' + role(c)); return { stopped: true }; },
  };
  return { cfg, ops, calls, manifest, accounts, role,
    run: () => upgradeBridge(cfg, { targetVersion: version, ops }),
    unchanged() {
      assert.deepEqual([file, manifest, accounts].map(read), original);
      assert.equal(existsSync(join(home, 'bridge-upgrade.lock')), false);
    },
  };
}

for (const count of [0, 2]) test('verify staging before stopping old bridge, accounts=' + count, windows, async t => {
  const f = fixture(t, count);
  const result = await f.run();
  assert.equal(result.accounts, count);
  assert.equal(result.switched, true);
  assert.deepEqual(f.calls, ['install', 'start-stage', 'stop-stage', 'stop-old', 'start-final']);
  const saved = JSON.parse(read(f.cfg.file));
  assert.equal(saved.backendDir, result.backendDir);
  assert.equal(saved.custom, 12);
  assert.equal(saved.pythonPath, 'new-python');
  assert.equal(read(join(result.backendDir, 'data', 'accounts.json')), read(f.accounts));
  assert.equal(JSON.parse(read(f.manifest)).version, version);
});

for (const fault of ['install', 'stage', 'account count', 'busy', 'account changed', 'final', 'final count', 'manifest', 'provider']) {
  test('upgrade failure during ' + fault + ' preserves previous installation', windows, async t => {
    const f = fixture(t);
    const base = { ...f.ops };
    let checks = 0;
    f.ops.bridgeUpgradeCheck = async c => {
      if (c === f.cfg && ++checks === 2) {
        if (fault === 'busy') return { ready: false, reasons: ['active_turns'] };
        if (fault === 'account changed') writeFileSync(f.accounts, 'changed externally');
      }
      return base.bridgeUpgradeCheck(c);
    };
    if (fault === 'install') f.ops.installBridge = () => { throw new Error('install'); };
    f.ops.startBridge = async (c, options) => {
      const result = await base.startBridge(c, options);
      const role = f.role(c);
      if (role === fault) throw new Error(fault);
      if ((fault === 'account count' && role === 'stage') || (fault === 'final count' && role === 'final')) {
        result.health.body.accounts.pop();
      }
      return result;
    };
    f.ops.atomicWrite = (file, data) => {
      if (fault === (file === f.manifest ? 'manifest' : 'provider')) throw new Error(fault);
      writeFileSync(file, data);
    };
    const reason = fault.endsWith(' count') ? '账号数量' : fault === 'busy' ? 'active_turns'
      : fault === 'account changed' ? '已变更' : fault;
    await assert.rejects(f.run(), new RegExp(reason));
    if (fault === 'account changed') assert.equal(read(f.accounts), 'changed externally');
    else f.unchanged();
    if (['final', 'final count', 'manifest', 'provider'].includes(fault)) {
      assert.deepEqual(f.calls.slice(-4), ['stop-old', 'start-final', 'stop-final', 'start-old']);
    } else {
      assert.ok(!f.calls.includes('stop-old') && !f.calls.includes('start-old'));
    }
  });
}

test('a second upgrade leaves the existing lock and bridge intact', windows, async t => {
  const f = fixture(t);
  const lock = join(f.cfg.home, 'bridge-upgrade.lock');
  writeFileSync(lock, 'another upgrader');
  await assert.rejects(f.run(), /升级锁/);
  assert.equal(read(lock), 'another upgrader');
  assert.deepEqual(f.calls, []);
});
