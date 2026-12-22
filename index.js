// dsh-muse-connect: personal Muse account as a DSH model provider.
import { loadConfig } from './src/config.js';
import { createMuseAdapter } from './src/adapter.js';
import { registerSetup } from './setup.js';

export const inject = ['llm'];

export function apply(ctx) {
  const config = loadConfig();
  const adapter = createMuseAdapter(config, { resolveAttachments: () => ctx.get('attachments') });
  const release = ctx.llm.registerAdapter([config.provider], adapter);
  registerSetup(ctx, config);
  ctx.effect(() => () => { release(); adapter.close?.(); }, 'dsh-muse-connect: llm adapter');
}
