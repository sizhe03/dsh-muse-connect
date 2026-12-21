import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installBridge } from './installer.js';
import { protectSecret } from './dpapi.js';
import { bridgeUpgradeCheck, startBridge, stopBridge } from './bridge.js';

function portOf(url) {
  const parsed = new URL(url);
  return Number(parsed.port || 80);
}

function withPort(url, port) {
  const parsed = new URL(url);
  parsed.port = String(port);
  return parsed.toString().replace(/\/$/, '');
}

async function freePort(excluded) {
  for (let i = 0; i < 32; i++) {
    const server = createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const { port } = server.address();
      await new Promise(resolve => server.close(resolve));
      if (!excluded.includes(port)) return port;
    } catch (error) {
      try { server.close(); } catch {}
      if (error?.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error('没有找到可用的本机升级端口');
}

function atomicWrite(file, bytes) {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, '.upgrade-' + process.pid + '-' + randomUUID() + '.tmp');
  try {
    writeFileSync(temp, bytes, { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function snapshot(file) {
  try { return readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function json(value) {
  return JSON.stringify(value, null, 2) + '\n';
}

function verifyAccounts(result, expected) {
  const { health } = result;
  const accounts = health?.body?.accounts;
  if (result.alreadyRunning || !health?.ok || !Array.isArray(accounts)) {
    throw new Error('无法确认新桥已正常启动');
  }
  if (expected != null && accounts.length !== expected) {
    throw new Error('账号数量不一致，已取消切换');
  }
  return accounts.length;
}

export async function upgradeBridge(cfg, options = {}) {
  if (process.platform !== 'win32') throw new Error('桥升级需要 Windows 用户 DPAPI，当前平台不支持。');
  if (!cfg.backendDir) throw new Error('尚未配置旧桥目录，请先运行 bridge install。');
  const lock = join(cfg.home, 'bridge-upgrade.lock');
  try { writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new Error('升级锁已存在，请确认没有其他升级进程后再检查 ' + lock);
  }
  try { return await switchBridge(cfg, options); }
  finally { rmSync(lock, { force: true }); }
}

async function switchBridge(cfg, { targetVersion, python = 'python', chromiumPath = '', ops = {} }) {
  const check = ops.bridgeUpgradeCheck || bridgeUpgradeCheck;
  const install = ops.installBridge || installBridge;
  const start = ops.startBridge || startBridge;
  const stop = ops.stopBridge || stopBridge;
  const write = ops.atomicWrite || atomicWrite;
  const manifest = join(cfg.home, 'bridge', 'install.json');
  const oldManifest = snapshot(manifest);
  const provider = readFileSync(cfg.file, 'utf8');
  const previous = JSON.parse(provider.replace(/^\uFEFF/, ''));
  if (previous.backendDir !== cfg.backendDir) throw new Error('当前桥配置已变更，请重新检查');

  async function ready() {
    const state = await check(cfg, targetVersion);
    if (!state.ready || !state.safeToStop) {
      throw new Error('升级前检查未通过：' + (state.reasons.join(',') || 'bridge_busy'));
    }
    return state;
  }
  function unchanged() {
    if (snapshot(cfg.file) !== provider || snapshot(manifest) !== oldManifest) {
      throw new Error('升级期间配置已变更，已取消切换');
    }
  }
  const initial = await ready();
  if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(targetVersion)) throw new Error('目标版本无效');
  const stageHome = join(cfg.home, 'upgrade-staging', targetVersion + '-' + randomUUID().slice(0, 12));
  const stageDir = join(stageHome, 'bridge', 'muse2api');
  const oldAccounts = join(cfg.backendDir, 'data', 'accounts.json');
  let stageCfg, finalCfg;
  let spawnedPid;
  const onSpawn = pid => { spawnedPid = pid; };
  let oldStopped = false, manifestWritten = false;
  try {
    // Leave the original process serving while pip runs and the copy is tested.
    const installed = install({ home: stageHome, backendDir: stageDir, python, version: targetVersion });
    const next = { backendDir: stageDir, pythonPath: installed.pythonPath, chromiumPath: chromiumPath || cfg.chromiumPath || '' };
    const accounts = snapshot(oldAccounts);
    let expected = initial.accounts;
    if (accounts !== null) {
      const record = JSON.parse(accounts.replace(/^\uFEFF/, ''));
      let encrypted = accounts;
      if (Array.isArray(record)) {
        // Never place an unprotected legacy copy in staging.
        const sealed = protectSecret(JSON.stringify(record), { ...process.env, MUSE_CONNECT_NO_DPAPI: '0' });
        if (!sealed.protected) throw new Error('旧账号加密失败');
        encrypted = json({ schema: 'dsh-muse-connect/accounts/dpapi-user/v1', protected: sealed.protected });
        expected ??= record.length;
      } else if (record?.schema !== 'dsh-muse-connect/accounts/dpapi-user/v1' || !record.protected) {
        throw new Error('旧账号文件无效');
      }
      atomicWrite(join(stageDir, 'data', 'accounts.json'), encrypted);
    } else {
      expected ??= 0;
    }
    const excluded = [portOf(cfg.baseUrl), Number(cfg.cdpPort || 19220)];
    const port = await freePort(excluded);
    const cdpPort = await freePort([...excluded, port]);
    stageCfg = { ...cfg, ...next, home: stageHome, baseUrl: withPort(cfg.baseUrl, port), cdpPort, upgradeProbe: true };
    const stagedCount = verifyAccounts(await start(stageCfg, { onSpawn }), expected);
    const probe = await check(stageCfg, targetVersion);
    if (!probe.ready || !probe.running || !probe.safeToStop) throw new Error('临时桥接口检查失败');
    if (!stop(stageCfg, { expectedPid: spawnedPid }).stopped) throw new Error('升级测试桥未能停止，已取消切换');
    spawnedPid = undefined;
    stageCfg = null;

    const current = await ready();
    unchanged();
    if (current.pid !== initial.pid || current.running !== initial.running || snapshot(oldAccounts) !== accounts) {
      throw new Error('升级期间旧桥或账号已变更，已取消切换');
    }
    if (current.running) {
      if (!stop(cfg, { expectedPid: current.pid }).stopped) throw new Error('旧桥未能停止，已取消切换');
      oldStopped = true;
    }
    if (snapshot(oldAccounts) !== accounts) throw new Error('停止旧桥时账号已变更');
    finalCfg = { ...cfg, ...next };
    const count = verifyAccounts(await start(finalCfg, { onSpawn }), stagedCount);
    const live = await check(finalCfg, targetVersion);
    if (!live.ready || !live.running) throw new Error('切换后桥接口检查失败');
    unchanged();
    // Commit provider.json last. Until then it always points at the old installation.
    write(manifest, json({ ...installed.manifest, backendDir: stageDir, installedAt: new Date().toISOString() }));
    manifestWritten = true;
    write(cfg.file, json({ ...previous, ...next }));
    return { ok: true, switched: true, restartRequired: true, oldBackendDir: cfg.backendDir, backendDir: stageDir,
      bridge: cfg.baseUrl, accounts: count, stagingPort: String(port) };
  } catch (error) {
    const problems = [];
    if (manifestWritten) {
      try {
        if (oldManifest === null) rmSync(manifest, { force: true });
        else atomicWrite(manifest, oldManifest);
      } catch (e) { problems.push('安装清单恢复失败：' + e.message); }
    }
    const attempted = finalCfg || stageCfg;
    if (attempted && spawnedPid) {
      try {
        const result = stop(attempted, { expectedPid: spawnedPid });
        if (result.stillAlive || (!result.stopped && !result.reason)) problems.push('新桥未能停止');
      } catch (e) { problems.push('新桥清理失败：' + e.message); }
    }
    if (oldStopped) {
      try {
        const restored = await start(cfg);
        verifyAccounts(restored, initial.accounts);
      } catch (e) { problems.push('旧桥回滚失败：' + e.message); }
    }
    if (!problems.length) {
      try { rmSync(stageHome, { recursive: true, force: true }); }
      catch (e) { problems.push('临时目录清理失败：' + e.message); }
    }
    if (problems.length) error.message += '；' + problems.join('；');
    throw error;
  }
}
