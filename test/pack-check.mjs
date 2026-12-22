import { execSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const result = JSON.parse(execSync('npm pack --ignore-scripts --dry-run --json', {
  cwd: fileURLToPath(new URL('../', import.meta.url)), encoding:'utf8',
  windowsHide:true,
}));
const pkg = Array.isArray(result) ? result[0] : result['dsh-muse-connect'];
const files = new Set(pkg.files.map(f=>f.path));
for (const name of ['index.js','run.mjs','setup.js','client.js','cordis.patch.yml','scripts/login.mjs',
  'src/images.js','src/structured.js','src/upgrade.js','src/bridge.js','src/installer.js','src/dpapi.js','src/windows.js',
  'vendor/bridge/NOTICE.md','vendor/bridge/PI-MUSE-LICENSE.txt',
  ...['account_vault.py', 'diagnostics.py','app.py','engine.py','pi_host.py','pi_native.py','pi_media.py','config.py','store.py',
    'cdp.py','proxy.py','thumbnails.py','generation_timing.py','version.json','admin.html','requirements.txt','requirements.in','LICENSE'].map(f=>'vendor/bridge/muse2api/'+f)]) {
  assert.ok(files.has(name), 'missing '+name);
}
for (const name of files) {
  assert.doesNotMatch(name, /^(docs|test)\/|\/web\/|__pycache__|\.pyc$|(^|\/)(\.env(?:\..*)?|provider\.json.*|accounts\.json.*)$|\.(mp4|webp|log)$/i);
}
assert.ok(pkg.size < 1024*1024, 'unexpected package size');
console.log(pkg.name,pkg.version,pkg.size,'bytes',files.size,'files');
