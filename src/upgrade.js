import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installBridge } from './installer.js';
import { bridgeStatus, bridgeUpgradeCheck, startBridge, stopBridge } from './bridge.js';

function portOf(url) {
  const parsed = new URL(url);
  return Number(parsed.port || 80);
}

function withPort(url, port) {
  const parsed = new URL(url);
  parsed.port = String(port);
  return parsed.toString().replace(/\/$/, '');
}

async function freePort(start) {
  for (let port = Math.max(1024, start); port < start + 32; port++) {
    const server = createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      await new Promise(resolve => server.close(resolve));
      return port;
    } catch (error) {
      try { server.close(); } catch {}
      if (error?.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('没有找到可用的本机升级端口');
}

function atomicJson(file, value) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, '.upgrade-' + process.pid + '-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

export async function upgradeBridge(cfg, { targetVersion, python = 'python', chromiumPath = '', ops = {} } = {}) {
  if (process.platform !== 'win32') throw new Error('桥升级需要 Windows 用户 DPAPI，当前平台不支持。');
  if (!cfg.backendDir) throw new Error('尚未配置旧桥目录，请先运行 bridge install。');
  const check = ops.bridgeUpgradeCheck || bridgeUpgradeCheck;
  const install = ops.installBridge || installBridge;
  const start = ops.startBridge || startBridge;
  const stop = ops.stopBridge || stopBridge;
  const status = ops.bridgeStatus || bridgeStatus;
  const preflight = await check(cfg, targetVersion);
  if (!preflight.ready || !preflight.safeToStop) {
    throw new Error('升级前检查未通过：' + (preflight.reasons.join(',') || 'bridge_busy'));
  }
  const oldPort = portOf(cfg.baseUrl);
  const stageHome = join(cfg.home, 'upgrade-staging', targetVersion + '-' + Date.now().toString(36) + '-' + randomUUID().slice(0, 8));
  const stageDir = join(stageHome, 'bridge', 'muse2api');
  const stageCfg = {
    ...cfg,
    home: stageHome,
    backendDir: stageDir,
    baseUrl: withPort(cfg.baseUrl, await freePort(oldPort + 1)),
    cdpPort: await freePort(Number(cfg.cdpPort || 19220) + 1),
  };
  let stageRunning = false;
  let finalRunning = false;
  let oldStopped = false;
  try {
    const old = await status(cfg);
    if (old.running) {
      const stopped = stop(cfg);
      if (!stopped.stopped) throw new Error('旧桥未能停止，已取消切换');
      oldStopped = true;
    }
    const installed = install({ home: stageHome, backendDir: stageDir, python, version: targetVersion });
    const oldAccounts = join(cfg.backendDir, 'data', 'accounts.json');
    if (existsSync(oldAccounts)) {
      mkdirSync(join(stageDir, 'data'), { recursive: true });
      copyFileSync(oldAccounts, join(stageDir, 'data', 'accounts.json'));
    }
    stageCfg.pythonPath = installed.pythonPath;
    stageCfg.chromiumPath = chromiumPath || cfg.chromiumPath || '';
    const staged = await start(stageCfg);
    stageRunning = true;
    if (existsSync(oldAccounts) && !(staged.health.body?.accounts?.length > 0)) {
      throw new Error('新桥健康但未读回旧账号，已取消切换');
    }
    const stoppedStage = stop(stageCfg);
    if (!stoppedStage.stopped) throw new Error('升级测试桥未能停止，已取消切换');
    stageRunning = false;
    const finalCfg = { ...cfg, backendDir: stageDir, pythonPath: installed.pythonPath, chromiumPath: stageCfg.chromiumPath };
    const live = await start(finalCfg);
    finalRunning = true;
    if (!live.health.ok) throw new Error('新桥切换后健康检查失败');
    let previous = {};
    try { previous = JSON.parse(readFileSync(cfg.file, 'utf8').replace(/^\uFEFF/, '')); } catch {}
    atomicJson(cfg.file, { ...previous, backendDir: stageDir, pythonPath: installed.pythonPath, chromiumPath: stageCfg.chromiumPath });
    atomicJson(join(cfg.home, 'bridge', 'install.json'), { ...installed.manifest, backendDir: stageDir, installedAt: new Date().toISOString() });
    return { ok: true, switched: true, restartRequired: true, oldBackendDir: cfg.backendDir, backendDir: stageDir, bridge: cfg.baseUrl, accounts: live.health.body?.accounts?.length ?? 0, stagingPort: new URL(stageCfg.baseUrl).port };
  } catch (error) {
    if (finalRunning) { try { stop({ ...cfg, backendDir: stageDir }); } catch {} }
    if (stageRunning) { try { stop(stageCfg); } catch {} }
    // startBridge can throw after spawning a process when health polling times out.
    // The stage and final homes are separate, so probing both PID files is safe.
    try { stop(stageCfg); } catch {}
    if (oldStopped) { try { stop({ ...cfg, backendDir: stageDir }); } catch {} }
    if (oldStopped) {
      try { await start(cfg); }
      catch (rollbackError) { error.message += '；旧桥回滚失败：' + rollbackError.message; }
    }
    try { if (!finalRunning) rmSync(stageHome, { recursive: true, force: true }); } catch {}
    throw error;
  }
}
