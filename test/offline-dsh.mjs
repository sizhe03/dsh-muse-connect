// Offline end-to-end regression: real DSH headless loads the dsh-muse-connect bundle and
// executes real DSH tools against a scripted loopback bridge. No Muse/network.
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const long = process.argv.includes('--long');
const fixture = long || process.argv.includes('--fixture');
const structured = process.argv.includes('--structured');
if (structured && fixture) throw new Error('Run the native fixture separately');
const stepIds = new Set();
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const here = dirname(fileURLToPath(import.meta.url));
const project = dirname(here);
const bin = process.env.DSH_LAB_BIN || join(project, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
if (!existsSync(bin)) throw new Error('DSH_LAB_BIN not found: ' + bin);
const nonce = 'N-' + randomBytes(8).toString('hex');
const apiKey = 'm2a_' + randomBytes(16).toString('hex');
const root = mkdtempSync(join(tmpdir(), 'muse-connect-offline-'));
const evidence = { startedAt: new Date().toISOString(), nonce, tools: [], results: [], pass: false };

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', async () => {
    try {
      if (req.headers.authorization !== `Bearer ${apiKey}`) { res.writeHead(401); res.end('unauthorized'); return; }
      if (req.method === 'GET' && req.url === '/pi/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ selected_model: 'auto/auto', default_model: 'auto/auto', available_models: [{ id: 'auto/auto', provider: 'auto', model: 'auto', context_window_tokens: 350000, display_name: 'Auto', preview_model: false }] }));
        return;
      }
      if (req.method === 'POST' && req.url === '/pi/v1/invoke_result') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        evidence.results.push(body);
        const waiter = resultWaiters.get(body.request_id);
        if (waiter) { resultWaiters.delete(body.request_id); waiter(body); }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === 'POST' && req.url === '/pi/v1/turn') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        if (structured) {
          const id = body.prompt.match(/\["call","([0-9a-f-]+)"/)?.[1];
          if (!id || stepIds.has(id) || body.node || body.grace_timeout !== 0) throw Error('invalid structured step');
          stepIds.add(id);
          const probe = body.prompt.match(/OFFLINE-RECEIPT-[A-F0-9]{16}/)?.[0];
          const count = body.prompt.match(/OFFLINE-COUNT-[A-F0-9]{8}:3/)?.[0];
          let plan;
          if (stepIds.size === 1 && body.prompt.includes(nonce)) plan = ['call',id,'dsh_probe',{nonce,tags:['alpha','beta']}];
          else if (stepIds.size === 2 && probe) plan = ['call',id,'dsh_count',{items:[1,2,3]}];
          else if (stepIds.size === 3 && probe && count) plan = ['answer',id,probe+' '+count];
          else throw Error('missing structured tool result or unexpected step');
          res.writeHead(200, {'content-type':'text/event-stream; charset=utf-8'});
          res.write('event: final_text\ndata: '+JSON.stringify({text:JSON.stringify(plan)})+'\n\n');
          res.end('event: done\ndata: {"status":"completed"}\n\n');
          return;
        }
        const commands = body.node?.commands_v2 || {};
        evidence.node = { nodeId: body.node?.node_id || null, commands: Object.keys(commands).sort(), probe: commands.dsh_probe || null, count: commands.dsh_count || null };
        evidence.promptPreview = { chars: String(body.prompt || '').length, hasNode: /device node/i.test(body.prompt || ''), hasProbeCatalog: /- dsh_probe:/.test(body.prompt || ''), hasSystemContext: /offline harness system marker/i.test(body.prompt || '') };
        if (!commands.dsh_probe || !commands.dsh_count) { res.writeHead(400); res.end('missing device commands'); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
        const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const turnId = 'turn-' + randomBytes(4).toString('hex');
        (async () => {
          try {
            send('node', { registered: true, error: null });
            send('session', { type: 'session', change: 'created', session_id: 'offline-session-' + randomBytes(3).toString('hex'), status: 'running' });
            const firstId = randomUUID();
            const first = { turn_id: turnId, request_id: firstId, command: 'dsh_probe', params: { nonce, tags: JSON.stringify(['alpha', 'beta']) }, timeout_ms: 30000 };
            evidence.tools.push(first);
            send('invoke', first);
            const r1 = await waitForResult(firstId);
            send('invoke_ack', { request_id: firstId, response: { resolved: true, submission_status: 'completed' } });
            if (!r1.ok || !String(r1.payload?.result || '').startsWith('OFFLINE-RECEIPT-')) throw new Error('first tool result invalid');
            if (fixture) {
              evidence.checks = [];
              evidence.limits = {hard:body.timeout,idle:body.idle_timeout};
              const started = performance.now();
              for (const op of ['inspect','test','fix-add','test','fix-double','test']) {
                if(long) await pause(51000);
                if(res.destroyed) return;
                const request_id=randomUUID();
                const call={turn_id:turnId,request_id,command:'dsh_fixture',params:{op},timeout_ms:30000};
                evidence.tools.push(call);
                send('invoke',call);
                const r=await waitForResult(request_id);
                if(!r.ok || r.turn_id!==turnId)throw Error('fixture result missing');
                const value=r.payload.result;
                if(op==='test'){
                  const check=JSON.parse(value);
                  const failures=2-evidence.checks.length;
                  if(check.failed!==failures||check.passed!==2-failures||check.exit!==Number(failures>0)||!check.testsUnchanged) throw Error('unexpected fixture verdict');
                  evidence.checks.push(check);
                }
                send('invoke_ack',{request_id,response:{resolved:true,submission_status:'completed'}});
                console.log('FIXTURE_STEP',JSON.stringify({op,elapsedMs:Math.round(performance.now()-started),...(op==='test'?evidence.checks.at(-1):{})}));
              }
              evidence.activeMs=Math.round(performance.now()-started);
            }
            const secondId = randomUUID();
            const second = { turn_id: turnId, request_id: secondId, command: 'dsh_count', params: { items: JSON.stringify([1, 2, 3]) }, timeout_ms: 30000 };
            evidence.tools.push(second);
            send('invoke', second);
            const r2 = await waitForResult(secondId);
            send('invoke_ack', { request_id: secondId, response: { resolved: true, submission_status: 'completed' } });
            if (!r2.ok || !/^OFFLINE-COUNT-[A-F0-9]+:3$/.test(String(r2.payload?.result || ''))) throw new Error('second tool result invalid');
            const finalText = `Offline Muse bridge complete. ${r1.payload.result} ${r2.payload.result}`;
            evidence.finalText = finalText;
            send('text', { delta: finalText });
            send('final_text', { text: finalText });
            send('done', { status: 'completed', turn_id: turnId, session_id: 'offline-session' });
            res.end();
          } catch (error) { try { send('error', { code: 'offline_mock_error', message: String(error?.message || error) }); res.end(); } catch {} }
        })();
        return;
      }
      res.writeHead(404); res.end('not found');
    } catch (error) { try { res.writeHead(500); res.end(String(error?.message || error)); } catch {} }
  });
});
const resultWaiters = new Map();
const waitForResult = id => new Promise(resolve => resultWaiters.set(id, resolve));

