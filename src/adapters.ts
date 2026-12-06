import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { KeepsakeDb } from './db.ts';
import { localDateKey, localIso } from './types.ts';

export interface QuietGateStatus {
  isSleeping: boolean;
  asleepUntil: string;
  pzDangerActive: boolean;
  lastHurtAtMs: number;
}

export interface IngestSummary {
  inserted: number;
  skipped: number;
  blockedPrivacy: number;
  newHandoffSummary: string | null;
  sourcesChecked: string[];
}

const MAX_EXTERNAL_FILE_BYTES = 512 * 1024;

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function readTailLines(filePath: string, maxLines = 40): string[] {
  try {
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, 'utf8');
    return raw.trim().split(/\r?\n/).filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  }
}

function stripFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const clean = raw.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { meta: {}, body: clean.trim() };
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx < 0) return { meta: {}, body: clean.trim() };
  const meta: Record<string, string> = {};
  for (const line of lines.slice(1, closeIdx)) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      meta[line.slice(0, colon).trim()] = line.slice(colon + 1).trim().replace(/^['"]|['"]$/g, '');
    }
  }
  return { meta, body: lines.slice(closeIdx + 1).join('\n').trim() };
}

function hasBinaryBytes(buf: Buffer): boolean {
  const cap = Math.min(buf.length, 4096);
  for (let i = 0; i < cap; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** 从原生 handoff 笔记中跳过固定套话、[拾光手账] 自产出、多行工具回执、音乐状态行与快照，优先提取真正对话/事件要点。 */
function extractHandoffEssence(raw: string): { summary: string; quote: string } {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
  const primary: string[] = [];
  const quoteLines: string[] = [];
  const toolFallback: string[] = [];
  const snapshotFallback: string[] = [];
  let inKeepsakeBlock = false;
  let inToolBlock = false;

  for (const line of lines) {
    const rawTrimmed = line.trim();
    if (!rawTrimmed) {
      inKeepsakeBlock = false;
      inToolBlock = false;
      continue;
    }
    if (/^\[拾光手账\s*·/.test(rawTrimmed)) {
      inKeepsakeBlock = true;
      inToolBlock = false;
      continue;
    }
    if (inKeepsakeBlock) {
      if (
        rawTrimmed.startsWith('最新交接要点：') ||
        rawTrimmed.startsWith('待关注承诺：') ||
        rawTrimmed.startsWith('近期关键锚点：') ||
        rawTrimmed.startsWith('【精确对得上】') ||
        rawTrimmed.startsWith('【可能沾边') ||
        rawTrimmed.startsWith('- ')
      ) {
        continue;
      }
      inKeepsakeBlock = false;
    }
    if (
      /^#+\s*交接笔记/.test(rawTrimmed) ||
      /^#+\s*状态快照/.test(rawTrimmed) ||
      /^#+\s*\d{1,2}:\d{2}\b/.test(rawTrimmed) ||
      /^\[system\]/i.test(rawTrimmed) ||
      /^…\[后面约/.test(rawTrimmed) ||
      /^\(同样的一条共出现/.test(rawTrimmed) ||
      rawTrimmed.startsWith('这一段已经过去了') ||
      rawTrimmed.startsWith('这一段紧接着现在') ||
      rawTrimmed.startsWith('里面是外来事件') ||
      rawTrimmed.startsWith('同一项状态读数')
    ) {
      inToolBlock = false;
      continue;
    }
    if (/^#/.test(rawTrimmed)) {
      inToolBlock = false;
    }

    const hasTimePrefix = /^\[\d{1,2}:\d{2}\]/.test(rawTrimmed.replace(/^[-*>`\s]+/, ''));
    const t = rawTrimmed.replace(/^[-*#>`\s]+/, '').replace(/^\[\d{1,2}:\d{2}\]\s*/, '').trim();
    if (!t) continue;

    if (
      /^\[(交接恢复[^\]]*|handoff|双宠状态续接)\]/i.test(t) ||
      /^室友「[^」]+」近况/.test(t) ||
      t.startsWith('提示：如需给室友') ||
      /^正在放\s*《/.test(t) ||
      /^换歌了：/.test(t)
    ) {
      inToolBlock = false;
      if (snapshotFallback.join(' ').length < 160) snapshotFallback.push(t);
      continue;
    }

    if (/^\[(调用|回执)\]/.test(t)) {
      inToolBlock = true;
      if (toolFallback.join(' ').length < 160) toolFallback.push(t);
      continue;
    }

    if (inToolBlock && !hasTimePrefix) {
      if (toolFallback.join(' ').length < 160) toolFallback.push(t);
      continue;
    }
    inToolBlock = false;

    if (primary.join(' ').length < 160) primary.push(t);
    if (quoteLines.join('\n').length < 550) quoteLines.push(t);
  }

  const summary =
    primary.length > 0
      ? primary.join(' ').trim()
      : snapshotFallback.length > 0
        ? snapshotFallback.join(' ').trim()
        : toolFallback.length > 0
          ? toolFallback.join(' ').trim()
          : raw.replace(/\s+/g, ' ').trim();
  const quote = (quoteLines.length > 0 ? quoteLines.join('\n') : summary).slice(0, 550);
  return { summary, quote };
}

function parseDiaryRecordedMs(dateLabel: string, fallbackMs: number): number {
  const m = dateLabel.match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) {
    const parsed = Date.parse(`${m[1]}T12:00:00`);
    if (Number.isFinite(parsed)) return Math.floor(parsed);
  }
  return Math.floor(fallbackMs);
}

/** 从按月追加的旅行/生活日记（含倒序或正序多个 YAML frontmatter 块）中按日期降序提取最新 5 段实质正文。 */
function extractLatestDiaryEntries(raw: string): Array<{ dateLabel: string; city: string; body: string }> {
  const clean = raw.replace(/^\uFEFF/, '').trim();
  if (!clean) return [];

  // 形如 `---\ndate: 2026-12-05\ncity: 西安\n...\n---\n正文...` 的按天追加分段
  const sections: Array<{ dateLabel: string; city: string; body: string }> = [];
  const blockRe = /(?:^|\r?\n)---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n([\s\S]*?)(?=(?:\r?\n---[ \t]*\r?\n)|$)/g;
  for (const m of clean.matchAll(blockRe)) {
    const header = m[1];
    const body = m[2].trim();
    if (!body) continue;
    const dateM = header.match(/^date:\s*(.+)$/m);
    const cityM = header.match(/^(?:city|town):\s*(.+)$/m);
    sections.push({
      dateLabel: (dateM?.[1] || '').trim(),
      city: (cityM?.[1] || '').trim(),
      body,
    });
  }
  if (sections.length > 0) {
    const sorted = sections
      .map((s, idx) => ({ s, idx }))
      .sort((a, b) => {
        if (a.s.dateLabel && b.s.dateLabel && a.s.dateLabel !== b.s.dateLabel) {
          return b.s.dateLabel.localeCompare(a.s.dateLabel);
        }
        return b.idx - a.idx;
      })
      .map((x) => x.s);
    return sorted.slice(0, 5);
  }

  // 回退按 ## 日期小节或纯文本去除顶部 # 标题
  const lines = clean.split(/\r?\n/).filter((l) => l.trim() && !/^#\s+\d{4}\s*年/.test(l.trim()));
  const body = lines.join(' ').trim();
  return body ? [{ dateLabel: '', city: '', body }] : [];
}

/**
 * 读取原生睡眠窗与游戏高危期只读门控，供承诺调度器复用。
 */
export function readQuietGates(dataDir: string, nowMs: number = Date.now()): QuietGateStatus {
  const life = readJsonSafe(join(dataDir, 'life-public.json'));
  const asleepUntil = typeof life?.asleepUntil === 'string' ? life.asleepUntil : '';
  const asleepMs = asleepUntil ? Date.parse(asleepUntil) : NaN;
  const isSleeping = Number.isFinite(asleepMs) && asleepMs > nowMs;

  const pz = readJsonSafe(join(dataDir, 'pz-judge.json'));
  const lastHurtAtMs = typeof pz?.lastHurtAt === 'number' ? pz.lastHurtAt : 0;
  const pzDangerActive = lastHurtAtMs > 0 && nowMs - lastHurtAtMs < 20 * 60_000;

  return { isSleeping, asleepUntil, pzDangerActive, lastHurtAtMs };
}

/**
 * 全生态只读增量汇聚器（严格零写盘 `workspace/` 与 `journey/state.json`）。
 */
export function ingestConnectedWorlds(
  db: KeepsakeDb,
  opts: {
    dataDir: string;
    botDir: string;
    aggregateWorlds: boolean;
    agentBridgeDir?: string;
    duoHubDir?: string;
    nowMs?: number;
  },
): IngestSummary {
  const nowMs = Math.floor(opts.nowMs ?? Date.now());
  const res: IngestSummary = {
    inserted: 0,
    skipped: 0,
    blockedPrivacy: 0,
    newHandoffSummary: null,
    sourcesChecked: [],
  };

  const recordOutcome = (out: ReturnType<KeepsakeDb['insertMemory']>) => {
    if (out.inserted) res.inserted += 1;
    else if (out.blockedByPrivacy) res.blockedPrivacy += 1;
    else res.skipped += 1;
  };

  // 1. 只读观测原生 workspace/handoffs/*.md（跳过固定套话头提取真实要点）
  const handoffsDir = join(opts.botDir, 'workspace', 'handoffs');
  if (existsSync(handoffsDir)) {
    res.sourcesChecked.push('handoffs');
    try {
      const files = readdirSync(handoffsDir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => ({ name: f, mtimeMs: Math.floor(statSync(join(handoffsDir, f)).mtimeMs) }))
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))
        .slice(0, 5);

      const lastSeen = db.getCursor('handoff:latest') || '';
      const latest = files[0];
      for (const f of files) {
        const raw = readFileSync(join(handoffsDir, f.name), 'utf8').trim();
        if (!raw) continue;
        const essence = extractHandoffEssence(raw);
        const summary = `会话交接（${f.name.replace(/\.md$/, '')}）：${essence.summary.slice(0, 90)}`;
        const out = db.insertMemory({
          kind: 'episodic',
          sourceWorld: 'handoff',
          trustTier: 'self',
          recordedAtMs: f.mtimeMs || nowMs,
          summary,
          rawQuote: essence.quote.slice(0, 550),
          tags: ['交接', 'handoff'],
          importance: 7,
          sourceKey: `handoff:${f.name}`,
        });
        recordOutcome(out);
        if (latest && f.name === latest.name && lastSeen && latest.name !== lastSeen) {
          res.newHandoffSummary = essence.summary.slice(0, 180);
        }
      }
      if (latest && latest.name !== lastSeen) {
        db.setCursor('handoff:latest', latest.name, nowMs);
      }
    } catch {
      // ignore unreadable handoff dir
    }
  }

  if (!opts.aggregateWorlds) return res;

  // 只读读取宿主 botDir/config.json，发现 life.diaryDir 与 music.memoryDir 等外部自定义存储目录
  const botCfg = readJsonSafe(join(opts.botDir, 'config.json'));
  const worldsCfg = (botCfg?.worlds as Record<string, Record<string, unknown>> | undefined) || {};
  const cfgLifeDiaryDir = typeof worldsCfg.life?.diaryDir === 'string' ? worldsCfg.life.diaryDir.trim() : '';
  const cfgMusicMemoryDir = typeof worldsCfg.music?.memoryDir === 'string' ? worldsCfg.music.memoryDir.trim() : '';

  // 2. 模拟鱼生（life-public.json + life-diary / 自定义 diaryDir / worlds.life.diaryDir）
  const lifePublic = readJsonSafe(join(opts.dataDir, 'life-public.json'));
  const lifeTown = (lifePublic?.town as Record<string, unknown> | undefined) || {};
  const cityName = typeof lifeTown.name === 'string' ? lifeTown.name.trim() : '';
  const customLifeDiary = typeof lifePublic?.diaryDir === 'string' ? lifePublic.diaryDir.trim() : '';
  const lifeDiaryDirs = [
    ...new Set(
      [cfgLifeDiaryDir, customLifeDiary, join(opts.dataDir, 'life-diary')]
        .filter((d) => d && existsSync(d))
        .map((d) => resolve(d)),
    ),
  ];
  if (lifePublic || lifeDiaryDirs.length > 0) {
    res.sourcesChecked.push('life');
    if (lifePublic) {
      const prevCity = db.getCursor('life:city') || '';
      if (cityName && cityName !== prevCity) {
        db.setCursor('life:city', cityName, nowMs);
        recordOutcome(
          db.insertMemory({
            kind: 'fact',
            sourceWorld: 'life',
            trustTier: 'self',
            recordedAtMs: typeof lifePublic.updatedAtMs === 'number' ? Math.floor(lifePublic.updatedAtMs) : nowMs,
            summary: `生活常驻城市：${cityName}`,
            rawQuote: `模拟鱼生当前城市为 ${cityName}（天气：${String(lifeTown.weather || '未知')}）。`,
            tags: ['鱼生', '城市', `city:${cityName}`],
            importance: 7,
            sourceKey: `life:city:${cityName}:${localDateKey(nowMs)}`,
          }),
        );
      }
    }

    for (const lDir of lifeDiaryDirs) {
      try {
        const diaries = readdirSync(lDir).filter((f) => f.endsWith('.md')).sort().slice(-5);
        for (const f of diaries) {
          const full = join(lDir, f);
          const raw = readFileSync(full, 'utf8').trim();
          if (!raw) continue;
          const st = statSync(full);
          const entries = extractLatestDiaryEntries(raw);
          for (const ent of entries) {
            const hash = createHash('sha1').update(ent.body).digest('hex').slice(0, 10);
            const label = ent.dateLabel || f.replace(/\.md$/, '');
            const entryCity = ent.city || cityName;
            recordOutcome(
              db.insertMemory({
                kind: 'episodic',
                sourceWorld: 'life',
                trustTier: 'self',
                recordedAtMs: parseDiaryRecordedMs(ent.dateLabel, st.mtimeMs || nowMs),
                summary: `鱼生日记（${label}）：${ent.body.replace(/\s+/g, ' ').slice(0, 80)}`,
                rawQuote: ent.body.slice(0, 500),
                tags: ['鱼生', '日记', ...(entryCity ? [`city:${entryCity}`] : [])],
                importance: 6,
                sourceKey: `life-diary:${f}:${label}:${hash}`,
              }),
            );
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 3. 环游世界（journey-public.json + diary 目录）—— 提取真正段落正文而非文件头 YAML，严禁读写 state.json
  const journeyPublic = readJsonSafe(join(opts.dataDir, 'journey-public.json'));
  if (journeyPublic) {
    res.sourcesChecked.push('journey');
    const city = (journeyPublic.city as Record<string, unknown> | undefined) || {};
    const cityName = typeof city.name === 'string' ? city.name.trim() : '';
    const updatedStr = typeof journeyPublic.updatedAt === 'string' ? journeyPublic.updatedAt : '';
    const updatedMs = updatedStr ? Math.floor(Date.parse(updatedStr) || nowMs) : nowMs;
    const prevJCity = db.getCursor('journey:city') || '';
    const party = (journeyPublic.party as Record<string, unknown> | undefined) || {};
    const partyWith = Array.isArray(party.with) ? party.with.map(String).join('、') : '';

    if (cityName && cityName !== prevJCity) {
      db.setCursor('journey:city', cityName, nowMs);
      recordOutcome(
        db.insertMemory({
          kind: 'anchor',
          sourceWorld: 'journey',
          trustTier: 'self',
          recordedAtMs: updatedMs,
          summary: `环游抵达「${cityName}」${partyWith ? `（同行：${partyWith}）` : ''}`,
          rawQuote: `阶段：${String(journeyPublic.phase || '-')}，酒店档次：${String(journeyPublic.hotelTier || '-')}`,
          tags: ['旅行', '地标', `city:${cityName}`],
          importance: 8,
          emotionalValence: 0.7,
          sourceKey: `journey:arrive:${cityName}:${localDateKey(updatedMs)}`,
        }),
      );
    }

    const diaryConf = (journeyPublic.diary as Record<string, unknown> | undefined) || {};
    const diaryCandidates = [...new Set([
      typeof diaryConf.dir === 'string' ? diaryConf.dir : '',
      join(opts.dataDir, 'diary'),
    ].filter((d) => d && existsSync(d)))];

    for (const dDir of diaryCandidates) {
      try {
        const files = readdirSync(dDir).filter((f) => f.endsWith('.md')).sort().slice(-5);
        for (const f of files) {
          const full = join(dDir, f);
          const raw = readFileSync(full, 'utf8').trim();
          if (!raw) continue;
          const st = statSync(full);
          const entries = extractLatestDiaryEntries(raw);
          for (const ent of entries) {
            const hash = createHash('sha1').update(ent.body).digest('hex').slice(0, 10);
            const cName = ent.city || cityName;
            const dLabel = ent.dateLabel || f.replace(/\.md$/, '');
            recordOutcome(
              db.insertMemory({
                kind: 'anchor',
                sourceWorld: 'journey',
                trustTier: 'self',
                recordedAtMs: parseDiaryRecordedMs(ent.dateLabel, st.mtimeMs || nowMs),
                summary: `旅行手账（${dLabel}${cName ? `·${cName}` : ''}）：${ent.body.replace(/\s+/g, ' ').slice(0, 75)}`,
                rawQuote: ent.body.slice(0, 550),
                tags: ['旅行', '手账', ...(cName ? [`city:${cName}`] : [])],
                importance: 8,
                emotionalValence: 0.65,
                sourceKey: `journey-diary:${f}:${dLabel}:${hash}`,
              }),
            );
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 4. 陪听（合并读取 worlds.music.memoryDir 与 dataDir 下的 music-notes.jsonl + listening/*.jsonl + music-likes.jsonl）
  const musicRoots = [
    ...new Set([cfgMusicMemoryDir, opts.dataDir].filter((d) => d && existsSync(d)).map((d) => resolve(d))),
  ];
  let musicNotesSeen = false;
  for (const mRoot of musicRoots) {
    const musicNotesPath = join(mRoot, 'music-notes.jsonl');
    if (!existsSync(musicNotesPath)) continue;
    if (!musicNotesSeen) {
      res.sourcesChecked.push('music-notes');
      musicNotesSeen = true;
    }
    for (const line of readTailLines(musicNotesPath, 20)) {
      try {
        const rec = JSON.parse(line) as { ts?: number; text?: string; title?: string; artist?: string };
        if (!rec.title || !rec.text) continue;
        const tsMs = typeof rec.ts === 'number' ? Math.floor(rec.ts) : nowMs;
        recordOutcome(
          db.insertMemory({
            kind: 'anchor',
            sourceWorld: 'music',
            trustTier: 'user',
            recordedAtMs: tsMs,
            summary: `歌曲印象《${rec.title}》(${rec.artist || '未知歌手'})：${rec.text.slice(0, 65)}`,
            rawQuote: rec.text,
            tags: ['音乐', `song:${rec.title}`],
            importance: 8,
            emotionalValence: 0.75,
            sourceKey: `music-note:${rec.title}:${tsMs}`,
          }),
        );
      } catch {
        // ignore malformed jsonl line
      }
    }
  }

  let latestListeningMs = 0;
  let listeningSeen = false;
  for (const mRoot of musicRoots) {
    const listeningDir = join(mRoot, 'listening');
    if (!existsSync(listeningDir)) continue;
    if (!listeningSeen) {
      res.sourcesChecked.push('listening');
      listeningSeen = true;
    }
    try {
      const files = readdirSync(listeningDir).filter((f) => f.endsWith('.jsonl')).sort().slice(-3);
      for (const f of files) {
        for (const line of readTailLines(join(listeningDir, f), 30)) {
          try {
            const rec = JSON.parse(line) as {
              ts?: number;
              end?: number;
              ms?: number;
              title?: string;
              artist?: string;
              app?: string;
            };
            if (!rec.title) continue;
            const playedSec =
              typeof rec.ms === 'number' && Number.isFinite(rec.ms)
                ? Math.floor(rec.ms / 1000)
                : typeof rec.ts === 'number' && typeof rec.end === 'number'
                  ? Math.floor((rec.end - rec.ts) / 1000)
                  : 0;
            if (playedSec < 45) continue; // 真实播放不足 45 秒快切歌严格丢弃
            const endMs =
              typeof rec.end === 'number' && Number.isFinite(rec.end)
                ? Math.floor(rec.end)
                : typeof rec.ts === 'number' && Number.isFinite(rec.ts)
                  ? Math.floor(rec.ts) + playedSec * 1000
                  : nowMs;
            const tsMs =
              typeof rec.ts === 'number' && Number.isFinite(rec.ts)
                ? Math.floor(rec.ts)
                : endMs - playedSec * 1000;
            latestListeningMs = Math.max(latestListeningMs, endMs);
            recordOutcome(
              db.insertMemory({
                kind: 'episodic',
                sourceWorld: 'music',
                trustTier: 'self',
                recordedAtMs: tsMs,
                summary: `完整共听曲目《${rec.title}》${rec.artist ? `- ${rec.artist}` : ''}（${playedSec}s）`,
                rawQuote: `播放器：${rec.app || '媒体会话'}，实听 ${playedSec} 秒。`,
                tags: ['音乐', `song:${rec.title}`],
                importance: 5,
                emotionalValence: 0.4,
                sourceKey: `music-day:${localDateKey(tsMs)}:${rec.title}`,
              }),
            );
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }
  const hasRecentListening = latestListeningMs > 0 && nowMs - latestListeningMs <= 24 * 3600_000;

  type MusicLikeRow = {
    ts?: number;
    key?: string;
    title?: string;
    artist?: string;
    verdict?: string;
    like?: boolean;
    why?: string;
    reason?: string;
  };
  const latestLikesByKey = new Map<string, MusicLikeRow & { tsNorm: number }>();
  for (const mRoot of musicRoots) {
    const musicLikesPath = join(mRoot, 'music-likes.jsonl');
    if (!existsSync(musicLikesPath)) continue;
    for (const line of readTailLines(musicLikesPath, 60)) {
      try {
        const rec = JSON.parse(line) as MusicLikeRow;
        if (!rec.title) continue;
        const mapKey = (typeof rec.key === 'string' && rec.key.trim()) || `${rec.title}\u0001${rec.artist || ''}`;
        const tsNorm = typeof rec.ts === 'number' && Number.isFinite(rec.ts) ? Math.floor(rec.ts) : 0;
        const prev = latestLikesByKey.get(mapKey);
        if (!prev || tsNorm >= prev.tsNorm) {
          latestLikesByKey.set(mapKey, { ...rec, tsNorm });
        }
      } catch {
        // ignore
      }
    }
  }
  for (const rec of latestLikesByKey.values()) {
    const isLiked =
      typeof rec.verdict === 'string' ? rec.verdict === 'like' : rec.like === true;
    if (!isLiked) continue;
    const tsMs = rec.tsNorm > 0 ? rec.tsNorm : nowMs;
    const why =
      (typeof rec.why === 'string' && rec.why.trim()) ||
      (typeof rec.reason === 'string' && rec.reason.trim()) ||
      '';
    recordOutcome(
      db.insertMemory({
        kind: 'preference',
        sourceWorld: 'music',
        trustTier: 'user',
        recordedAtMs: tsMs,
        summary: `喜欢曲目：《${rec.title}》${rec.artist ? `(${rec.artist})` : ''}`,
        rawQuote: why,
        tags: ['音乐', '喜好', `song:${rec.title}`],
        importance: 7,
        sourceKey: `music-like:${rec.title}:${localDateKey(tsMs)}`,
      }),
    );
  }

  // 仅当近 24h 内无 listening 日志、且 relay 记录在 1 小时内连续播放 >=45s 时才兜底采信 music-state.json（并按 durSec 封顶防 7 天累计误算）
  const musicState = readJsonSafe(join(opts.dataDir, 'music-state.json'));
  if (!hasRecentListening && musicState?.relay) {
    res.sourcesChecked.push('music-state');
    const relay = musicState.relay as Record<string, unknown>;
    const last = (relay.last as Record<string, unknown> | undefined) || {};
    const title = typeof last.title === 'string' ? last.title.trim() : '';
    const artist = typeof last.artist === 'string' ? last.artist.trim() : '';
    const lastAt = typeof relay.lastAt === 'number' ? Math.floor(relay.lastAt) : 0;
    const savedAt = typeof musicState.savedAt === 'number' ? Math.floor(musicState.savedAt) : nowMs;
    const durSec = typeof last.durSec === 'number' && Number.isFinite(last.durSec) && last.durSec > 0 ? Math.round(last.durSec) : 0;
    const gapMs = lastAt > 0 ? savedAt - lastAt : -1;
    const rawSec = gapMs >= 0 && gapMs <= 3_600_000 ? Math.floor(gapMs / 1000) : 0;
    const playedSec = durSec > 0 ? Math.min(rawSec, durSec) : rawSec;
    if (title && relay.lastPlayed === true && playedSec >= 45) {
      recordOutcome(
        db.insertMemory({
          kind: 'episodic',
          sourceWorld: 'music',
          trustTier: 'self',
          recordedAtMs: lastAt || nowMs,
          summary: `完整共听曲目《${title}》${artist ? `- ${artist}` : ''}`,
          rawQuote: `来源：${String(last.source || '媒体会话')}，实听约 ${playedSec} 秒。`,
          tags: ['音乐', `song:${title}`],
          importance: 5,
          emotionalValence: 0.4,
          sourceKey: `music-day:${localDateKey(lastAt || nowMs)}:${title}`,
        }),
      );
    }
  }

  // 5. 僵毁陪玩（pz-judge.json）—— 绑定 session 防止新档哑火
  const pz = readJsonSafe(join(opts.dataDir, 'pz-judge.json'));
  if (pz && typeof pz.lastDay === 'number' && pz.lastDay >= 1) {
    res.sourcesChecked.push('pz');
    const day = Math.floor(pz.lastDay);
    const session = String(pz.session || 'default');
    const cursorKey = `pz:lastDay:${session}`;
    const prevDay = Number(db.getCursor(cursorKey) || '0');
    if (day > prevDay) {
      db.setCursor(cursorKey, String(day), nowMs);
      recordOutcome(
        db.insertMemory({
          kind: 'episodic',
          sourceWorld: 'pz',
          trustTier: 'self',
          recordedAtMs: nowMs,
          summary: `僵毁陪玩里程碑：已活到第 ${day} 天`,
          rawQuote: `session=${session}，危险评级：${Array.isArray(pz.dangerBands) ? pz.dangerBands.join(',') : '-'}`,
          tags: ['僵毁', '生存'],
          importance: 6,
          sourceKey: `pz:day:${session}:${day}`,
        }),
      );
    }
  }

  // 6. 炉石陪玩（hearthstone-games.jsonl + hearthstone-diary）—— 忽略 unknown / 0 秒重复局
  const hsGamesPath = join(opts.dataDir, 'hearthstone-games.jsonl');
  if (existsSync(hsGamesPath)) {
    res.sourcesChecked.push('hearthstone');
    for (const line of readTailLines(hsGamesPath, 15)) {
      try {
        const g = JSON.parse(line) as {
          startedAt?: string;
          endedAt?: string;
          result?: string;
          turns?: number;
          me?: { heroClass?: string; name?: string };
          opponent?: { heroClass?: string; name?: string };
        };
        if (!g.startedAt || (g.result !== 'won' && g.result !== 'lost')) continue;
        const startMs = Date.parse(g.startedAt);
        const endMs = g.endedAt ? Date.parse(g.endedAt) : startMs + 60_000;
        if (g.endedAt && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs <= startMs) {
          continue; // 过滤 0 秒异常回放/重复行
        }
        const tsMs = Math.floor(Number.isFinite(endMs) ? endMs : nowMs);
        const myHero = g.me?.heroClass || '己方';
        const oppHero = g.opponent?.heroClass || '对手';
        const won = g.result === 'won';
        recordOutcome(
          db.insertMemory({
            kind: 'episodic',
            sourceWorld: 'hearthstone',
            trustTier: 'self',
            recordedAtMs: tsMs,
            summary: `炉石对局${won ? '获胜' : '惜败'}：${myHero} 对阵 ${oppHero}（${g.turns ?? '?'} 回合）`,
            rawQuote: `使用角色 ${g.me?.name || myHero} vs ${g.opponent?.name || oppHero}，时间 ${localIso(tsMs)}`,
            tags: ['炉石', myHero, won ? '胜利' : '复盘'],
            importance: won ? 6 : 5,
            emotionalValence: won ? 0.5 : -0.1,
            sourceKey: `hs-game:${g.startedAt}:${g.result}:${g.turns ?? 0}`,
          }),
        );
      } catch {
        // ignore malformed jsonl
      }
    }
  }

  const hsDiaryDir = join(opts.dataDir, 'hearthstone-diary');
  if (existsSync(hsDiaryDir)) {
    try {
      const files = readdirSync(hsDiaryDir).filter((f) => f.endsWith('.md')).sort().slice(-3);
      for (const f of files) {
        const fp = join(hsDiaryDir, f);
        const raw = readFileSync(fp, 'utf8').trim();
        if (!raw) continue;
        const st = statSync(fp);
        const dateMatch = f.match(/(\d{4}-\d{2}-\d{2})/);
        const baseMs = dateMatch ? parseDiaryRecordedMs(dateMatch[1], st.mtimeMs || nowMs) : Math.floor(st.mtimeMs) || nowMs;
        // 按 ## 小节逐局拆分（避免整文件哈希导致当天每次追加重复入库顶部 16:12 unknown）
        const parts = raw.split(/\r?\n(?=##\s+)/).filter((p) => /^##\s+/.test(p.trim()));
        const sections = parts.length > 0 ? parts : [raw];
        for (const sec of sections.slice(-8)) {
          const cleanSec = sec.trim();
          const hasReflection = /\*\*[^*]*我记下的\*\*/.test(cleanSec);
          const heading = (cleanSec.split(/\r?\n/, 1)[0] || '').replace(/^#+\s*/, '').trim();
          if (/\bunknown\b/i.test(heading) && !hasReflection) continue;
          const secHash = createHash('sha1').update(cleanSec).digest('hex').slice(0, 10);
          const excerpt = cleanSec.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').slice(0, 80);
          if (!excerpt) continue;
          recordOutcome(
            db.insertMemory({
              kind: 'episodic',
              sourceWorld: 'hearthstone',
              trustTier: 'self',
              recordedAtMs: baseMs,
              summary: `炉石日记（${f.replace(/\.md$/, '')}）：${excerpt}`,
              rawQuote: cleanSec.slice(0, 500),
              tags: ['炉石', '日记'],
              importance: 6,
              sourceKey: `hs-diary:${f}:${secHash}`,
            }),
          );
        }
      }

      const hsThoughtsPath = join(hsDiaryDir, '感想.jsonl');
      if (existsSync(hsThoughtsPath)) {
        for (const line of readTailLines(hsThoughtsPath, 20)) {
          try {
            const rec = JSON.parse(line) as { at?: string; text?: string; where?: string };
            const text = typeof rec.text === 'string' ? rec.text.trim() : '';
            if (!text) continue;
            const atMs = rec.at ? Date.parse(rec.at) : NaN;
            const tsMs = Number.isFinite(atMs) ? Math.floor(atMs) : nowMs;
            const tHash = createHash('sha1').update(`${rec.at || ''}:${text}`).digest('hex').slice(0, 12);
            recordOutcome(
              db.insertMemory({
                kind: 'reflection',
                sourceWorld: 'hearthstone',
                trustTier: 'self',
                recordedAtMs: tsMs,
                summary: `炉石随笔${rec.where ? `（${rec.where}）` : ''}：${text.replace(/\s+/g, ' ').slice(0, 75)}`,
                rawQuote: text.slice(0, 500),
                tags: ['炉石', '感想'],
                importance: 6,
                sourceKey: `hs-thought:${tHash}`,
              }),
            );
          } catch {
            // ignore malformed jsonl
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // 7. 工坊传书（跳过 .moving-*、限体积、过滤二进制；入站外部标 external，出站 done 标 self）
  const bridgeDir = (opts.agentBridgeDir || '').trim();
  if (bridgeDir && existsSync(bridgeDir)) {
    res.sourcesChecked.push('agent-bridge');
    const subConfigs: Array<{ sub: string; trustTier: 'external' | 'self' }> = [
      { sub: 'from-agent/archived', trustTier: 'external' },
      { sub: 'to-agent/done', trustTier: 'self' },
    ];
    for (const cfg of subConfigs) {
      const fullSub = join(bridgeDir, ...cfg.sub.split('/'));
      if (!existsSync(fullSub)) continue;
      try {
        const entries: Array<{ name: string; fp: string; mtimeMs: number; size: number }> = [];
        for (const f of readdirSync(fullSub)) {
          if (f.startsWith('.') || !(f.endsWith('.md') || f.endsWith('.txt'))) continue;
          const fp = join(fullSub, f);
          try {
            const st = lstatSync(fp);
            if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_EXTERNAL_FILE_BYTES) continue;
            entries.push({ name: f, fp, mtimeMs: Number(st.mtimeMs), size: Number(st.size) });
          } catch {
            // ignore single unreadable entry
          }
        }
        entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
        for (const { name: f, fp, mtimeMs, size } of entries.slice(0, 8)) {
          try {
            const buf = readFileSync(fp);
            if (hasBinaryBytes(buf)) continue;
            const raw = buf.toString('utf8');
            const { meta, body } = stripFrontmatter(raw);
            if (!body) continue;
            const source = meta.source || (cfg.trustTier === 'self' ? '本宠外发' : '外部工坊');
            const title = meta.title || f.replace(/\.[^.]+$/, '');
            recordOutcome(
              db.insertMemory({
                kind: 'episodic',
                sourceWorld: 'agent-bridge',
                trustTier: cfg.trustTier,
                observerPeerId: source,
                subjectPeerId: 'user',
                recordedAtMs: Math.floor(mtimeMs) || nowMs,
                summary: `[${cfg.trustTier === 'external' ? `外部传书·${source}` : `外发便签·${source}`}] 《${title}》：${body.replace(/\s+/g, ' ').slice(0, 62)}`,
                rawQuote: body.slice(0, 500),
                tags: ['工坊传书', source],
                importance: 5,
                sourceKey: `bridge:${cfg.sub}:${f}:${size}`,
              }),
            );
          } catch {
            // ignore single unreadable bridge file
          }
        }
      } catch {
        // ignore
      }
    }
  }

  // 8. 双宠合写旅行手账（按每位宠物的 ### 段落分别收录，避免多次覆写重复记且丢第二宠）
  const duoDir = (opts.duoHubDir || '').trim();
  if (duoDir && existsSync(join(duoDir, 'diaries'))) {
    res.sourcesChecked.push('duo');
    try {
      const files = readdirSync(join(duoDir, 'diaries')).filter((f) => f.endsWith('.md')).sort().slice(-5);
      for (const f of files) {
        const fp = join(duoDir, 'diaries', f);
        const raw = readFileSync(fp, 'utf8').trim();
        if (!raw) continue;
        const mtimeMs = Math.floor(statSync(fp).mtimeMs) || nowMs;
        const secMatches = [...raw.matchAll(/(?:^|\r?\n)###[ \t]+([^\r\n]+)\r?\n+([\s\S]*?)(?=(?:\r?\n###[ \t]+)|$)/g)];
        if (secMatches.length > 0) {
          for (let idx = 0; idx < secMatches.length; idx++) {
            const who = secMatches[idx][1].replace(/（[^）]*）/g, '').trim();
            const body = secMatches[idx][2].trim();
            if (!body) continue;
            const hash = createHash('sha1').update(`${who}:${body}`).digest('hex').slice(0, 10);
            recordOutcome(
              db.insertMemory({
                kind: 'anchor',
                sourceWorld: 'duo',
                trustTier: 'self',
                observerPeerId: who || 'pet',
                subjectPeerId: 'roommate',
                recordedAtMs: mtimeMs,
                summary: `双宠手账·${who}（${f.replace(/\.md$/, '')}）：${body.replace(/\s+/g, ' ').slice(0, 70)}`,
                rawQuote: body.slice(0, 550),
                tags: ['双宠同行', '手账'],
                importance: 8,
                emotionalValence: 0.7,
                sourceKey: `duo-diary:${f}:${who}:${hash}`,
              }),
            );
          }
        } else {
          const hash = createHash('sha1').update(raw).digest('hex').slice(0, 10);
          recordOutcome(
            db.insertMemory({
              kind: 'anchor',
              sourceWorld: 'duo',
              trustTier: 'self',
              observerPeerId: 'pet',
              subjectPeerId: 'roommate',
              recordedAtMs: mtimeMs,
              summary: `双宠同行手账（${f.replace(/\.md$/, '')}）：${raw.replace(/\s+/g, ' ').slice(0, 75)}`,
              rawQuote: raw.slice(0, 550),
              tags: ['双宠同行', '手账'],
              importance: 8,
              emotionalValence: 0.7,
              sourceKey: `duo-diary:${f}:${hash}`,
            }),
          );
        }
      }
    } catch {
      // ignore
    }
  }

  return res;
}
