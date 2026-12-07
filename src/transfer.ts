import {
  localIso,
  type CommitmentItem,
  type CommitmentStatus,
  type LinkRelation,
  type MemoryItem,
  type MemoryKind,
  type TrustTier,
} from './types.ts';

export const KEEPSAKE_EXPORT_FORMAT = 'coopani-keepsake-memory-export' as const;
export const KEEPSAKE_EXPORT_SCHEMA_VERSION = 1 as const;

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
export const MAX_IMPORT_MEMORIES = 10_000;
export const MAX_IMPORT_LINKS = 20_000;
export const MAX_IMPORT_COMMITMENTS = 2_000;

const VALID_KINDS = new Set<MemoryKind>(['fact', 'episodic', 'preference', 'anchor', 'reflection']);
const VALID_TRUST = new Set<TrustTier>(['self', 'user', 'external']);
const VALID_RELATIONS = new Set<LinkRelation>([
  'co_occurred',
  'caused_by',
  'contradicts',
  'echoes_music',
  'same_city',
  'reflected_from',
]);
const VALID_COMMIT_STATUS = new Set<CommitmentStatus>([
  'open',
  'reminded_once',
  'fulfilled',
  'gracefully_expired',
  'snoozed',
]);
const VALID_MAKERS = new Set<CommitmentItem['promiseMaker']>(['user', 'pet', 'mutual']);
const VALID_TONES = new Set<CommitmentItem['toneHint']>(['gentle_nudge', 'celebrate', 'care_check']);

export interface KeepsakeExportLink {
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  weight: number;
  createdAtMs: number;
}

export interface KeepsakeExportBundle {
  format: typeof KEEPSAKE_EXPORT_FORMAT;
  schemaVersion: typeof KEEPSAKE_EXPORT_SCHEMA_VERSION;
  exportedAtUtc: string;
  exportedAtLocal: string;
  exporterVersion: string;
  botName: string;
  includeHistory: boolean;
  counts: {
    memories: number;
    links: number;
    commitments: number;
  };
  memories: MemoryItem[];
  links: KeepsakeExportLink[];
  commitments: CommitmentItem[];
}

export interface ImportMemoryCandidate {
  oldId: string;
  kind: MemoryKind;
  sourceWorld: string;
  trustTier: TrustTier;
  observerPeerId: string;
  subjectPeerId: string;
  validFrom?: string;
  validUntil: string | null;
  supersededBy: string | null;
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

export interface ImportLinkCandidate {
  srcId: string;
  dstId: string;
  relation: LinkRelation;
  weight: number;
  createdAtMs: number;
}

export interface ImportCommitmentCandidate {
  title: string;
  promiseMaker: 'user' | 'pet' | 'mutual';
  dueMs: number;
  softWindowHours: number;
  toneHint: 'gentle_nudge' | 'celebrate' | 'care_check';
  status: CommitmentStatus;
  sourceMemoryId: string;
  lastRemindedAtMs: number;
  createdAtLocal: string;
}

export interface ParsedImportPayload {
  detectedFormat: 'keepsake-json' | 'json-array' | 'jsonl' | 'markdown';
  memories: ImportMemoryCandidate[];
  links: ImportLinkCandidate[];
  commitments: ImportCommitmentCandidate[];
  invalidMemories: number;
  invalidCommitments: number;
  warnings: string[];
}

export interface ImportMemoriesResult {
  dryRun: boolean;
  detectedFormat: ParsedImportPayload['detectedFormat'];
  memoriesTotal: number;
  memoriesInserted: number;
  memoriesDuplicate: number;
  memoriesInvalid: number;
  linksTotal: number;
  linksInserted: number;
  linksSkipped: number;
  commitmentsTotal: number;
  commitmentsInserted: number;
  commitmentsDuplicate: number;
  commitmentsInvalid: number;
  blockedPrivacy: number;
  blockedSamples: Array<{ kind: 'memory' | 'commitment'; ruleLabel: string; redactedPreview: string }>;
  warnings: string[];
}

function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null;
}

