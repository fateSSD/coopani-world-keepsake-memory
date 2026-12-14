import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import type { EventEnvelope, EventStoreReader } from 'cortico/core/types.ts';
import { PrivacyBlockedError, type KeepsakeDb } from './db.ts';
import { localDateKey, type MemoryKind, type TrustTier } from './types.ts';

export interface EventBusIngestResult {
  inserted: number;
  skipped: number;
  blockedPrivacy: number;
  sourcesSeen: string[];
}

export interface OpenInboxIngestResult {
  inserted: number;
  commitmentsAdded: number;
  skipped: number;
  blockedPrivacy: number;
  sourcesSeen: string[];
}

const HARD_SYSTEM_SOURCES = new Set(['keepsake-memory', 'persona', 'core', 'coopanion', 'system']);
const RESERVED_BUILTIN_WORLDS = new Set([
  'dialogue', 'handoff', 'keepsake-dreamer', 'keepsake-memory',
  'life', 'journey', 'music', 'pz', 'hearthstone', 'duo', 'agent-bridge',
]);
const DAILY_CAP_PER_SOURCE = 20;

export function parseCsvSet(raw: string | undefined, fallback: string): Set<string> {
  const src = raw === undefined ? fallback : raw;
  return new Set(
    src
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

function isDialogueEvent(ev: EventEnvelope): boolean {
  const src = String(ev.source || '').trim().toLowerCase();
  const type = String(ev.type || '').trim().toLowerCase();
  if (src === 'desktop-pet') {
    return type === 'desktop-pet.message';
  }
  if (src === 'console') {
    return type === 'console.message' || type.includes('message');
  }
  return false;
}

export function stripConsolePinMarkers(text: string): string {
  return String(text ?? '').replace(/\[(?:console|控制台)\|PIN:[^\]]*\]\s*/gi, '');
}

export function stripDialogueHeader(text: string): { speaker: string; body: string } {
  let rest = stripConsolePinMarkers(text).trim();
  while (/^\[[^\]]{1,40}\]\s*/.test(rest)) {
    rest = rest.replace(/^\[[^\]]{1,40}\]\s*/, '');
  }
  const m = rest.match(/^([^:\n：]{1,24})[:：]\s*(.*)$/s);
  if (m && !/^https?$/i.test(m[1].trim())) {
    return { speaker: m[1].trim(), body: m[2].trim() };
  }
  return { speaker: '', body: rest.trim() };
}

