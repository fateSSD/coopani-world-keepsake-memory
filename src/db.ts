import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { checkPrivacyGuard, redactSensitiveText } from './privacy.ts';

export class PrivacyBlockedError extends Error {
  readonly code = 'PRIVACY_BLOCKED';
  constructor(message: string) {
    super(message);
    this.name = 'PrivacyBlockedError';
  }
}
import {
  localDateKey,
  localIso,
  type AuditIssueType,
  type AuditReviewItem,
  type CommitmentItem,
  type CommitmentStatus,
  type LinkRelation,
  type MemoryItem,
  type MemoryKind,
  type MemoryLink,
  type RankedRecallItem,
  type ReviewStatus,
  type TrustTier,
} from './types.ts';
import type {
  ImportMemoriesResult,
  KeepsakeExportLink,
  ParsedImportPayload,
} from './transfer.ts';
import { buildSearchTokens, cosineInt8, embedTextLocally, quantizeInt8 } from './vector.ts';

export interface InsertMemoryInput {
  kind: MemoryKind;
  sourceWorld: string;
  trustTier?: TrustTier;
  observerPeerId?: string;
  subjectPeerId?: string;
  validFrom?: string;
  recordedAtMs?: number;
  summary: string;
  rawQuote?: string;
  tags?: string[];
  emotionalValence?: number;
  importance?: number;
  stabilityDays?: number;
  isPinned?: boolean;
  reviewStatus?: ReviewStatus;
  sourceKey?: string;
  vector?: { modelId: string; q: Int8Array; scale: number };
}

export interface InsertMemoryOutcome {
  inserted: boolean;
  blockedByPrivacy: boolean;
  duplicate: boolean;
  item?: MemoryItem;
  auditId?: string;
  reason: string;
}

/**
 * 改进的 ACT-R / 艾宾浩斯记忆保持率：
 * - 普通流水淡出，情感锚点 (anchor) 3 倍稳定；
 * - 已点亮星标 (isPinned) 或关联未完成承诺时锁定 1.0 不衰减。
 */
export function computeRetention(
  item: Pick<MemoryItem, 'kind' | 'importance' | 'accessCount' | 'lastAccessedAtMs' | 'stabilityDays' | 'isPinned'>,
  hasOpenCommitment: boolean,
  nowMs: number = Date.now(),
): number {
  if (item.isPinned || hasOpenCommitment) return 1.0;
  const elapsedDays = Math.max(0, (nowMs - item.lastAccessedAtMs) / 86_400_000);
  const alpha = item.kind === 'anchor' ? 3.0 : 1.0;
  const effectiveStability =
    Math.max(1, item.stabilityDays) *
    (1 + 0.12 * (item.importance - 5)) *
    (1 + 0.35 * Math.log(1 + Math.max(0, item.accessCount))) *
    alpha;
  return Math.exp(-elapsedDays / Math.max(1, effectiveStability));
}

export class KeepsakeDb {
  readonly dbPath: string;
  readonly db: DatabaseSync;
  readonly ftsAvailable: boolean;
  private readonly vecCache = new Map<string, { modelId: string; vec: Int8Array; scale: number; trustTier: TrustTier }>();

