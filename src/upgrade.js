import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { installBridge } from './installer.js';
import { protectSecret } from './dpapi.js';
import { bridgeUpgradeCheck, startBridge, stopBridge, pidAlive, readPid } from './bridge.js';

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
    writeFileSync(temp, bytes, { mode: 0o600, flush: true });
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

const digest = value => createHash('sha256').update(value).digest('hex');
const journalPath = cfg => join(cfg.home, 'bridge-upgrade.json');

// An OS-owned guard vanishes on process death, including during recovery.
async function exclusive(cfg, run) {
  if (process.platform !== 'win32') throw new Error('需要 Windows 用户 DPAPI');
  const guard = createServer(socket => socket.destroy());
  const name = digest(resolve(cfg.home).toLowerCase());
  await new Promise((ok, fail) => {
    guard.once('error', () => fail(new Error('升级锁已被占用，请等待当前操作结束')));
    guard.listen('\\\\.\\pipe\\dsh-muse-upgrade-' + name, ok);
  });
  try { return await run(); }
  finally { await new Promise(done => guard.close(done)); }
}

export function upgradeBridge(cfg, options = {}) {
  return exclusive(cfg, () => lockedUpgrade(cfg, options));
}

async function lockedUpgrade(cfg, options) {
  if (existsSync(journalPath(cfg))) throw new Error('上次升级中断，请先运行 bridge recover');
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
  const journal = { schema: 1, providerHash: digest(provider), oldManifest, oldRunning: initial.running,
    oldBackend: cfg.backendDir, stageHome, accounts: initial.accounts, baseUrl: cfg.baseUrl };
  function save(phase, pid = null) {
    Object.assign(journal, { phase, pid });
    atomicWrite(journalPath(cfg), json(journal));
  }
  const onSpawn = pid => { spawnedPid = pid; save(journal.phase, pid); };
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
    journal.port = port;
    save('probe');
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
    save('stopping');
    if (current.running) {
      if (!stop(cfg, { expectedPid: current.pid }).stopped) throw new Error('旧桥未能停止，已取消切换');
      oldStopped = true;
    }
    if (snapshot(oldAccounts) !== accounts) throw new Error('停止旧桥时账号已变更');
    finalCfg = { ...cfg, ...next };
    save('switching');
    const count = verifyAccounts(await start(finalCfg, { onSpawn }), stagedCount);
    const live = await check(finalCfg, targetVersion);
    if (!live.ready || !live.running) throw new Error('切换后桥接口检查失败');
    unchanged();
    // Commit provider.json last. Until then it always points at the old installation.
    const nextManifest = json({ ...installed.manifest, backendDir: stageDir, installedAt: new Date().toISOString() });
    const nextProvider = json({ ...previous, ...next });
    journal.nextHash = digest(nextProvider);
    journal.manifestHash = digest(nextManifest);
    save('committing', spawnedPid);
    write(manifest, nextManifest);
    manifestWritten = true;
    write(cfg.file, nextProvider);
    // Once provider.json is committed, a cleanup failure must never roll back the live bridge.
    try { rmSync(journalPath(cfg), { force: true }); } catch { /* recover verifies both files */ }
    return { ok: true, switched: true, restartRequired: true, oldBackendDir: cfg.backendDir, backendDir: stageDir,
      bridge: cfg.baseUrl, accounts: count, stagingPort: String(port) };
  } catch (error) {
    const problems = [];
    let newStopped = true;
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
        if (result.stillAlive || (!result.stopped && !result.reason)) { newStopped = false; problems.push('新桥未能停止'); }
      } catch (e) { newStopped = false; problems.push('新桥清理失败：' + e.message); }
    }
    if (oldStopped && newStopped) {
      try {
        const restored = await start(cfg);
        verifyAccounts(restored, initial.accounts);
      } catch (e) { problems.push('旧桥回滚失败：' + e.message); }
    }
    if (!problems.length) {
      try { rmSync(stageHome, { recursive: true, force: true }); }
      catch (e) { problems.push('临时目录清理失败：' + e.message); }
    }
    if (!problems.length) rmSync(journalPath(cfg), { force: true });
    if (problems.length) error.message += '；' + problems.join('；');
    throw error;
  }
}

