import type { WorldDescribe } from 'cortico/world.ts';

export interface DescribeSpec {
  tools: Array<{
    name: string;
    description: string;
    parameters: Record<string, unknown>;
    tags: readonly ('read' | 'write' | 'speak' | 'act' | 'flow' | 'snapshot')[];
    summary: { zh: string; en: string };
  }>;
  events: Array<{
    type: string;
    description: { zh: string; en: string };
    trigger: 'debounce' | 'flush' | 'piggyback';
  }>;
}

export const KEEPSAKE_DESCRIBE_SPEC: DescribeSpec = {
  tools: [
    {
      name: 'memory_recall',
      description:
        'Search long-term companion memories across all connected worlds using hybrid FTS5 lexical, in-memory Int8 vector cosine, and 1-hop link expansion. Returns two confidence tiers ("exact" vs "maybe") within the piggyback budget.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['query'],
        properties: {
          query: {
            type: 'string',
            description: 'Search query (city, song, topic, person, or date cue).',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 15,
            description: 'Maximum results to return (1-15). Defaults to 5.',
          },
          includeExternal: {
            type: 'boolean',
            description: 'Whether to include external trust_tier briefs from agent-bridge. Defaults to true.',
          },
        },
      },
      tags: ['read'],
      summary: {
        zh: '混合检索跨扩展长期记忆，按「精确对得上」与「可能沾边」两档返回。',
        en: 'Hybrid recall across FTS5, Int8 vectors, and Zettelkasten links in two confidence tiers.',
      },
    },
    {
      name: 'memory_remember',
      description:
        'Record an atomic companion memory card (fact, episodic, preference, or anchor) with 13 privacy guard rules, bi-temporal timestamps, and optional Zettelkasten link creation.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'kind'],
        properties: {
          summary: {
            type: 'string',
            description: 'Concise memory summary (<= 120 chars). For updatable facts, use "Topic: Value" format.',
          },
          kind: {
            type: 'string',
            enum: ['fact', 'episodic', 'preference', 'anchor'],
            description: 'Memory card kind. Use "anchor" for emotional milestones (3x retention stability).',
          },
          rawQuote: {
            type: 'string',
            description: 'Optional verbatim quote or context snippet.',
          },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional tags (e.g. city name, music title, mood).',
          },
          importance: {
            type: 'integer',
            minimum: 1,
            maximum: 10,
            description: 'Importance score 1-10. Defaults to 6.',
          },
          isPinned: {
            type: 'boolean',
            description: 'Pin this memory to exempt it from forgetting decay.',
          },
          supersedeTopic: {
            type: 'string',
            description: 'Optional exact summary or keyword prefix of an outdated fact to invalidate via bi-temporal sealing.',
          },
        },
      },
      tags: ['write'],
      summary: {
        zh: '写入一条带隐私校验与双时态时间戳的伴侣记忆卡片。',
        en: 'Store an atomic memory card with privacy filtering and bi-temporal tracking.',
      },
    },
    {
      name: 'memory_commit',
      description:
        'Manage gentle companion commitments: create a future reminder with soft window (exempt from forgetting until closed), fulfill, snooze, or list open commitments.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'fulfill', 'snooze', 'expire', 'list'],
            description: 'Commitment action.',
          },
          title: {
            type: 'string',
            description: 'Short description of the promise (required for create).',
          },
          dueHoursFromNow: {
            type: 'number',
            minimum: 0.1,
            description: 'Hours from now until the commitment becomes due (for create). Defaults to 24.',
          },
          softWindowHours: {
            type: 'number',
            minimum: 1,
            maximum: 72,
            description: 'Gentle reminder window hours after due time (for create). Defaults to 12.',
          },
          promiseMaker: {
            type: 'string',
            enum: ['user', 'pet', 'mutual'],
            description: 'Who made the promise. Defaults to mutual.',
          },
          commitmentId: {
            type: 'string',
            description: 'Target commitment ID (required for fulfill, snooze, or expire).',
          },
          snoozeHours: {
            type: 'number',
            minimum: 1,
            description: 'Hours to snooze (for snooze). Defaults to 24.',
          },
        },
      },
      tags: ['write', 'flow'],
      summary: {
        zh: '创建、兑现、延后或列出受三不打扰门控保护的温柔承诺。',
        en: 'Create, fulfill, snooze, or list quiet-gated companion commitments.',
      },
    },
    {
      name: 'memory_review',
      description:
        'Inspect pending conflict items, external bridge checks, or read-only PARTNER.md sync suggestions in the audit queue, or trigger an immediate consolidation pass.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: {
          action: {
            type: 'string',
            enum: ['list_pending', 'approve', 'reject', 'consolidate'],
            description: 'Review or consolidation action.',
          },
          auditId: {
            type: 'string',
            description: 'Target audit entry ID (for approve or reject).',
          },
        },
      },
      tags: ['read', 'act'],
      summary: {
        zh: '查看审核队列（矛盾事实、外部来信复核、档案同步建议）或立即执行记忆整理。',
        en: 'Inspect or resolve audit items and PARTNER.md proposals, or run consolidation.',
      },
    },
  ],
  events: [
    {
      type: 'keepsake.commitment_nudge',
      description: {
        zh: '经过睡眠窗、游戏高危期与 60 分钟主动冷却门控放行后，推送一次温柔承诺提醒。',
        en: 'Gentle commitment reminder emitted after sleep, high-focus gaming, and cooldown gates pass.',
      },
      trigger: 'debounce',
    },
    {
      type: 'keepsake.handoff_resume',
      description: {
        zh: '原生会话发生 Handoff 后，新会话首轮以 piggyback 附着精简交接回忆与活跃承诺锚点。',
        en: 'Piggyback resume bundle injected after native workspace handoff.',
      },
      trigger: 'piggyback',
    },
    {
      type: 'keepsake.recall_piggyback',
      description: {
        zh: '控制预算内的跨扩展回忆摘要搭车附着，不单独唤醒模型且不破坏系统前缀缓存。',
        en: 'Token-budgeted piggyback memory reminder preserving prompt prefix cache.',
      },
      trigger: 'piggyback',
    },
  ],
};

export const KEEPSAKE_DESCRIBE: WorldDescribe = {
  tools: KEEPSAKE_DESCRIBE_SPEC.tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    tags: [...t.tags],
    summary: { ...t.summary },
  })),
  events: KEEPSAKE_DESCRIBE_SPEC.events.map((e) => ({
    type: e.type,
    description: { ...e.description },
    trigger: e.trigger,
  })),
};
