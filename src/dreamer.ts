import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeRetention, type KeepsakeDb } from './db.ts';
import { localDateKey, localIso, type MemoryItem } from './types.ts';

export interface DreamerOutcome {
  reflectionCreated: boolean;
  linksAdded: number;
  conflictsDetected: number;
  personaSuggestionsAdded: number;
  coldArchivedCount: number;
  summaryText: string;
}

/** 仅识别明确的城市标签（city:xxx）或生活/旅行记录中的有效城市名，绝不误把武将/曲目名当城市。 */
function extractCityTag(item: MemoryItem): string {
  for (const t of item.tags) {
    if (t.startsWith('city:')) {
      return t.slice(5).trim();
    }
  }
  return '';
}

function extractTopicValue(summary: string): { topic: string; value: string } | null {
  const m = summary.match(/^([^：:]{2,16})[：:]\s*(.+)$/);
  if (!m) return null;
  const topic = m[1].trim();
  const value = m[2].trim();
  if (!topic || !value) return null;
  if (/^(生活常驻城市|常驻城市|居住城市|最喜欢的|饮品偏好|作息习惯|饮食偏好|喜欢的茶)/.test(topic)) {
    return { topic, value };
  }
  return null;
}

/**
 * 夜间 Dreamer 批处理沉淀：
 * 1) 汇总过去 24 小时跨扩展记忆生成日度反思卡；
 * 2) 按真实城市标签、音乐情绪与时段建立跨扩展关联边（仅统计实际新插行）；
 * 3) 全库活跃 fact/preference 双时态冲突检测与 PARTNER.md 只读提案；
 * 4) 超 90 天低保持率流水冷归档并从向量缓存移出。
 */
