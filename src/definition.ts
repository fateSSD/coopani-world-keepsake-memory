import type { WorldDefinition } from 'cortico/world.ts';
import { KEEPSAKE_DEFAULTS, KEEPSAKE_WORLD_ID, type KeepsakeConfigSection } from './config.ts';
import { KEEPSAKE_DESCRIBE } from './tools.ts';
import { KeepsakeWorld } from './world.ts';

export const KEEPSAKE_WORLD_DEF: WorldDefinition<KeepsakeConfigSection> = {
  id: KEEPSAKE_WORLD_ID,
  label: '拾光手账',
  defaults: () => structuredClone(KEEPSAKE_DEFAULTS()),
  create: (ctx) =>
    new KeepsakeWorld({
      cfg: ctx.cfg,
      dataDir: ctx.dataDir,
      botDir: ctx.botDir,
      packageDir: ctx.packageDir,
      repoRoot: ctx.repoRoot,
      botName: ctx.botName,
      persist: ctx.persist,
      secret: ctx.secret,
    }),
  describe: KEEPSAKE_DESCRIBE,
};
