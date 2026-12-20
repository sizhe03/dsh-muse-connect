import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { upgradeBridge } from '../src/upgrade.js';

test('upgrade stages a new bridge, verifies migrated accounts, then switches and records rollback data', async t => {
  const home = join(tmpdir(), 'muse-upgrade-' + Math.random().toString(16).slice(2));
  const oldBackend = join(home, 'bridge', 'muse2api');
  mkdirSync(join(oldBackend, 'data'), { recursive: true });
  mkdirSync(join(home, 'bridge'), { recursive: true });
  writeFileSync(join(oldBackend, 'data', 'accounts.json'), JSON.stringify({ schema: 'dsh-muse-connect/accounts/dpapi-user/v1', protected: 'opaque' }));
  writeFileSync(join(home, 'provider.json'), JSON.stringify({ backendDir: oldBackend, pythonPath: 'old-python', apiKeyProtected: { plain: 'test' } }));
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const calls = [];
  let starts = 0;
  t.after(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    rmSync(home, { recursive: true, force: true });
  });
  const result = await upgradeBridge({ home, file: join(home, 'provider.json'), backendDir: oldBackend, baseUrl: 'http://127.0.0.1:18620', apiKey: 'test', cdpPort: 19220, chromiumPath: '' }, {
    targetVersion: '0.2.0-alpha.22',
    ops: {
      bridgeUpgradeCheck: async () => ({ ready: true, safeToStop: true, reasons: [] }),
      installBridge: ({ backendDir, python, version }) => { mkdirSync(join(backendDir, 'data'), { recursive: true }); return { backendDir, pythonPath: 'new-python', manifest: { version, backendDir } }; },
      bridgeStatus: async () => ({ running: true }),
      startBridge: async cfg => {
        starts++;
        calls.push(['start', cfg.home, cfg.baseUrl, cfg.backendDir]);
        if (starts === 2) return { health: { ok: true, body: { accounts: [{}] } } };
        return { health: { ok: true, body: { accounts: [{}] } } };
      },
      stopBridge: cfg => { calls.push(['stop', cfg.home, cfg.backendDir]); return { stopped: true }; },
    },
  });
  assert.equal(result.switched, true);
  assert.equal(result.accounts, 1);
  assert.equal(calls.filter(x => x[0] === 'start').length, 2);
  const saved = JSON.parse(readFileSync(join(home, 'provider.json'), 'utf8'));
  assert.equal(saved.backendDir, result.backendDir);
  assert.equal(saved.pythonPath, 'new-python');
  assert.ok(existsSync(join(result.backendDir, 'data', 'accounts.json')));
  assert.equal(JSON.parse(readFileSync(join(home, 'bridge', 'install.json'), 'utf8')).version, '0.2.0-alpha.22');
});

test('upgrade restores the old bridge when final startup fails', async t => {
  const home = join(tmpdir(), 'muse-upgrade-fail-' + Math.random().toString(16).slice(2));
  const oldBackend = join(home, 'bridge', 'muse2api');
  mkdirSync(join(oldBackend, 'data'), { recursive: true });
  writeFileSync(join(oldBackend, 'data', 'accounts.json'), JSON.stringify({ schema: 'dsh-muse-connect/accounts/dpapi-user/v1', protected: 'opaque' }));
  writeFileSync(join(home, 'provider.json'), JSON.stringify({ backendDir: oldBackend, pythonPath: 'old-python' }));
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'win32' });
  let starts = 0;
  const calls = [];
  t.after(() => { Object.defineProperty(process, 'platform', originalPlatform); rmSync(home, { recursive: true, force: true }); });
  await assert.rejects(upgradeBridge({ home, file: join(home, 'provider.json'), backendDir: oldBackend, baseUrl: 'http://127.0.0.1:18620', apiKey: 'test', cdpPort: 19220 }, {
    targetVersion: '0.2.0-alpha.22',
    ops: {
      bridgeUpgradeCheck: async () => ({ ready: true, safeToStop: true, reasons: [] }),
      installBridge: ({ backendDir, version }) => { mkdirSync(join(backendDir, 'data'), { recursive: true }); return { backendDir, pythonPath: 'new-python', manifest: { version, backendDir } }; },
      bridgeStatus: async () => ({ running: true }),
      startBridge: async cfg => {
        starts++;
        calls.push(['start', cfg.backendDir]);
        if (starts === 2) throw new Error('new bridge failed');
        return { health: { ok: true, body: { accounts: [{}] } } };
      },
      stopBridge: cfg => { calls.push(['stop', cfg.backendDir]); return { stopped: true }; },
    },
  }), /new bridge failed/);
  assert.equal(starts, 3);
  assert.equal(calls.filter(x => x[0] === 'start').length, 3);
  assert.equal(JSON.parse(readFileSync(join(home, 'provider.json'), 'utf8')).backendDir, oldBackend);
});
