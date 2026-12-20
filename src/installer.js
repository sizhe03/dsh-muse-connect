// Self-contained bridge installation from the vendored, pinned patched snapshot.
import { spawnSync } from 'node:child_process';
import { copyFileSync, lstatSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BRIDGE_SOURCE = {
  muse2api: { url: 'https://github.com/czg86389-hub/muse2api', commit: '3db24a118e619b203bf1b18a8fbe27ef19170325' },
  piMuse: { url: 'https://github.com/thoitiettxl-cyber/pi-muse', commit: 'b56f7b26a483db26ffa2b5bec0db04cf29dd8e5e' },
};

export function vendorDir() {
  return fileURLToPath(new URL('../vendor/bridge/muse2api', import.meta.url));
}

export function venvPython(venvDir, platform = process.platform) {
  return platform === 'win32' ? win32.join(venvDir, 'Scripts', 'python.exe') : posix.join(venvDir, 'bin', 'python');
}

function step(command, args, { cwd, env = process.env, label } = {}) {
  const res = spawnSync(command, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (res.error) throw new Error(`${label || command} 无法启动：${res.error.message}`);
  if (res.status !== 0) throw new Error(`${label || command} 失败，退出码 ${res.status}`);
  return res;
}

/**
 * Copy the vendored bridge into a fresh backend directory, create its venv, install
 * requirements and write an owner-only install manifest. A failed install removes the
 * directory it created so the operator can retry cleanly.
 */
export function installBridge({ home, backendDir, python = 'python', installDeps = true, version = '0.0.0' }) {
  if (process.platform !== 'win32') throw new Error('内置桥需要 Windows 用户 DPAPI 加密账号，当前平台不支持安装。');
  const source = vendorDir();
  if (!existsSync(join(source, 'app.py')) || !existsSync(join(source, 'requirements.txt'))) {
    throw new Error(`内置桥源码不完整：${source}`);
  }
  const target = resolve(backendDir || join(home, 'bridge', 'muse2api'));
  if (existsSync(target)) {
    if (readdirSync(target).length) throw new Error(`安装目录已存在且非空：${target}；请使用新的目录或先手动移除旧目录`);
    rmSync(target, { recursive: true, force: true });
  }
  mkdirSync(dirname(target), { recursive: true });
  let created = false;
  try {
    console.log('[bridge install] 复制内置桥源码到', target);
    mkdirSync(target);
    created = true;
    // A developer checkout may include runtime accounts, backups and logs.
    const files = ['app.py', 'store.py', 'account_vault.py', 'diagnostics.py', 'config.py', 'engine.py', 'cdp.py',
      'generation_timing.py', 'proxy.py', 'pi_host.py', 'pi_native.py', 'pi_media.py', 'thumbnails.py',
      'admin.html', 'requirements.txt', 'requirements.in', 'LICENSE', 'README.md', 'version.json'];
    for (const name of files) {
      const path = join(source, name);
      if (!lstatSync(path).isFile()) throw new Error('Unexpected bridge file: ' + name);
      copyFileSync(path, join(target, name));
    }
    const venvDir = join(target, 'venv');
    console.log('[bridge install] 创建 Python 虚拟环境');
    step(python, ['-m', 'venv', venvDir], { label: `创建虚拟环境（${python}）` });
    const py = venvPython(venvDir);
    if (!existsSync(py)) throw new Error(`虚拟环境 Python 未生成：${py}`);
    if (installDeps) {
      console.log('[bridge install] 安装 requirements.txt（pip 输出随后）');
      step(py, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--require-hashes', '--only-binary=:all:', '-r', join(target, 'requirements.txt')], { cwd: target, label: 'pip install' });
    } else {
      console.log('[bridge install] 已指定 --no-deps，跳过 pip install');
    }
    const manifest = {
      schema: 'dsh-muse-connect/bridge-install/v1', version, installedAt: new Date().toISOString(),
      backendDir: target, pythonPath: py, venvDir, dependenciesInstalled: Boolean(installDeps), source: BRIDGE_SOURCE,
    };
    const manifestDir = join(home, 'bridge'); mkdirSync(manifestDir, { recursive: true });
    const installFile = join(manifestDir, 'install.json');
    writeFileSync(installFile, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    return { backendDir: target, pythonPath: py, venvDir, installFile, manifest };
  } catch (error) {
    if (created) { try { rmSync(target, { recursive: true, force: true }); } catch {} }
    throw error;
  }
}
