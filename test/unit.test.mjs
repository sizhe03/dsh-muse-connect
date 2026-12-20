import test from 'node:test';
import assert from 'node:assert/strict';
import { toolsToCommands, decodeToolArguments, fitToolBudget, encodeToolName, toolCatalogForPrompt } from '../src/tool-schema.js';
import { buildMusePrompt, textOf } from '../src/prompt.js';

test('tool schema maps primitive types and JSON-encodes arrays and objects', () => {
  const tools = [
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string', description: 'File path' }, limit: { type: 'integer' } }, required: ['path'] } },
    { name: 'batch', description: 'Batch work', parameters: { type: 'object', properties: { items: { type: 'array', items: { type: 'string' } }, options: { type: 'object', properties: { deep: { type: 'boolean' } } }, dry: { type: 'boolean' } }, required: ['items'] } },
    { name: 'odd name/tool', description: 'Encoded name', parameters: { type: 'object', properties: {} } },
  ];
  const { commands, entries } = toolsToCommands(tools, { timeoutMs: 45000 });
  assert.deepEqual(commands.read.required.path, { type: 'string', description: 'File path' });
  assert.equal(commands.read.optional.limit.type, 'number');
  assert.equal(commands.batch.required.items.type, 'string');
  assert.match(commands.batch.required.items.description, /JSON-encoded array/);
  assert.equal(commands.batch.optional.options.type, 'string');
  assert.equal(commands.batch.optional.dry.type, 'boolean');
  assert.equal(commands.read.timeout_ms, 45000);
  const gatewayBudget = toolsToCommands([{ name: 'pwsh', parameters: { type: 'object', properties: {} }, timeoutMs: 120000 }], { timeoutMs: 300000 });
  assert.equal(gatewayBudget.commands.pwsh.timeout_ms, 315000, 'gateway wait must exceed the DSH tool promotion budget');
  const encoded = encodeToolName('odd name/tool');
  assert.ok(entries.has(encoded));
  assert.equal(decodeToolArguments('batch', { items: '["a","b"]', options: '{"deep":true}' }, entries).arguments, JSON.stringify({ items: ['a', 'b'], options: { deep: true } }));
  assert.equal(decodeToolArguments('read', { path: 'a.txt', limit: 3 }, entries).name, 'read');
  assert.throws(() => decodeToolArguments('batch', { items: '[broken' }, entries), /not valid JSON/);
  assert.match(toolCatalogForPrompt(tools), /- read: Read a file/);
});

test('promotion-capable tools return a background job before the gateway deadline', () => {
  const tools = [{ name: 'pwsh', parameters: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number' }, run_in_background: { type: 'boolean' } }, required: ['command'] } }];
  const { entries } = toolsToCommands(tools, { timeoutMs: 300000 });
  const decoded = args => decodeToolArguments('pwsh', { command: 'Start-Sleep 135', ...args }, entries);
  assert.equal(JSON.parse(fitToolBudget('pwsh', decoded({}), entries, 120000).arguments).timeoutMs, 110000);
  assert.equal(JSON.parse(fitToolBudget('pwsh', decoded({ timeoutMs: 150000 }), entries, 120000).arguments).timeoutMs, 110000);
  assert.equal(JSON.parse(fitToolBudget('pwsh', decoded({ timeoutMs: 30000 }), entries, 120000).arguments).timeoutMs, 30000);
  assert.equal(JSON.parse(fitToolBudget('pwsh', decoded({ run_in_background: true }), entries, 120000).arguments).timeoutMs, undefined);
  const read = toolsToCommands([{ name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }], { timeoutMs: 300000 });
  const call = decodeToolArguments('read', { path: 'a.txt' }, read.entries);
  assert.equal(fitToolBudget('read', call, read.entries, 120000).arguments, call.arguments, 'ordinary tools are untouched');
});

test('prompt carries harness context, tool catalog and current user request', () => {
  const opts = {
    system: 'Harness system rules.',
    tools: [{ name: 'read', description: 'Read a file' }],
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'System block.' }] },
      { role: 'user', content: [{ type: 'text', text: 'Earlier question' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }] },
      { role: 'user', content: [{ type: 'text', text: 'Current task' }] },
    ],
  };
  const prompt = buildMusePrompt(opts, { nodeId: 'node-1', nodeDisplayName: 'DSH Test Node', toolCatalog: '- read: Read a file', maxHistoryChars: 1000, maxSystemChars: 1000 });
  assert.match(prompt, /node_id node-1/);
  assert.match(prompt, /Available DSH device commands:\n- read: Read a file/);
  assert.match(prompt, /Harness system rules\./);
  assert.match(prompt, /Earlier question/);
  assert.match(prompt, /Current task/);
  assert.equal(textOf([{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'ignored' }, { type: 'text', text: 'b' }]), 'ab');
});
