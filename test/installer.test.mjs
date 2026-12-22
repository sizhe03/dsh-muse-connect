import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vendorDir, venvPython, installBridge, BRIDGE_SOURCE } from '../src/installer.js';

const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex').toUpperCase();

test('Windows-only install is declared and rejects unsupported hosts before writing', () => {
  const metadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(metadata.os, ['win32']);
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    assert.throws(() => installBridge({}), /Windows.*DPAPI/);
  } finally { Object.defineProperty(process, 'platform', platform); }
});

test('vendored bridge snapshot is complete, pinned and free of runtime credentials', () => {
  const dir = vendorDir();
  const expected = {
    'requirements.in': '2B83BEAF20992F93598F51CA7D60BEBAB84BFD8BBE975B1AEF7F77D0470827FE',
    'requirements.txt': 'D9C946A6577BD6635D9897B5E6ED467418519774FB4FFFDDD8515015E6559625',
    'account_vault.py': '5C979E9A4EEE8255926CE3B410EF63F02D66FD75BE40CC4AA0D1EF62988E39A9',
    'diagnostics.py': 'B99E3CEEE4A027CADA2D1DD5B9BA92BBB717A66BB9A15F845A6FA11616ED6EFE',
    'store.py': '1FBE4FBFC6EEF928932FFEDF817C7C96441EBC8BE639BD1BCF1BDB8855764149',
    'app.py': 'C125752079EF4A09B8A864E5FE5FE364D918D1108C8A27CCA7E8B51AF7411C04',
    'config.py': '12E317881439923A6A010D2F0C06EF0CED18FAF7E2890A9030801F523942DF59',
    'cdp.py': '3FA961A556117A818E57EB6481D342FA9515861134262A8EE2152B434C653F01',
    'engine.py': '284F7C94A08910D660FBD42146228BC4D742F80E95263FC2AC6DFD378E5928B0',
    'pi_native.py': '6505738C150FFCFA668D46723A452127B81A30EBB1BE93529082FCFA46980AFC',
    'pi_media.py': '33230370010926EB6B1925D472FD52B0413BB144FF3C8B4ECDF6CA08DFFDF36B',
    'pi_host.py': '7482520428B8AD7055692EC239D105974CC274679252D165DFDF947B8A73FEBD',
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