function parseTimestampMs(obj: Record<string, unknown>, fallbackMs: number): number {
  for (const key of ['recordedAtMs', 'tsMs', 'createdAtMs']) {
    const n = Number(obj[key]);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  for (const key of ['recordedAtUtc', 'recordedAtLocal', 'validFrom', 'ts', 'date']) {
    const raw = obj[key];
    if (typeof raw === 'string' && raw.trim()) {
      const parsed = Date.parse(raw.trim());
      if (Number.isFinite(parsed)) return Math.floor(parsed);
    }
  }
  return fallbackMs;
}

function normalizeMemoryCandidate(raw: unknown, fallbackMs: number): ImportMemoryCandidate | null {
  if (typeof raw === 'string') {
    const summary = raw.trim();
    if (!summary) return null;
    return {
      oldId: '',
      kind: 'fact',
      sourceWorld: 'import',
      trustTier: 'user',
      observerPeerId: 'pet',
      subjectPeerId: 'user',
      validUntil: null,
      supersededBy: null,
      recordedAtMs: fallbackMs,
      summary,
      rawQuote: '',
      tags: [],
      emotionalValence: 0,
      importance: 5,
      accessCount: 0,
      lastAccessedAtMs: fallbackMs,
      stabilityDays: 30,
      isPinned: false,
      reviewStatus: 'active',
      coldArchived: false,
      sourceKey: '',
    };
  }

  const obj = asObject(raw);
  if (!obj) return null;

  const rawSummary = [obj.summary, obj.text, obj.content, obj.fact, obj.memory]
    .find((v) => typeof v === 'string' && v.trim().length > 0);
  const summary = typeof rawSummary === 'string' ? rawSummary.trim() : '';
  if (!summary) return null;

  const rawQuoteField = [obj.rawQuote, obj.quote, obj.detail]
    .find((v) => typeof v === 'string' && v.trim().length > 0);
  const rawQuote = typeof rawQuoteField === 'string' ? rawQuoteField.trim() : '';

  const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim() : '';
  const kind: MemoryKind = VALID_KINDS.has(kindRaw as MemoryKind) ? (kindRaw as MemoryKind) : 'fact';

  const sourceRaw = [obj.sourceWorld, obj.source, obj.world]
    .find((v) => typeof v === 'string' && v.trim().length > 0);
  const sourceWorld = typeof sourceRaw === 'string' ? sourceRaw.trim().slice(0, 64) : 'import';

  const trustRaw = typeof obj.trustTier === 'string' ? obj.trustTier.trim() : '';
  const trustTier: TrustTier = VALID_TRUST.has(trustRaw as TrustTier) ? (trustRaw as TrustTier) : 'user';

  const recordedAtMs = parseTimestampMs(obj, fallbackMs);

  const tagsRaw = Array.isArray(obj.tags) ? obj.tags : [];
  const tags = tagsRaw
    .map((t) => String(t ?? '').trim())
    .filter(Boolean)
    .slice(0, 12);

  const rawVal = Number(obj.emotionalValence);
  const emotionalValence = Number.isFinite(rawVal) ? Math.max(-1, Math.min(1, rawVal)) : 0;

  const rawImp = Number(obj.importance);
  const importance = Number.isFinite(rawImp) ? Math.min(10, Math.max(1, Math.round(rawImp))) : 5;

  const rawAcc = Number(obj.accessCount);
  const accessCount = Number.isFinite(rawAcc) && rawAcc >= 0 ? Math.floor(rawAcc) : 0;

  const rawLastAcc = Number(obj.lastAccessedAtMs);
  const lastAccessedAtMs = Number.isFinite(rawLastAcc) && rawLastAcc > 0 ? Math.floor(rawLastAcc) : recordedAtMs;

  const rawStab = Number(obj.stabilityDays);
  const defaultStab = kind === 'anchor' ? 45 : kind === 'fact' ? 60 : 14;
  const stabilityDays = Number.isFinite(rawStab) && rawStab > 0 ? rawStab : defaultStab;

  const reviewRaw = typeof obj.reviewStatus === 'string' ? obj.reviewStatus.trim() : '';
  const reviewStatus: ImportMemoryCandidate['reviewStatus'] =
    reviewRaw === 'superseded' || reviewRaw === 'pending_review' ? reviewRaw : 'active';

  const validFrom = typeof obj.validFrom === 'string' && obj.validFrom.trim() ? obj.validFrom.trim() : undefined;
  const validUntil = typeof obj.validUntil === 'string' && obj.validUntil.trim() ? obj.validUntil.trim() : null;
  const supersededBy = typeof obj.supersededBy === 'string' && obj.supersededBy.trim() ? obj.supersededBy.trim() : null;

  return {
    oldId: typeof obj.id === 'string' ? obj.id.trim() : '',
    kind,
    sourceWorld,
    trustTier,
    observerPeerId: typeof obj.observerPeerId === 'string' && obj.observerPeerId.trim() ? obj.observerPeerId.trim() : 'pet',
    subjectPeerId: typeof obj.subjectPeerId === 'string' && obj.subjectPeerId.trim() ? obj.subjectPeerId.trim() : 'user',
    validFrom,
    validUntil,
    supersededBy,
    recordedAtMs,
    summary,
    rawQuote,
    tags,
    emotionalValence,
    importance,
    accessCount,
    lastAccessedAtMs,
    stabilityDays,
    isPinned: Boolean(obj.isPinned),
    reviewStatus,
    coldArchived: Boolean(obj.coldArchived),
    sourceKey: typeof obj.sourceKey === 'string' ? obj.sourceKey.trim() : '',
  };
}

function normalizeLinkCandidate(raw: unknown, fallbackMs: number): ImportLinkCandidate | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const srcId = typeof obj.srcId === 'string' ? obj.srcId.trim() : '';
  const dstId = typeof obj.dstId === 'string' ? obj.dstId.trim() : '';
  const relRaw = typeof obj.relation === 'string' ? obj.relation.trim() : '';
  if (!srcId || !dstId || srcId === dstId || !VALID_RELATIONS.has(relRaw as LinkRelation)) {
    return null;
  }
  const rawWeight = Number(obj.weight);
  const weight = Number.isFinite(rawWeight) ? Math.max(0.05, Math.min(2, rawWeight)) : 0.8;
  const rawCreated = Number(obj.createdAtMs);
  const createdAtMs = Number.isFinite(rawCreated) && rawCreated > 0 ? Math.floor(rawCreated) : fallbackMs;
  return {
    srcId,
    dstId,
    relation: relRaw as LinkRelation,
    weight,
    createdAtMs,
  };
}

