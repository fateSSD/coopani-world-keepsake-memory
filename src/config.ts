import type { ConfigGroup } from 'cortico/core/config-schema.ts';
import type { WorldSection } from 'cortico/world.ts';

export const KEEPSAKE_WORLD_ID = 'keepsake-memory';

export interface KeepsakeConfigSection extends WorldSection {
  /** 是否开启只读聚合各扩展数据（life / journey / music / pz / hearthstone / agent-bridge / handoffs）。 */
  aggregateWorlds: boolean;
  /** 可选：工坊传书交换目录绝对路径（若配置则只读索引 archived/ 与 done/）。 */
  agentBridgeDir: string;
  /** 可选：双宠同居共享目录绝对路径（若配置则只读索引合写日记）。 */
  duoHubDir: string;
  /** 搭车注入上下文最大 Token 预算（150-450，默认 400）。 */
  piggybackTokenBudget: number;
  /** 承诺提醒最小间隔分钟数（默认 60）。 */
  proactiveCooldownMin: number;
  /** 每日夜间 Dreamer 反思沉淀小时（0-23，默认 2，即凌晨 02:00 后执行）。 */
  dreamerHour: number;
  /** 可选：外部 Embedding 接口地址（留空则纯本地零密钥 Int8 特征向量 + FTS5；支持本机无密钥 Ollama/vLLM）。 */
  embeddingEndpoint: string;
  /** 可选：外部 Embedding 模型名。 */
  embeddingModel: string;
  /** 是否开启全局事件总线增量摄取（零适配兼容第三方扩展与主对话）。 */
  ingestEventBus: boolean;
  /** 逗号分隔：命中的第三方来源强制打标 trust_tier='external'，绝不覆盖核心事实。 */
  externalTrustSources: string;
  /** 逗号分隔：已有专属低噪文件适配器的来源，跳过通用事件总线防重复。 */
  eventBusIgnoreSources: string;
  /** 逗号分隔：主人 QQ 号；OneBot 发言人命中时归为 user 信任级（热更新）。 */
  ownerQqIds: string;
}

export const KEEPSAKE_DEFAULTS = (): KeepsakeConfigSection => ({
  enabled: false,
  aggregateWorlds: true,
  agentBridgeDir: '',
  duoHubDir: '',
  piggybackTokenBudget: 400,
  proactiveCooldownMin: 60,
  dreamerHour: 2,
  embeddingEndpoint: '',
  embeddingModel: 'text-embedding-3-small',
  ingestEventBus: true,
  externalTrustSources: 'parlor,qq,onebot,x,agent-bridge,discord,telegram,browser,web',
  eventBusIgnoreSources: 'life,journey,music,pz,hearthstone,agent-bridge,duo',
  ownerQqIds: '',
});