  constructor(dbPath: string, opts?: { forceJsFallback?: boolean }) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    // 先设 busy_timeout，再切 WAL 与自动 checkpoint 阈值防 WAL 无限膨胀
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA wal_autocheckpoint = 200;');

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        source_world TEXT NOT NULL,
        trust_tier TEXT NOT NULL,
        observer_peer_id TEXT NOT NULL,
        subject_peer_id TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_until TEXT,
        superseded_by TEXT,
        recorded_at_utc TEXT NOT NULL,
        recorded_at_local TEXT NOT NULL,
        recorded_at_ms INTEGER NOT NULL,
        summary TEXT NOT NULL,
        raw_quote TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        emotional_valence REAL NOT NULL,
        importance INTEGER NOT NULL,
        access_count INTEGER NOT NULL,
        last_accessed_at_ms INTEGER NOT NULL,
        stability_days REAL NOT NULL,
        is_pinned INTEGER NOT NULL,
        review_status TEXT NOT NULL,
        cold_archived INTEGER NOT NULL DEFAULT 0,
        source_key TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS idx_mem_recorded_ms ON memory_items(recorded_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_mem_world ON memory_items(source_world, review_status);

      CREATE TABLE IF NOT EXISTS memory_vectors (
        item_id TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        vec_int8 BLOB NOT NULL,
        norm_scale REAL NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_links (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        src_id TEXT NOT NULL,
        dst_id TEXT NOT NULL,
        relation TEXT NOT NULL,
        weight REAL NOT NULL,
        created_at_ms INTEGER NOT NULL,
        UNIQUE(src_id, dst_id, relation)
      );
      CREATE INDEX IF NOT EXISTS idx_links_src ON memory_links(src_id);
      CREATE INDEX IF NOT EXISTS idx_links_dst ON memory_links(dst_id);

      CREATE TABLE IF NOT EXISTS commitments (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        promise_maker TEXT NOT NULL,
        due_at_utc TEXT NOT NULL,
        due_at_local TEXT NOT NULL,
        due_ms INTEGER NOT NULL,
        soft_window_hours REAL NOT NULL,
        tone_hint TEXT NOT NULL,
        status TEXT NOT NULL,
        source_memory_id TEXT NOT NULL,
        last_reminded_at_ms INTEGER NOT NULL DEFAULT 0,
        created_at_local TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_commit_status ON commitments(status, due_ms);

      CREATE TABLE IF NOT EXISTS audit_and_review (
        id TEXT PRIMARY KEY,
        target_item_id TEXT NOT NULL,
        issue_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        decision TEXT NOT NULL,
        created_at_local TEXT NOT NULL,
        decided_at_local TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_decision ON audit_and_review(decision, created_at_local DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_and_review(issue_type, target_item_id);

      CREATE TABLE IF NOT EXISTS sync_cursors (
        cursor_key TEXT PRIMARY KEY,
        cursor_value TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
    `);

    this.ensureSchemaMigrations();

    let ftsOk = false;
    if (!opts?.forceJsFallback) {
      try {
        this.db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
            item_id UNINDEXED,
            body,
            tokenize = 'unicode61'
          );
        `);
        ftsOk = true;
      } catch {
        ftsOk = false;
      }
    }
    this.ftsAvailable = ftsOk;
    this.reloadVectorCache();
  }

  private ensureSchemaMigrations(): void {
    const memCols = this.db.prepare('PRAGMA table_info(memory_items)').all() as Array<{ name: string }>;
    if (!memCols.some((c) => c.name === 'cold_archived')) {
      this.db.exec('ALTER TABLE memory_items ADD COLUMN cold_archived INTEGER NOT NULL DEFAULT 0;');
    }
    const comCols = this.db.prepare('PRAGMA table_info(commitments)').all() as Array<{ name: string }>;
    if (!comCols.some((c) => c.name === 'last_reminded_at_ms')) {
      this.db.exec('ALTER TABLE commitments ADD COLUMN last_reminded_at_ms INTEGER NOT NULL DEFAULT 0;');
    }
    const uv = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    if ((uv?.user_version ?? 0) < 2) {
      this.db.exec('PRAGMA user_version = 2;');
    }
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // ignore
    }
    this.db.close();
  }

  getCursor(key: string): string | null {
    const row = this.db.prepare('SELECT cursor_value FROM sync_cursors WHERE cursor_key = ?').get(key) as
      | { cursor_value?: string }
      | undefined;
    return row?.cursor_value ?? null;
  }

  setCursor(key: string, value: string, nowMs: number = Date.now()): void {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    this.db
      .prepare(
        'INSERT INTO sync_cursors (cursor_key, cursor_value, updated_at_ms) VALUES (?, ?, ?) ON CONFLICT(cursor_key) DO UPDATE SET cursor_value=excluded.cursor_value, updated_at_ms=excluded.updated_at_ms',
      )
      .run(key, value, ms);
  }

  private reloadVectorCache(): void {
    this.vecCache.clear();
    const rows = this.db
      .prepare(
        'SELECT v.item_id, v.model_id, v.vec_int8, v.norm_scale, m.trust_tier FROM memory_vectors v JOIN memory_items m ON m.id = v.item_id WHERE m.review_status = ? AND m.cold_archived = 0',
      )
      .all('active') as Array<{
      item_id: string;
      model_id: string;
      vec_int8: Uint8Array;
      norm_scale: number;
      trust_tier: TrustTier;
    }>;
    for (const r of rows) {
      const buf = r.vec_int8;
      this.vecCache.set(r.item_id, {
        modelId: r.model_id,
        vec: new Int8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        scale: r.norm_scale,
        trustTier: r.trust_tier || 'self',
      });
    }
  }

  get vectorCount(): number {
    return this.vecCache.size;
  }

  private rowToMemory(r: Record<string, unknown>): MemoryItem {
    return {
      id: String(r.id),
      kind: r.kind as MemoryKind,
      sourceWorld: String(r.source_world),
      trustTier: r.trust_tier as TrustTier,
      observerPeerId: String(r.observer_peer_id),
      subjectPeerId: String(r.subject_peer_id),
      validFrom: String(r.valid_from),
      validUntil: r.valid_until ? String(r.valid_until) : null,
      supersededBy: r.superseded_by ? String(r.superseded_by) : null,
      recordedAtUtc: String(r.recorded_at_utc),
      recordedAtLocal: String(r.recorded_at_local),
      recordedAtMs: Number(r.recorded_at_ms),
      summary: String(r.summary),
      rawQuote: String(r.raw_quote),
      tags: JSON.parse(String(r.tags_json || '[]')) as string[],
      emotionalValence: Number(r.emotional_valence),
      importance: Number(r.importance),
      accessCount: Number(r.access_count),
      lastAccessedAtMs: Number(r.last_accessed_at_ms),
      stabilityDays: Number(r.stability_days),
      isPinned: Boolean(r.is_pinned),
      reviewStatus: r.review_status as ReviewStatus,
      coldArchived: Boolean(r.cold_archived),
      sourceKey: String(r.source_key || ''),
    };
  }

  private rowToCommitment(r: Record<string, unknown>): CommitmentItem {
    return {
      id: String(r.id),
      title: String(r.title),
      promiseMaker: r.promise_maker as CommitmentItem['promiseMaker'],
      dueAtUtc: String(r.due_at_utc),
      dueAtLocal: String(r.due_at_local),
      dueMs: Number(r.due_ms),
      softWindowHours: Number(r.soft_window_hours),
      toneHint: r.tone_hint as CommitmentItem['toneHint'],
      status: r.status as CommitmentStatus,
      sourceMemoryId: String(r.source_memory_id),
      lastRemindedAtMs: Number(r.last_reminded_at_ms),
      createdAtLocal: String(r.created_at_local),
    };
  }

  private rowToAudit(r: Record<string, unknown>): AuditReviewItem {
    return {
      id: String(r.id),
      targetItemId: String(r.target_item_id),
      issueType: r.issue_type as AuditIssueType,
      payload: JSON.parse(String(r.payload_json || '{}')) as Record<string, unknown>,
      decision: r.decision as AuditReviewItem['decision'],
      createdAtLocal: String(r.created_at_local),
      decidedAtLocal: String(r.decided_at_local),
    };
  }

  addAudit(
    targetItemId: string,
    issueType: AuditIssueType,
    payload: Record<string, unknown>,
    nowMs: number = Date.now(),
  ): AuditReviewItem {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const id = `aud-${ms}-${randomUUID().slice(0, 6)}`;
    const createdAtLocal = localIso(ms);
    this.db
      .prepare(
        'INSERT INTO audit_and_review (id, target_item_id, issue_type, payload_json, decision, created_at_local, decided_at_local) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(id, targetItemId, issueType, JSON.stringify(payload), 'pending', createdAtLocal, '');
    return {
      id,
      targetItemId,
      issueType,
      payload,
      decision: 'pending',
      createdAtLocal,
      decidedAtLocal: '',
    };
  }

  insertMemory(input: InsertMemoryInput): InsertMemoryOutcome {
    const rawMs = input.recordedAtMs ?? Date.now();
    const nowMs = Number.isFinite(rawMs) ? Math.floor(rawMs) : Date.now();
    const rawSummary = String(input.summary ?? '').trim();
    const rawQuoteFull = String(input.rawQuote ?? '').trim();
    const rawTags = (input.tags ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12);
    if (!rawSummary) {
      return { inserted: false, blockedByPrivacy: false, duplicate: false, reason: '记忆摘要不能为空。' };
    }

    const summary = rawSummary.slice(0, 120);
    const rawQuote = rawQuoteFull.slice(0, 600);
    const tags = rawTags;
    const summaryHash = createHash('sha1').update(rawSummary).digest('hex').slice(0, 14);
    const sourceKey =
      input.sourceKey ||
      `${input.sourceWorld}:${input.kind}:${summaryHash}:${localIso(nowMs).slice(0, 10)}`;
    const sourceKeyHash = createHash('sha1').update(sourceKey).digest('hex').slice(0, 16);

    // 1. 先查去重（含已因隐私被拦截记录过的哈希 sourceKey），避免同一脏文件每 60s 循环刷爆审核表
    const dupRow = this.db.prepare('SELECT * FROM memory_items WHERE source_key = ?').get(sourceKey) as
      | Record<string, unknown>
      | undefined;
    if (dupRow) {
      return {
        inserted: false,
        blockedByPrivacy: false,
        duplicate: true,
        item: this.rowToMemory(dupRow),
        reason: '同一 sourceKey 的记忆已存在，已自动去重。',
      };
    }
    if (this.getCursor(`privacy-blocked:${sourceKeyHash}`)) {
      return {
        inserted: false,
        blockedByPrivacy: true,
        duplicate: true,
        reason: '同一 sourceKey 已曾触发隐私禁写拦截，本次跳过不再重复入审。',
      };
    }

    // 2. 在截断前对全字段原文做隐私拦截，防止跨截断边界泄露并禁止原文 sourceKey 落入审核/游标表
    const privacyCheck = checkPrivacyGuard(`${rawSummary}\n${rawQuoteFull}\n${tags.join(' ')}`);
    if (privacyCheck.blocked) {
      this.setCursor(`privacy-blocked:${sourceKeyHash}`, privacyCheck.ruleId, nowMs);
      const audit = this.addAudit(
        sourceKeyHash,
        'secret_blocked',
        {
          ruleId: privacyCheck.ruleId,
          ruleLabel: privacyCheck.ruleLabel,
          sourceWorld: input.sourceWorld,
          sourceKeyHash,
          sourceKeyPreview: redactSensitiveText(sourceKey),
          redactedPreview: privacyCheck.redactedPreview,
        },
        nowMs,
      );
      return {
        inserted: false,
        blockedByPrivacy: true,
        duplicate: false,
        auditId: audit.id,
        reason: `触发隐私禁写规则（${privacyCheck.ruleLabel}），已拒绝入库并记入脱敏审核日志。`,
      };
    }

    const id = `mem-${nowMs}-${randomUUID().slice(0, 8)}`;
    const trustTier: TrustTier = input.trustTier ?? 'self';
    const rawImp = Number(input.importance ?? 5);
    const importance = Number.isFinite(rawImp) ? Math.min(10, Math.max(1, Math.round(rawImp))) : 5;
    const rawStab = Number(input.stabilityDays ?? (input.kind === 'anchor' ? 45 : input.kind === 'fact' ? 60 : 14));
    const stabilityDays = Number.isFinite(rawStab) && rawStab > 0 ? rawStab : 14;
    const rawValence = Number(input.emotionalValence ?? 0);
    const emotionalValence = Number.isFinite(rawValence) ? Math.max(-1, Math.min(1, rawValence)) : 0;
    const recordedAtUtc = new Date(nowMs).toISOString();
    const recordedAtLocal = localIso(nowMs);
    const validFrom = input.validFrom ?? recordedAtLocal;
    const reviewStatus: ReviewStatus = input.reviewStatus ?? 'active';

    const vecObj =
      input.vector ??
      (() => {
        const { q, scale } = quantizeInt8(embedTextLocally(`${summary} ${tags.join(' ')} ${rawQuote}`));
        return { modelId: 'local-int8-128', q, scale };
      })();
    const vecBytes = new Uint8Array(vecObj.q.buffer, vecObj.q.byteOffset, vecObj.q.byteLength);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(`
          INSERT INTO memory_items (
            id, kind, source_world, trust_tier, observer_peer_id, subject_peer_id,
            valid_from, valid_until, superseded_by, recorded_at_utc, recorded_at_local, recorded_at_ms,
            summary, raw_quote, tags_json, emotional_valence, importance,
            access_count, last_accessed_at_ms, stability_days, is_pinned, review_status, cold_archived, source_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, ?)
        `)
        .run(
          id,
          input.kind,
          input.sourceWorld,
          trustTier,
          input.observerPeerId ?? 'pet',
          input.subjectPeerId ?? 'user',
          validFrom,
          recordedAtUtc,
          recordedAtLocal,
          nowMs,
          summary,
          rawQuote,
          JSON.stringify(tags),
          emotionalValence,
          importance,
          nowMs,
          stabilityDays,
          input.isPinned ? 1 : 0,
          reviewStatus,
          sourceKey,
        );

      if (this.ftsAvailable) {
        const ftsBody = buildSearchTokens(`${summary} ${rawQuote} ${tags.join(' ')}`);
        this.db.prepare('INSERT INTO memory_fts (item_id, body) VALUES (?, ?)').run(id, ftsBody);
      }

      this.db
        .prepare('INSERT INTO memory_vectors (item_id, model_id, vec_int8, norm_scale) VALUES (?, ?, ?, ?)')
        .run(id, vecObj.modelId, vecBytes, vecObj.scale);

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }

    if (reviewStatus === 'active') {
      this.vecCache.set(id, { modelId: vecObj.modelId, vec: vecObj.q, scale: vecObj.scale, trustTier });
    }

    if (trustTier === 'external' && /(改口|以后|总是|不再|喜欢|讨厌|约定)/.test(summary + rawQuote)) {
      this.addAudit(id, 'external_bridge_check', { sourceWorld: input.sourceWorld, summary }, nowMs);
    }

    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Record<string, unknown>;
    return {
      inserted: true,
      blockedByPrivacy: false,
      duplicate: false,
      item: this.rowToMemory(row),
      reason: '已写入记忆库。',
    };
  }

  addLink(srcId: string, dstId: string, relation: LinkRelation, weight = 0.8, nowMs = Date.now()): boolean {
    if (!srcId || !dstId || srcId === dstId) return false;
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const res = this.db
      .prepare('INSERT OR IGNORE INTO memory_links (src_id, dst_id, relation, weight, created_at_ms) VALUES (?, ?, ?, ?, ?)')
      .run(srcId, dstId, relation, weight, ms);
    return Number(res.changes) > 0;
  }

  supersedeItem(oldId: string, newId: string, validUntilLocal: string): void {
    this.db
      .prepare('UPDATE memory_items SET valid_until = ?, superseded_by = ?, review_status = ? WHERE id = ?')
      .run(validUntilLocal, newId, 'superseded', oldId);
    this.vecCache.delete(oldId);
  }

  markColdArchived(itemId: string): boolean {
    const res = this.db.prepare('UPDATE memory_items SET cold_archived = 1 WHERE id = ?').run(itemId);
    this.vecCache.delete(itemId);
    return Number(res.changes) > 0;
  }

  setPinned(itemId: string, pinned: boolean): boolean {
    const res = this.db.prepare('UPDATE memory_items SET is_pinned = ? WHERE id = ?').run(pinned ? 1 : 0, itemId);
    return Number(res.changes) > 0;
  }

  markOutdated(itemId: string, nowMs: number = Date.now()): boolean {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const res = this.db
      .prepare('UPDATE memory_items SET valid_until = ?, review_status = ? WHERE id = ?')
      .run(localIso(ms), 'superseded', itemId);
    this.vecCache.delete(itemId);
    return Number(res.changes) > 0;
  }

  getItem(itemId: string): MemoryItem | null {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(itemId) as Record<string, unknown> | undefined;
    return row ? this.rowToMemory(row) : null;
  }

  listTimeline(limit = 30, sourceWorld?: string): MemoryItem[] {
    const cap = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = sourceWorld
      ? (this.db
          .prepare('SELECT * FROM memory_items WHERE source_world = ? AND review_status != ? ORDER BY recorded_at_ms DESC LIMIT ?')
          .all(sourceWorld, 'rejected', cap) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM memory_items WHERE review_status != ? ORDER BY recorded_at_ms DESC LIMIT ?')
          .all('rejected', cap) as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToMemory(r));
  }

  listGraphNodes(limit = 100): MemoryItem[] {
    const cap = Math.min(300, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare("SELECT * FROM memory_items WHERE review_status = 'active' AND (is_pinned = 1 OR kind = 'anchor') ORDER BY is_pinned DESC, recorded_at_ms DESC LIMIT ?")
      .all(cap) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMemory(r));
  }

  listActiveFacts(limit = 500): MemoryItem[] {
    const cap = Math.min(1000, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        "SELECT * FROM memory_items WHERE review_status = 'active' AND kind IN ('fact', 'preference') ORDER BY recorded_at_ms DESC LIMIT ?",
      )
      .all(cap) as Array<Record<string, unknown>>;
    return rows.map((r) => this.rowToMemory(r));
  }

  findSupersedeCandidates(topicKeyword: string, excludeId: string): MemoryItem[] {
    const kw = String(topicKeyword ?? '').trim();
    if (kw.length < 2) return [];
    const rows = this.db
      .prepare(
        "SELECT * FROM memory_items WHERE review_status = 'active' AND valid_until IS NULL AND is_pinned = 0 AND kind IN ('fact', 'preference') AND id != ? ORDER BY recorded_at_ms DESC LIMIT 200",
      )
      .all(excludeId) as Array<Record<string, unknown>>;
    const kwLower = kw.toLowerCase();
    const out: MemoryItem[] = [];
    for (const r of rows) {
      const item = this.rowToMemory(r);
      const sumLower = item.summary.toLowerCase();
      if (
        sumLower.startsWith(`${kwLower}：`) ||
        sumLower.startsWith(`${kwLower}:`) ||
        (kw.length >= 4 && sumLower.includes(kwLower))
      ) {
        out.push(item);
      }
    }
    return out;
  }

  supersedeBatchWithLinks(newId: string, oldIds: string[], nowMs: number = Date.now()): number {
    if (oldIds.length === 0) return 0;
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const until = localIso(ms);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const oldId of oldIds) {
        this.supersedeItem(oldId, newId, until);
        this.addLink(newId, oldId, 'contradicts', 1.0, ms);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    return oldIds.length;
  }

  listLinks(limit = 40): MemoryLink[] {
    const cap = Math.min(200, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(`
        SELECT l.*, m1.summary AS src_summary, m2.summary AS peer_summary, m2.source_world AS peer_world
        FROM memory_links l
        JOIN memory_items m1 ON m1.id = l.src_id
        JOIN memory_items m2 ON m2.id = l.dst_id
        WHERE m1.review_status = 'active' AND m2.review_status = 'active'
        ORDER BY l.created_at_ms DESC
        LIMIT ?
      `)
      .all(cap) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: Number(r.id),
      srcId: String(r.src_id),
      dstId: String(r.dst_id),
      relation: r.relation as LinkRelation,
      weight: Number(r.weight),
      createdAtMs: Number(r.created_at_ms),
      srcSummary: r.src_summary ? String(r.src_summary) : undefined,
      peerSummary: r.peer_summary ? String(r.peer_summary) : undefined,
      peerSourceWorld: r.peer_world ? String(r.peer_world) : undefined,
    }));
  }

  listAudits(decision?: 'pending' | 'approved' | 'rejected', limit = 40): AuditReviewItem[] {
    const rows = decision
      ? (this.db
          .prepare('SELECT * FROM audit_and_review WHERE decision = ? ORDER BY created_at_local DESC LIMIT ?')
          .all(decision, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM audit_and_review ORDER BY created_at_local DESC LIMIT ?')
          .all(limit) as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToAudit(r));
  }

  hasAuditForTarget(issueType: AuditIssueType, targetItemId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 AS hit FROM audit_and_review WHERE issue_type = ? AND target_item_id = ? LIMIT 1')
      .get(issueType, targetItemId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  hasPendingConflictAudit(targetItemId: string, oldItemId: string): boolean {
    const rows = this.db
      .prepare("SELECT payload_json, decision FROM audit_and_review WHERE issue_type = 'conflict' AND target_item_id = ?")
      .all(targetItemId) as Array<{ payload_json: string; decision: string }>;
    for (const r of rows) {
      if (r.decision === 'pending') return true;
      try {
        const p = JSON.parse(r.payload_json) as { oldItemId?: string };
        if (p.oldItemId === oldItemId) return true;
      } catch {
        // ignore malformed json
      }
    }
    return false;
  }

  resolveAudit(auditId: string, decision: 'approved' | 'rejected', nowMs: number = Date.now()): boolean {
    const ms = Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
    const row = this.db.prepare('SELECT * FROM audit_and_review WHERE id = ?').get(auditId) as Record<string, unknown> | undefined;
    if (!row) return false;
    const audit = this.rowToAudit(row);
    if (audit.decision !== 'pending') return false;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare('UPDATE audit_and_review SET decision = ?, decided_at_local = ? WHERE id = ?')
        .run(decision, localIso(ms), auditId);

      if (audit.issueType === 'conflict' && audit.targetItemId) {
        const supersedeTarget = typeof audit.payload.oldItemId === 'string' ? audit.payload.oldItemId : '';
        if (decision === 'approved' && supersedeTarget) {
          this.supersedeItem(supersedeTarget, audit.targetItemId, localIso(ms));
        } else if (decision === 'rejected') {
          this.db.prepare('UPDATE memory_items SET review_status = ? WHERE id = ?').run('rejected', audit.targetItemId);
          this.vecCache.delete(audit.targetItemId);
        }
      } else if (audit.issueType === 'external_bridge_check' && audit.targetItemId && decision === 'rejected') {
        this.db.prepare('UPDATE memory_items SET review_status = ? WHERE id = ?').run('rejected', audit.targetItemId);
        this.vecCache.delete(audit.targetItemId);
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    return true;
  }

  addCommitment(opts: {
    title: string;
    promiseMaker?: 'user' | 'pet' | 'mutual';
    dueMs: number;
    softWindowHours?: number;
    toneHint?: 'gentle_nudge' | 'celebrate' | 'care_check';
    sourceMemoryId?: string;
    nowMs?: number;
  }): CommitmentItem {
    const rawNow = opts.nowMs ?? Date.now();
    const nowMs = Number.isFinite(rawNow) ? Math.floor(rawNow) : Date.now();
    if (!Number.isFinite(opts.dueMs)) {
      throw new Error('承诺到期时间无效。');
    }
    const dueMs = Math.floor(opts.dueMs);
    const title = String(opts.title ?? '').trim().slice(0, 140);
    if (!title) {
      throw new Error('承诺标题不能为空。');
    }
    const privacy = checkPrivacyGuard(title);
    if (privacy.blocked) {
      throw new PrivacyBlockedError(`承诺标题命中隐私拦截（${privacy.ruleLabel}），已拒绝创建。`);
    }
    const id = `cmt-${nowMs}-${randomUUID().slice(0, 6)}`;
    const dueAtUtc = new Date(dueMs).toISOString();
    const dueAtLocal = localIso(dueMs);
    const createdAtLocal = localIso(nowMs);
    const rawSoft = Number(opts.softWindowHours ?? 12);
    const softHours = Number.isFinite(rawSoft) ? Math.max(1, Math.min(72, rawSoft)) : 12;
    const maker = opts.promiseMaker ?? 'mutual';
    const tone = opts.toneHint ?? 'gentle_nudge';
    this.db
      .prepare(`
        INSERT INTO commitments (
          id, title, promise_maker, due_at_utc, due_at_local, due_ms,
          soft_window_hours, tone_hint, status, source_memory_id, last_reminded_at_ms, created_at_local
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, 0, ?)
      `)
      .run(id, title, maker, dueAtUtc, dueAtLocal, dueMs, softHours, tone, opts.sourceMemoryId ?? '', createdAtLocal);

    return {
      id,
      title,
      promiseMaker: maker,
      dueAtUtc,
      dueAtLocal,
      dueMs,
      softWindowHours: softHours,
      toneHint: tone,
      status: 'open',
      sourceMemoryId: opts.sourceMemoryId ?? '',
      lastRemindedAtMs: 0,
      createdAtLocal,
    };
  }

  listCommitments(status?: CommitmentStatus): CommitmentItem[] {
    const rows = status
      ? (this.db.prepare('SELECT * FROM commitments WHERE status = ? ORDER BY due_ms ASC').all(status) as Array<Record<string, unknown>>)
      : (this.db.prepare('SELECT * FROM commitments ORDER BY due_ms ASC').all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.rowToCommitment(r));
  }

  updateCommitmentStatus(
    id: string,
    status: CommitmentStatus,
    opts?: { lastRemindedAtMs?: number; snoozeHours?: number },
  ): boolean {
    const existing = this.db.prepare('SELECT * FROM commitments WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!existing) return false;
    if (status === 'snoozed') {
      const rawHours = Number(opts?.snoozeHours ?? 24);
      const snoozeHours = Number.isFinite(rawHours) ? Math.max(1, Math.min(720, rawHours)) : 24;
      const nextDue = Math.floor(Math.max(Date.now(), Number(existing.due_ms)) + snoozeHours * 3600_000);
      this.db
        .prepare('UPDATE commitments SET status = ?, due_ms = ?, due_at_utc = ?, due_at_local = ? WHERE id = ?')
        .run('open', nextDue, new Date(nextDue).toISOString(), localIso(nextDue), id);
      return true;
    }
    const lastReminded = opts?.lastRemindedAtMs !== undefined && Number.isFinite(opts.lastRemindedAtMs)
      ? Math.floor(opts.lastRemindedAtMs)
      : null;
    this.db
      .prepare('UPDATE commitments SET status = ?, last_reminded_at_ms = COALESCE(?, last_reminded_at_ms) WHERE id = ?')
      .run(status, lastReminded, id);
    return true;
  }

  /**
   * 混合召回：FTS5 BM25 Top-20 + 同空间内存 Int8 余弦 Top-20 + 1 跳 Zettelkasten 关联扩展 Top-10，
   * 经 RRF 融合与 ACT-R 保持率四因子重排，严格区分「精确对得上（exact）」与「可能沾边（maybe）」。
   */
  hybridRecall(
    query: string,
    opts?: {
      limit?: number;
      queryVec?: Int8Array;
      queryModelId?: string;
      nowMs?: number;
      touchHits?: boolean;
      includeExternal?: boolean;
      excludeIds?: ReadonlySet<string>;
      includeColdArchived?: boolean;
    },
  ): RankedRecallItem[] {
    const nowMs = opts?.nowMs !== undefined && Number.isFinite(opts.nowMs) ? Math.floor(opts.nowMs) : Date.now();
    const limit = Math.min(20, Math.max(1, Math.floor(Number(opts?.limit ?? 6) || 6)));
    const q = String(query ?? '').trim();
    if (!q) return [];
    const includeExternal = opts?.includeExternal !== false;
    const includeColdArchived = opts?.includeColdArchived === true;
    const excludeIds = opts?.excludeIds;
    const extSqlFilter = includeExternal ? '' : " AND m.trust_tier != 'external'";
    const coldSqlFilter = includeColdArchived ? '' : ' AND m.cold_archived = 0';

    // 1. 词法检索 Top-20（先滤除单字及超长中文整句再切 24 词元，避免 ≥24 字查询截断多字 bigram/trigram）
    const allTokens = buildSearchTokens(q).split(' ').filter(Boolean);
    const longTokens = allTokens.filter((t) => t.length >= 2 && !(t.length > 10 && /[\u4e00-\u9fa5]/.test(t)));
    const fallbackLong = longTokens.length > 0 ? longTokens : allTokens.filter((t) => t.length >= 2);
    const meaningfulTokens = (
      fallbackLong.length > 0
        ? fallbackLong
        : allTokens.filter((t) => /[\u4e00-\u9fa5]|[a-z0-9]/i.test(t))
    ).slice(0, 24);
    const lexicalHits = new Map<string, number>();

    if (this.ftsAvailable && meaningfulTokens.length > 0) {
      try {
        const ftsExpr = meaningfulTokens.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        const rows = this.db
          .prepare(`
            SELECT f.item_id, m.summary, m.raw_quote, m.tags_json
            FROM memory_fts f
            JOIN memory_items m ON m.id = f.item_id
            WHERE memory_fts MATCH ? AND m.review_status = 'active'${extSqlFilter}${coldSqlFilter}
            ORDER BY bm25(memory_fts)
            LIMIT 20
          `)
          .all(ftsExpr) as Array<{ item_id: string; summary: string; raw_quote: string; tags_json: string }>;
        for (const r of rows) {
          if (excludeIds?.has(r.item_id)) continue;
          const hay = `${r.summary} ${r.raw_quote} ${r.tags_json}`.toLowerCase();
          let matched = 0;
          for (const tok of meaningfulTokens) {
            if (hay.includes(tok)) matched += 1;
          }
          lexicalHits.set(r.item_id, matched / Math.max(1, meaningfulTokens.length));
        }
      } catch {
        // ignore FTS syntax edge cases
      }
    }

    if (lexicalHits.size === 0 && meaningfulTokens.length > 0) {
      const candidates = this.db
        .prepare(
          `SELECT id, summary, raw_quote, tags_json FROM memory_items m WHERE m.review_status = 'active'${extSqlFilter}${coldSqlFilter} ORDER BY recorded_at_ms DESC LIMIT 400`,
        )
        .all() as Array<{ id: string; summary: string; raw_quote: string; tags_json: string }>;
      candidates
        .filter((c) => !excludeIds?.has(c.id))
        .map((c) => {
          const hay = `${c.summary} ${c.raw_quote} ${c.tags_json}`.toLowerCase();
          let hit = 0;
          for (const t of meaningfulTokens) if (hay.includes(t)) hit++;
          return { id: c.id, cov: hit / Math.max(1, meaningfulTokens.length), hit };
        })
        .filter((x) => x.hit > 0)
        .sort((a, b) => b.cov - a.cov)
        .slice(0, 20)
        .forEach((s) => lexicalHits.set(s.id, s.cov));
    }

    const lexicalIds = [...lexicalHits.keys()];

    // 2. 内存 Int8 向量余弦 Top-20（外部模型查询时同时兼容适配器写入的 local-int8-128 向量，严格校验维度一致）
    const qModelId = opts?.queryModelId ?? 'local-int8-128';
    const qVec = opts?.queryVec ?? quantizeInt8(embedTextLocally(q)).q;
    const localQVec = qModelId === 'local-int8-128' ? qVec : quantizeInt8(embedTextLocally(q)).q;
    const vecRanked: Array<{ id: string; sim: number }> = [];
    for (const [itemId, entry] of this.vecCache) {
      if (excludeIds?.has(itemId)) continue;
      if (!includeExternal && entry.trustTier === 'external') continue;
      let sim = 0;
      if (entry.modelId === qModelId && entry.vec.length === qVec.length) {
        sim = cosineInt8(qVec, entry.vec);
      } else if (entry.modelId === 'local-int8-128' && entry.vec.length === localQVec.length) {
        sim = cosineInt8(localQVec, entry.vec);
      } else {
        continue;
      }
      if (sim > 0.14) vecRanked.push({ id: itemId, sim });
    }
    vecRanked.sort((a, b) => b.sim - a.sim);
    const vecTop = vecRanked.slice(0, 20);

    // 3. 1 跳 Zettelkasten 关联扩展 Top-10
    const seedIds = [...new Set([...lexicalIds.slice(0, 5), ...vecTop.slice(0, 5).map((v) => v.id)])];
    const linkBonus = new Map<string, string[]>();
    if (seedIds.length > 0) {
      const placeholders = seedIds.map(() => '?').join(',');
      const linkRows = this.db
        .prepare(
          `SELECT src_id, dst_id, relation FROM memory_links WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders}) ORDER BY weight DESC LIMIT 20`,
        )
        .all(...seedIds, ...seedIds) as Array<{ src_id: string; dst_id: string; relation: string }>;
      for (const lr of linkRows) {
        const target = seedIds.includes(lr.src_id) ? lr.dst_id : lr.src_id;
        if (!seedIds.includes(target) && !excludeIds?.has(target)) {
          const arr = linkBonus.get(target) ?? [];
          arr.push(lr.relation);
          linkBonus.set(target, arr);
        }
      }
    }

    // 4. RRF 融合 + ACT-R/艾宾浩斯四因子重排
    const rrf = new Map<string, number>();
    const addRrf = (id: string, rank: number, w = 1) => {
      rrf.set(id, (rrf.get(id) ?? 0) + w / (60 + rank + 1));
    };
    lexicalIds.forEach((id, i) => addRrf(id, i, 1.15));
    vecTop.forEach((v, i) => addRrf(v.id, i, 1.0));
    [...linkBonus.keys()].slice(0, 10).forEach((id, i) => addRrf(id, i, 0.7));

    const openCommitSourceIds = new Set(
      (
        this.db
          .prepare("SELECT source_memory_id FROM commitments WHERE status IN ('open', 'reminded_once') AND source_memory_id != ''")
          .all() as Array<{ source_memory_id: string }>
      ).map((r) => r.source_memory_id),
    );

    const vecMap = new Map(vecTop.map((v) => [v.id, v.sim]));
    const candidateIds = [...rrf.keys()].filter((id) => !excludeIds?.has(id));
    if (candidateIds.length === 0) return [];

    const ph = candidateIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT * FROM memory_items m WHERE m.id IN (${ph}) AND m.review_status = 'active'${extSqlFilter}${coldSqlFilter}`)
      .all(...candidateIds) as Array<Record<string, unknown>>;

    const ranked: RankedRecallItem[] = [];
    for (const r of rows) {
      const item = this.rowToMemory(r);
      const lexCov = lexicalHits.get(item.id) ?? 0;
      // 冷归档条仅在词法直接命中时作为兜底返回，未命中时不随弱向量/关联边泛出
      if (item.coldArchived && lexCov <= 0) continue;

      const retention = computeRetention(item, openCommitSourceIds.has(item.id), nowMs);
      const rrfScore = rrf.get(item.id) ?? 0;
      const impWeight = 0.6 + item.importance * 0.08;
      const trustWeight = item.trustTier === 'external' ? 0.78 : 1.0;
      const sem = vecMap.get(item.id) ?? 0;
      const isDirectExact =
        item.summary.toLowerCase().includes(q.toLowerCase()) ||
        lexCov >= 0.45 ||
        sem >= 0.55;
      const tier: 'exact' | 'maybe' = isDirectExact ? 'exact' : 'maybe';
      const relevanceWeight = (0.25 + 0.75 * Math.max(lexCov, sem)) * (tier === 'exact' ? 1.8 : 1.0);
      const finalScore = rrfScore * relevanceWeight * impWeight * (0.45 + 0.55 * retention) * trustWeight;
      ranked.push({
        item,
        score: finalScore,
        retention,
        semanticScore: sem,
        tier,
        matchedLinks: linkBonus.get(item.id) ?? [],
      });
    }

    ranked.sort((a, b) => b.score - a.score);
    const out = ranked.slice(0, limit);

    if (opts?.touchHits !== false && out.length > 0) {
      const upd = this.db.prepare('UPDATE memory_items SET access_count = access_count + 1, last_accessed_at_ms = ? WHERE id = ?');
      for (const hit of out) upd.run(nowMs, hit.item.id);
    }
    return out;
  }

  getStats(): {
    totalActive: number;
    byWorld: Record<string, number>;
    openCommitments: number;
    pendingAudits: number;
    linksCount: number;
    coldArchivedCount: number;
    ftsAvailable: boolean;
  } {
    const totalActive = (this.db.prepare("SELECT count(*) AS c FROM memory_items WHERE review_status = 'active'").get() as { c: number }).c;
    const coldArchivedCount = (this.db.prepare('SELECT count(*) AS c FROM memory_items WHERE cold_archived = 1').get() as { c: number }).c;
    const openCommitments = (this.db.prepare("SELECT count(*) AS c FROM commitments WHERE status IN ('open', 'reminded_once')").get() as { c: number }).c;
    const pendingAudits = (this.db.prepare("SELECT count(*) AS c FROM audit_and_review WHERE decision = 'pending'").get() as { c: number }).c;
    const linksCount = (this.db.prepare('SELECT count(*) AS c FROM memory_links').get() as { c: number }).c;
    const worldRows = this.db
      .prepare("SELECT source_world, count(*) AS c FROM memory_items WHERE review_status = 'active' GROUP BY source_world")
      .all() as Array<{ source_world: string; c: number }>;
    const byWorld: Record<string, number> = {};
    for (const w of worldRows) byWorld[w.source_world] = w.c;
    return { totalActive, byWorld, openCommitments, pendingAudits, linksCount, coldArchivedCount, ftsAvailable: this.ftsAvailable };
  }

  exportRecords(opts?: { includeHistory?: boolean }): {
    memories: MemoryItem[];
    links: KeepsakeExportLink[];
    commitments: CommitmentItem[];
  } {
    const includeHistory = opts?.includeHistory !== false;
    const memRows = (
      includeHistory
        ? this.db
            .prepare("SELECT * FROM memory_items WHERE review_status != 'rejected' ORDER BY recorded_at_ms ASC, id ASC")
            .all()
        : this.db
            .prepare("SELECT * FROM memory_items WHERE review_status = 'active' AND cold_archived = 0 ORDER BY recorded_at_ms ASC, id ASC")
            .all()
    ) as Array<Record<string, unknown>>;

    const memories = memRows.map((r) => this.rowToMemory(r));
    const memIdSet = new Set(memories.map((m) => m.id));

    const linkRows = this.db
      .prepare('SELECT src_id, dst_id, relation, weight, created_at_ms FROM memory_links ORDER BY created_at_ms ASC, id ASC')
      .all() as Array<Record<string, unknown>>;
    const links: KeepsakeExportLink[] = [];
    for (const r of linkRows) {
      const srcId = String(r.src_id);
      const dstId = String(r.dst_id);
      if (!memIdSet.has(srcId) || !memIdSet.has(dstId)) continue;
      links.push({
        srcId,
        dstId,
        relation: r.relation as LinkRelation,
        weight: Number(r.weight),
        createdAtMs: Number(r.created_at_ms),
      });
    }

    const commitRows = (
      includeHistory
        ? this.db.prepare('SELECT * FROM commitments ORDER BY due_ms ASC, id ASC').all()
        : this.db
            .prepare("SELECT * FROM commitments WHERE status IN ('open', 'reminded_once') ORDER BY due_ms ASC, id ASC")
            .all()
    ) as Array<Record<string, unknown>>;
    const commitments = commitRows.map((r) => this.rowToCommitment(r));

    return { memories, links, commitments };
  }

  importRecords(
    payload: ParsedImportPayload,
    opts?: { dryRun?: boolean; nowMs?: number },
  ): ImportMemoriesResult {
    const dryRun = Boolean(opts?.dryRun);
    const nowMs = opts?.nowMs !== undefined && Number.isFinite(opts.nowMs) ? Math.floor(opts.nowMs) : Date.now();

    const existingSourceRows = this.db
      .prepare("SELECT id, source_key FROM memory_items WHERE source_key IS NOT NULL AND source_key != ''")
      .all() as Array<{ id: string; source_key: string }>;
    const existingSourceMap = new Map<string, string>();
    for (const r of existingSourceRows) {
      existingSourceMap.set(r.source_key, r.id);
    }

    const existingIds = new Set<string>(
      (this.db.prepare('SELECT id FROM memory_items').all() as Array<{ id: string }>).map((r) => r.id),
    );

    const existingLinkRows = this.db
      .prepare('SELECT src_id, dst_id, relation FROM memory_links')
      .all() as Array<{ src_id: string; dst_id: string; relation: string }>;
    const existingLinkKeys = new Set<string>();
    for (const r of existingLinkRows) {
      existingLinkKeys.add(`${r.src_id}\0${r.dst_id}\0${r.relation}`);
    }

    const existingCommitRows = this.db
      .prepare('SELECT title, due_ms, promise_maker FROM commitments')
      .all() as Array<{ title: string; due_ms: number; promise_maker: string }>;
    const existingCommitKeys = new Set<string>();
    for (const r of existingCommitRows) {
      existingCommitKeys.add(`${r.title}\0${Number(r.due_ms)}\0${r.promise_maker}`);
    }

    const idMap = new Map<string, string>();
    const batchSourceToId = new Map<string, string>();
    const batchCommitKeys = new Set<string>();
    const batchPrivacyKeys = new Set<string>();
    const blockedSamples: ImportMemoriesResult['blockedSamples'] = [];

    let memoriesInserted = 0;
    let memoriesDuplicate = 0;
    let memoriesInvalid = payload.invalidMemories;
    let blockedPrivacy = 0;

    interface PlannedMemory {
      newId: string;
      oldId: string;
      kind: MemoryKind;
      sourceWorld: string;
      trustTier: TrustTier;
      observerPeerId: string;
      subjectPeerId: string;
      validFrom: string;
      validUntil: string | null;
      supersededBy: string | null;
      recordedAtUtc: string;
      recordedAtLocal: string;
      recordedAtMs: number;
      summary: string;
      rawQuote: string;
      tags: string[];
      emotionalValence: number;
      importance: number;
      accessCount: number;
      lastAccessedAtMs: number;
      stabilityDays: number;
      isPinned: boolean;
      reviewStatus: 'active' | 'superseded' | 'pending_review';
      coldArchived: boolean;
      sourceKey: string;
    }

    interface PendingPrivacyAudit {
      sourceKeyHash: string;
      ruleId: string;
      ruleLabel: string;
      sourceWorld: string;
      sourceKeyPreview: string;
      redactedPreview: string;
    }

    const plannedMemories: PlannedMemory[] = [];
    const pendingPrivacyAudits: PendingPrivacyAudit[] = [];

    for (const cand of payload.memories) {
      const rawSummary = String(cand.summary ?? '').trim();
      const rawQuoteFull = String(cand.rawQuote ?? '').trim();
      const tags = (cand.tags ?? []).map((t) => String(t).trim()).filter(Boolean).slice(0, 12);
      if (!rawSummary) {
        memoriesInvalid += 1;
        continue;
      }

      const recMs = Number.isFinite(cand.recordedAtMs) && cand.recordedAtMs > 0 ? Math.floor(cand.recordedAtMs) : nowMs;
      const fallbackHash = createHash('sha1')
        .update(`${cand.kind}\0${rawSummary}\0${rawQuoteFull}\0${localDateKey(recMs)}`)
        .digest('hex')
        .slice(0, 20);
      const sourceKey = cand.sourceKey ? cand.sourceKey : `import:${fallbackHash}`;
      const sourceKeyHash = createHash('sha1').update(sourceKey).digest('hex').slice(0, 16);

      // 截断前全量隐私检测（严守截断前检测与审核表脱敏红线）
      const privacy = checkPrivacyGuard(`${rawSummary}\n${rawQuoteFull}\n${tags.join(' ')}`);
      if (privacy.blocked) {
        blockedPrivacy += 1;
        if (blockedSamples.length < 5) {
          blockedSamples.push({
            kind: 'memory',
            ruleLabel: privacy.ruleLabel,
            redactedPreview: privacy.redactedPreview,
          });
        }
        if (!dryRun && !batchPrivacyKeys.has(sourceKeyHash) && !this.getCursor(`privacy-blocked:${sourceKeyHash}`)) {
          batchPrivacyKeys.add(sourceKeyHash);
          pendingPrivacyAudits.push({
            sourceKeyHash,
            ruleId: privacy.ruleId,
            ruleLabel: privacy.ruleLabel,
            sourceWorld: cand.sourceWorld || 'import',
            sourceKeyPreview: redactSensitiveText(sourceKey),
            redactedPreview: privacy.redactedPreview,
          });
        }
        continue;
      }

      const existingId = existingSourceMap.get(sourceKey);
      if (existingId) {
        memoriesDuplicate += 1;
        if (cand.oldId) idMap.set(cand.oldId, existingId);
        continue;
      }
      const batchExistingId = batchSourceToId.get(sourceKey);
      if (batchExistingId) {
        memoriesDuplicate += 1;
        if (cand.oldId) idMap.set(cand.oldId, batchExistingId);
        continue;
      }

      const newId = `mem-${recMs}-${randomUUID().slice(0, 8)}`;
      batchSourceToId.set(sourceKey, newId);
      if (cand.oldId) idMap.set(cand.oldId, newId);

      const recordedAtUtc = new Date(recMs).toISOString();
      const recordedAtLocal = localIso(recMs);
      plannedMemories.push({
        newId,
        oldId: cand.oldId,
        kind: cand.kind,
        sourceWorld: cand.sourceWorld || 'import',
        trustTier: cand.trustTier || 'user',
        observerPeerId: cand.observerPeerId || 'pet',
        subjectPeerId: cand.subjectPeerId || 'user',
        validFrom: cand.validFrom || recordedAtLocal,
        validUntil: cand.validUntil ?? null,
        supersededBy: cand.supersededBy ?? null,
        recordedAtUtc,
        recordedAtLocal,
        recordedAtMs: recMs,
        summary: rawSummary.slice(0, 120),
        rawQuote: rawQuoteFull.slice(0, 600),
        tags,
        emotionalValence: cand.emotionalValence,
        importance: cand.importance,
        accessCount: cand.accessCount,
        lastAccessedAtMs: cand.lastAccessedAtMs,
        stabilityDays: cand.stabilityDays,
        isPinned: cand.isPinned,
        reviewStatus: cand.reviewStatus,
        coldArchived: cand.coldArchived,
        sourceKey,
      });
      memoriesInserted += 1;
    }

    const resolveTargetMemId = (refId: string): string => {
      if (!refId) return '';
      const mapped = idMap.get(refId);
      if (mapped) return mapped;
      return existingIds.has(refId) ? refId : '';
    };

    let linksInserted = 0;
    let linksSkipped = 0;
    const plannedLinks: Array<{ srcId: string; dstId: string; relation: LinkRelation; weight: number; createdAtMs: number }> = [];
    const batchLinkKeys = new Set<string>();
    for (const l of payload.links) {
      const srcActual = resolveTargetMemId(l.srcId);
      const dstActual = resolveTargetMemId(l.dstId);
      if (!srcActual || !dstActual || srcActual === dstActual) {
        linksSkipped += 1;
        continue;
      }
      const key = `${srcActual}\0${dstActual}\0${l.relation}`;
      if (existingLinkKeys.has(key) || batchLinkKeys.has(key)) {
        linksSkipped += 1;
        continue;
      }
      batchLinkKeys.add(key);
      plannedLinks.push({
        srcId: srcActual,
        dstId: dstActual,
        relation: l.relation,
        weight: l.weight,
        createdAtMs: l.createdAtMs,
      });
      linksInserted += 1;
    }

    let commitmentsInserted = 0;
    let commitmentsDuplicate = 0;
    let commitmentsInvalid = payload.invalidCommitments;
    const plannedCommitments: Array<{
      id: string;
      title: string;
      promiseMaker: CommitmentItem['promiseMaker'];
      dueAtUtc: string;
      dueAtLocal: string;
      dueMs: number;
      softWindowHours: number;
      toneHint: CommitmentItem['toneHint'];
      status: CommitmentStatus;
      sourceMemoryId: string;
      lastRemindedAtMs: number;
      createdAtLocal: string;
    }> = [];

    for (const c of payload.commitments) {
      const rawTitle = String(c.title ?? '').trim();
      if (!rawTitle || !Number.isFinite(c.dueMs)) {
        commitmentsInvalid += 1;
        continue;
      }
      const privacy = checkPrivacyGuard(rawTitle);
      if (privacy.blocked) {
        blockedPrivacy += 1;
        if (blockedSamples.length < 5) {
          blockedSamples.push({
            kind: 'commitment',
            ruleLabel: privacy.ruleLabel,
            redactedPreview: privacy.redactedPreview,
          });
        }
        continue;
      }
      const title = rawTitle.slice(0, 140);
      const dueMs = Math.floor(c.dueMs);
      const commitKey = `${title}\0${dueMs}\0${c.promiseMaker}`;
      if (existingCommitKeys.has(commitKey) || batchCommitKeys.has(commitKey)) {
        commitmentsDuplicate += 1;
        continue;
      }
      batchCommitKeys.add(commitKey);
      plannedCommitments.push({
        id: `cmt-${nowMs}-${randomUUID().slice(0, 6)}`,
        title,
        promiseMaker: c.promiseMaker,
        dueAtUtc: new Date(dueMs).toISOString(),
        dueAtLocal: localIso(dueMs),
        dueMs,
        softWindowHours: c.softWindowHours,
        toneHint: c.toneHint,
        status: c.status,
        sourceMemoryId: resolveTargetMemId(c.sourceMemoryId),
        lastRemindedAtMs: c.lastRemindedAtMs,
        createdAtLocal: c.createdAtLocal || localIso(nowMs),
      });
      commitmentsInserted += 1;
    }

    if (!dryRun && (plannedMemories.length > 0 || plannedLinks.length > 0 || plannedCommitments.length > 0 || pendingPrivacyAudits.length > 0)) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const pa of pendingPrivacyAudits) {
          this.setCursor(`privacy-blocked:${pa.sourceKeyHash}`, pa.ruleId, nowMs);
          this.addAudit(
            pa.sourceKeyHash,
            'secret_blocked',
            {
              ruleId: pa.ruleId,
              ruleLabel: pa.ruleLabel,
              sourceWorld: pa.sourceWorld,
              sourceKeyHash: pa.sourceKeyHash,
              sourceKeyPreview: pa.sourceKeyPreview,
              redactedPreview: pa.redactedPreview,
            },
            nowMs,
          );
        }

        const insertMemStmt = this.db.prepare(`
          INSERT INTO memory_items (
            id, kind, source_world, trust_tier, observer_peer_id, subject_peer_id,
            valid_from, valid_until, superseded_by, recorded_at_utc, recorded_at_local, recorded_at_ms,
            summary, raw_quote, tags_json, emotional_valence, importance,
            access_count, last_accessed_at_ms, stability_days, is_pinned, review_status, cold_archived, source_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const insertFtsStmt = this.ftsAvailable
          ? this.db.prepare('INSERT INTO memory_fts (item_id, body) VALUES (?, ?)')
          : null;
        const insertVecStmt = this.db.prepare(
          'INSERT INTO memory_vectors (item_id, model_id, vec_int8, norm_scale) VALUES (?, ?, ?, ?)',
        );

        for (const m of plannedMemories) {
          insertMemStmt.run(
            m.newId,
            m.kind,
            m.sourceWorld,
            m.trustTier,
            m.observerPeerId,
            m.subjectPeerId,
            m.validFrom,
            m.validUntil,
            m.recordedAtUtc,
            m.recordedAtLocal,
            m.recordedAtMs,
            m.summary,
            m.rawQuote,
            JSON.stringify(m.tags),
            m.emotionalValence,
            m.importance,
            m.accessCount,
            m.lastAccessedAtMs,
            m.stabilityDays,
            m.isPinned ? 1 : 0,
            m.reviewStatus,
            m.coldArchived ? 1 : 0,
            m.sourceKey,
          );

          if (insertFtsStmt) {
            const ftsBody = buildSearchTokens(`${m.summary} ${m.rawQuote} ${m.tags.join(' ')}`);
            insertFtsStmt.run(m.newId, ftsBody);
          }

          const { q, scale } = quantizeInt8(embedTextLocally(`${m.summary} ${m.tags.join(' ')} ${m.rawQuote}`));
          const vecBytes = new Uint8Array(q.buffer, q.byteOffset, q.byteLength);
          insertVecStmt.run(m.newId, 'local-int8-128', vecBytes, scale);
        }

        const updateSupStmt = this.db.prepare('UPDATE memory_items SET superseded_by = ? WHERE id = ?');
        for (const m of plannedMemories) {
          if (!m.supersededBy) continue;
          const mappedSup = resolveTargetMemId(m.supersededBy);
          if (mappedSup && mappedSup !== m.newId) {
            updateSupStmt.run(mappedSup, m.newId);
          }
        }

        const insertLinkStmt = this.db.prepare(
          'INSERT OR IGNORE INTO memory_links (src_id, dst_id, relation, weight, created_at_ms) VALUES (?, ?, ?, ?, ?)',
        );
        for (const l of plannedLinks) {
          insertLinkStmt.run(l.srcId, l.dstId, l.relation, l.weight, l.createdAtMs);
        }

        const insertCommitStmt = this.db.prepare(`
          INSERT INTO commitments (
            id, title, promise_maker, due_at_utc, due_at_local, due_ms,
            soft_window_hours, tone_hint, status, source_memory_id, last_reminded_at_ms, created_at_local
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const c of plannedCommitments) {
          insertCommitStmt.run(
            c.id,
            c.title,
            c.promiseMaker,
            c.dueAtUtc,
            c.dueAtLocal,
            c.dueMs,
            c.softWindowHours,
            c.toneHint,
            c.status,
            c.sourceMemoryId,
            c.lastRemindedAtMs,
            c.createdAtLocal,
          );
        }

        this.db.exec('COMMIT');
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }

      if (plannedMemories.length > 0) {
        this.reloadVectorCache();
      }
    }

    return {
      dryRun,
      detectedFormat: payload.detectedFormat,
      memoriesTotal: payload.memories.length + payload.invalidMemories,
      memoriesInserted,
      memoriesDuplicate,
      memoriesInvalid,
      linksTotal: payload.links.length,
      linksInserted,
      linksSkipped,
      commitmentsTotal: payload.commitments.length + payload.invalidCommitments,
      commitmentsInserted,
      commitmentsDuplicate,
      commitmentsInvalid,
      blockedPrivacy,
      blockedSamples,
      warnings: payload.warnings,
    };
  }
}
