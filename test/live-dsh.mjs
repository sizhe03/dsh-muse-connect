// Live regression for the product bundle: real DSH headless + real personal Muse through the
// local pi-native bridge. Requires a logged-in account imported into the bridge and a provider.json.
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';

const here = dirname(fileURLToPath(import.meta.url));
const project = dirname(here);
const bin = process.env.DSH_LAB_BIN || join(project, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!existsSync(bin)) throw new Error('DSH_LAB_BIN not found');
if (!process.env.MUSE_CONNECT_HOME) throw new Error('set MUSE_CONNECT_HOME to the isolated provider data directory');
const nonce = 'N-' + randomBytes(8).toString('hex');
const runId = new Date().toISOString().replace(/[:.]/g, '-');
const evidenceDir = join(here, 'live-evidence', runId);
mkdirSync(evidenceDir, { recursive: true });
const root = mkdtempSync(join(tmpdir(), 'muse-connect-live-'));
const summary = { runId, nonce, startedAt: new Date().toISOString(), evidenceDir, pass: false };
let child;
try {
  const home = join(root, 'home'), cwd = join(root, 'workspace'); mkdirSync(home, { recursive: true }); mkdirSync(cwd, { recursive: true });
  const env = { ...process.env, DSH_HOME: home, DSH_OFFLINE_RECORD_DIR: evidenceDir, DSH_OFFLINE_NONCE: nonce, MUSE_CONNECT_DEBUG: '1', NO_PROXY: '127.0.0.1' };
  const options = { env, cwd, windowsHide: true, encoding: 'utf8' };
  execFileSync(process.execPath, [bin, 'headless', '--dump-default-config'], options);
  const profile = join(home, 'profiles', 'headless');
  const modules = join(profile, 'node_modules');
  const installed = join(modules, 'dsh-muse-connect'); mkdirSync(installed, { recursive: true });
  for (const name of ['index.js', 'client.js', 'setup.js', 'package.json', 'cordis.patch.yml', 'run.mjs']) copyFileSync(join(project, name), join(installed, name));
  cpSync(join(project, 'src'), join(installed, 'src'), { recursive: true });
  const manifestFile = join(profile, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.dependencies = { ...(manifest.dependencies || {}), 'dsh-muse-connect': 'file:./node_modules/dsh-muse-connect' };
  manifest.dsh ||= {}; manifest.dsh.profile ||= {}; manifest.dsh.profile.bundles ||= [];
  if (!manifest.dsh.profile.bundles.includes('dsh-muse-connect')) manifest.dsh.profile.bundles.push('dsh-muse-connect');
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const probe = join(modules, 'muse-offline-probe'); mkdirSync(probe, { recursive: true });
  copyFileSync(join(here, 'fixtures', 'probe-tool.js'), join(probe, 'index.js'));
  copyFileSync(join(here, 'fixtures', 'probe-tool-package.json'), join(probe, 'package.json'));
  const patch = join(root, 'live.yml');
  writeFileSync(patch, [
    '- id: session-title-llm', '  disabled: true',
    '- id: agent-default-model', '  config:', '    provider: muse', '    model: auto/auto',
    '- insert:', '    - id: muse-offline-probe', '      name: muse-offline-probe',
    '- id: permission', '  config:', '    defaultPreset: read-only', '    presets:', '      read-only: { sandbox: read-only, approval: ask }', '',
  ].join('\n'));
  const prompt = `Run the single dsh_probe tool with nonce ${nonce} and report only the receipt it returns.`;
  summary.prompt = prompt;
  const started = Date.now();
  child = spawn(process.execPath, [bin, 'headless', '--patch', patch, '--json', '--permission-mode', 'read-only', prompt], { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  const timer = setTimeout(() => { summary.timeout = true; try { child.kill(); } catch {} }, 330000);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  summary.durationSeconds = Math.round((Date.now() - started) / 100) / 10;
  summary.exitCode = code; summary.signal = signal || null;
  const acknowledgements = [...stderr.matchAll(/\[dsh-muse-connect\] invoke_ack\s+\{\s*requestId:\s*['"]([^'"]+)['"],\s*response:\s*\{\s*resolved:\s*true\b/g)];
  const events = stdout.trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { type: 'unparsed', raw: l.slice(0, 200) }; } });
  const calls = events.filter(e => e.type === 'tool_call');
  const results = events.filter(e => e.type === 'tool_result');
  const final = events.findLast(e => e.type === 'final');
  const recordFile = join(evidenceDir, 'probe.json');
  const probeRecord = existsSync(recordFile) ? JSON.parse(readFileSync(recordFile, 'utf8')) : null;
  summary.toolCalls = calls.map(c => ({ tool: c.tool, callId: c.callId }));
  summary.toolResults = results.map(r => ({ callId: r.callId, status: r.status }));
  summary.probeExecuted = Boolean(probeRecord);
  summary.acknowledged = Boolean(probeRecord && acknowledgements.length === 1 && acknowledgements[0][1] === probeRecord.callId);
  summary.receiptPrefix = probeRecord ? probeRecord.receipt.slice(0, 18) + '…' : null;
  summary.callIdMatches = Boolean(probeRecord && probeRecord.args?.nonce === nonce
    && calls.length === 1 && calls[0].tool === 'dsh_probe' && calls[0].callId === probeRecord.callId
    && results.length === 1 && results[0].callId === probeRecord.callId);
  summary.finalContainsReceipt = Boolean(probeRecord && final?.text?.includes(probeRecord.receipt));
  summary.completed = final?.reason?.kind === 'completed';
  summary.transport = loadConfig(env).toolTransport;
  const plans = [...stderr.matchAll(/\[dsh-muse-connect\] structured_call\s+\{\s*id:\s*['"]([^'"]+)['"]/g)];
  summary.structuredVerified = Boolean(probeRecord && plans.length === 1 && plans[0][1] === probeRecord.callId && acknowledgements.length === 0);
  const delivered = summary.transport === 'structured' ? summary.structuredVerified : summary.acknowledged;
  summary.pass = Boolean(code === 0 && !summary.timeout && probeRecord && delivered && summary.callIdMatches && summary.finalContainsReceipt && summary.completed && summary.toolResults.length === 1 && summary.toolResults[0].status === 'completed');
  console.log('LIVE_SUMMARY', JSON.stringify(summary));
} catch (error) {
  summary.error = error?.code || 'live_test_failed';
  console.error('LIVE_ERROR', summary.error);
} finally {
  try { if (root && basename(root).startsWith('muse-connect-live-')) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }); } catch {}
  writeFileSync(join(evidenceDir, 'summary.json'), JSON.stringify(summary, null, 2));
  if (!summary.pass) process.exitCode = 1;
}
