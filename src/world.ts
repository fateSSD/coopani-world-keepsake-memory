import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Language } from 'cortico/core/language.ts';
import type {
  EventEnvelope,
  Logger,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldLamp,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { ingestConnectedWorlds, type IngestSummary } from './adapters.ts';
import { evaluateCommitments } from './commitments.ts';
import {
  KEEPSAKE_DEFAULTS,
  KEEPSAKE_WORLD_ID,
  keepsakeConfigGroups,
  type KeepsakeConfigSection,
} from './config.ts';
import { KeepsakeDb } from './db.ts';
import { runDreamerConsolidation } from './dreamer.ts';
import { ingestFromEventStore, ingestOpenJsonlInbox, stripDialogueHeader } from './event-bus-adapter.ts';
import { checkPrivacyGuard } from './privacy.ts';
import { KEEPSAKE_DESCRIBE_SPEC } from './tools.ts';
import {
  formatExportMarkdown,
  KEEPSAKE_EXPORT_FORMAT,
  KEEPSAKE_EXPORT_SCHEMA_VERSION,
  parseImportPayload,
  type KeepsakeExportBundle,
} from './transfer.ts';
import { localDateKey, localIso, type MemoryKind } from './types.ts';
import { embedText, embedTextLocally, quantizeInt8 } from './vector.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const PKG_FILE = fileURLToPath(new URL('../package.json', import.meta.url));

const PKG_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(PKG_FILE, 'utf8')) as { version?: string }).version ?? '0.1.3';
  } catch {
    return '0.1.3';
  }
})();

export interface KeepsakeWorldOptions {
  cfg: KeepsakeConfigSection;
  dataDir: string;
  botDir: string;
  packageDir: string;
  repoRoot: string;
  botName?: string;
  persist?: (patch: Partial<KeepsakeConfigSection>) => void;
  secret?: (name: string) => string;
  tickMs?: number;
}

export function formatBudgetedRecall(
  items: ReturnType<KeepsakeDb['hybridRecall']>,
  maxTokens = 400,
): string {
  const safeTokens = Number.isFinite(maxTokens) ? maxTokens : 400;
  const charCap = Math.max(250, Math.min(450, safeTokens) * 2);
  const exact = items.filter((r) => r.tier === 'exact');
  const maybe = items.filter((r) => r.tier === 'maybe');
  const lines: string[] = [];

  const appendSection = (title: string, list: typeof items) => {
    if (list.length === 0) return;
    if (lines.join('\n').length + title.length + 18 > charCap) return;
    const beforeLen = lines.length;
    lines.push(title);
    let addedRow = false;
    for (const r of list) {
      const trustTag = r.item.trustTier === 'external' ? '[trust_tier=external] ' : '';
      const pinTag = r.item.isPinned ? '★' : '';
      const linkInfo = r.matchedLinks.length ? ` · 关联:${r.matchedLinks[0]}` : '';
      const row = `- ${pinTag}${trustTag}[${r.item.sourceWorld} · ${r.item.recordedAtLocal.slice(0, 10)}] ${r.item.summary}（保持率=${(r.retention * 100).toFixed(0)}%${linkInfo} · id=${r.item.id}）`;
      if (lines.join('\n').length + row.length > charCap) break;
      lines.push(row);
      addedRow = true;
    }
    if (!addedRow) lines.length = beforeLen;
  };

  appendSection('【精确对得上】', exact);
  appendSection('【可能沾边（请用试探确认口吻）】', maybe);
  return lines.join('\n');
}

export class KeepsakeWorld implements World {
  readonly id = KEEPSAKE_WORLD_ID;
  private readonly cfg: KeepsakeConfigSection;
  private readonly opts: KeepsakeWorldOptions;
  private readonly tickMs: number;
  private db: KeepsakeDb | null = null;
  private host: WorldHost | null = null;
  private log: Logger | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startedOnce = false;
  private stopped = false;
  private runGen = 0;
  private tickInFlight: Promise<void> | null = null;
  private lastTickAt = 0;
  private lastCommitCheckAt = 0;
  private lastProactiveAtMs = 0;
  private handoffQuietUntilMs = 0;
  private pendingHandoffResume = false;
  private lastIngest: IngestSummary | null = null;
  private cachedStats: ReturnType<KeepsakeDb['getStats']> | null = null;
  private dbError = '';
  private handoffPiggybackGen = 0;
  private recallPiggybackGen = 0;
  private lastRecallDlgId = '';
  private readonly inFlightCommitments = new Map<number, { commitmentId: string; pushedAtMs: number }>();
  private readonly inFlightOps = new Set<Promise<unknown>>();