export function keepsakeConfigGroups(language?: string): ConfigGroup[] {
  const isZh = !language || language.startsWith('zh');
  return [
    {
      id: `${KEEPSAKE_WORLD_ID}.main`,
      owner: `world:${KEEPSAKE_WORLD_ID}`,
      schema: {
        type: 'object',
        title: isZh ? '拾光手账' : 'Keepsake Memory',
        properties: {
          [`worlds.${KEEPSAKE_WORLD_ID}.aggregateWorlds`]: {
            type: 'boolean',
            title: isZh ? '只读串联全生态扩展' : 'Aggregate Connected Worlds (Read-Only)',
            description: isZh
              ? '自动只读汇聚鱼生、环游、陪听、僵毁、炉石与交接笔记的关键里程碑，绝不修改任何扩展或工作区文件。'
              : 'Read-only ingest milestones from life, journey, music, pz, hearthstone, and handoffs.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.agentBridgeDir`]: {
            type: 'string',
            title: isZh ? '传书信箱目录（可选只读）' : 'Agent Bridge Dir (Optional Read-Only)',
            description: isZh
              ? '若同时使用工坊传书，可填入其目录以收录已归档简报摘要（入站内容强制标为 external 信任级）。'
              : 'Optional agent-bridge folder to index archived/ and done/ briefs.',
            'x-path': { kind: 'directory' },
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.duoHubDir`]: {
            type: 'string',
            title: isZh ? '双宠同居目录（可选只读）' : 'Duo Hub Dir (Optional Read-Only)',
            description: isZh
              ? '若同时使用双宠同居，可填入其 hubDir 以收录双视角旅行手账并记录互观印象。'
              : 'Optional duo hubDir to index merged duo travel diaries.',
            'x-path': { kind: 'directory' },
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.piggybackTokenBudget`]: {
            type: 'integer',
            minimum: 150,
            maximum: 450,
            title: isZh ? '搭车注入上下文上限（Tokens）' : 'Piggyback Token Budget',
            description: isZh
              ? '每轮随尾部搭车注入的回忆摘要最大预算（150-450，默认 400），严格保护大模型前缀缓存。'
              : 'Max tokens injected via piggyback deferred context (150-450, default 400).',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.proactiveCooldownMin`]: {
            type: 'integer',
            minimum: 15,
            maximum: 360,
            title: isZh ? '主动提醒最小节流间隔（分钟）' : 'Proactive Cooldown (Minutes)',
            description: isZh
              ? '距离上次主动提醒的最小冷却分钟数（默认 60 分钟），且睡眠或游戏高危期会自动挂起。'
              : 'Minimum minutes between proactive commitment nudges (default 60).',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.dreamerHour`]: {
            type: 'integer',
            minimum: 0,
            maximum: 23,
            title: isZh ? '夜间沉淀窗口（小时）' : 'Nightly Dreamer Hour',
            description: isZh
              ? '每日达到该小时及之后首次运行时触发一次记忆整理反思与双时态冲突检测（0-23，默认 2 点）。'
              : 'Local hour (0-23, default 2) at or after which daily consolidation runs once.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.embeddingEndpoint`]: {
            type: 'string',
            title: isZh ? '可选向量模型接口 URL' : 'Optional Embedding Endpoint URL',
            description: isZh
              ? '留空时完全走零密钥本地 Int8 向量 + FTS5；支持本机无密钥 Ollama/vLLM，如需鉴权请在部署 .env 设置 KEEPSAKE_EMBEDDING_KEY。'
              : 'Optional OpenAI-compatible embeddings URL; set KEEPSAKE_EMBEDDING_KEY via secret store if auth is required.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.embeddingModel`]: {
            type: 'string',
            title: isZh ? '向量模型名称' : 'Embedding Model',
            description: isZh
              ? '外部向量接口使用的模型名称（默认 text-embedding-3-small）。'
              : 'Model name sent to external embedding endpoint.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.ingestEventBus`]: {
            type: 'boolean',
            title: isZh ? '自动兼容全局事件总线（第三方扩展与主对话）' : 'Ingest Global Event Bus',
            description: isZh
              ? '通过宿主只读事件库增量收录未单写适配器的第三方扩展事件（如 parlor/postcard/bookfish 等）以及用户主对话。'
              : 'Incrementally ingest third-party World events and user dialogue from host EventStoreReader.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.externalTrustSources`]: {
            type: 'string',
            title: isZh ? '外部信任降权来源名单' : 'External Trust Sources',
            description: isZh
              ? '逗号分隔的扩展 ID；命中来源强制标为 external 信任级，防外部输入污染核心用户偏好。'
              : 'Comma-separated source IDs forced to trust_tier=external.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.eventBusIgnoreSources`]: {
            type: 'string',
            title: isZh ? '跳过事件总线的已适配来源' : 'Event Bus Ignored Sources',
            description: isZh
              ? '逗号分隔的扩展 ID；这些来源已有更精细的只读文件适配器，跳过事件总线以免重复刷屏。'
              : 'Comma-separated source IDs already handled by dedicated read-only file adapters.',
            'x-hot': true,
          },
          [`worlds.${KEEPSAKE_WORLD_ID}.ownerQqIds`]: {
            type: 'string',
            title: isZh ? '主人 QQ 号（OneBot）' : 'Owner QQ IDs (OneBot)',
            description: isZh
              ? '逗号分隔的 QQ 号；OneBot 群友发言命中时归为 user 信任级，未命中的群友一律 external，自身发言归为 self。'
              : 'Comma-separated QQ IDs. OneBot speakers matching these IDs are trusted as user; all other non-self speakers stay external.',
            'x-hot': true,
          },
        },
      },
    },
  ];
}