function normalizeCommitmentCandidate(raw: unknown, fallbackMs: number): ImportCommitmentCandidate | null {
  const obj = asObject(raw);
  if (!obj) return null;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  if (!title) return null;

  let dueMs = Number(obj.dueMs);
  if (!Number.isFinite(dueMs)) {
    const rawDue = typeof obj.dueAtUtc === 'string' ? obj.dueAtUtc : typeof obj.dueAtLocal === 'string' ? obj.dueAtLocal : '';
    dueMs = rawDue ? Date.parse(rawDue) : NaN;
  }
  if (!Number.isFinite(dueMs)) return null;
  dueMs = Math.floor(dueMs);

  const makerRaw = typeof obj.promiseMaker === 'string' ? obj.promiseMaker.trim() : '';
  const promiseMaker = VALID_MAKERS.has(makerRaw as CommitmentItem['promiseMaker'])
    ? (makerRaw as CommitmentItem['promiseMaker'])
    : 'mutual';

  const toneRaw = typeof obj.toneHint === 'string' ? obj.toneHint.trim() : '';
  const toneHint = VALID_TONES.has(toneRaw as CommitmentItem['toneHint'])
    ? (toneRaw as CommitmentItem['toneHint'])
    : 'gentle_nudge';

  const statusRaw = typeof obj.status === 'string' ? obj.status.trim() : '';
  const status = VALID_COMMIT_STATUS.has(statusRaw as CommitmentStatus)
    ? (statusRaw as CommitmentStatus)
    : 'open';

  const rawSoft = Number(obj.softWindowHours);
  const softWindowHours = Number.isFinite(rawSoft) ? Math.max(1, Math.min(72, rawSoft)) : 12;

  const rawLastRem = Number(obj.lastRemindedAtMs);
  const lastRemindedAtMs = Number.isFinite(rawLastRem) && rawLastRem >= 0 ? Math.floor(rawLastRem) : 0;

  const createdAtLocal =
    typeof obj.createdAtLocal === 'string' && obj.createdAtLocal.trim()
      ? obj.createdAtLocal.trim()
      : localIso(fallbackMs);

  return {
    title,
    promiseMaker,
    dueMs,
    softWindowHours,
    toneHint,
    status,
    sourceMemoryId: typeof obj.sourceMemoryId === 'string' ? obj.sourceMemoryId.trim() : '',
    lastRemindedAtMs,
    createdAtLocal,
  };
}