  constructor(opts: KeepsakeWorldOptions) {
    this.opts = opts;
    this.cfg = opts.cfg ?? KEEPSAKE_DEFAULTS();
    this.tickMs = Math.max(5000, opts.tickMs ?? 60_000);
  }

  private storeDir(): string {
    return resolve(join(this.opts.dataDir, 'worlds', KEEPSAKE_WORLD_ID));
  }

  private dbPath(): string {
    return join(this.storeDir(), 'keepsake.sqlite');
  }

  private ensureDb(allowCreate: boolean): KeepsakeDb | null {
    if (this.db) return this.db;
    const target = this.dbPath();
    if (!allowCreate && !existsSync(target)) {
      return null;
    }
    this.db = new KeepsakeDb(target);
    this.dbError = '';
    const savedProactive = Number(this.db.getCursor('proactive:lastAtMs') || '0');
    if (Number.isFinite(savedProactive) && savedProactive > this.lastProactiveAtMs) {
      this.lastProactiveAtMs = savedProactive;
    }
    this.cachedStats = this.db.getStats();
    return this.db;
  }

  private getDbForActiveUse(): KeepsakeDb | null {
    // 若尚未 start() 且磁盘无库（如 verify-world 静态探针期），严禁在包源码目录建空库
    const canCreate = Boolean(this.host) && !this.stopped;
    try {
      return this.ensureDb(canCreate);
    } catch (err) {
      this.dbError = err instanceof Error ? err.message : String(err);
      return null;
    }
  }

  private async vectorForText(text: string) {
    // 命中任何敏感隐私规则时，绝不向外部 Embedding 接口发送明文，强制回退本地确定性向量
    if (checkPrivacyGuard(text).blocked) {
      const { q, scale } = quantizeInt8(embedTextLocally(text));
      return { modelId: 'local-int8-128', q, scale };
    }
    const apiKey = this.opts.secret?.('KEEPSAKE_EMBEDDING_KEY') || '';
    const op = embedText(text, {
      endpoint: this.cfg.embeddingEndpoint,
      apiKey,
      model: this.cfg.embeddingModel,
    });
    this.inFlightOps.add(op);
    try {
      return await op;
    } finally {
      this.inFlightOps.delete(op);
    }
  }

  private pushHandoffPiggyback(handoffText?: string): void {
    if (!this.host || !this.db) return;
    const openCommits = this.db.listCommitments('open').slice(0, 2);
    const anchors = this.db.listTimeline(15).filter((a) => a.sourceWorld !== 'handoff').slice(0, 3);
    const lines = [
      `[拾光手账 · 会话交接续接锚点]`,
      handoffText ? `最新交接要点：${handoffText}` : '',
      openCommits.length
        ? `待关注承诺：${openCommits.map((c) => `「${c.title}」(到期 ${c.dueAtLocal.slice(0, 16)})`).join('；')}`
        : '',
      anchors.length
        ? `近期关键锚点：${anchors.map((a) => `[${a.sourceWorld}] ${a.summary}`).join('；')}`
        : '',
    ].filter(Boolean);
    if (lines.length <= 1) return;

    const gen = ++this.handoffPiggybackGen;
    const rendered = lines.join('\n');
    this.host.pushDeferred(
      {
        type: 'keepsake.handoff_resume',
        senderKey: 'keepsake:handoff',
        tags: ['snapshot'],
        render: () => (this.stopped || gen !== this.handoffPiggybackGen ? null : rendered),
      },
      { trigger: 'piggyback' },
    );
  }

  private scheduleRecallPiggyback(db: KeepsakeDb, latestDialogueText: string, recentDlgId?: string, nowMs = Date.now()): void {
    if (!this.host || !latestDialogueText.trim()) return;
    if (recentDlgId && recentDlgId === this.lastRecallDlgId) return;
    const cleanQuery = stripDialogueHeader(latestDialogueText)
      .body
      .replace(/^主对话（[^）]+）：|^主对话：/, '')
      .trim();
    if (cleanQuery.length < 4) return;
    const rawBudget = Number(this.cfg.piggybackTokenBudget ?? 400);
    const budget = Number.isFinite(rawBudget) ? rawBudget : 400;
    const excludeIds = new Set<string>();
    if (recentDlgId) excludeIds.add(recentDlgId);
    // 排除近 5 分钟刚入库的 dialogue 记忆，防止刚说的一句话回声自弹
    for (const d of db.listTimeline(10, 'dialogue')) {
      if (nowMs - d.recordedAtMs <= 5 * 60_000) excludeIds.add(d.id);
    }
    const hits = db.hybridRecall(cleanQuery, { limit: 3, touchHits: false, excludeIds });
    if (hits.length === 0) return;
    const text = formatBudgetedRecall(hits, budget);
    if (!text) return;
    if (recentDlgId) this.lastRecallDlgId = recentDlgId;
    const gen = ++this.recallPiggybackGen;
    const createdAtMs = nowMs;
    this.host.pushDeferred(
      {
        type: 'keepsake.recall_piggyback',
        senderKey: 'keepsake:recall-piggyback',
        tags: ['snapshot'],
        render: () => {
          if (this.stopped || gen !== this.recallPiggybackGen) return null;
          if (Date.now() - createdAtMs > 10 * 60_000) return null;
          this.recallPiggybackGen += 1;
          return `[拾光手账 · 关联回忆参考]\n${text}`;
        },
      },
      { trigger: 'piggyback' },
    );
  }

