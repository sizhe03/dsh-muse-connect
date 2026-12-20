// Test-only DSH tools loaded in an isolated offline profile. No real side effects.
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import assert from 'node:assert/strict';

export const inject = ['tools', 'llm'];
export function apply(ctx) {
  const dir = process.env.DSH_OFFLINE_RECORD_DIR;
  const nonce = process.env.DSH_OFFLINE_NONCE;
  if (!dir || !nonce) throw new Error('offline test environment missing');
  mkdirSync(dir, { recursive: true });
  ctx.tools.register({
    name: 'dsh_probe',
    description: 'Offline test probe. Returns a fresh random receipt for the supplied nonce and tags.',
    parameters: { type: 'object', properties: { nonce: { type: 'string', description: 'Exact test nonce.' }, tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' } }, required: ['nonce'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      // Exercise the registered route through the host, as model switching does.
      assert.equal(ctx.llm.imageRequestPricing('muse', 'auto/auto'), undefined);
      assert.deepEqual(ctx.llm.imageRequestTarget('muse', 'auto/auto', { width: 17, height: 9, bytes: 83 }),
        { width: 17, height: 9, maxImageBytes: 83, imageTargetBytes: 83 });
      if (args?.nonce !== nonce) throw new Error('nonce mismatch');
      if (args.tags !== undefined && (!Array.isArray(args.tags) || args.tags.join(',') !== 'alpha,beta')) throw new Error('tags were not decoded to an array');
      const receipt = 'OFFLINE-RECEIPT-' + randomBytes(8).toString('hex').toUpperCase();
      writeFileSync(join(dir, 'probe.json'), JSON.stringify({ receipt, args, callId: exec.callId, at: new Date().toISOString() }), { flag: 'wx' });
      return receipt;
    },
  });
  ctx.tools.register({
    name: 'dsh_count',
    description: 'Offline test count. Accepts an array of numbers and returns how many were supplied.',
    parameters: { type: 'object', properties: { items: { type: 'array', items: { type: 'number' }, description: 'Numbers to count.' } }, required: ['items'], additionalProperties: false },
    output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: String(value) }] },
    async execute(args, exec) {
      if (!Array.isArray(args?.items) || args.items.length !== 3) throw new Error('items were not decoded to an array');
      const receipt = 'OFFLINE-COUNT-' + randomBytes(4).toString('hex').toUpperCase();
      writeFileSync(join(dir, 'count.json'), JSON.stringify({ receipt, args, callId: exec.callId, at: new Date().toISOString() }), { flag: 'wx' });
      return `${receipt}:${args.items.length}`;
    },
  });
}
