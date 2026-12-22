// Local bridge process helpers. Keeps all generated state under MUSE_CONNECT_HOME and
// only ever launches a loopback uvicorn service from an operator-supplied checkout.
import { spawn, spawnSync } from 'node:child_process';
import { fstatSync, readSync, renameSync, statSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { redact } from './redact.js';
import { venvPython } from './installer.js';
import { systemTool } from './windows.js';
import { join } from 'node:path';

const ENV_KEYS = [
  'MUSE2API_KEY', 'MUSE2API_HOST', 'MUSE2API_PORT', 'MUSE2API_CDP_PORT', 'MUSE2API_CHROMIUM',
  'MUSE2API_PROFILE_ROOT', 'MUSE2API_HOME', 'PI_NATIVE_FIRST_BYTE_TIMEOUT', 'PI_NATIVE_TURN_TIMEOUT',
];

export function defaultChromium(env = process.env) {
  const roots = [...new Set([
    env.ProgramW6432, env.ProgramFiles || 'C:\\Program Files',
    env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.LOCALAPPDATA,
  ].filter(Boolean))];
  const candidates = [
    env.MUSE2API_CHROMIUM, env.MUSE_CONNECT_CHROMIUM,
    ...roots.map(root => join(root, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...roots.map(root => join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
  ];
  return candidates.find(p => p && statSync(p, { throwIfNoEntry: false })?.isFile()) || '';
}

/** Build the environment consumed by the patched muse2api checkout. */
export function bridgeEnv(cfg, env = process.env) {
  if (!cfg.backendDir) throw new Error('bridge backend directory is not configured; run `init --backend <muse2api-dir>`');
  if (!existsSync(join(cfg.backendDir, 'app.py'))) throw new Error(`muse2api app.py not found under ${cfg.backendDir}`);
  const url = new URL(cfg.baseUrl);
  return {
    MUSE2API_KEY: cfg.apiKey,
    MUSE_CONNECT_MANAGED: '1',
    MUSE_CONNECT_UPGRADE_PROBE: cfg.upgradeProbe ? '1' : '0',
    MUSE2API_HOST: url.hostname.replace(/^\[|\]$/g, ''),
    MUSE2API_PORT: url.port || '80',
    MUSE2API_CDP_PORT: String(cfg.cdpPort),
    MUSE2API_CHROMIUM: cfg.chromiumPath || defaultChromium(env),
    MUSE2API_PROFILE_ROOT: join(cfg.home, 'bridge-profiles'),
    MUSE2API_HOME: cfg.backendDir,
    PI_NATIVE_FIRST_BYTE_TIMEOUT: String(env.PI_NATIVE_FIRST_BYTE_TIMEOUT || '180'),
    PI_NATIVE_TURN_TIMEOUT: String(env.PI_NATIVE_TURN_TIMEOUT || Math.ceil((cfg.requestTimeoutMs ?? 1800000) / 1000)),
  };
}

/** Update only the keys we own, preserving any unrelated lines in an existing .env. */
export function upsertEnv(text, values) {
  const pending = new Map(Object.entries(values).filter(([k]) => ENV_KEYS.includes(k)));
  const seen = new Set();
  const lines = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const out = [];
  for (const line of lines) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && seen.has(m[1])) continue;
    if (m && pending.has(m[1])) {
      out.push(`${m[1]}=${pending.get(m[1])}`);
      seen.add(m[1]);
      pending.delete(m[1]);
    } else if (line.length || out.length) out.push(line);
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  for (const [k, v] of pending) out.push(`${k}=${v}`);
  return out.join('\n') + '\n';
}

export function writeBridgeEnv(cfg) {
  const env = bridgeEnv(cfg);
  const file = join(cfg.backendDir, '.env');
  let old = '';
  if (existsSync(file)) old = readFileSync(file, 'utf8');
  // Only the child process needs the key. Drop old managed assignments on re-init.
  const settings = { ...env };
  delete settings.MUSE2API_KEY;
  const clean = old.split(/\r?\n/).filter(line => !/^\s*MUSE2API_KEY\s*=/.test(line)).join('\n');
  writeFileSync(file, upsertEnv(clean, settings), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  return file;
}

export function readPid(home) {
  const file = join(home, 'bridge.pid');
  if (!existsSync(file)) return 0;
  const pid = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}

export function bridgeMetadata(cfg) {
  const manifest = readJson(join(cfg.home, 'bridge', 'install.json'));
  const bridge = cfg.backendDir ? readJson(join(cfg.backendDir, 'version.json')) : null;
  const accountFile = cfg.backendDir ? join(cfg.backendDir, 'data', 'accounts.json') : '';
  const accountRecord = accountFile ? readJson(accountFile) : null;
  const accountFileFormat = Array.isArray(accountRecord) ? 'legacy'
    : accountRecord?.schema === 'dsh-muse-connect/accounts/dpapi-user/v1' &&
      typeof accountRecord.protected === 'string' && accountRecord.protected.length ? 'dpapi'
    : existsSync(accountFile) ? 'invalid' : null;
  return {
    installedVersion: typeof manifest?.version === 'string' ? manifest.version : null,
    bridgeVersion: typeof bridge?.version === 'string' ? bridge.version : null,
    accountFile: existsSync(accountFile) ? accountFile : null,
    accountFileProtected: accountFileFormat === 'dpapi',
    accountFileFormat,
  };
}

export function bridgeHealth(cfg, timeoutMs = 2500) {
  return fetch(`${cfg.baseUrl}/admin/accounts`, {
    headers: { connection: 'close', authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(timeoutMs),
  }).then(async res => ({ ok: res.ok, status: res.status, body: res.ok ? await res.json().catch(() => null) : null }))
    .catch(error => ({ ok: false, status: 0, error: String(error?.message || error), body: null }));
}

function accountCount(body) {
  if (Array.isArray(body)) return body.length;
  if (Array.isArray(body?.accounts)) return body.accounts.length;
  return null;
}

export function tailFile(file, maxChars = 2400) {
  let fd;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - 65536);
    const buf = Buffer.alloc(size - start);
    const bytes = readSync(fd, buf, 0, buf.length, start);
    const tail = buf.subarray(0, bytes);
    // Never display a partial first line. Its redaction prefix may be outside the window.
    const newline = start ? tail.indexOf(10) : -1;
    if (start && newline === -1) return '';
    const text = tail.toString('utf8', newline + 1);
    return redact(text)
      .split(/\r?\n/).slice(-100).join('\n').slice(-maxChars);
  } catch { return ''; }
  finally { if (fd !== undefined) closeSync(fd); }
}

// Rotate before opening the detached child's handle. Keep one previous run.
export function rotateBridgeLog(file) {
  if (existsSync(file) && statSync(file).size >= 8 * 1024 * 1024) renameSync(file, file + '.1');
}

export async function startBridge(cfg, { waitMs = 25000, onSpawn } = {}) {
  const home = cfg.home;
  mkdirSync(home, { recursive: true });
  const env = bridgeEnv(cfg);
  const pidFile = join(home, 'bridge.pid');
  const logFile = join(home, 'bridge.log');
  const oldPid = readPid(home);
  if (oldPid && pidAlive(oldPid)) {
    const health = await bridgeHealth(cfg);
    if (health.ok) return { started: false, alreadyRunning: true, pid: oldPid, log: logFile, health };
    throw new Error(`bridge pid ${oldPid} is still alive but not healthy at ${cfg.baseUrl}; run \`bridge stop\` first`);
  }
  if (oldPid) rmSync(pidFile, { force: true });
  const python = cfg.pythonPath || venvPython(join(cfg.backendDir, 'venv'));
  if (!existsSync(python)) throw new Error(`Python runtime not found: ${python}`);
  rotateBridgeLog(logFile);
  const fd = openSync(logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(python, ['-m', 'uvicorn', 'app:app', '--no-access-log', '--host', env.MUSE2API_HOST, '--port', env.MUSE2API_PORT], {
      cwd: cfg.backendDir, env: { ...process.env, ...env }, detached: true, windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } finally { closeSync(fd); }
  if (!child.pid) throw new Error('bridge process did not start');
  child.unref();
  writeFileSync(pidFile, `${child.pid}\n`, { mode: 0o600, flush: true });
  onSpawn?.(child.pid);
  const deadline = Date.now() + waitMs;
  let health = { ok: false };
  while (Date.now() < deadline) {
    if (!pidAlive(child.pid)) throw new Error(`bridge exited during startup; log tail:\n${tailFile(logFile)}`);
    health = await bridgeHealth(cfg);
    if (health.ok) return { started: true, pid: child.pid, log: logFile, health };
    await new Promise(r => setTimeout(r, 400));
  }
  throw new Error(`bridge did not become healthy within ${waitMs} ms; log tail:\n${tailFile(logFile)}`);
}

export function stopBridge(cfg, { expectedPid } = {}) {
  const pid = readPid(cfg.home);
  if (expectedPid && pid !== expectedPid) throw new Error('桥进程已更换，拒绝停止');
  const pidFile = join(cfg.home, 'bridge.pid');
  if (!pid) return { stopped: false, reason: 'no pid file' };
  if (!pidAlive(pid)) { rmSync(pidFile, { force: true }); return { stopped: false, reason: 'process already gone', pid }; }
  if (process.platform === 'win32') {
    // Only terminate the process tree we created: verify its command line before taskkill.
    const ps = spawnSync(systemTool('WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const cmd = ps.status === 0 && !ps.error ? String(ps.stdout || '') : '';
    if (!/uvicorn/i.test(cmd) || !/app:app/i.test(cmd) || (expectedPid && !new RegExp('--port\\s+' + (new URL(cfg.baseUrl).port || 80) + '(?:\\s|$)').test(cmd))) {
      throw new Error(`pid ${pid} does not look like the Muse bridge; refusing to stop it`);
    }
    spawnSync(systemTool('taskkill.exe'), ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true, timeout: 20000 });
  } else {
    try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch {} }
  }
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && pidAlive(pid)) {
    if (process.platform === 'win32') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    else spawnSync('sh', ['-c', 'sleep 0.2'], { windowsHide: true });
  }
  const alive = pidAlive(pid);
  if (!alive) rmSync(pidFile, { force: true });
  return { stopped: !alive, pid, stillAlive: alive };
}

export async function bridgeStatus(cfg) {
  const pid = readPid(cfg.home);
  const alive = pidAlive(pid);
  const health = await bridgeHealth(cfg);
  return {
    running: alive && health.ok, pid: alive ? pid : null, healthy: health.ok, httpStatus: health.status || 0,
    accounts: accountCount(health.body), log: join(cfg.home, 'bridge.log'),
    ...bridgeMetadata(cfg),
  };
}

export async function bridgeUpgradeCheck(cfg, targetVersion, { recovering = false } = {}) {
  const status = await bridgeStatus(cfg);
  const reasons = [];
  const lock = join(cfg.home, 'bridge-upgrade.lock');
  let owner = null;
  try { owner = Number(readFileSync(lock, 'utf8')); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
  const active = Number.isSafeInteger(owner) && owner > 0 && pidAlive(owner);
  if (active && owner !== process.pid) reasons.push('upgrade_in_progress');
  const recoveryRequired = !recovering && !active && (owner !== null || existsSync(join(cfg.home, 'bridge-upgrade.json')));
  if (recoveryRequired) reasons.push('upgrade_recovery_required');
  let hosts = [];
  let browserRunning = null;
  if (!cfg.backendDir || !existsSync(join(cfg.backendDir, 'app.py'))) reasons.push('backend_missing');
  if (status.pid && !status.healthy) reasons.push('bridge_unhealthy');
  else if (!status.pid && (status.healthy || status.httpStatus)) reasons.push('unmanaged_listener');
  else if (status.running) {
    if (status.accounts === null) reasons.push('accounts_unavailable');
    if (status.accounts > 0 && !status.accountFile) reasons.push('account_file_missing');
    try {
      const res = await fetch(`${cfg.baseUrl}/pi/v1/hosts`, {
        headers: { connection: 'close', authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) reasons.push('hosts_unavailable');
      else {
        const body = await res.json();
        if (!Array.isArray(body)) reasons.push('hosts_unavailable');
        else hosts = body;
      }
    } catch { reasons.push('hosts_unavailable'); }
    try {
      const res = await fetch(`${cfg.baseUrl}/admin/status`, {
        headers: { connection: 'close', authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(5000),
      });
      if (res.ok) browserRunning = (await res.json()).browser_running === true;
    } catch {}
  }
  if (hosts.length) reasons.push('active_turns');
  if (status.accountFile && status.accountFileFormat === 'invalid') reasons.push('account_file_invalid');
  return {
    recoveryRequired, targetVersion, currentVersion: status.installedVersion, bridgeVersion: status.bridgeVersion,
    healthy: status.healthy, running: status.running, pid: status.pid, accounts: status.accounts,
    browserRunning, activeTurns: hosts.length,
    versionMatch: !targetVersion || !status.installedVersion || status.installedVersion === targetVersion,
    accountFileProtected: status.accountFileProtected, accountFileFormat: status.accountFileFormat,
    migrationRequired: status.accountFileFormat === 'legacy', safeToStop: reasons.length === 0,
    ready: reasons.length === 0, reasons,
  };
}