  onHandoffEnded(): void {
    if (this.stopped || !this.host) return;
    this.handoffQuietUntilMs = Date.now() + 30_000;
    this.pendingHandoffResume = true;
    this.recallPiggybackGen += 1;
    this.pushHandoffPiggyback();
  }

  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    if (!this.db) return;
    for (const ev of events) {
      const rec = this.inFlightCommitments.get(ev.cursor);
      if (!rec) continue;
      this.inFlightCommitments.delete(ev.cursor);
      if (outcome === 'delivered') {
        const nowMs = Date.now();
        this.db.updateCommitmentStatus(rec.commitmentId, 'reminded_once', { lastRemindedAtMs: nowMs });
        this.lastProactiveAtMs = nowMs;
        this.db.setCursor('proactive:lastAtMs', String(nowMs), nowMs);
        this.cachedStats = this.db.getStats();
      }
    }
  }

  async tick(forceCommitCheck = false): Promise<void> {
    if (this.tickInFlight) {
      await this.tickInFlight;
      return;
    }
    const gen = this.runGen;
    const p = this.runTick(forceCommitCheck, gen);
    this.tickInFlight = p;
    try {
      await p;
    } finally {
      if (this.tickInFlight === p) {
        this.tickInFlight = null;
      }
    }
  }

  private async runTick(forceCommitCheck: boolean, gen: number): Promise<void> {
    if (this.stopped || gen !== this.runGen) return;
    const nowMs = Date.now();
    this.lastTickAt = nowMs;

    try {
      const db = this.ensureDb(true);
      if (!db || this.stopped || gen !== this.runGen) return;

      const ingest = ingestConnectedWorlds(db, {
        dataDir: this.opts.dataDir,
        botDir: this.opts.botDir,
        aggregateWorlds: this.cfg.aggregateWorlds !== false,
        agentBridgeDir: this.cfg.agentBridgeDir,
        duoHubDir: this.cfg.duoHubDir,
        nowMs,
      });

      if (this.host?.store && this.cfg.ingestEventBus !== false) {
        try {
          const eb = ingestFromEventStore(db, this.host.store, {
            externalTrustSources: this.cfg.externalTrustSources,
            eventBusIgnoreSources: this.cfg.eventBusIgnoreSources,
            ownerQqIds: this.cfg.ownerQqIds,
            nowMs,
          });
          ingest.inserted += eb.inserted;
          ingest.skipped += eb.skipped;
          ingest.blockedPrivacy += eb.blockedPrivacy;
          for (const s of eb.sourcesSeen) {
            if (!ingest.sourcesChecked.includes(s)) ingest.sourcesChecked.push(s);
          }
          if (!ingest.sourcesChecked.includes('event-bus')) {
            ingest.sourcesChecked.push('event-bus');
          }
          if (eb.sourcesSeen.includes('dialogue')) {
            const recentDlg = db.listTimeline(1, 'dialogue')[0];
            if (recentDlg) {
              this.scheduleRecallPiggyback(db, recentDlg.rawQuote || recentDlg.summary, recentDlg.id, nowMs);
            }
          }
        } catch {
          // 保持对第三方事件库读取的容错，不影响主循环
        }
      }

      const openRes = ingestOpenJsonlInbox(db, this.opts.dataDir, {
        externalTrustSources: this.cfg.externalTrustSources,
        nowMs,
      });
      ingest.inserted += openRes.inserted;
      ingest.skipped += openRes.skipped;
      ingest.blockedPrivacy += openRes.blockedPrivacy;
      for (const s of openRes.sourcesSeen) {
        if (!ingest.sourcesChecked.includes(s)) ingest.sourcesChecked.push(s);
      }

      this.lastIngest = ingest;

      if (ingest.newHandoffSummary && !this.pendingHandoffResume) {
        this.pushHandoffPiggyback(ingest.newHandoffSummary);
      }
      this.pendingHandoffResume = false;

      // 清理超过 30 分钟未收到结算回执的过期占位（同步通知宿主撤回），防永久锁死承诺
      for (const [cur, entry] of [...this.inFlightCommitments.entries()]) {
        if (nowMs - entry.pushedAtMs > 30 * 60_000) {
          await this.host?.withdrawPending?.(cur).catch(() => false);
          this.inFlightCommitments.delete(cur);
        }
      }

      // 仅当存在运行中的 host 时才评估主动提醒并推事件（杜绝未启动时吞承诺）
      if (this.host && !this.stopped && gen === this.runGen && (forceCommitCheck || nowMs - this.lastCommitCheckAt >= 15 * 60_000)) {
        this.lastCommitCheckAt = nowMs;
        const inFlightSet = new Set([...this.inFlightCommitments.values()].map((v) => v.commitmentId));
        const gateRes = evaluateCommitments(db, this.opts.dataDir, {
          nowMs,
          lastProactiveAtMs: this.lastProactiveAtMs,
          cooldownMin: Number(this.cfg.proactiveCooldownMin ?? 60),
          handoffQuietUntilMs: this.handoffQuietUntilMs,
          inFlightIds: inFlightSet,
        });
        if (gateRes.candidate && this.host && !this.stopped && gen === this.runGen) {
          const c = gateRes.candidate;
          const env = await this.host.pushEvent(
            {
              type: 'keepsake.commitment_nudge',
              source: this.id,
              senderKey: `keepsake:commitment:${c.id}`,
              ts: localIso(nowMs),
              text: `[温柔承诺到期提醒] 你与用户约定过：「${c.title}」（约定方：${c.promiseMaker} · 原定 ${c.dueAtLocal.slice(0, 16)} · 语气参考：${c.toneHint}）。请用自然柔和、不催促的口吻关心一句即可。`,
              meta: { commitmentId: c.id, dueAtLocal: c.dueAtLocal },
            },
            { trigger: 'debounce' },
          );
          if (!this.stopped && gen === this.runGen && env.contextDelivery !== 'archive-only') {
            this.inFlightCommitments.set(env.cursor, { commitmentId: c.id, pushedAtMs: nowMs });
          }
        }
      }

      // 夜间 Dreamer：当前本地小时 >= dreamerHour 且今天尚未运行过即补跑（解决凌晨关机漏跑），汇总过去 24 小时
      const d = new Date(nowMs);
      const rawHour = Number(this.cfg.dreamerHour ?? 2);
      const targetHour = Number.isFinite(rawHour) ? Math.min(23, Math.max(0, Math.floor(rawHour))) : 2;
      const today = localDateKey(nowMs);
      if (d.getHours() >= targetHour && db.getCursor('dreamer:lastDay') !== today) {
        runDreamerConsolidation(db, this.opts.botDir, nowMs);
      }

      this.cachedStats = db.getStats();
    } catch (err) {
      this.dbError = err instanceof Error ? err.message : String(err);
    }
  }

  async start(host: WorldHost): Promise<void> {
    this.stopped = false;
    this.startedOnce = true;
    const gen = ++this.runGen;
    this.host = host;
    this.log = host.log;
    this.lastTickAt = Date.now();
    await this.tick(true);
    if (this.stopped || gen !== this.runGen) return;

    this.timer = setInterval(() => {
      void this.tick(false).catch((err) => {
        this.log?.warn(`拾光手账轮询异常：${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.tickMs);
    this.timer.unref?.();
    host.log.info(`拾光手账已启动 v${PKG_VERSION}`);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.runGen += 1;
    this.recallPiggybackGen += 1;
    this.handoffPiggybackGen += 1;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlightCommitments.size > 0) {
      await Promise.allSettled(
        [...this.inFlightCommitments.keys()].map((cur) => this.host?.withdrawPending?.(cur).catch(() => false)),
      );
      this.inFlightCommitments.clear();
    }
    if (this.tickInFlight) {
      try {
        await this.tickInFlight;
      } catch {
        // ignore in-flight error on shutdown
      }
    }
    if (this.inFlightOps.size > 0) {
      await Promise.allSettled([...this.inFlightOps]);
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.cachedStats = null;
    this.lastTickAt = 0;
    this.host = null;
  }

  envPromptVars(): Record<string, string> {
    return {
      PET_NAME: this.opts.botName || 'Coopanion',
      STORE_DIR: this.storeDir(),
    };
  }

  configGroups(language?: Language) {
    return keepsakeConfigGroups(language);
  }

  tools(): ToolDef[] {
    const specMap = new Map(KEEPSAKE_DESCRIBE_SPEC.tools.map((t) => [t.name, t]));
    return [
      {
        ...specMap.get('memory_recall')!,
        handler: async (args): Promise<ToolOutcome> => {
          const query = typeof args?.query === 'string' ? args.query.trim() : '';
          if (!query) return { text: '召回失败：必须提供非空 query 检索词。', failed: true };
          const db = this.getDbForActiveUse();
          if (!db) return { text: `记忆库尚未启动或不可用：${this.dbError || '请先启用扩展'}`, failed: true };

          const vec = await this.vectorForText(query);
          if (this.stopped || !this.db) {
            return { text: '记忆库已停止，召回请求已取消。', failed: true };
          }
          const hits = db.hybridRecall(query, {
            limit: typeof args.limit === 'number' ? args.limit : 5,
            queryVec: vec.q,
            queryModelId: vec.modelId,
            includeExternal: args.includeExternal !== false,
          });
          this.cachedStats = db.getStats();
          if (hits.length === 0) {
            return { text: `记忆库中没有找到与「${query}」相关的卡片。` };
          }
          const formatted = formatBudgetedRecall(hits, Number(this.cfg.piggybackTokenBudget ?? 400));
          return { text: `关于「${query}」的长期记忆召回（共 ${hits.length} 条）：\n${formatted}` };
        },
      },
      {
        ...specMap.get('memory_remember')!,
        handler: async (args): Promise<ToolOutcome> => {
          const summary = typeof args?.summary === 'string' ? args.summary.trim() : '';
          const kind = args?.kind as MemoryKind;
          if (!summary || !['fact', 'episodic', 'preference', 'anchor'].includes(kind)) {
            return { text: '写入失败：必须提供非空 summary 和合法 kind（fact / episodic / preference / anchor）。', failed: true };
          }
          const db = this.getDbForActiveUse();
          if (!db) return { text: `记忆库尚未启动或不可用：${this.dbError || '请先启用扩展'}`, failed: true };

          const rawQuote = typeof args.rawQuote === 'string' ? args.rawQuote : '';
          const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
          const prePrivacy = checkPrivacyGuard(`${summary}\n${rawQuote}\n${tags.join(' ')}`);
          const vec = prePrivacy.blocked
            ? undefined
            : await this.vectorForText(`${summary} ${tags.join(' ')} ${rawQuote}`);
          if (this.stopped || !this.db) {
            return { text: '记忆库已停止，写入请求已取消。', failed: true };
          }
          const nowMs = Date.now();
          const summaryHash = createHash('sha1').update(summary).digest('hex').slice(0, 14);
          const out = db.insertMemory({
            kind,
            sourceWorld: 'dialogue',
            trustTier: 'user',
            recordedAtMs: nowMs,
            summary,
            rawQuote,
            tags,
            importance: typeof args.importance === 'number' ? args.importance : 6,
            isPinned: Boolean(args.isPinned),
            vector: vec,
            sourceKey: `manual:${summaryHash}:${nowMs}`,
          });
          this.cachedStats = db.getStats();
          if (prePrivacy.blocked && !out.inserted) {
            return { text: out.reason, failed: true };
          }
          if (!out.inserted) {
            return out.blockedByPrivacy ? { text: out.reason, failed: true } : { text: out.reason };
          }
          if (typeof args.supersedeTopic === 'string' && args.supersedeTopic.trim().length >= 2 && out.item) {
            const topicKeyword = args.supersedeTopic.trim();
            const candidates = db.findSupersedeCandidates(topicKeyword, out.item.id);
            if (candidates.length > 0) {
              db.supersedeBatchWithLinks(
                out.item.id,
                candidates.map((c) => c.id),
                nowMs,
              );
            }
          }
          return { text: `已写入伴侣记忆卡片（id=${out.item?.id} · kind=${kind}）：${out.item?.summary}` };
        },
      },
      {
        ...specMap.get('memory_commit')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          if (!['create', 'fulfill', 'snooze', 'expire', 'list'].includes(action)) {
            return { text: `未知承诺操作：${action || '空'}（可选 create / fulfill / snooze / expire / list）。`, failed: true };
          }
          if (action === 'create' && !(typeof args?.title === 'string' && args.title.trim())) {
            return { text: '创建承诺失败：必须提供 title。', failed: true };
          }
          if (['fulfill', 'snooze', 'expire'].includes(action) && !(typeof args?.commitmentId === 'string' && args.commitmentId.trim())) {
            return { text: `承诺操作（${action}）失败：必须提供 commitmentId。`, failed: true };
          }

          const db = this.getDbForActiveUse();
          if (!db) return { text: `记忆库尚未启动或不可用：${this.dbError || '请先启用扩展'}`, failed: true };

          if (action === 'list') {
            const open = db.listCommitments('open');
            const reminded = db.listCommitments('reminded_once');
            const all = [...open, ...reminded];
            if (all.length === 0) return { text: '当前没有进行中的温柔承诺。' };
            return {
              text: `进行中的温柔承诺（共 ${all.length} 条）：\n${all.map((c, i) => `${i + 1}. [${c.status}] ${c.title}（${c.promiseMaker} · 到期 ${c.dueAtLocal.slice(0, 16)} · id=${c.id}）`).join('\n')}`,
            };
          }

          if (action === 'create') {
            const title = String(args.title).trim();
            const rawHours = typeof args.dueHoursFromNow === 'number' && Number.isFinite(args.dueHoursFromNow) ? args.dueHoursFromNow : 24;
            const dueMs = Math.floor(Date.now() + Math.max(0.1, rawHours) * 3600_000);
            try {
              const item = db.addCommitment({
                title,
                dueMs,
                softWindowHours: typeof args.softWindowHours === 'number' ? args.softWindowHours : 12,
                promiseMaker: args.promiseMaker === 'user' || args.promiseMaker === 'pet' ? args.promiseMaker : 'mutual',
              });
              this.cachedStats = db.getStats();
              return { text: `已记下温柔承诺《${item.title}》（id=${item.id} · 预计 ${item.dueAtLocal.slice(0, 16)}，未关闭前豁免衰减）。` };
            } catch (err) {
              return { text: err instanceof Error ? err.message : String(err), failed: true };
            }
          }

          const cid = String(args.commitmentId).trim();
          if (action === 'fulfill') {
            const ok = db.updateCommitmentStatus(cid, 'fulfilled');
            this.cachedStats = db.getStats();
            return ok ? { text: `承诺 ${cid} 已标记为已兑现（fulfilled）。` } : { text: `未找到承诺 ${cid}。`, failed: true };
          }
          if (action === 'snooze') {
            const h = typeof args.snoozeHours === 'number' && Number.isFinite(args.snoozeHours)
              ? Math.min(720, Math.max(1, args.snoozeHours))
              : 24;
            const ok = db.updateCommitmentStatus(cid, 'snoozed', { snoozeHours: h });
            this.cachedStats = db.getStats();
            return ok ? { text: `承诺 ${cid} 已温和延后 ${h} 小时。` } : { text: `未找到承诺 ${cid}。`, failed: true };
          }
          const ok = db.updateCommitmentStatus(cid, 'gracefully_expired');
          this.cachedStats = db.getStats();
          return ok ? { text: `承诺 ${cid} 已温柔放下（gracefully_expired）。` } : { text: `未找到承诺 ${cid}。`, failed: true };
        },
      },
      {
        ...specMap.get('memory_review')!,
        handler: async (args): Promise<ToolOutcome> => {
          const action = typeof args?.action === 'string' ? args.action.trim() : '';
          if (!['list_pending', 'approve', 'reject', 'consolidate'].includes(action)) {
            return { text: `未知审核操作：${action || '空'}（可选 list_pending / approve / reject / consolidate）。`, failed: true };
          }
          if ((action === 'approve' || action === 'reject') && !(typeof args?.auditId === 'string' && args.auditId.trim())) {
            return { text: '审核失败：必须提供 auditId。', failed: true };
          }

          const db = this.getDbForActiveUse();
          if (!db) return { text: `记忆库尚未启动或不可用：${this.dbError || '请先启用扩展'}`, failed: true };

          if (action === 'list_pending') {
            const list = db.listAudits('pending', 20);
            if (list.length === 0) return { text: '审核队列当前为空，没有待处理矛盾或档案同步建议。' };
            return {
              text: `待审核事项（共 ${list.length} 条）：\n${list.map((a, i) => `${i + 1}. [${a.issueType}] ${JSON.stringify(a.payload)}（id=${a.id}）`).join('\n')}`,
            };
          }
          if (action === 'consolidate') {
            const out = runDreamerConsolidation(db, this.opts.botDir, Date.now());
            this.cachedStats = db.getStats();
            return { text: out.summaryText };
          }
          const aid = String(args.auditId).trim();
          const ok = db.resolveAudit(aid, action === 'approve' ? 'approved' : 'rejected');
          this.cachedStats = db.getStats();
          return ok ? { text: `已将审核项 ${aid} 标为 ${action}。` } : { text: `未找到审核项 ${aid}。`, failed: true };
        },
      },
    ];
  }

  private buildLamps(isZh: boolean): WorldLamp[] {
    const stats = this.cachedStats;
    const dbLamp: WorldLamp = this.dbError
      ? {
          label: isZh ? '记忆库' : 'SQLite Store',
          state: 'error',
          hint: isZh ? `记忆库读写异常：${this.dbError}。请检查数据目录权限或重启 Core。` : this.dbError,
        }
      : !stats
        ? {
            label: isZh ? '记忆库' : 'SQLite Store',
            state: 'offline',
            hint: isZh ? '记忆库尚未启动（开启扩展后自动初始化，先不用管）。' : 'Not started yet.',
          }
        : {
            label: isZh ? '记忆库' : 'SQLite Store',
            state: 'online',
            hint: isZh
              ? `node:sqlite（${stats.ftsAvailable ? 'WAL+FTS5+Int8' : 'WAL+JS回退'}）正常，已存 ${stats.totalActive} 条活跃记忆。`
              : `Store ready with ${stats.totalActive} active items.`,
          };

    const staleTick =
      this.startedOnce &&
      !this.stopped &&
      this.lastTickAt > 0 &&
      Date.now() - this.lastTickAt > Math.max(5 * 60_000, this.tickMs * 3);
    const lastTickHint = this.lastTickAt > 0 ? ` · 上次巡检 ${localIso(this.lastTickAt).slice(11, 16)}` : '';
    const aggLamp: WorldLamp = this.cfg.aggregateWorlds === false
      ? {
          label: isZh ? '扩展聚合' : 'Aggregators',
          state: 'offline',
          hint: isZh ? '已关闭多扩展自动汇聚（如只用手动记录可不用管，需要串联在设置开启即可）。' : 'Disabled in config.',
        }
      : staleTick
        ? {
            label: isZh ? '扩展聚合' : 'Aggregators',
            state: 'error',
            hint: isZh
              ? `巡检超时（上次巡检 ${localIso(this.lastTickAt).slice(11, 16)}）。`
              : 'Aggregation tick delayed.',
          }
        : {
            label: isZh ? '扩展聚合' : 'Aggregators',
            state: 'online',
            hint: isZh
              ? `只读观测中（已连 ${this.lastIngest?.sourcesChecked.join(' / ') || '待扫'}${lastTickHint} · 零写入 workspace）。`
              : 'Read-only aggregation active.',
          };

    const commitLamp: WorldLamp = !stats
      ? {
          label: isZh ? '承诺守护' : 'Commitments',
          state: 'offline',
          hint: isZh ? '承诺调度尚未启动（先不用管）。' : 'Not started.',
        }
      : {
          label: isZh ? '承诺守护' : 'Commitments',
          state: 'online',
          hint: isZh
            ? `三不打扰门控待命中（进行中承诺 ${stats.openCommitments} 条 · 待审 ${stats.pendingAudits} 条）。`
            : `Quiet gate ready (${stats.openCommitments} open).`,
        };

    return [dbLamp, aggLamp, commitLamp];
  }

  private buildUiSnapshot(db: KeepsakeDb) {
    const stats = db.getStats();
    this.cachedStats = stats;
    const timeline = db.listTimeline(30);
    const graphNodes = db.listGraphNodes(100);
    const commitments = db.listCommitments();
    const links = db.listLinks(40);
    const audits = db.listAudits(undefined, 40);
    return {
      version: PKG_VERSION,
      botName: this.opts.botName || 'Coopanion',
      stats,
      lastIngest: this.lastIngest,
      timeline,
      graphNodes,
      commitments,
      links,
      audits,
    };
  }

  webUi(language?: Language): WorldWebUiDecl {
    const isZh = !language || language.startsWith('zh');
    return {
      label: isZh ? '拾光手账' : 'Keepsake Memory',
      lamps: this.buildLamps(isZh),
      config: keepsakeConfigGroups(language),
      promptDocs: [
        {
          key: `worlds.${KEEPSAKE_WORLD_ID}.envPrompt`,
          title: isZh ? '拾光手账协议' : 'Keepsake Memory Prompt',
          description: isZh
            ? '固化两档召回、外部来信降权与零写入工作区的主权红线。'
            : 'Defines two-tier recall, external trust limits, and zero workspace write boundary.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'PET_NAME', description: isZh ? '当前桌宠名称' : 'Companion name' },
            { name: 'STORE_DIR', description: isZh ? '记忆中枢私有数据目录' : 'Private keepsake store directory' },
          ],
        },
      ],
      panels: [
        {
          id: 'main',
          title: isZh ? '拾光手账' : 'Keepsake Memory',
          description: isZh
            ? '芦苇色只读四视图手账：今日时光笺、温柔承诺簿、记忆星图列表与审核隐私抽屉。'
            : 'Reed-paper four-view journal: Timeline, Commitments, Link Graph, and Privacy/Review Drawer.',
        },
      ],
      invoke: async (panel, method, args) => {
        if (panel !== 'main') throw new Error(`未知面板：${panel}`);
        const db = this.getDbForActiveUse();
        if (!db) {
          if (method === 'snapshot' || method === '') {
            return {
              version: PKG_VERSION,
              botName: this.opts.botName || 'Coopanion',
              error: this.dbError || '拾光手账尚未启用或尚未启动，请在扩展开关开启后查看。',
            };
          }
          throw new Error(this.dbError || '记忆库未启动');
        }

        if (method === 'snapshot' || method === '') {
          return this.buildUiSnapshot(db);
        }
        if (method === 'recall') {
          const q = String(args?.[0] ?? '').trim();
          const vec = await this.vectorForText(q);
          if (this.stopped || !this.db) {
            throw new Error('记忆库已停止');
          }
          return {
            query: q,
            items: db.hybridRecall(q, { limit: 10, queryVec: vec.q, queryModelId: vec.modelId, touchHits: false }),
          };
        }
        if (method === 'togglePin') {
          db.setPinned(String(args?.[0] ?? ''), Boolean(args?.[1]));
          return this.buildUiSnapshot(db);
        }
        if (method === 'markOutdated') {
          db.markOutdated(String(args?.[0] ?? ''));
          return this.buildUiSnapshot(db);
        }
        if (method === 'commitmentAction') {
          const id = String(args?.[0] ?? '');
          const act = String(args?.[1] ?? '');
          if (act === 'fulfill') db.updateCommitmentStatus(id, 'fulfilled');
          else if (act === 'snooze') db.updateCommitmentStatus(id, 'snoozed', { snoozeHours: 24 });
          else if (act === 'expire') db.updateCommitmentStatus(id, 'gracefully_expired');
          return this.buildUiSnapshot(db);
        }
        if (method === 'resolveAudit') {
          const id = String(args?.[0] ?? '');
          const dec = args?.[1] === 'approved' ? 'approved' : 'rejected';
          db.resolveAudit(id, dec);
          return this.buildUiSnapshot(db);
        }
        if (method === 'runDreamerNow') {
          const out = runDreamerConsolidation(db, this.opts.botDir, Date.now());
          return { outcome: out, snapshot: this.buildUiSnapshot(db) };
        }
        if (method === 'ingestNow') {
          await this.tick(false);
          if (this.stopped || !this.db) {
            throw new Error('记忆库已停止');
          }
          return this.buildUiSnapshot(this.db);
        }
        if (method === 'exportMemories') {
          const optsObj =
            args?.[0] && typeof args[0] === 'object' ? (args[0] as { format?: unknown; includeHistory?: unknown }) : {};
          const format = optsObj.format === 'markdown' ? 'markdown' : 'json';
          const includeHistory = optsObj.includeHistory !== false;
          const nowMs = Date.now();
          const exportedAtUtc = new Date(nowMs).toISOString();
          const exportedAtLocal = localIso(nowMs);
          const records = db.exportRecords({ includeHistory });
          const bundle: KeepsakeExportBundle = {
            format: KEEPSAKE_EXPORT_FORMAT,
            schemaVersion: KEEPSAKE_EXPORT_SCHEMA_VERSION,
            exportedAtUtc,
            exportedAtLocal,
            exporterVersion: PKG_VERSION,
            botName: this.opts.botName || 'Coopanion',
            includeHistory,
            counts: {
              memories: records.memories.length,
              links: records.links.length,
              commitments: records.commitments.length,
            },
            memories: records.memories,
            links: records.links,
            commitments: records.commitments,
          };
          const stamp = exportedAtLocal.slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
          if (format === 'markdown') {
            return {
              format: 'markdown',
              filename: `keepsake-memory-${stamp}.md`,
              mime: 'text/markdown;charset=utf-8',
              content: formatExportMarkdown(bundle),
              counts: bundle.counts,
            };
          }
          return {
            format: 'json',
            filename: `keepsake-memory-${stamp}.json`,
            mime: 'application/json;charset=utf-8',
            content: JSON.stringify(bundle, null, 2),
            counts: bundle.counts,
          };
        }
        if (method === 'importMemories') {
          const arg0 = args?.[0];
          const content =
            typeof arg0 === 'string'
              ? arg0
              : arg0 && typeof arg0 === 'object' && typeof (arg0 as { content?: unknown }).content === 'string'
                ? (arg0 as { content: string }).content
                : '';
          const dryRun =
            Boolean(arg0 && typeof arg0 === 'object' && (arg0 as { dryRun?: unknown }).dryRun);
          const nowMs = Date.now();
          const parsed = parseImportPayload(content, nowMs);
          const result = db.importRecords(parsed, { dryRun, nowMs });
          if (dryRun) {
            return { result };
          }
          return { result, snapshot: this.buildUiSnapshot(db) };
        }
        throw new Error(`没有这个方法：${method}`);
      },
    };
  }
}