function parseDateTokenToMs(dateStr: string, fallbackMs: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr.trim());
  if (!m) return fallbackMs;
  const parsed = Date.parse(`${m[1]}-${m[2]}-${m[3]}T12:00:00+08:00`);
  return Number.isFinite(parsed) ? Math.floor(parsed) : fallbackMs;
}

function parseKeepsakeMarkdown(lines: string[], fallbackMs: number, warnings: string[]): ParsedImportPayload {
  const memories: ImportMemoryCandidate[] = [];
  let section: 'header' | 'memories' | 'other' = 'header';
  let lastMem: ImportMemoryCandidate | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      lastMem = null;
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      lastMem = null;
      if (/^##\s+记忆卡片/.test(trimmed)) {
        section = 'memories';
      } else {
        section = 'other';
      }
      continue;
    }
    if (section !== 'memories') continue;

    if (lastMem) {
      const quoteMatch = /^\s*>\s*原话[:：]\s*(.+)$/.exec(rawLine);
      if (quoteMatch) {
        lastMem.rawQuote = quoteMatch[1].trim();
        lastMem = null;
        continue;
      }
      lastMem = null;
    }

    const itemMatch = /^-\s+\*\*\[([^\]]+)\]\*\*\s+(.+)$/.exec(trimmed);
    if (!itemMatch) continue;

    const metaParts = itemMatch[1].split('·').map((s) => s.trim()).filter(Boolean);
    const sourceWorld = metaParts[0] || 'import';
    const kindCandidate = (metaParts[1] || 'fact') as MemoryKind;
    const kind: MemoryKind = VALID_KINDS.has(kindCandidate) ? kindCandidate : 'fact';
    const recordedAtMs = metaParts[2] ? parseDateTokenToMs(metaParts[2], fallbackMs) : fallbackMs;

    let body = itemMatch[2].trim();
    let isPinned = false;
    if (body.startsWith('★')) {
      isPinned = true;
      body = body.slice(1).trim();
    }

    let tags: string[] = [];
    const tagsMatch = /\s+`标签:\s*([^`]+)`$/.exec(body);
    if (tagsMatch) {
      tags = tagsMatch[1]
        .split(/[,，]/)
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 12);
      body = body.slice(0, tagsMatch.index).trim();
    }

    let reviewStatus: ImportMemoryCandidate['reviewStatus'] = 'active';
    let coldArchived = false;
    while (/\s+\[(已过时|冷归档|待审核)\]$/.test(body)) {
      if (body.endsWith('[已过时]')) {
        reviewStatus = 'superseded';
        body = body.slice(0, -'[已过时]'.length).trim();
      } else if (body.endsWith('[冷归档]')) {
        coldArchived = true;
        body = body.slice(0, -'[冷归档]'.length).trim();
      } else if (body.endsWith('[待审核]')) {
        reviewStatus = 'pending_review';
        body = body.slice(0, -'[待审核]'.length).trim();
      }
    }

    if (!body) continue;
    if (memories.length >= MAX_IMPORT_MEMORIES) {
      throw new Error(`单次导入记忆条数超过上限（${MAX_IMPORT_MEMORIES} 条），请分批导入。`);
    }

    const cand: ImportMemoryCandidate = {
      oldId: '',
      kind,
      sourceWorld,
      trustTier: 'user',
      observerPeerId: 'pet',
      subjectPeerId: 'user',
      validUntil: null,
      supersededBy: null,
      recordedAtMs,
      summary: body,
      rawQuote: '',
      tags,
      emotionalValence: 0,
      importance: isPinned ? 7 : 5,
      accessCount: 0,
      lastAccessedAtMs: recordedAtMs,
      stabilityDays: kind === 'anchor' ? 45 : kind === 'fact' ? 60 : 14,
      isPinned,
      reviewStatus,
      coldArchived,
      sourceKey: '',
    };
    memories.push(cand);
    lastMem = cand;
  }

  if (memories.length === 0) {
    warnings.push('已识别为拾光手账导出 Markdown，但「## 记忆卡片」小节中没有可导入条目。');
  } else {
    warnings.push('Markdown 模式仅导入记忆卡片；如需完整恢复关联边与承诺状态，请使用 JSON 备份文件。');
  }

  return {
    detectedFormat: 'markdown',
    memories,
    links: [],
    commitments: [],
    invalidMemories: 0,
    invalidCommitments: 0,
    warnings,
  };
}

function parsePlainMarkdownLines(lines: string[], fallbackMs: number, warnings: string[]): ParsedImportPayload {
  const memories: ImportMemoryCandidate[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:```|~~~)/.test(trimmed)) continue;
    if (/^#{1,6}\s/.test(trimmed)) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) continue;

    let text = trimmed
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
      .replace(/^>\s*/, '')
      .trim();
    if (text.length < 2) continue;
    if (memories.length >= MAX_IMPORT_MEMORIES) {
      throw new Error(`单次导入记忆条数超过上限（${MAX_IMPORT_MEMORIES} 条），请分批导入。`);
    }
    memories.push({
      oldId: '',
      kind: 'fact',
      sourceWorld: 'import',
      trustTier: 'user',
      observerPeerId: 'pet',
      subjectPeerId: 'user',
      validUntil: null,
      supersededBy: null,
      recordedAtMs: fallbackMs,
      summary: text,
      rawQuote: '',
      tags: [],
      emotionalValence: 0,
      importance: 5,
      accessCount: 0,
      lastAccessedAtMs: fallbackMs,
      stabilityDays: 60,
      isPinned: false,
      reviewStatus: 'active',
      coldArchived: false,
      sourceKey: '',
    });
  }

  if (memories.length === 0) {
    warnings.push('未从文本中解析到有效记忆条目（每行至少需 2 个有效字符）。');
  }

  return {
    detectedFormat: 'markdown',
    memories,
    links: [],
    commitments: [],
    invalidMemories: 0,
    invalidCommitments: 0,
    warnings,
  };
}