export function recoverBridge(cfg, { ops = {} } = {}) {
  return exclusive(cfg, async () => {
    const lock = join(cfg.home, 'bridge-upgrade.lock');
    const owner = snapshot(lock);
    if (owner !== null && (!/^[1-9]\d*$/.test(owner.trim()) || !Number.isSafeInteger(+owner) || pidAlive(+owner)))
      throw new Error('升级锁仍在使用或无法确认归属');
    const path = journalPath(cfg);
    const raw = snapshot(path);
    if (raw === null) {
      if (owner !== null) rmSync(lock);
      return { ok: true, action: owner === null ? 'none' : 'stale_lock_removed' };
    }
    const j = JSON.parse(raw);
    const stage = j.stageHome;
    if (j.schema !== 1 || typeof stage !== 'string' || dirname(stage) !== join(cfg.home, 'upgrade-staging')
        || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?-[a-f0-9]{8}-[a-f0-9]{3}$/.test(stage.slice(dirname(stage).length + 1))
        || !['probe', 'stopping', 'switching', 'committing'].includes(j.phase) || j.baseUrl !== cfg.baseUrl
        || (j.pid !== null && (!Number.isSafeInteger(j.pid) || j.pid <= 0))
        || typeof j.oldRunning !== 'boolean' || (j.oldManifest !== null && typeof j.oldManifest !== 'string')
        || !Number.isInteger(j.port) || j.port <= 0 || j.port > 65535 || j.port === portOf(cfg.baseUrl))
      throw new Error('升级记录无效或桥地址不匹配');
    const manifest = join(cfg.home, 'bridge', 'install.json');
    const current = snapshot(manifest);
    const provider = digest(readFileSync(cfg.file, 'utf8'));
    const committed = provider === j.nextHash;
    const next = join(stage, 'bridge', 'muse2api');
    const newManifest = current !== null && digest(current) === j.manifestHash;
    if (committed ? (!newManifest || cfg.backendDir !== next) :
        (provider !== j.providerHash || cfg.backendDir !== j.oldBackend || (current !== j.oldManifest && !newManifest)))
      throw new Error('配置或安装清单已被修改，保留升级记录');
    const check = ops.bridgeUpgradeCheck || bridgeUpgradeCheck;
    const inspect = c => check(c, undefined, { recovering: true });
    if (!committed) {
      const probe = j.phase === 'probe';
      const candidate = { ...cfg, backendDir: next, ...(probe ? { home: stage, baseUrl: withPort(cfg.baseUrl, j.port) } : {}) };
      if (j.pid && pidAlive(j.pid)) {
        if (readPid(candidate.home) !== j.pid) throw new Error('桥进程归属已变化，保留升级记录');
        const status = await inspect(candidate);
        if (!status.safeToStop || status.pid !== j.pid) throw new Error('新桥忙或状态未知，保留升级记录');
        const stopped = (ops.stopBridge || stopBridge)(candidate, { expectedPid: j.pid });
        if (!stopped.stopped) throw new Error('未能停止候选桥');
      } else if ((probe || j.phase === 'switching') && !j.pid && pidAlive(readPid(candidate.home))) {
        throw new Error('候选桥进程未登记，拒绝自动切换');
      }
      if (newManifest) {
        if (j.oldManifest === null) rmSync(manifest);
        else atomicWrite(manifest, j.oldManifest);
      }
    }
    if (committed || j.oldRunning) {
      const status = await inspect(cfg);
      if (!status.running) {
        if (!status.ready) throw new Error('无法安全重启桥，请检查端口和账号文件');
        verifyAccounts(await (ops.startBridge || startBridge)(cfg), j.accounts);
      } else if (j.accounts != null && status.accounts !== j.accounts) {
        throw new Error('恢复后账号数量不一致，保留升级记录');
      }
    }
    rmSync(path);
    rmSync(lock, { force: true });
    return { ok: true, action: committed ? 'kept_new' : 'kept_old', backendDir: cfg.backendDir };
  });
}