let child;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const home = join(root, 'home'), data = join(root, 'data'), records = join(root, 'records'), cwd = join(root, 'workspace');
  for (const d of [home, data, records, cwd]) mkdirSync(d, { recursive: true });
  const env = { ...process.env, DSH_HOME: home, MUSE_CONNECT_HOME: data, MUSE_CONNECT_DEBUG: '1', DSH_OFFLINE_RECORD_DIR: records, DSH_OFFLINE_NONCE: nonce, NO_PROXY: '127.0.0.1' };
  delete env.MUSE_CONNECT_CONFIG;
  // Exercise the installed default in structured mode and opt in for device fixtures.
  if (structured) delete env.MUSE_CONNECT_TOOL_TRANSPORT;
  else env.MUSE_CONNECT_TOOL_TRANSPORT = 'native';
  delete env.MUSE_CONNECT_BRIDGE_URL; delete env.MUSE_CONNECT_BRIDGE_KEY;
  const options = { env, cwd, windowsHide: true, encoding: 'utf8' };
  writeFileSync(join(data, 'provider.json'), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, apiKey, provider: 'muse', displayName: 'Muse（个人版）' }, null, 2));
  execFileSync(process.execPath, [bin, 'headless', '--dump-default-config'], options);
  const profile = join(home, 'profiles', 'headless');
  const modules = join(profile, 'node_modules');
  const installed = join(modules, 'dsh-muse-connect');
  mkdirSync(installed, { recursive: true });
  for (const name of ['index.js', 'client.js', 'setup.js', 'package.json', 'cordis.patch.yml', 'run.mjs']) copyFileSync(join(project, name), join(installed, name));
  cpSync(join(project, 'src'), join(installed, 'src'), { recursive: true });
  const manifestFile = join(profile, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  manifest.dependencies = { ...(manifest.dependencies || {}), 'dsh-muse-connect': 'file:./node_modules/dsh-muse-connect' };
  manifest.dsh ||= {}; manifest.dsh.profile ||= {}; manifest.dsh.profile.bundles ||= [];
  if (!manifest.dsh.profile.bundles.includes('dsh-muse-connect')) manifest.dsh.profile.bundles.push('dsh-muse-connect');
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  const probe = join(modules, 'muse-offline-probe'); mkdirSync(probe, { recursive: true });
  copyFileSync(join(here, 'fixtures', 'probe-tool.js'), join(probe, fixture ? 'basic.js' : 'index.js'));
  copyFileSync(join(here, 'fixtures', 'probe-tool-package.json'), join(probe, 'package.json'));
  if (fixture) {
    copyFileSync(join(here,'fixtures','durability.js'),join(probe,'durability.js'));
    writeFileSync(join(probe,'index.js'), `
      import { join } from 'node:path';
      import { apply as basic, inject } from './basic.js';
      import { installFixture } from './durability.js';
      export { inject };
      export function apply(ctx) {
        basic(ctx);
        installFixture(ctx, join(process.env.DSH_OFFLINE_RECORD_DIR, 'fixture'));
      }
    `);
  }
  const patch = join(root, 'offline.yml');
  writeFileSync(patch, [
    '- id: session-title-llm', '  disabled: true',
    '- id: agent-default-model', '  config:', '    provider: muse', '    model: auto/auto',
    '- insert:', '    - id: muse-offline-probe', '      name: muse-offline-probe',
    '- id: permission', '  config:', '    defaultPreset: read-only', '    presets:', '      read-only: { sandbox: read-only, approval: ask }', '',
  ].join('\n'));
  const prompt = `Offline harness system marker. Run the Muse device tool-chain verification with nonce ${nonce}.`;
  const started = Date.now();
  child = spawn(process.execPath, [bin, 'headless', '--patch', patch, '--json', '--permission-mode', 'read-only', prompt], { env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => stdout += b); child.stderr.on('data', b => stderr += b);
  const timer = setTimeout(() => { evidence.timeout = true; try { child.kill(); } catch {} }, long ? 390000 : 30000);
  const [code, signal] = await once(child, 'close').finally(() => clearTimeout(timer));
  evidence.exitCode = code; evidence.signal = signal || null; evidence.durationMs = Date.now() - started;
  evidence.stdoutEvents = stdout.trim().split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return { type: 'unparsed', raw: l.slice(0, 200) }; } });
  evidence.stderrTail = stderr.slice(-1200);
  const probeRecord = existsSync(join(records, 'probe.json')) ? JSON.parse(readFileSync(join(records, 'probe.json'), 'utf8')) : null;
  const countRecord = existsSync(join(records, 'count.json')) ? JSON.parse(readFileSync(join(records, 'count.json'), 'utf8')) : null;
  evidence.executions = { probe: probeRecord, count: countRecord };
  const calls = evidence.stdoutEvents.filter(e => e.type === 'tool_call');
  const results = evidence.stdoutEvents.filter(e => e.type === 'tool_result');
  const finalEvent = evidence.stdoutEvents.findLast(e => e.type === 'final');
  evidence.finalText = finalEvent?.text || '';
  const expected=fixture?8:2;
  const receipts=(stderr.match(/\[dsh-muse-connect\] invoke_ack /g)||[]).length;
  evidence.structuredSteps = stepIds.size;
  evidence.pass = structured ? Boolean(code === 0 && !evidence.timeout && stepIds.size === 3 &&
    receipts === 0 && evidence.results.length === 0 && calls.length === 2 && results.length === 2 &&
    probeRecord && countRecord && probeRecord.callId === calls[0].callId && countRecord.callId === calls[1].callId &&
    probeRecord.callId !== countRecord.callId && probeRecord.args.tags?.join(',') === 'alpha,beta' &&
    countRecord.args.items.join(',') === '1,2,3' && finalEvent?.reason?.kind === 'completed' &&
    evidence.finalText === probeRecord.receipt+' '+countRecord.receipt+':3') :
    Boolean(receipts===expected && (!long || evidence.activeMs>300000) &&
    (!fixture || (evidence.checks?.length===3 && evidence.limits.hard===1800)) &&
    evidence.tools.length===expected && evidence.tools.every((tool,i)=>tool.request_id===calls[i]?.callId && tool.request_id===evidence.results[i]?.request_id) &&
    code === 0 && !evidence.timeout && probeRecord && countRecord && calls.length === expected && results.length === expected &&
    calls[0].callId === evidence.tools[0]?.request_id && calls.at(-1).callId === evidence.tools.at(-1)?.request_id &&
    calls[0].input?.tags?.join(',') === 'alpha,beta' && calls.at(-1).input?.items?.length === 3 &&
    evidence.results.length === expected && evidence.results.every(r => r.ok === true) &&
    evidence.finalText.includes(probeRecord.receipt) && evidence.finalText.includes(countRecord.receipt) &&
    finalEvent?.reason?.kind === 'completed');
  console.log('OFFLINE_SUMMARY', JSON.stringify({ pass: evidence.pass, receipts, checks:evidence.checks, activeMs:evidence.activeMs, limits:evidence.limits, durationMs: evidence.durationMs, exitCode: code, registeredCommands: evidence.node?.commands, toolCalls: calls.map(c => c.tool), toolResults: results.map(r => r.status), finalText: evidence.finalText, stderrTail: evidence.stderrTail }));
  if (!evidence.pass) {
    console.error('DEBUG events', JSON.stringify(evidence.stdoutEvents.map(e => ({ type: e.type, phase: e.phase, tool: e.tool, status: e.status, error: e.error, reason: e.reason })).slice(-30)));
  }
} catch (error) {
  evidence.error = String(error?.stack || error).slice(0, 2000);
  console.error('OFFLINE_ERROR', evidence.error);
} finally {
  try { server.close(); } catch {}
  try { if (root && basename(root).startsWith('muse-connect-offline-')) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  writeFileSync(process.env.DSH_OFFLINE_SUMMARY_PATH || join(here, 'last-offline-summary.json'), JSON.stringify(evidence, null, 2));
  if (!evidence.pass) process.exitCode = 1;
}