export function runDreamerConsolidation(
  db: KeepsakeDb,
  botDir: string,
  nowMs: number = Date.now(),
): DreamerOutcome {
  const ms = Math.floor(nowMs);
  const recent = db.listTimeline(80);
  const dateKey = localDateKey(ms);
  const cutoff24h = ms - 86_400_000;
  let linksAdded = 0;
  let conflictsDetected = 0;
  let personaSuggestionsAdded = 0;
  let reflectionCreated = false;

  // 1. 构建跨扩展 Zettelkasten 关联边（external 不参与，防止外部杂讯经图谱边反向拉进召回上下文）
  const activeOnly = recent.filter((m) => m.reviewStatus === 'active');
  const activeTrusted = activeOnly.filter((m) => m.trustTier !== 'external');
  for (let i = 0; i < activeTrusted.length; i++) {
    for (let j = i + 1; j < activeTrusted.length; j++) {
      const a = activeTrusted[i];
      const b = activeTrusted[j];
      if (a.sourceWorld === b.sourceWorld) continue;

      const cityA = extractCityTag(a);
      const cityB = extractCityTag(b);
      if (cityA && cityB && cityA === cityB) {
        if (db.addLink(a.id, b.id, 'same_city', 0.9, ms)) linksAdded += 1;
      }

      if ((a.sourceWorld === 'music' || b.sourceWorld === 'music') && Math.abs(a.recordedAtMs - b.recordedAtMs) <= 12 * 3600_000) {
        if (db.addLink(a.id, b.id, 'echoes_music', 0.85, ms)) linksAdded += 1;
      } else if (Math.abs(a.recordedAtMs - b.recordedAtMs) <= 6 * 3600_000) {
        if (db.addLink(a.id, b.id, 'co_occurred', 0.65, ms)) linksAdded += 1;
      }
    }
  }

  // 2. 过去 24 小时反思卡（按日去重，解决凌晨 2 点汇总时当日为空的盲区）
  // 只汇总 self/user 记忆；并过滤升级前 24h 内遗留的旧 onebot 错标记录（observerPeerId='onebot'），
  // 不修改历史库也能防止升级窗口内旧群友消息渗进 trustTier='self' 的反思卡。
  const recent24hItems = activeTrusted.filter(
    (m) =>
      m.recordedAtMs >= cutoff24h &&
      m.kind !== 'reflection' &&
      !(m.sourceWorld === 'onebot' && m.observerPeerId === 'onebot'),
  );
  if (recent24hItems.length > 0) {
    const worlds = [...new Set(recent24hItems.map((m) => m.sourceWorld))];
    const highlights = recent24hItems
      .slice()
      .sort((a, b) => b.importance - a.importance)
      .slice(0, 3)
      .map((m) => m.summary.slice(0, 34));
    const reflSummary = `日度沉淀（${dateKey} · 跨 ${worlds.length} 个来源）：${highlights.join('；')}`;
    const reflOut = db.insertMemory({
      kind: 'reflection',
      sourceWorld: 'keepsake-dreamer',
      trustTier: 'self',
      recordedAtMs: ms,
      summary: reflSummary,
      rawQuote: recent24hItems.map((m) => `- [${m.sourceWorld}] ${m.summary}`).join('\n'),
      tags: ['反思', '日度沉淀', ...worlds],
      importance: 7,
      emotionalValence: 0.4,
      sourceKey: `dreamer:reflection:${dateKey}`,
    });
    if (reflOut.inserted && reflOut.item) {
      reflectionCreated = true;
      for (const src of recent24hItems.slice(0, 6)) {
        if (db.addLink(reflOut.item.id, src.id, 'reflected_from', 0.8, ms)) linksAdded += 1;
      }
    }
  }

  // 3. 全库活跃 fact/preference 双时态冲突检测（不截断前 40 条，按 (target, oldItemId) 精确去重）
  const facts: MemoryItem[] = db.listActiveFacts(500);
  const topicLatest = new Map<string, { item: MemoryItem; val: string }>();

  for (const item of facts) {
    if (item.trustTier === 'external') continue;
    const parsed = extractTopicValue(item.summary);
    if (!parsed) continue;
    const prev = topicLatest.get(parsed.topic);
    if (!prev) {
      topicLatest.set(parsed.topic, { item, val: parsed.value });
      continue;
    }
    if (prev.val !== parsed.value) {
      if (!db.hasPendingConflictAudit(prev.item.id, item.id)) {
        db.addAudit(
          prev.item.id,
          'conflict',
          {
            topic: parsed.topic,
            oldItemId: item.id,
            oldSummary: item.summary,
            newSummary: prev.item.summary,
          },
          ms,
        );
        conflictsDetected += 1;
      }
    }
  }

  // 4. 对比只读 PARTNER.md 生成 persona_suggestion 提案（绝不改写 PARTNER.md）
  const partnerPath = join(botDir, 'workspace', 'PARTNER.md');
  if (existsSync(partnerPath)) {
    try {
      const partnerText = readFileSync(partnerPath, 'utf8');
      for (const item of facts) {
        if (item.trustTier === 'external' || item.importance < 7) continue;
        if (db.hasAuditForTarget('persona_suggestion', item.id)) continue;
        const parsed = extractTopicValue(item.summary);
        if (parsed && !partnerText.includes(parsed.value)) {
          db.addAudit(
            item.id,
            'persona_suggestion',
            {
              suggestedLine: `- ${item.summary}（记录于 ${item.recordedAtLocal.slice(0, 10)}）`,
              reason: '高置信度伴侣事实尚未出现在 PARTNER.md 中，建议由桌宠确认后再同步写入。',
            },
            ms,
          );
          personaSuggestionsAdded += 1;
        }
      }
    } catch {
      // ignore read errors on workspace
    }
  }

  // 5. >90 天低保持率流水冷归档（同时保护 open 与 reminded_once 承诺，并从向量缓存移出）
  const ninetyDaysAgoMs = ms - 90 * 86_400_000;
  const oldCandidates = db.db
    .prepare(
      "SELECT * FROM memory_items WHERE review_status = 'active' AND cold_archived = 0 AND is_pinned = 0 AND recorded_at_ms < ? LIMIT 200",
    )
    .all(ninetyDaysAgoMs) as Array<Record<string, unknown>>;
  const protectedIds = new Set(
    [...db.listCommitments('open'), ...db.listCommitments('reminded_once')]
      .map((c) => c.sourceMemoryId)
      .filter(Boolean),
  );
  let coldArchivedCount = 0;
  for (const raw of oldCandidates) {
    const id = String(raw.id);
    const ret = computeRetention(
      {
        kind: raw.kind as MemoryItem['kind'],
        importance: Number(raw.importance),
        accessCount: Number(raw.access_count),
        lastAccessedAtMs: Number(raw.last_accessed_at_ms),
        stabilityDays: Number(raw.stability_days),
        isPinned: Boolean(raw.is_pinned),
      },
      protectedIds.has(id),
      ms,
    );
    if (ret < 0.2) {
      if (db.markColdArchived(id)) coldArchivedCount += 1;
    }
  }

  db.setCursor('dreamer:lastDay', dateKey, ms);
  try {
    db.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  } catch {
    // ignore passive checkpoint failures
  }
  return {
    reflectionCreated,
    linksAdded,
    conflictsDetected,
    personaSuggestionsAdded,
    coldArchivedCount,
    summaryText: `夜间沉淀完成（${localIso(ms)}）：反思卡=${reflectionCreated ? 1 : 0}，新增关联边=${linksAdded}，待审冲突=${conflictsDetected}，档案提案=${personaSuggestionsAdded}，冷归档=${coldArchivedCount}。`,
  };
}