export function formatExportMarkdown(bundle: KeepsakeExportBundle): string {
  const memSummaryById = new Map<string, string>();
  for (const m of bundle.memories) {
    memSummaryById.set(m.id, m.summary);
  }

  const lines: string[] = [
    `# 拾光手账记忆导出（${bundle.botName || 'Coopanion'}）`,
    '',
    `- 导出时间：${bundle.exportedAtLocal}`,
    `- 统计：记忆 ${bundle.counts.memories} 条 · 关联边 ${bundle.counts.links} 条 · 承诺 ${bundle.counts.commitments} 条`,
    `- 包含历史（过时/冷归档）：${bundle.includeHistory ? '是' : '否'}`,
    '',
    `## 记忆卡片（${bundle.memories.length} 条）`,
    '',
  ];

  if (bundle.memories.length === 0) {
    lines.push('（暂无记忆卡片）');
  } else {
    for (const m of bundle.memories) {
      const datePart = (m.recordedAtLocal || '').slice(0, 10) || localIso(m.recordedAtMs).slice(0, 10);
      const pinMark = m.isPinned ? '★ ' : '';
      const cleanSummary = m.summary.replace(/[\r\n]+/g, ' ').trim();
      const statusMarks: string[] = [];
      if (m.reviewStatus === 'superseded') statusMarks.push('[已过时]');
      else if (m.reviewStatus === 'pending_review') statusMarks.push('[待审核]');
      if (m.coldArchived) statusMarks.push('[冷归档]');
      const tagsPart = m.tags.length > 0 ? ` \`标签: ${m.tags.join(', ')}\`` : '';
      const suffix = statusMarks.length > 0 ? ` ${statusMarks.join(' ')}` : '';
      lines.push(`- **[${m.sourceWorld} · ${m.kind} · ${datePart}]** ${pinMark}${cleanSummary}${suffix}${tagsPart}`);
      if (m.rawQuote && m.rawQuote.trim()) {
        lines.push(`  > 原话：${m.rawQuote.replace(/[\r\n]+/g, ' ').trim()}`);
      }
    }
  }

  lines.push('', `## 温柔承诺（${bundle.commitments.length} 条）`, '');
  if (bundle.commitments.length === 0) {
    lines.push('（暂无承诺记录）');
  } else {
    for (const c of bundle.commitments) {
      lines.push(`- **[${c.status} · ${c.promiseMaker} · 到期 ${c.dueAtLocal.slice(0, 16)}]** ${c.title.replace(/[\r\n]+/g, ' ').trim()}`);
    }
  }

  lines.push('', `## 关联边（${bundle.links.length} 条）`, '');
  if (bundle.links.length === 0) {
    lines.push('（暂无关联边）');
  } else {
    for (const l of bundle.links) {
      const srcLabel = memSummaryById.get(l.srcId) || l.srcId;
      const dstLabel = memSummaryById.get(l.dstId) || l.dstId;
      lines.push(`- [${l.relation}] ${srcLabel.replace(/[\r\n]+/g, ' ')} ↔ ${dstLabel.replace(/[\r\n]+/g, ' ')}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

export function parseImportPayload(rawInput: string, nowMs: number = Date.now()): ParsedImportPayload {
  if (typeof rawInput !== 'string') {
    throw new Error('导入失败：输入内容必须为文本。');
  }
  const byteLen = Buffer.byteLength(rawInput, 'utf8');
  if (byteLen > MAX_IMPORT_BYTES) {
    throw new Error(`导入失败：文件体积超过上限（${(byteLen / (1024 * 1024)).toFixed(1)} MB > 10 MB）。`);
  }

  const normalized = rawInput.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const trimmed = normalized.trim();
  if (!trimmed) {
    throw new Error('导入失败：输入内容为空，请选择备份文件或粘贴要导入的记忆文本。');
  }

  const warnings: string[] = [];

  // 1. 尝试整体作为 JSON 解析（拾光手账完整包 / 记忆数组 / 单条对象）
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let parsedJson: unknown;
    let jsonOk = false;
    try {
      parsedJson = JSON.parse(trimmed);
      jsonOk = true;
    } catch {
      jsonOk = false;
    }

    if (jsonOk) {
      if (Array.isArray(parsedJson)) {
        if (parsedJson.length > MAX_IMPORT_MEMORIES) {
          throw new Error(`单次导入记忆条数超过上限（${MAX_IMPORT_MEMORIES} 条），请分批导入。`);
        }
        const memories: ImportMemoryCandidate[] = [];
        let invalidMemories = 0;
        for (const entry of parsedJson) {
          const cand = normalizeMemoryCandidate(entry, nowMs);
          if (cand) memories.push(cand);
          else invalidMemories += 1;
        }
        return {
          detectedFormat: 'json-array',
          memories,
          links: [],
          commitments: [],
          invalidMemories,
          invalidCommitments: 0,
          warnings,
        };
      }

      const rootObj = asObject(parsedJson);
      if (rootObj) {
        const isKeepsakeBundle =
          rootObj.format === KEEPSAKE_EXPORT_FORMAT || Array.isArray(rootObj.memories);
        if (isKeepsakeBundle) {
          if (rootObj.memories !== undefined && !Array.isArray(rootObj.memories)) {
            throw new Error('导入失败：JSON 备份中的 memories 字段必须为数组。');
          }
          const rawMemories = Array.isArray(rootObj.memories) ? rootObj.memories : [];
          const rawLinks = Array.isArray(rootObj.links) ? rootObj.links : [];
          const rawCommitments = Array.isArray(rootObj.commitments) ? rootObj.commitments : [];
          if (rawMemories.length > MAX_IMPORT_MEMORIES) {
            throw new Error(`单次导入记忆条数超过上限（${MAX_IMPORT_MEMORIES} 条），请分批导入。`);
          }
          if (rawLinks.length > MAX_IMPORT_LINKS) {
            throw new Error(`单次导入关联边超过上限（${MAX_IMPORT_LINKS} 条），请分批导入。`);
          }
          if (rawCommitments.length > MAX_IMPORT_COMMITMENTS) {
            throw new Error(`单次导入承诺条数超过上限（${MAX_IMPORT_COMMITMENTS} 条），请分批导入。`);
          }

          const memories: ImportMemoryCandidate[] = [];
          let invalidMemories = 0;
          for (const item of rawMemories) {
            const cand = normalizeMemoryCandidate(item, nowMs);
            if (cand) memories.push(cand);
            else invalidMemories += 1;
          }

          const links: ImportLinkCandidate[] = [];
          for (const l of rawLinks) {
            const cand = normalizeLinkCandidate(l, nowMs);
            if (cand) links.push(cand);
          }
          if (links.length < rawLinks.length) {
            warnings.push(`跳过 ${rawLinks.length - links.length} 条字段残缺或关系不合法的关联边。`);
          }

          const commitments: ImportCommitmentCandidate[] = [];
          let invalidCommitments = 0;
          for (const c of rawCommitments) {
            const cand = normalizeCommitmentCandidate(c, nowMs);
            if (cand) commitments.push(cand);
            else invalidCommitments += 1;
          }

          return {
            detectedFormat: 'keepsake-json',
            memories,
            links,
            commitments,
            invalidMemories,
            invalidCommitments,
            warnings,
          };
        }

        const single = normalizeMemoryCandidate(rootObj, nowMs);
        if (single) {
          return {
            detectedFormat: 'json-array',
            memories: [single],
            links: [],
            commitments: [],
            invalidMemories: 0,
            invalidCommitments: 0,
            warnings,
          };
        }
        throw new Error('导入失败：JSON 对象中缺少 memories 数组或 summary/text 字段。');
      }
    }
  }

  const lines = normalized.split('\n');
  const nonEmptyLines = lines.map((l) => l.trim()).filter(Boolean);

  // 2. 尝试 JSONL（所有非空行均为 {...}）
  if (nonEmptyLines.length > 0 && nonEmptyLines.every((l) => l.startsWith('{'))) {
    const parsedLines: unknown[] = [];
    let allJson = true;
    for (const line of nonEmptyLines) {
      try {
        const obj = JSON.parse(line);
        if (!asObject(obj)) {
          allJson = false;
          break;
        }
        parsedLines.push(obj);
      } catch {
        allJson = false;
        break;
      }
    }
    if (allJson) {
      if (parsedLines.length > MAX_IMPORT_MEMORIES) {
        throw new Error(`单次导入记忆条数超过上限（${MAX_IMPORT_MEMORIES} 条），请分批导入。`);
      }
      const memories: ImportMemoryCandidate[] = [];
      let invalidMemories = 0;
      for (const obj of parsedLines) {
        const cand = normalizeMemoryCandidate(obj, nowMs);
        if (cand) memories.push(cand);
        else invalidMemories += 1;
      }
      return {
        detectedFormat: 'jsonl',
        memories,
        links: [],
        commitments: [],
        invalidMemories,
        invalidCommitments: 0,
        warnings,
      };
    }
  }

  // 若看起来像损坏的 JSON / JSONL，提前报明确错误避免误按 Markdown 导入括号
  if ((trimmed.startsWith('{') || trimmed.startsWith('[')) && !/^#\s+拾光手账记忆导出/.test(trimmed)) {
    throw new Error('导入失败：检测到以 { 或 [ 开头但 JSON 语法不完整，请检查文件内容是否被截断。');
  }

  // 3. Markdown（优先检测拾光手账导出格式，其次通用文本/Markdown 列表）
  if (nonEmptyLines.some((l) => /^#\s+拾光手账记忆导出/.test(l))) {
    return parseKeepsakeMarkdown(lines, nowMs, warnings);
  }
  return parsePlainMarkdownLines(lines, nowMs, warnings);
}
