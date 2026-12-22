// Minimal Windows DPAPI protection for the local bridge key. Uses the built-in .NET
// ProtectedData through an encoded PowerShell command; no temporary script or plaintext file.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const DPAPI_SCHEMA = 'dsh-muse-connect/dpapi/v1';
const PREFIX = 'DSH_MUSE_DPAPI:';
const cache = new Map();

function psCandidates(env) {
  const candidates = [];
  if (env.MUSE_CONNECT_POWERSHELL) candidates.push(env.MUSE_CONNECT_POWERSHELL);
  const programFiles = env.ProgramW6432 || env.ProgramFiles || '';
  const localAppData = env.LOCALAPPDATA || '';
  if (programFiles) candidates.push(join(programFiles, 'PowerShell', '7', 'pwsh.exe'));
  if (localAppData) candidates.push(join(localAppData, 'Programs', 'PowerShell', '7', 'pwsh.exe'));
  candidates.push('pwsh.exe');
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  candidates.push(existsSync(direct) ? direct : 'powershell.exe');
  return [...new Set(candidates)];
}
function childEnv(env) {
  const out = {};
  for (const k of ['SystemRoot', 'windir', 'SystemDrive', 'ComSpec', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN']) if (env[k] !== undefined) out[k] = env[k];
  return out;
}
function run(op, buffer, env = process.env) {
  const ps = [
    "$ErrorActionPreference = 'Stop'", "$ProgressPreference = 'SilentlyContinue'", 'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadLine()', '$bytes = [Convert]::FromBase64String($in.Trim())', '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    `$out = [System.Security.Cryptography.ProtectedData]::${op === 'protect' ? 'Protect' : 'Unprotect'}($bytes, $null, $scope)`,
    `[Console]::Out.Write('${PREFIX}' + [Convert]::ToBase64String($out))`,
  ].join('\r\n');
  const encoded = Buffer.from(ps, 'utf16le').toString('base64');
  let lastError;
  for (const executable of psCandidates(env)) {
    const res = spawnSync(executable, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', input: buffer.toString('base64') + '\n', env: childEnv(env), windowsHide: true, timeout: 20000, maxBuffer: 1 << 20 });
    if (res.error) {
      lastError = res.error;
      continue;
    }
    const line = String(res.stdout || '').split(/\r?\n/).map(s => s.trim()).find(s => s.startsWith(PREFIX));
    if (!line) {
      lastError = new Error('DPAPI returned no usable output');
      continue;
    }
    const out = Buffer.from(line.slice(PREFIX.length), 'base64');
    if (!out.length) {
      lastError = new Error('DPAPI returned empty output');
      continue;
    }
    return out;
  }
  throw lastError || new Error('No PowerShell executable found');
}

export function protectSecret(secret, env = process.env) {
  if (process.platform !== 'win32' || env.MUSE_CONNECT_NO_DPAPI === '1') return { plain: String(secret) };
  const protectedValue = run('protect', Buffer.from(String(secret), 'utf8'), env).toString('base64');
  return { schema: DPAPI_SCHEMA, protected: protectedValue };
}

export function unprotectSecret(record, env = process.env) {
  if (!record || typeof record !== 'object') throw new Error('invalid protected secret');
  if (typeof record.plain === 'string') return record.plain;
  if (record.schema !== DPAPI_SCHEMA || typeof record.protected !== 'string') throw new Error('unsupported protected secret');
  if (process.platform !== 'win32') throw new Error('DPAPI secret requires Windows');
  const key = createHash('sha256').update(record.protected).digest('hex');
  if (cache.has(key)) return cache.get(key);
  const out = run('unprotect', Buffer.from(record.protected, 'base64'), env).toString('utf8');
  cache.set(key, out);
  return out;
}