export interface OneBotSpeaker {
  qqId: string;
  displayName: string;
  groupId: string;
  isSelf: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function normalizeId(value: unknown): string {
  return String(value ?? '').trim();
}

/** 纯函数：解析 OneBot 信封的发言人/群/自身标记；仅对 src === 'onebot' 使用。 */
export function parseOneBotSpeaker(ev: EventEnvelope): OneBotSpeaker {
  const meta = asRecord((ev as { meta?: unknown }).meta);
  const raw = asRecord(meta.raw);
  const sender = asRecord(raw.sender);
  const qqId =
    normalizeId((ev as { senderKey?: unknown }).senderKey) ||
    normalizeId(raw.user_id) ||
    normalizeId(sender.user_id);
  const groupIdRaw = normalizeId(raw.group_id);
  const groupId = /^\d+$/.test(groupIdRaw) ? groupIdRaw : '';
  const isSelf = meta.self === true || meta.isSelf === true;
  // 先清洗 console/PIN 合成标记，再抽正文抬头，绝不让标记碎片当昵称回流
  const cleanText = stripConsolePinMarkers(String(ev.text ?? ''));
  const bracketName = cleanText.trim().match(/^\[([^\[\]]{1,24})\]\s*/);
  const headerName = bracketName ? normalizeId(bracketName[1]) : stripDialogueHeader(cleanText).speaker;
  const displayNameRaw = normalizeId(sender.card) || normalizeId(sender.nickname) || headerName;
  // 防御：标记型昵称（空串、含 '|'、以 'PIN:' 开头）一律丢弃，退回 qqId 兜底
  const displayName =
    displayNameRaw && !displayNameRaw.includes('|') && !/^PIN:/i.test(displayNameRaw)
      ? displayNameRaw
      : qqId;
  return { qqId, displayName, groupId, isSelf };
}

function isNoisyEvent(ev: EventEnvelope): boolean {
  if (!ev || typeof ev.cursor !== 'number') return true;
  if (ev.contextDelivery === 'archive-only') return true;
  if (ev.ephemeral === true) return true;
  if (Array.isArray(ev.tags) && ev.tags.includes('snapshot')) return true;

  // console.message 在宿主中以 origin='internal' 入库，其余 internal 事件一律跳过
  if (ev.origin === 'internal' && !isDialogueEvent(ev)) return true;

  const src = String(ev.source || '').trim().toLowerCase();
  if (!src || HARD_SYSTEM_SOURCES.has(src)) return true;

  const type = String(ev.type || '').trim().toLowerCase();
  if (
    type === 'notice' ||
    type === 'handoff-note' ||
    type.endsWith('.handoff') ||
    type.endsWith('.handoff_resume') ||
    type.endsWith('.self') ||
    type.endsWith('.touch') ||
    type.endsWith('.heartbeat') ||
    type.endsWith('.tick')
  ) {
    return true;
  }

  if (isDialogueEvent(ev)) {
    const cleanBody = stripDialogueHeader(String(ev.text || '')).body.replace(/[\s\p{P}\p{S}]+/gu, '');
    if (cleanBody.length < 4) return true;
    return false;
  }

  const textCompact = stripConsolePinMarkers(String(ev.text || '')).replace(/\s+/g, '');
  if (textCompact.length < 10) return true;
  return false;
}

function normalizeSummary(text: string, prefix: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const maxBody = Math.max(20, 118 - prefix.length);
  return `${prefix}${clean.slice(0, maxBody)}`;
}

/**
 * 通用全局事件总线增量摄取：
 * 零适配兼容任意通过 pushEvent 发事件的第三方扩展（parlor、postcard、bookfish 等）与主对话（含 console.message）。
 */
export function ingestFromEventStore(
  db: KeepsakeDb,
  store: EventStoreReader,
  opts: {
    externalTrustSources?: string;
    eventBusIgnoreSources?: string;
    ownerQqIds?: string;
    nowMs?: number;
    bootstrapLookback?: number;
  } = {},
): EventBusIngestResult {
  const nowMs = Math.floor(opts.nowMs ?? Date.now());
  const res: EventBusIngestResult = { inserted: 0, skipped: 0, blockedPrivacy: 0, sourcesSeen: [] };
  const externalSet = parseCsvSet(
    opts.externalTrustSources,
    'parlor,qq,onebot,x,agent-bridge,discord,telegram,browser,web',
  );
  const ownerQqSet = parseCsvSet(opts.ownerQqIds, '');
  const ignoreSet = parseCsvSet(
    opts.eventBusIgnoreSources,
    'life,journey,music,pz,hearthstone,agent-bridge,duo',
  );

  const latest = store.latestCursor();
  if (!Number.isFinite(latest) || latest <= 0) return res;

  const cursorStr = db.getCursor('eventbus:cursor');
  const lookback = Math.max(50, opts.bootstrapLookback ?? 200);
  const parsedCursor = cursorStr ? Number(cursorStr) : NaN;
  let fromCursor = Number.isFinite(parsedCursor) ? Math.max(1, Math.floor(parsedCursor)) : Math.max(1, latest - lookback + 1);

  // 若事件库被清空/重建导致 latest < fromCursor，自动重置游标防总线永久卡死
  if (fromCursor > latest + 1) {
    fromCursor = Math.max(1, latest - lookback + 1);
  }
  if (fromCursor > latest) return res;

  const toCursor = Math.min(latest, fromCursor + 199);
  const batch = store.range({ fromCursor, toCursor });

  // 游标窗口遇 clear() 空洞返回空数组时，严禁跳 latest+1，只推进到本次分页窗口末尾 +1
  if (!Array.isArray(batch) || batch.length === 0) {
    db.setCursor('eventbus:cursor', String(toCursor + 1), nowMs);
    return res;
  }

  const today = localDateKey(nowMs);
  const seenSources = new Set<string>();
  let maxCursor = fromCursor - 1;

  for (const ev of batch) {
    if (typeof ev.cursor === 'number' && ev.cursor > maxCursor) {
      maxCursor = ev.cursor;
    }
    if (isNoisyEvent(ev)) {
      res.skipped += 1;
      continue;
    }

    const src = String(ev.source || '').trim().toLowerCase();
    const isDialogue = isDialogueEvent(ev);
    if (!isDialogue) {
      if (src === 'desktop-pet' || src === 'console') {
        res.skipped += 1;
        continue;
      }
      if (ignoreSet.has(src)) {
        res.skipped += 1;
        continue;
      }
    }

    const bucket = isDialogue ? 'dialogue' : src;
    const isOneBot = src === 'onebot';
    const speaker = isOneBot ? parseOneBotSpeaker(ev) : null;
    // onebot 按群（含私聊）分桶，其他来源维持原桶；每群/私聊各享独立 DAILY_CAP_PER_SOURCE
    const capBucket = isOneBot ? (speaker!.groupId ? `onebot:${speaker!.groupId}` : 'onebot:dm') : bucket;
    const capKey = `eb-day:${today}:${capBucket}`;
    const usedToday = Number(db.getCursor(capKey) || '0');
    if (usedToday >= DAILY_CAP_PER_SOURCE) {
      res.skipped += 1;
      continue;
    }

    const parsedTs = ev.ts ? Date.parse(ev.ts) : NaN;
    const evMs = Math.floor(Number.isFinite(parsedTs) ? parsedTs : nowMs);
    const rawText = stripConsolePinMarkers(String(ev.text || '')).trim();
    const dlg = isDialogue ? stripDialogueHeader(rawText) : null;

    let trustTier: TrustTier;
    let observerPeerId: string;
    let subjectPeerId: string;
    let prefix: string;
    let summaryText: string;
    let tags: string[];

    if (isOneBot) {
      const { qqId, displayName, groupId, isSelf } = speaker!;
      // 硬防线：不依赖 externalSet.has('onebot')，老用户 config.json 漏配 onebot 也按三档强制归属
      if (isSelf) {
        trustTier = 'self';
        observerPeerId = 'self';
        subjectPeerId = 'self';
      } else if (qqId && ownerQqSet.has(qqId.toLowerCase())) {
        trustTier = 'user';
        observerPeerId = qqId ? `qq:${qqId}` : 'user';
        subjectPeerId = 'user';
      } else {
        trustTier = 'external';
        observerPeerId = qqId ? `qq:${qqId}` : (displayName ? `qq-name:${displayName}` : 'onebot');
        subjectPeerId = observerPeerId;
      }
      prefix = groupId
        ? `[群${groupId}·${displayName || qqId || '群友'}] `
        : `[QQ·${displayName || qqId || '联系人'}] `;
      summaryText = rawText;
      const evTags = Array.isArray(ev.tags) ? ev.tags.map(String) : [];
      tags = [
        'onebot',
        ...(groupId ? [`group:${groupId}`] : []),
        ...(qqId ? [`qq:${qqId}`] : []),
        ...(displayName ? [`speaker:${displayName}`] : []),
        ...evTags,
      ].filter((t, i, arr) => arr.indexOf(t) === i).slice(0, 10);
    } else {
      const isExternal = !isDialogue && externalSet.has(src);
      trustTier = isDialogue ? 'user' : isExternal ? 'external' : 'self';
      observerPeerId = isDialogue ? 'user' : src;
      subjectPeerId = 'user';
      prefix = isDialogue ? (dlg?.speaker ? `主对话（${dlg.speaker}）：` : '主对话：') : `[${src}] `;
      summaryText = isDialogue ? (dlg?.body || rawText) : rawText;
      tags = [bucket, ...(Array.isArray(ev.tags) ? ev.tags.map(String) : [])].slice(0, 8);
    }

    const evRunRaw = typeof (ev as { run?: unknown }).run === 'string' ? (ev as { run?: string }).run!.trim() : '';
    const evHash = createHash('sha1')
      .update(`${ev.ts || ''}:${src}:${ev.type || ''}:${rawText}`)
      .digest('hex')
      .slice(0, 10);

    const out = db.insertMemory({
      kind: 'episodic',
      sourceWorld: bucket,
      trustTier,
      observerPeerId,
      subjectPeerId,
      recordedAtMs: evMs,
      summary: normalizeSummary(summaryText, prefix),
      rawQuote: rawText.slice(0, 550),
      tags,
      importance: isDialogue ? 6 : 5,
      sourceKey: `ev:${evRunRaw ? `${evRunRaw}:` : ''}${ev.cursor}:${evHash}`,
    });

    if (out.inserted) {
      res.inserted += 1;
      seenSources.add(bucket);
      db.setCursor(capKey, String(usedToday + 1), nowMs);
    } else if (out.blockedByPrivacy) {
      res.blockedPrivacy += 1;
    } else {
      res.skipped += 1;
    }
  }

  db.setCursor('eventbus:cursor', String(Math.max(maxCursor + 1, toCursor + 1)), nowMs);
  res.sourcesSeen = [...seenSources];
  return res;
}

/**
 * 开放只读 JSONL 协议：扫描 <dataDir>/keepsake-inbox/*.jsonl。
 * 同时校验文件名与声明 sourceWorld，按内容哈希稳定去重（不依赖易变行号）。
 */
export function ingestOpenJsonlInbox(
  db: KeepsakeDb,
  dataDir: string,
  opts: { externalTrustSources?: string; nowMs?: number } = {},
): OpenInboxIngestResult {
  const nowMs = Math.floor(opts.nowMs ?? Date.now());
  const res: OpenInboxIngestResult = {
    inserted: 0,
    commitmentsAdded: 0,
    skipped: 0,
    blockedPrivacy: 0,
    sourcesSeen: [],
  };
  const inboxDir = join(dataDir, 'keepsake-inbox');
  if (!existsSync(inboxDir)) return res;
  try {
    const dirSt = lstatSync(inboxDir);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) return res;
  } catch {
    return res;
  }

