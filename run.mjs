#!/usr/bin/env node
// Alpha operator CLI for dsh-muse-connect: provider configuration and managed local bridge.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { dataHome, loadConfig } from './src/config.js';
import { protectSecret, unprotectSecret } from './src/dpapi.js';
import { startBridge, stopBridge, bridgeStatus, bridgeUpgradeCheck, writeBridgeEnv, bridgeEnv } from './src/bridge.js';
import { installBridge } from './src/installer.js';
import { recoverBridge, upgradeBridge } from './src/upgrade.js';

const [cmd = 'help', ...args] = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const has = name => args.includes(name);
const version = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
  console.log(`dsh-muse-connect ${version}
  init [--url http://127.0.0.1:18620] [--key <bridge-key>] [--provider muse]
       [--backend <muse2api-dir>] [--python <python.exe>] [--chromium <chrome.exe>]
       [--cdp-port 19220] [--plain]
  status
  bridge install [--python <base-python.exe>] [--dir <target>] [--url ...] [--cdp-port 19220]
                 [--chromium <chrome.exe>] [--no-deps] [--start]
  bridge start|stop|status
  bridge check-upgrade
  bridge recover
  bridge upgrade [--python <base-python.exe>] [--chromium <chrome.exe>]
  bridge env

Provider keys are protected with Windows DPAPI by default. bridge install copies the bundled
patched muse2api + pi-native source, creates a private venv, installs requirements and writes
the provider config. See README.md.`);
  process.exit(0);
}

if (cmd === 'init') {
  const home = dataHome(); mkdirSync(home, { recursive: true });
  const file = join(home, 'provider.json');
  let previous = {};
  if (existsSync(file)) { try { previous = JSON.parse(readFileSync(file, 'utf8')); } catch { throw new Error('existing provider.json is not valid JSON'); } }
  const baseUrl = String(flag('--url') || previous.baseUrl || 'http://127.0.0.1:18620').replace(/\/+$/, '');
  if (!/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(baseUrl)) throw new Error('bridge URL must be loopback HTTP');
  let previousKey = previous.apiKey || '';
  if (!previousKey && previous.apiKeyProtected) {
    try { previousKey = unprotectSecret(previous.apiKeyProtected); } catch { previousKey = ''; }
  }
  const apiKey = String(flag('--key') || previousKey || ('m2a_' + randomBytes(24).toString('hex')));
  const { apiKey: _drop, ...rest } = previous;
  const config = {
    ...rest, baseUrl, apiKeyProtected: protectSecret(apiKey, has('--plain') ? { ...process.env, MUSE_CONNECT_NO_DPAPI: '1' } : process.env),
    provider: flag('--provider') || previous.provider || 'muse', displayName: previous.displayName || 'Muse（个人版）',
    nodeId: previous.nodeId || 'dsh-muse-connect', nodeDisplayName: previous.nodeDisplayName || 'DSH Muse Connect',
  };
  if (flag('--backend')) config.backendDir = flag('--backend');
  if (flag('--python')) config.pythonPath = flag('--python');
  if (flag('--chromium')) config.chromiumPath = flag('--chromium');
  if (flag('--cdp-port')) config.cdpPort = Number(flag('--cdp-port'));
  writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch {}
  console.log('配置已写入', file);
  console.log('桥地址', baseUrl, '；密钥已生成或保留，不在终端显示。');
  console.log(config.apiKeyProtected?.schema ? 'provider 侧密钥由 Windows DPAPI 保护（仅当前用户可解封）。' : 'provider 侧密钥为明文（当前平台未启用 DPAPI）。');
  if (config.backendDir) {
    const cfg = loadConfig();
    const envFile = writeBridgeEnv(cfg);
    console.log('桥环境文件已写入', envFile, '（桥密钥仅在启动时通过进程环境传递）。');
    console.log('下一步：node run.mjs bridge start，然后 node scripts/login.mjs 登录。');
  } else {
    console.log('尚未配置桥目录；可追加 --backend <muse2api-dir> --python <python.exe> 后重新 init。');
  }
  process.exit(0);
}

