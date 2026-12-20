#!/usr/bin/env node
// Alpha account importer: opens an isolated Chrome profile, waits for the user to sign in
// to muse.ai, imports that profile's muse.ai cookies into the local loopback bridge, and
// closes the browser. Cookie values are never printed or written by this script.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const cdpPort = Number(flag('--port', '19231'));
const timeoutSec = Math.max(30, Number(flag('--timeout', '300')));
const chrome = flag('--chrome', process.env.MUSE_CONNECT_CHROME || [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
].find(p => existsSync(p)) || '');
if (!chrome) throw new Error('Chrome/Edge not found; pass --chrome <path>');
const cfg = loadConfig();
const profile = join(cfg.home, 'login-profile');
mkdirSync(profile, { recursive: true });
const child = spawn(chrome, [`--remote-debugging-port=${cdpPort}`, `--user-data-dir=${profile}`, '--incognito', '--no-first-run', '--no-default-browser-check', '--new-window', 'https://muse.ai/'], { stdio: 'ignore', detached: false });
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function cdpCall(url, method, params = {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', () => reject(new Error('CDP connection failed')), { once: true }); });
  try {
    const id = 1;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP call timeout')), 15000);
      ws.addEventListener('message', ev => { const msg = JSON.parse(ev.data); if (msg.id === id) { clearTimeout(timer); msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result); } });
      ws.send(JSON.stringify({ id, method, params }));
    });
    return result;
  } finally { try { ws.close(); } catch {} }
}
let imported = false;
try {
  console.log('已打开隔离 Chrome。请在该窗口登录 muse.ai；登录成功后脚本会自动导入并关闭浏览器。');
  const deadline = Date.now() + timeoutSec * 1000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error('登录窗口提前关闭');
    try {
      const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json`)).json();
      const page = targets.find(t => t.type === 'page' && t.url.startsWith('https://muse.ai'));
      if (page?.webSocketDebuggerUrl) {
        const { cookies } = await cdpCall(page.webSocketDebuggerUrl, 'Network.getAllCookies');
        const out = {}, expires = {};
        for (const c of cookies || []) {
          const domain = String(c.domain || '').replace(/^\./, '');
          if (domain !== 'muse.ai' && !domain.endsWith('.muse.ai')) continue;
          if (!c.name || !c.value) continue;
          out[c.name] = c.value;
          if (Number.isFinite(c.expires) && c.expires > 0) expires[c.name] = Math.trunc(c.expires);
        }
        // muse2api treats hatch_sess as the required login cookie; hatch_vml is issued
        // on demand when the session is renewed, so a fresh profile may not have it yet.
        if (out.hatch_sess) {
          const res = await fetch(`${cfg.baseUrl}/admin/accounts`, { method: 'POST', headers: { authorization: `Bearer ${cfg.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ label: flag('--label', 'muse-account'), cookies: out, expires }) });
          const body = await res.json();
          if (!res.ok) throw new Error(`bridge import HTTP ${res.status}`);
          console.log(JSON.stringify({ imported: body.count, cookies: Object.keys(out).length, essential: ['hatch_sess'], warning: Boolean(body.warning) }));
          imported = true;
          break;
        }
      }
    } catch (error) { if (String(error.message).startsWith('bridge import')) throw error; }
    await sleep(1000);
  }
  if (!imported) throw new Error(`等待登录超时（${timeoutSec} 秒）`);
} catch (error) {
  console.error('登录导入失败，请检查隔离浏览器、桥状态和登录时限。');
  process.exitCode = 1;
} finally {
  try { const ver = await (await fetch(`http://127.0.0.1:${cdpPort}/json/version`)).json(); if (ver.webSocketDebuggerUrl) await cdpCall(ver.webSocketDebuggerUrl, 'Browser.close').catch(() => {}); } catch {}
  await sleep(800);
  try { if (child.exitCode === null) child.kill(); } catch {}
}