  const MAX_INBOX_CHUNK_BYTES = 256 * 1024;
  const INBOX_DAILY_CAP = 50;
  const today = localDateKey(nowMs);
  const externalSet = parseCsvSet(
    opts.externalTrustSources,
    'parlor,qq,onebot,x,agent-bridge,discord,telegram,browser,web',
  );
  const seen = new Set<string>();

  try {
    const files = readdirSync(inboxDir).filter((f) => f.endsWith('.jsonl')).sort();
    for (const file of files) {
      try {
        const fileStem = file.replace(/\.jsonl$/, '').trim().toLowerCase();
        const safeStem = !fileStem || RESERVED_BUILTIN_WORLDS.has(fileStem)
          ? `inbox-${fileStem || 'third-party'}`
          : fileStem;
        const full = join(inboxDir, file);
        const st = lstatSync(full);
        if (st.isSymbolicLink() || !st.isFile()) continue;

        const offsetKey = `inbox-offset:${file}`;
        let savedOffset = 0;
        const offsetRaw = db.getCursor(offsetKey);
        if (offsetRaw) {
          const parsed = Number(offsetRaw);
          if (Number.isFinite(parsed) && parsed >= 0) savedOffset = Math.floor(parsed);
        }
        if (st.size === savedOffset) continue;
        if (st.size < savedOffset) savedOffset = 0; // 文件被截断/轮转，回退从头重扫（仍靠 content-hash 去重）

        const deltaLen = st.size - savedOffset;
        const readLen = Math.min(deltaLen, MAX_INBOX_CHUNK_BYTES);
        const chunkBuf = Buffer.alloc(readLen);
        const fd = openSync(full, 'r');
        let bytesRead = 0;
        try {
          bytesRead = readSync(fd, chunkBuf, 0, readLen, savedOffset);
        } finally {
          closeSync(fd);
        }
        if (bytesRead <= 0) continue;

        const lastNl = chunkBuf.subarray(0, bytesRead).lastIndexOf(0x0a);
        // 若单行超过 256KB 且无换行符，推进 offset 跳过畸形巨行防永久卡死
        if (lastNl < 0 && bytesRead >= MAX_INBOX_CHUNK_BYTES) {
          db.setCursor(offsetKey, String(savedOffset + bytesRead), nowMs);
          res.skipped += 1;
          continue;
        }
        // 完整换行结尾的行必安全；对未带尾换行的末尾行（且未撞块上限）试解析 JSON，解析成功一并消费
        let usableLen = lastNl >= 0 ? lastNl + 1 : 0;
        if (usableLen < bytesRead && bytesRead < MAX_INBOX_CHUNK_BYTES) {
          const tailText = chunkBuf.subarray(usableLen, bytesRead).toString('utf8').trim();
          if (!tailText) {
            usableLen = bytesRead;
          } else {
            try {
              JSON.parse(tailText);
              usableLen = bytesRead;
            } catch {
              // 末尾疑似尚在写入的半截 JSON，本拍仅消费到最后一个换行符
            }
          }
        }
        if (usableLen <= 0) continue;

        const capKey = `inbox-day:${today}:${safeStem}`;
        let usedToday = Number(db.getCursor(capKey) || '0');
        if (!Number.isFinite(usedToday) || usedToday < 0) usedToday = 0;

        const raw = chunkBuf.subarray(0, usableLen).toString('utf8');
        const lines = raw.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (usedToday >= INBOX_DAILY_CAP) {
            res.skipped += 1;
            continue;
          }
          try {
            const rec = JSON.parse(line) as Record<string, unknown>;
            const lineHash = createHash('sha1').update(`${safeStem}:${line}`).digest('hex').slice(0, 14);
            const declaredWorld = String(rec.sourceWorld || '').trim().toLowerCase();
            // 严禁任何开放目录 .jsonl 文件（含 dialogue.jsonl / life.jsonl 等）声明内置保留来源
            const srcWorld = declaredWorld && !RESERVED_BUILTIN_WORLDS.has(declaredWorld)
              ? declaredWorld
              : safeStem;
            const forcedExternal =
              externalSet.has(fileStem) || externalSet.has(safeStem) || externalSet.has(srcWorld) || rec.trustTier === 'external';
            const namespacedKey = `open-inbox:${safeStem}:${rec.sourceKey ? String(rec.sourceKey).trim() : lineHash}`;

            if (rec.type === 'commitment') {
              const title = String(rec.title || '').trim();
              const dueMs = typeof rec.dueMs === 'number' ? rec.dueMs : Date.parse(String(rec.dueAt || ''));
              if (!title || !Number.isFinite(dueMs)) {
                res.skipped += 1;
                continue;
              }
              const cKey = `open-cmt:${safeStem}:${rec.sourceKey ? String(rec.sourceKey).trim() : lineHash}`;
              if (db.getCursor(cKey)) {
                res.skipped += 1;
                continue;
              }
              if (forcedExternal) {
                db.setCursor(cKey, 'external-blocked', nowMs);
                db.insertMemory({
                  kind: 'episodic',
                  sourceWorld: srcWorld,
                  trustTier: 'external',
                  observerPeerId: srcWorld,
                  subjectPeerId: 'user',
                  recordedAtMs: nowMs,
                  summary: `[外部约定请求·待确认] ${title}`,
                  rawQuote: line.slice(0, 500),
                  tags: ['外部约定', srcWorld],
                  importance: 4,
                  sourceKey: `${namespacedKey}:extcmt`,
                });
                res.skipped += 1;
                continue;
              }
              try {
                db.addCommitment({
                  title,
                  dueMs,
                  softWindowHours: typeof rec.softWindowHours === 'number' ? rec.softWindowHours : 12,
                  promiseMaker: rec.promiseMaker === 'user' || rec.promiseMaker === 'pet' ? rec.promiseMaker : 'mutual',
                  toneHint:
                    rec.toneHint === 'celebrate' || rec.toneHint === 'care_check' ? rec.toneHint : 'gentle_nudge',
                  nowMs,
                });
                db.setCursor(cKey, '1', nowMs);
                res.commitmentsAdded += 1;
                usedToday += 1;
                db.setCursor(capKey, String(usedToday), nowMs);
                seen.add(`inbox:${srcWorld}`);
              } catch (err) {
                if (err instanceof PrivacyBlockedError) res.blockedPrivacy += 1;
                else res.skipped += 1;
              }
              continue;
            }

            const summary = String(rec.summary || '').trim();
            if (!summary) {
              res.skipped += 1;
              continue;
            }
            const kindRaw = String(rec.kind || 'episodic');
            const kind: MemoryKind =
              kindRaw === 'fact' || kindRaw === 'preference' || kindRaw === 'anchor' ? kindRaw : 'episodic';
            const trustTier: TrustTier = forcedExternal ? 'external' : 'self';

            const out = db.insertMemory({
              kind,
              sourceWorld: srcWorld,
              trustTier,
              observerPeerId: srcWorld,
              subjectPeerId: 'user',
              recordedAtMs: typeof rec.tsMs === 'number' ? Math.floor(rec.tsMs) : nowMs,
              summary,
              rawQuote: typeof rec.rawQuote === 'string' ? rec.rawQuote : '',
              tags: Array.isArray(rec.tags) ? rec.tags.map(String) : [srcWorld],
              importance: typeof rec.importance === 'number' ? rec.importance : 6,
              isPinned: Boolean(rec.isPinned),
              sourceKey: namespacedKey,
            });
            if (out.inserted) {
              res.inserted += 1;
              usedToday += 1;
              db.setCursor(capKey, String(usedToday), nowMs);
              seen.add(`inbox:${srcWorld}`);
            } else if (out.blockedByPrivacy) {
              res.blockedPrivacy += 1;
            } else {
              res.skipped += 1;
            }
          } catch {
            res.skipped += 1;
          }
        }
        db.setCursor(offsetKey, String(savedOffset + usableLen), nowMs);
      } catch {
        // single file failure must not abort other inbox files
        continue;
      }
    }
  } catch {
    // ignore unreadable open inbox dir
  }

  res.sourcesSeen = [...seen];
  return res;
}