if (cmd === 'status') {
  try {
    const cfg = loadConfig();
    const res = await fetch(`${cfg.baseUrl}/pi/v1/models`, { headers: { authorization: `Bearer ${cfg.apiKey}` }, signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    console.log(JSON.stringify({ config: cfg.file, provider: cfg.provider, displayName: cfg.displayName, bridge: cfg.baseUrl, toolTransport: cfg.toolTransport, keyProtected: cfg.protected, backendDir: cfg.backendDir || null, selectedModel: data.selected_model || null, models: (data.available_models || []).map(m => m.id) }, null, 2));
  } catch (error) { console.error('status 检查失败：' + String(error?.message || error)); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
}

if (cmd === 'bridge') {
  const action = args[0] || 'status';
  try {
    if (action === 'install') {
      const home = dataHome();
      const basePython = flag('--python') || process.env.MUSE_CONNECT_PYTHON || 'python';
      const result = installBridge({ home, backendDir: flag('--dir'), python: basePython, installDeps: !has('--no-deps'), version });
      console.log('[bridge install] 桥源码、虚拟环境与依赖已就绪：', result.backendDir);
      const initArgs = [process.argv[1], 'init', '--backend', result.backendDir, '--python', result.pythonPath];
      for (const [name, val] of [['--url', flag('--url')], ['--cdp-port', flag('--cdp-port')], ['--chromium', flag('--chromium')]]) if (val) initArgs.push(name, val);
      const init = spawnSync(process.execPath, initArgs, { stdio: 'inherit', env: process.env, windowsHide: true });
      if (init.status !== 0) throw new Error('桥已安装，但 provider 配置写入失败；可手动运行 init --backend ... --python ...');
      if (has('--start')) {
        const cfg = loadConfig();
        const started = await startBridge(cfg);
        console.log(JSON.stringify({ ok: true, installed: result.manifest, ...started, health: { ok: started.health.ok, status: started.health.status }, accounts: started.health.body?.accounts?.length ?? null }, null, 2));
      } else {
        console.log('下一步：node run.mjs bridge start');
      }
      process.exit(0);
    }
    const cfg = loadConfig();
    if (action === 'start') {
      const result = await startBridge(cfg);
      console.log(JSON.stringify({ ok: true, ...result, health: { ok: result.health.ok, status: result.health.status }, accounts: result.health.body?.accounts?.length ?? null, log: result.log }, null, 2));
    } else if (action === 'stop') {
      console.log(JSON.stringify({ ok: true, ...stopBridge(cfg) }, null, 2));
    } else if (action === 'status') {
      console.log(JSON.stringify({ ok: true, bridge: cfg.baseUrl, ...(await bridgeStatus(cfg)) }, null, 2));
    } else if (action === 'check-upgrade') {
      console.log(JSON.stringify({ ok: true, ...(await bridgeUpgradeCheck(cfg, version)) }, null, 2));
    } else if (action === 'recover') {
      console.log(JSON.stringify(await recoverBridge(cfg), null, 2));
    } else if (action === 'upgrade') {
      const result = await upgradeBridge(cfg, { targetVersion: version, python: flag('--python') || process.env.MUSE_CONNECT_PYTHON || 'python', chromiumPath: flag('--chromium') || '' });
      console.log(JSON.stringify(result, null, 2));
    } else if (action === 'env') {
      const env = bridgeEnv(cfg);
      const safe = { ...env, MUSE2API_KEY: '<redacted>' };
      console.log(JSON.stringify(safe, null, 2));
    } else throw new Error('bridge 子命令：install、start、stop、status、check-upgrade、recover、upgrade、env');
  } catch (error) { console.error('bridge 操作失败：' + String(error?.message || error)); process.exitCode = 1; }
  process.exit(process.exitCode || 0);
}

console.error('未知命令，请运行 dsh-muse-connect help');
process.exit(1);
