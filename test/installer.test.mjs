import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendorDir, venvPython, installBridge, BRIDGE_SOURCE } from '../src/installer.js';

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();

test('vendored bridge snapshot is complete, pinned and free of runtime credentials', () => {
  const dir = vendorDir();
  const expected = {
    'app.py': '5F0EBB513BB6FD5C4EF26F75459C94072B8649595D626D34CEC45362339C0178',
    'config.py': '12E317881439923A6A010D2F0C06EF0CED18FAF7E2890A9030801F523942DF59',
    'engine.py': 'B9B87A6138EB8B62FF748A88D496C6F42EB457FEECA063FA5A63455D16FF4C04',
    'pi_native.py': 'E5B5D19D749DC078C2431A6ACC004B7E016FE12A8E7D0AABAB85962C00BF5AF9',
    'pi_media.py': '33230370010926EB6B1925D472FD52B0413BB144FF3C8B4ECDF6CA08DFFDF36B',
    'pi_host.py': '950A2C7D5605E8F15F5F66424B8E3E0132BD4CDA132524BCCC9B3011CCC69931',
  };
  for (const [name, hash] of Object.entries(expected)) assert.equal(sha256(join(dir, name)), hash, name);
  assert.match(readFileSync(join(dir, 'app.py'), 'utf8'), /_pi_native\.register\(app, globals\(\)\)/);
  assert.match(readFileSync(join(dir, 'engine.py'), 'utf8'), /class MuseTimeoutError/);
  assert.match(readFileSync(join(dir, 'pi_native.py'), 'utf8'), /self\.due = time\.monotonic\(\) \+ 4/);
  for (const name of ['requirements.txt', 'LICENSE', 'admin.html', 'web']) assert.equal(existsSync(join(dir, name)), true, name);
  for (const name of ['.git', 'data', '.env', 'accounts.json', 'chromium.log', '__pycache__']) assert.equal(existsSync(join(dir, name)), false, name);
  assert.equal(BRIDGE_SOURCE.muse2api.commit, '3db24a118e619b203bf1b18a8fbe27ef19170325');
  assert.equal(BRIDGE_SOURCE.piMuse.commit, 'b56f7b26a483db26ffa2b5bec0db04cf29dd8e5e');
});

test('installer maps venv paths and refuses a non-empty target', () => {
  assert.equal(venvPython('C:\\x\\venv', 'win32'), 'C:\\x\\venv\\Scripts\\python.exe');
  assert.equal(venvPython('/x/venv', 'linux'), '/x/venv/bin/python');
  const home = mkdtempSync(join(tmpdir(), 'muse-install-'));
  try {
    const target = join(home, 'bridge', 'muse2api'); mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'keep.txt'), 'existing');
    assert.throws(() => installBridge({ home, backendDir: target, python: 'missing-python', installDeps: false }), /已存在且非空/);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'existing');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('installer removes its fresh target when the Python runtime cannot start', () => {
  const home = mkdtempSync(join(tmpdir(), 'muse-install-fail-'));
  try {
    const target = join(home, 'bridge', 'muse2api');
    assert.throws(() => installBridge({ home, backendDir: target, python: 'definitely-missing-python-runtime-xyz', installDeps: false }), /无法启动/);
    assert.equal(existsSync(target), false);
    assert.equal(existsSync(join(home, 'bridge', 'install.json')), false);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
