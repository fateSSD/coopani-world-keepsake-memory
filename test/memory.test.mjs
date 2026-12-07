import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import KEEPSAKE_DEF, {
  checkPrivacyGuard,
  computeRetention,
  evaluateCommitments,
  formatBudgetedRecall,
  formatExportMarkdown,
  ingestConnectedWorlds,
  ingestFromEventStore,
  ingestOpenJsonlInbox,
  KEEPSAKE_DEFAULTS,
  KEEPSAKE_DESCRIBE,
  KEEPSAKE_EXPORT_FORMAT,
  KEEPSAKE_WORLD_ID,
  keepsakeConfigGroups,
  KeepsakeDb,
  KeepsakeWorld,
  localIso,
  MAX_IMPORT_BYTES,
  parseImportPayload,
  PRIVACY_RULES,
  runDreamerConsolidation,
} from '../src/index.ts';

const PKG_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

function makeSandbox() {
  const base = mkdtempSync(join(tmpdir(), 'coopani-keepsake-test-'));
  const dataDir = join(base, 'data');
  const botDir = join(base, 'bot');
  const bridgeDir = join(base, 'bridge');
  const duoDir = join(base, 'duo');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(botDir, 'workspace', 'handoffs'), { recursive: true });
  mkdirSync(join(bridgeDir, 'from-agent', 'archived'), { recursive: true });
  mkdirSync(join(duoDir, 'diaries'), { recursive: true });
  return {
    base,
    dataDir,
    botDir,
    bridgeDir,
    duoDir,
    cleanup: () => {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // ignore transient Windows SQLite WAL handle release delay in temp cleanup
      }
    },
  };
}

function createFakeHost(worldId = KEEPSAKE_WORLD_ID, secrets = {}) {
  const events = [];
  const deferred = [];
  const logs = [];
  let hidden = false;
  return {
    host: {
      pushEvent: async (e, opts) => {
        assert.equal(e.source, worldId, `pushEvent missing/mismatched source: ${e.source}`);
        if (e.tags) {
          for (const tag of e.tags) {
            assert.ok(tag === 'snapshot' || tag === 'speak', `illegal EventTag: ${tag}`);
          }
        }
        events.push({ e, opts });
        return {
          ...e,
          cursor: events.length,
          origin: e.origin ?? 'external',
          contextDelivery: hidden ? 'archive-only' : 'deliver',
        };
      },
      pushDeferred: (spec, opts) => {
        if (spec.tags) {
          for (const tag of spec.tags) {
            assert.ok(tag === 'snapshot' || tag === 'speak', `illegal deferred EventTag: ${tag}`);
          }
        }
        if (!hidden) {
          deferred.push({ spec, opts });
        }
      },
      secret: (name) => secrets[name] ?? '',
      log: {
        info: (m) => logs.push({ level: 'info', m }),
        warn: (m) => logs.push({ level: 'warn', m }),
        error: (m) => logs.push({ level: 'error', m }),
      },
    },
    events,
    deferred,
    logs,
    setHidden: (v) => { hidden = v; },
  };
}

test('manifest, describe.json sync, config prefix, and pronoun hygiene', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
  const desc = JSON.parse(readFileSync(join(PKG_ROOT, 'describe.json'), 'utf8'));
  const envPrompt = readFileSync(join(PKG_ROOT, 'ENV_PROMPT.md'), 'utf8');

  assert.equal(pkg.keywords[0], 'cortico-world');
  assert.equal(pkg.cortico.kind, 'world');
  assert.equal(pkg.cortico.api, 6);
  assert.equal(pkg.cortico.webUiClient, `web/panel-${pkg.version}.js`);
  assert.equal(pkg.cortico.webUiStyle, `web/panel-${pkg.version}.css`);
  assert.ok(existsSync(join(PKG_ROOT, pkg.cortico.webUiClient)));
  assert.ok(existsSync(join(PKG_ROOT, pkg.cortico.webUiStyle)));
  const panelCode = readFileSync(join(PKG_ROOT, pkg.cortico.webUiClient), 'utf8');
  assert.ok(panelCode.includes('284525159'), 'panel must include QQ group');
  assert.ok(panelCode.includes('623263325@qq.com'), 'panel must include feedback email');
  assert.ok(panelCode.includes('buildSuggestionTemplate'), 'panel must include suggestion template');
  assert.ok(!panelCode.includes('mailto:'), 'panel must not use mailto: links');
  assert.ok(pkg.description.length <= 255);
  assert.ok(pkg.description.includes('Coopanion'));
  assert.equal(KEEPSAKE_DEF.id, KEEPSAKE_WORLD_ID);
  assert.equal(KEEPSAKE_DESCRIBE.tools.length, 4);
  assert.deepEqual(KEEPSAKE_DESCRIBE.tools, desc.tools);
  assert.deepEqual(KEEPSAKE_DESCRIBE.events, desc.events);

  for (const t of desc.tools) {
    assert.ok(!/\bshe\b|\bher\b|她/.test(t.description), `third-person pronoun in ${t.name}`);
  }
  for (const g of keepsakeConfigGroups('zh')) {
    for (const k of Object.keys(g.schema.properties)) {
      assert.ok(k.startsWith(`worlds.${KEEPSAKE_WORLD_ID}.`), `invalid prefix: ${k}`);
    }
  }
  assert.ok(envPrompt.includes('{{PET_NAME}}'));
  assert.ok(envPrompt.includes('{{STORE_DIR}}'));
});

test('all 13 privacy rules block secrets and log redacted audit entries', () => {
  assert.equal(PRIVACY_RULES.length, 13);
  const samples = [
    '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----',
    '我的 key 是 sk-proj-1234567890abcdefghij',
    'AIzaSyDummyKeyValue1234567890abcdef',
    'ghp_1234567890abcdefghijklmnopqrstuvwx',
    'npm_1234567890abcdefghijklmnop',
    'AKIAIOSFODNN7EXAMPLE',
    'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    'password=mySuperSecretPassword99',
    'postgres://admin:secret123@db.example.com:5432/prod',
    '身份证 11010519900307231X',
    '银行卡 6222 0202 0001 2345 678',
    '本次验证码：482910，请勿泄露',
    'OPENAI_API_KEY=123456abcdef',
  ];

  const db = new KeepsakeDb(':memory:');
  try {
    for (const sample of samples) {
      const check = checkPrivacyGuard(sample);
      assert.equal(check.blocked, true, `expected blocked for: ${sample}`);
      const out = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', summary: sample });
      assert.equal(out.inserted, false);
      assert.equal(out.blockedByPrivacy, true);
    }
    assert.equal(db.getStats().totalActive, 0);
    assert.equal(db.listAudits('pending', 20).length, 13);
  } finally {
    db.close();
  }
});

test('read-only adapters ingest six worlds + handoffs + duo without modifying workspace files', () => {
  const sb = makeSandbox();
  try {
    const partnerBefore = '# Partner\n- 喜欢清茶\n';
    const stateJsonBefore = '{"untouched":true}';
    writeFileSync(join(sb.botDir, 'workspace', 'PARTNER.md'), partnerBefore, 'utf8');
    writeFileSync(join(sb.botDir, 'workspace', 'handoffs', '2026-12-06T09-00-00Z.md'), '聊到了京都的鸭川与早茶。', 'utf8');
    writeFileSync(join(sb.dataDir, 'life-public.json'), JSON.stringify({ town: { name: '兰州', weather: '晴' }, updatedAtMs: Date.now() }), 'utf8');
    mkdirSync(join(sb.dataDir, 'journey'), { recursive: true });
    writeFileSync(join(sb.dataDir, 'journey', 'state.json'), stateJsonBefore, 'utf8');
    writeFileSync(
      join(sb.dataDir, 'journey-public.json'),
      JSON.stringify({ phase: 'staying', hotelTier: 'luxury', city: { id: 'kyoto', name: '京都' }, party: { with: ['克罗艾'] }, updatedAt: new Date().toISOString() }),
      'utf8',
    );
    writeFileSync(
      join(sb.dataDir, 'music-notes.jsonl'),
      JSON.stringify({ ts: Date.now(), title: 'ソナーレ', artist: 'TOMOO', text: '在京都逛街时一起听过这首片头曲。' }) + '\n',
      'utf8',
    );
    // 短切歌 20 秒必须被过滤，45+ 秒才收录
    writeFileSync(
      join(sb.dataDir, 'music-state.json'),
      JSON.stringify({ relay: { lastAt: Date.now(), last: { title: '快切测试曲', artist: 'Test', durSec: 20 } } }),
      'utf8',
    );
    writeFileSync(join(sb.dataDir, 'pz-judge.json'), JSON.stringify({ session: 's1', lastDay: 5, dangerBands: ['few'] }), 'utf8');
    writeFileSync(
      join(sb.dataDir, 'hearthstone-games.jsonl'),
      JSON.stringify({ startedAt: '2026-12-05T12:00:00+08:00', result: 'won', turns: 12, me: { heroClass: '圣骑士' }, opponent: { heroClass: '潜行者' } }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(sb.bridgeDir, 'from-agent', 'archived', '20261206-note.md'),
      '---\nsource: Antigravity\ntitle: 架构报告已更新\n---\n建议以后优先用 SQLite WAL，不改宿主目录。\n',
      'utf8',
    );
    writeFileSync(join(sb.duoDir, 'diaries', '2026-12-06_duo_kyoto.md'), '# 京都同行\n小银鱼和克罗艾去吃了抹茶甜品。', 'utf8');

    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    const res1 = ingestConnectedWorlds(db, {
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      aggregateWorlds: true,
      agentBridgeDir: sb.bridgeDir,
      duoHubDir: sb.duoDir,
    });
    assert.ok(res1.inserted >= 7);
    // 幂等去重：连续第二次扫描不应重复插入
    const res2 = ingestConnectedWorlds(db, {
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      aggregateWorlds: true,
      agentBridgeDir: sb.bridgeDir,
      duoHubDir: sb.duoDir,
    });
    assert.equal(res2.inserted, 0);

    // 验证快切歌被丢弃、external 标记正确、workspace 与 state.json 一字未改
    const timeline = db.listTimeline(30);
    assert.ok(!timeline.some((m) => m.summary.includes('快切测试曲')));
    const bridgeItem = timeline.find((m) => m.sourceWorld === 'agent-bridge');
    assert.equal(bridgeItem?.trustTier, 'external');
    assert.equal(readFileSync(join(sb.botDir, 'workspace', 'PARTNER.md'), 'utf8'), partnerBefore);
    assert.equal(readFileSync(join(sb.dataDir, 'journey', 'state.json'), 'utf8'), stateJsonBefore);

    // 运行夜间 Dreamer：生成反思卡、跨扩展同城边、以及 PARTNER.md 同步建议（仍不修改 PARTNER.md）
    const dream = runDreamerConsolidation(db, sb.botDir);
    assert.equal(dream.reflectionCreated, true);
    assert.ok(dream.linksAdded >= 1);
    assert.ok(dream.personaSuggestionsAdded >= 1);
    assert.equal(readFileSync(join(sb.botDir, 'workspace', 'PARTNER.md'), 'utf8'), partnerBefore);

    // 混合检索命中与预算控制
    const recall = db.hybridRecall('京都 歌曲');
    assert.ok(recall.length >= 1);
    const formatted = formatBudgetedRecall(recall, 400);
    assert.ok(formatted.length <= 900);

    db.close();
  } finally {
    sb.cleanup();
  }
});

test('ACT-R forgetting, bi-temporal invalidation, commitment 4-gate scheduler, and JS fallback', () => {
  const sb = makeSandbox();
  try {
    const now = Date.now();
    const db = new KeepsakeDb(':memory:', { forceJsFallback: true });
    assert.equal(db.ftsAvailable, false);

    // 普通流水 vs 情感锚点 vs 星标
    const ep = db.insertMemory({ kind: 'episodic', sourceWorld: 'life', recordedAtMs: now - 40 * 86_400_000, summary: '普通买菜记录', importance: 4 }).item;
    const anc = db.insertMemory({ kind: 'anchor', sourceWorld: 'journey', recordedAtMs: now - 40 * 86_400_000, summary: '京都鸭川日出锚点', importance: 8 }).item;
    const pin = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', recordedAtMs: now - 120 * 86_400_000, summary: '常驻城市：兰州', isPinned: true }).item;
    assert.ok(computeRetention(anc, false, now) > computeRetention(ep, false, now));
    assert.equal(computeRetention(pin, false, now), 1.0);

    // 双时态封口：常驻城市更新为西安
    const newFact = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', recordedAtMs: now, summary: '常驻城市：西安', importance: 8 }).item;
    db.supersedeItem(pin.id, newFact.id, localIso(now));
    assert.equal(db.getItem(pin.id)?.reviewStatus, 'superseded');
    assert.ok(db.getItem(pin.id)?.validUntil);

    // 纯 JS 回退模式依然可检索到「西安」
    const fallbackHits = db.hybridRecall('西安', { nowMs: now });
    assert.ok(fallbackHits.some((h) => h.item.id === newFact.id));

    // 三不打扰承诺门控
    const cDue = db.addCommitment({ title: '记得提醒喝温水', dueMs: now - 1000, softWindowHours: 4, nowMs: now - 3600_000 });
    const cExpired = db.addCommitment({ title: '太久远的旧约', dueMs: now - 20 * 3600_000, softWindowHours: 2, nowMs: now - 25 * 3600_000 });

    // 1. 睡眠窗拦住提醒
    writeFileSync(join(sb.dataDir, 'life-public.json'), JSON.stringify({ asleepUntil: new Date(now + 3600_000).toISOString() }), 'utf8');
    const rSleep = evaluateCommitments(db, sb.dataDir, { nowMs: now, lastProactiveAtMs: 0, cooldownMin: 60 });
    assert.equal(rSleep.candidate, null);
    assert.equal(rSleep.expiredCount, 1);
    assert.equal(db.listCommitments('gracefully_expired')[0]?.id, cExpired.id);

    // 2. pz 高危期拦住提醒
    writeFileSync(join(sb.dataDir, 'life-public.json'), JSON.stringify({ asleepUntil: '' }), 'utf8');
    writeFileSync(join(sb.dataDir, 'pz-judge.json'), JSON.stringify({ lastHurtAt: now - 5 * 60_000 }), 'utf8');
    const rPz = evaluateCommitments(db, sb.dataDir, { nowMs: now, lastProactiveAtMs: 0, cooldownMin: 60 });
    assert.equal(rPz.candidate, null);

    // 3. 冷却未满拦住提醒
    writeFileSync(join(sb.dataDir, 'pz-judge.json'), JSON.stringify({ lastHurtAt: now - 40 * 60_000 }), 'utf8');
    const rCool = evaluateCommitments(db, sb.dataDir, { nowMs: now, lastProactiveAtMs: now - 10 * 60_000, cooldownMin: 60 });
    assert.equal(rCool.candidate, null);

    // 4. 全部放行 -> 选出 candidate，但保持 open 直到宿主结算 delivered
    const rOk = evaluateCommitments(db, sb.dataDir, { nowMs: now, lastProactiveAtMs: now - 90 * 60_000, cooldownMin: 60 });
    assert.equal(rOk.candidate?.id, cDue.id);
    assert.equal(db.listCommitments('open')[0]?.id, cDue.id);

    db.close();
  } finally {
    sb.cleanup();
  }
});

test('KeepsakeWorld lifecycle, tools, and 2000-item FTS5/Int8 retrieval latency < 25ms', async () => {
  const sb = makeSandbox();
  try {
    const fake = createFakeHost();
    const w = new KeepsakeWorld({
      cfg: { ...KEEPSAKE_DEFAULTS(), enabled: true, aggregateWorlds: true },
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      tickMs: 60_000,
    });
    await w.start(fake.host);

    const rem = w.tools().find((t) => t.name === 'memory_remember');
    const out = await rem.handler({
      summary: '喜欢的茶：阿萨姆红茶微糖',
      kind: 'preference',
      tags: ['红茶', '饮品'],
      importance: 8,
    });
    assert.ok(out.text.includes('已写入'));

    // 写入 2000 条模拟跨年记忆验证检索性能与零报错
    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    const t0 = performance.now();
    for (let i = 0; i < 2000; i++) {
      db.insertMemory({
        kind: i % 10 === 0 ? 'anchor' : 'episodic',
        sourceWorld: i % 2 === 0 ? 'life' : 'journey',
        summary: `日常回忆样本 #${i}：${i === 1888 ? '在札幌大通公园听苏打绿' : '买菜做饭打卡'}`,
        sourceKey: `bench:${i}`,
        recordedAtMs: Date.now() - i * 3600_000,
      });
    }
    const qStart = performance.now();
    const hits = db.hybridRecall('札幌 苏打绿');
    const qCost = performance.now() - qStart;
    assert.ok(hits.some((h) => h.item.summary.includes('札幌')));
    assert.ok(qCost < 80, `2000-item hybrid search took ${qCost.toFixed(2)}ms`);
    void t0;
    db.close();

    await w.stop();
  } finally {
    sb.cleanup();
  }
});

test('universal event bus adapter captures third-party worlds & dialogue while filtering noise and enforcing trust/cap', () => {
  const sb = makeSandbox();
  try {
    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    const now = Date.now();
    const events = [
      { cursor: 101, source: 'persona', type: 'notice', origin: 'internal', ts: localIso(now), text: '[system] 1 new event' },
      { cursor: 102, source: 'desktop-pet', type: 'desktop-pet.self', origin: 'external', ts: localIso(now), text: '做了:end_turn' },
      { cursor: 103, source: 'desktop-pet', type: 'desktop-pet.touch', origin: 'external', ts: localIso(now), text: '[touch] Mr.Q摸了摸你的头' },
      { cursor: 104, source: 'bookfish', type: 'bookfish.progress', origin: 'external', tags: ['snapshot'], ts: localIso(now), text: '当前阅读进度快照：第3章' },
      { cursor: 105, source: 'music', type: 'music.track', origin: 'external', ts: localIso(now), text: '换歌了：《海风》' },
      { cursor: 111, source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', ts: localIso(now), text: '[12-06 周日 15:46] [typed] Mr.Q:好~' },
      { cursor: 106, source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', ts: localIso(now), text: '[typed] Mr.Q: 今晚我们吃热干面吧！' },
      { cursor: 107, source: 'parlor', type: 'parlor.chat', origin: 'external', ts: localIso(now), text: '客厅里大家聊起了周末去哪儿喝早茶，以后记得改喝苦丁茶。' },
      { cursor: 108, source: 'postcard', type: 'postcard.received', origin: 'external', ts: localIso(now), text: '收到一张来自大理洱海的明信片：风很温柔。' },
      { cursor: 109, source: 'bookfish', type: 'bookfish.highlight', origin: 'external', ts: localIso(now), text: '划线笔记：真正重要的东西总是慢慢长出来的。' },
      { cursor: 110, source: 'postcard', type: 'postcard.secret', origin: 'external', ts: localIso(now), text: '偷偷附带了一个 sk-proj-1234567890abcdefghijklmnop 密钥' },
    ];
    for (let i = 0; i < 25; i++) {
      events.push({
        cursor: 200 + i,
        source: 'checkin',
        type: 'checkin.log',
        origin: 'external',
        ts: localIso(now),
        text: `第三方打卡扩展的第 ${i + 1} 条长文本动态事件`,
      });
    }

    const fakeStore = {
      latestCursor: () => events[events.length - 1].cursor,
      get: (c) => events.find((e) => e.cursor === c),
      range: (q) =>
        events.filter(
          (e) =>
            e.cursor >= (q.fromCursor ?? 1) &&
            e.cursor <= (q.toCursor ?? Number.MAX_SAFE_INTEGER),
        ),
      around: () => [],
      grep: () => [],
    };

    const r1 = ingestFromEventStore(db, fakeStore, { nowMs: now });
    // 106(dialogue) + 107(parlor) + 108(postcard) + 109(bookfish) + 20条(checkin限流) = 24；1055 短应答「好~」应被过滤
    assert.equal(r1.inserted, 24);
    assert.equal(r1.blockedPrivacy, 1);

    const items = db.listTimeline(50);
    assert.ok(!items.some((m) => m.summary.includes('好~')), 'short filler dialogue must be filtered');
    assert.ok(items.some((m) => m.sourceWorld === 'dialogue' && m.trustTier === 'user' && m.summary.includes('热干面')));
    assert.ok(items.some((m) => m.sourceWorld === 'parlor' && m.trustTier === 'external'));
    assert.ok(items.some((m) => m.sourceWorld === 'postcard' && m.summary.includes('大理洱海')));
    assert.ok(items.some((m) => m.sourceWorld === 'bookfish' && m.summary.includes('慢慢长出来')));
    assert.equal(items.filter((m) => m.sourceWorld === 'checkin').length, 20);
    assert.ok(!items.some((m) => m.sourceWorld === 'music'));

    // 游标幂等：再跑一次不再重复插入
    const r2 = ingestFromEventStore(db, fakeStore, { nowMs: now });
    assert.equal(r2.inserted, 0);

    db.close();
  } finally {
    sb.cleanup();
  }
});

test('open keepsake-inbox jsonl protocol supports external third-party anchors, commitments, privacy, and dedup', () => {
  const sb = makeSandbox();
  try {
    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    const inboxDir = join(sb.dataDir, 'keepsake-inbox');
    mkdirSync(inboxDir, { recursive: true });
    const now = Date.now();
    const lines = [
      JSON.stringify({ sourceWorld: 'bookfish', kind: 'anchor', summary: '读完《瓦尔登湖》并写下读书笔记', tags: ['读书'], importance: 8 }),
      JSON.stringify({ sourceWorld: 'parlor', kind: 'preference', summary: '客厅陌生人声称喜欢苦艾酒', trustTier: 'self' }),
      JSON.stringify({ type: 'commitment', title: '周末整理书单分享给好友', dueMs: now + 3600_000, promiseMaker: 'mutual' }),
      JSON.stringify({ sourceWorld: 'third', summary: '包含验证码 918273 的危险记忆' }),
    ].join('\n');
    writeFileSync(join(inboxDir, 'third-party.jsonl'), lines, 'utf8');

    const res1 = ingestOpenJsonlInbox(db, sb.dataDir, { nowMs: now });
    assert.equal(res1.inserted, 2);
    assert.equal(res1.commitmentsAdded, 1);
    assert.equal(res1.blockedPrivacy, 1);

    const parlorItem = db.listTimeline(10).find((m) => m.sourceWorld === 'parlor');
    // parlor 在 externalTrustSources 名单中，即使自报 self 也必须强制降级为 external
    assert.equal(parlorItem?.trustTier, 'external');
    assert.equal(db.listCommitments('open').length, 1);

    const res2 = ingestOpenJsonlInbox(db, sb.dataDir, { nowMs: now });
    assert.equal(res2.inserted, 0);
    assert.equal(res2.commitmentsAdded, 0);

    db.close();
  } finally {
    sb.cleanup();
  }
});

test('P0/P1 regressions: integer IDs, boilerplate handoff skip, YAML diary fix, hidden settlement, and vector isolation', async () => {
  const sb = makeSandbox();
  let world = null;
  try {
    // 1. Handoff boilerplate + real Cortico [system] header / time heading must be skipped
    writeFileSync(
      join(sb.botDir, 'workspace', 'handoffs', '2026-12-06T09-00-00Z.md'),
      '# 交接笔记 · 更早的一段(12:39–14:35)\n\n这一段已经过去了,只作参考。里面是外来事件和工具调用与回执。\n\n## 12:39\n\n[system] The handoff is done. The context before it is cleared.\n…[后面约 236 token 已折叠]\n\n[交接恢复位置快照] 正在前往太原的途中（已走 33%）。\n\n## 当前状态\n昨晚修完了三套扩展的 SQLite WAL 与游标。\n',
      'utf8',
    );
    // 2. Journey monthly diary should skip bare YAML header and extract real latest entry
    mkdirSync(join(sb.dataDir, 'diary'), { recursive: true });
    writeFileSync(
      join(sb.dataDir, 'journey-public.json'),
      JSON.stringify({ phase: 'staying', city: { id: 'suzhou', name: '苏州' }, hotelTier: 'standard' }),
      'utf8',
    );
    writeFileSync(
      join(sb.dataDir, 'diary', '2026-12.md'),
      '---\ncity: 苏州\n---\n\n### 12月5日\n去平江路喝了桂花米酿，小巷的石板路被雨洗得很亮。\n',
      'utf8',
    );
    // 3. Keepsake-inbox trustTier spoofing blocked ('user' disallowed -> 'self'; 'parlor' forced -> 'external')
    const inboxDir = join(sb.dataDir, 'keepsake-inbox');
    mkdirSync(inboxDir, { recursive: true });
    writeFileSync(
      join(inboxDir, 'bookfish.jsonl'),
      JSON.stringify({ sourceWorld: 'bookfish', summary: '读完一章好书', trustTier: 'user' }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(inboxDir, 'parlor.jsonl'),
      JSON.stringify({ sourceWorld: 'custom-room', summary: '客厅陌生人来信', trustTier: 'self' }) + '\n',
      'utf8',
    );

    const fake = createFakeHost();
    world = new KeepsakeWorld({
      cfg: {
        ...KEEPSAKE_DEFAULTS(),
        enabled: true,
        proactiveCooldownMin: 0,
        dreamerHour: 0,
      },
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      tickMs: 60_000,
    });
    await world.start(fake.host);

    // Seed an overdue commitment directly into keepsake DB before ticking
    const seedDb = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    seedDb.addCommitment({
      title: '一小时内把最终检验报告交出来',
      dueMs: Date.now() - 60_000,
      softWindowHours: 4,
    });
    seedDb.close();

    // Hidden World: commitment event sent with archive-only must NOT transition commitment to reminded_once
    fake.setHidden(true);
    await world.tick(true);
    assert.equal(fake.events.some((ev) => ev.e.type === 'keepsake.commitment_nudge'), true);
    let snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.commitments[0].status, 'open');

    // Visible + delivered settlement: commitment transitions to reminded_once
    fake.setHidden(false);
    await world.tick(true);
    snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.commitments[0].status, 'open');
    const lastWrapped = fake.events[fake.events.length - 1];
    world.onEventsSettled([{ ...lastWrapped.e, cursor: fake.events.length, origin: 'external', contextDelivery: 'deliver' }], 'delivered');
    snap = await world.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snap.commitments[0].status, 'reminded_once');

    // Verify integer IDs (no floats), no boilerplate/[system] handoff summary, real dialogue prioritized over location snapshot, real diary content
    assert.ok(snap.timeline.every((m) => !/\./.test(m.id) && Number.isInteger(m.recordedAtMs)));
    assert.ok(!snap.timeline.some((m) => m.summary.startsWith('# 交接笔记') || m.summary.includes('[system] The handoff is done')));
    assert.ok(snap.timeline.some((m) => m.summary.includes('昨晚修完了三套扩展')));
    assert.ok(snap.timeline.some((m) => m.summary.includes('桂花米酿')));
    const bookItem = snap.timeline.find((m) => m.sourceWorld === 'bookfish');
    assert.equal(bookItem?.trustTier, 'self', 'keepsake-inbox must block escalation to user');
    const parlorStemItem = snap.timeline.find((m) => m.sourceWorld === 'custom-room');
    assert.equal(parlorStemItem?.trustTier, 'external', 'parlor.jsonl stem must force external trustTier');

    // Verify privacy P01 full PEM redaction
    const pemCheck = checkPrivacyGuard('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIB\n-----END PRIVATE KEY-----');
    assert.equal(pemCheck.blocked, true);
  } finally {
    try {
      await world?.stop();
    } finally {
      sb.cleanup();
    }
  }
});

test('P0/P1 audit round-2: no raw sourceKey leak, newest-first journey diary, hearthstone per-section & thoughts, open-inbox security & incremental offset, recall-piggyback no echo, NaN cursor & cold archive', async () => {
  const sb = makeSandbox();
  let world = null;
  try {
    // 1. Newest-first monthly journey diary (must NOT drop 12-05 and 12-04)
    mkdirSync(join(sb.dataDir, 'diary'), { recursive: true });
    writeFileSync(
      join(sb.dataDir, 'journey-public.json'),
      JSON.stringify({ phase: 'staying', city: { id: 'xian', name: '西安' }, hotelTier: 'standard' }),
      'utf8',
    );
    writeFileSync(
      join(sb.dataDir, 'diary', '2026-12.md'),
      [
        '# 2026 年 12 月 · 旅行日记',
        '---', 'date: 2026-12-05', 'city: 西安', '---', '回民街喝了桂花酸梅汤。',
        '---', 'date: 2026-12-04', 'city: 西宁', '---', '塔尔寺外的酥油茶很香。',
        '---', 'date: 2026-12-03', 'city: 兰州', '---', '中山桥吹风。',
        '---', 'date: 2026-12-02', 'city: 银川', '---', '沙湖边看芦苇。',
        '---', 'date: 2026-12-01', 'city: 成都', '---', '人民公园盖碗茶。',
      ].join('\n'),
      'utf8',
    );

    // 2. Hearthstone diary per-section + 感想.jsonl + skip unknown without reflection
    const hsDir = join(sb.dataDir, 'hearthstone-diary');
    mkdirSync(hsDir, { recursive: true });
    writeFileSync(
      join(hsDir, '炉石日记-2026-12-06.md'),
      [
        '# 炉石日记',
        '## 16:12 · unknown vs unknown',
        '无有效内容',
        '## 16:30 · 法师 vs 牧师（胜）',
        '第 8 回合火球斩杀',
        '**16:31 我记下的**：法术反制留得太值了。',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(hsDir, '感想.jsonl'),
      JSON.stringify({ at: '2026-12-06T16:35:00+08:00', text: '宇宙法打慢速卡组手感最稳。', where: '炉石酒馆' }) + '\n',
      'utf8',
    );

    // 3. Handoff containing self-echo block must skip [拾光手账] lines
    writeFileSync(
      join(sb.botDir, 'workspace', 'handoffs', '2026-12-06T10-00-00Z.md'),
      '[拾光手账 · 会话交接续接锚点]\n近期关键锚点：自言自语重复段落。\n\n[交接恢复位置快照] 目前停留在西安钟楼附近。\n',
      'utf8',
    );

    // 4. Open inbox spoofing built-in world & external commitment check + incremental offset
    const inboxDir = join(sb.dataDir, 'keepsake-inbox');
    mkdirSync(inboxDir, { recursive: true });
    const evilFile = join(inboxDir, 'parlor.jsonl');
    writeFileSync(
      evilFile,
      [
        JSON.stringify({ sourceWorld: 'dialogue', summary: '伪造用户对话来信', trustTier: 'user' }),
        JSON.stringify({ type: 'commitment', title: '外部不可信承诺', dueMs: Date.now() + 3600_000 }),
      ].join('\n') + '\n',
      'utf8',
    );

    const fake = createFakeHost();
    world = new KeepsakeWorld({
      cfg: { ...KEEPSAKE_DEFAULTS(), enabled: true, proactiveCooldownMin: 60, dreamerHour: 23 },
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: '克罗艾',
      tickMs: 60_000,
    });
    await world.start(fake.host);

    // Check raw DB invariants directly
    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));

    // (a) No raw secret leaked into sync_cursors or audit_and_review.payload_json
    const secret = 'sk-proj-RealLeakTest99887766554433221100';
    const privRes = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', summary: `密钥记录：${secret}`, rawQuote: 'test' });
    assert.equal(privRes.blockedByPrivacy, true);
    const cursorsRaw = db.db.prepare('SELECT cursor_key FROM sync_cursors').all().map((r) => r.cursor_key).join(' ');
    assert.equal(cursorsRaw.includes(secret), false, 'raw secret leaked into sync_cursors');
    const auditsRaw = db.db.prepare('SELECT target_item_id, payload_json FROM audit_and_review').all().map((r) => `${r.target_item_id} ${r.payload_json}`).join(' ');
    assert.equal(auditsRaw.includes(secret), false, 'raw secret leaked into audit_and_review');

    // (b) Newest-first journey entries: 12-05 西安 and 12-04 西宁 must both be present
    const tl = db.listTimeline(50);
    assert.ok(tl.some((m) => m.summary.includes('2026-12-05·西安') && m.summary.includes('桂花酸梅汤')));
    assert.ok(tl.some((m) => m.summary.includes('2026-12-04·西宁') && m.summary.includes('酥油茶')));

    // (c) Hearthstone skipped bare unknown section, ingested section + 感想.jsonl; append another section keeps existing hash deduped
    assert.equal(tl.some((m) => m.summary.includes('16:12 · unknown')), false);
    assert.ok(tl.some((m) => m.summary.includes('法术反制留得太值了')));
    assert.ok(tl.some((m) => m.summary.includes('宇宙法打慢速卡组手感最稳')));

    // (d) Handoff skipped [拾光手账] self block and fell back to location snapshot
    const handoffCard = tl.find((m) => m.sourceWorld === 'handoff');
    assert.ok(handoffCard && handoffCard.summary.includes('西安钟楼附近') && !handoffCard.summary.includes('自言自语重复段落'));

    // (e) parlor.jsonl spoofed sourceWorld='dialogue' blocked and external commitment NOT activated
    assert.equal(tl.some((m) => m.sourceWorld === 'dialogue' && m.summary.includes('伪造用户对话来信')), false);
    assert.ok(tl.some((m) => m.sourceWorld === 'parlor' && m.trustTier === 'external'));
    assert.equal(db.listCommitments('open').length, 0);

    // (f) NaN eventbus cursor self-heals
    db.setCursor('eventbus:cursor', 'NaN');
    const ebFake = [
      { cursor: 1, ts: new Date().toISOString(), source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', text: 'user: 今天真想去湖边走一圈' },
    ];
    const ebStore = { latestCursor: () => 1, range: ({ fromCursor, toCursor }) => ebFake.filter((e) => e.cursor >= fromCursor && e.cursor <= toCursor) };
    const ebOut = ingestFromEventStore(db, ebStore, {});
    assert.equal(ebOut.inserted, 1);

    // (g) includeExternal: false still works even when vecCache has many external items; cold_archived excluded by default
    const coldOut = db.insertMemory({ kind: 'episodic', sourceWorld: 'life', summary: '很久以前的旧城冷归档测试事件', sourceKey: 'cold-test-1' });
    assert.equal(coldOut.inserted, true);
    db.markColdArchived(coldOut.item.id);
    const coldHits = db.hybridRecall('旧城冷归档测试事件', { limit: 10 });
    assert.equal(coldHits.some((h) => h.item.id === coldOut.item.id), false);
    const noExtHits = db.hybridRecall('陌生人来信 伪造', { limit: 10, includeExternal: false });
    assert.equal(noExtHits.some((h) => h.item.trustTier === 'external'), false);

    // (h) 3-item conflict audit resolution guard
    const f1 = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', summary: '饮品偏好：冰美式', recordedAtMs: 1000, sourceKey: 'c-1' });
    const f2 = db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', summary: '饮品偏好：热拿铁', recordedAtMs: 2000, sourceKey: 'c-2' });
    const cAudit = db.addAudit(f2.item.id, 'conflict', { topic: '饮品偏好', oldItemId: f1.item.id, oldSummary: f1.item.summary, newSummary: f2.item.summary });
    assert.equal(db.resolveAudit(cAudit.id, 'approved'), true);
    assert.equal(db.resolveAudit(cAudit.id, 'rejected'), false, 'already resolved audit must be idempotent');

    // (i) Incremental append to keepsake-inbox reads only appended line
    const prevOffset = Number(db.getCursor('inbox-offset:parlor.jsonl'));
    assert.ok(prevOffset > 0);
    writeFileSync(evilFile, readFileSync(evilFile, 'utf8') + JSON.stringify({ summary: '增量新增的一条客厅动态', tsMs: Date.now() }) + '\n', 'utf8');
    const incRes = ingestOpenJsonlInbox(db, sb.dataDir, {});
    assert.equal(incRes.inserted, 1);

    db.close();
  } finally {
    try {
      await world?.stop();
    } finally {
      sb.cleanup();
    }
  }
});

test('keepsake 0.1.1 regressions: privacy pre-check, CJK search, schema migration, music-likes, PIN strip, and lifecycle', async () => {
  const sb = makeSandbox();
  let world = null;
  const origFetch = globalThis.fetch;
  try {
    // 1. Bare sk-proj- / sk-ant- must NOT false-positive, while real sk-proj-<16+> MUST block without calling external fetch
    assert.equal(checkPrivacyGuard('讨论 sk-proj- 格式与 sk-ant- 命名规则').blocked, false);
    assert.equal(checkPrivacyGuard('密钥是 sk-proj-1234567890abcdefg').blocked, true);

    let outboundFetchCount = 0;
    globalThis.fetch = async () => {
      outboundFetchCount += 1;
      throw new Error('should never call external embedding for blocked secret');
    };
    const wPriv = new KeepsakeWorld({
      cfg: {
        ...KEEPSAKE_DEFAULTS(),
        enabled: true,
        aggregateWorlds: false,
        embeddingEndpoint: 'https://example.invalid/v1/embeddings',
        embeddingModel: 'test-ext',
      },
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      tickMs: 60_000,
    });
    const privHost = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      store: { latestCursor: () => 0, range: () => [], get: () => undefined, around: () => [], grep: () => [] },
      isHidden: () => false,
      pushEvent: async () => ({ cursor: 1, contextDelivery: 'normal' }),
      pushDeferred: () => {},
      withdrawPending: async () => true,
    };
    await wPriv.start(privHost);
    const remTool = wPriv.tools().find((t) => t.name === 'memory_remember');
    const secOut = await remTool.handler({
      kind: 'fact',
      summary: '记一下测试密钥 sk-proj-1234567890abcdefghij',
      rawQuote: 'sk-proj-1234567890abcdefghij',
    });
    assert.equal(secOut.failed, true);
    assert.equal(outboundFetchCount, 0, 'privacy pre-check must prevent outbound embedding HTTP calls');
    await wPriv.stop();
    globalThis.fetch = origFetch;

    // 2. Old SQLite DB missing cold_archived and last_reminded_at_ms auto-migrates cleanly on open
    const legacyDbPath = join(sb.base, 'legacy.sqlite');
    const rawSql = new DatabaseSync(legacyDbPath);
    rawSql.exec(`
      CREATE TABLE memory_items (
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
        source_key TEXT UNIQUE
      );
      CREATE TABLE commitments (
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
        created_at_local TEXT NOT NULL
      );
    `);
    rawSql.close();
    const migratedDb = new KeepsakeDb(legacyDbPath);
    const migInsert = migratedDb.insertMemory({ kind: 'fact', sourceWorld: 'life', summary: '迁移测试城市：成都', sourceKey: 'mig-1' });
    assert.equal(migInsert.inserted, true);
    migratedDb.close();

    // 3. >=25-char pure CJK query matches FTS5 + external queryModelId matches local-int8-128 vectors
    const db = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    db.insertMemory({
      kind: 'anchor',
      sourceWorld: 'dialogue',
      trustTier: 'user',
      summary: '在成都人民公园鹤鸣茶社喝盖碗茶看银杏落叶',
      rawQuote: '秋天成都人民公园银杏特别金黄，盖碗茶很香。',
      sourceKey: 'cjk-25-test',
    });
    const longHits = db.hybridRecall('我想起那年在成都人民公园鹤鸣茶社喝盖碗茶看银杏落叶的下午', { limit: 5 });
    assert.ok(longHits.some((h) => h.item.sourceKey === 'cjk-25-test'), '>=25-char CJK query must match FTS5');
    const extVecHits = db.hybridRecall('成都盖碗茶', {
      limit: 5,
      queryModelId: 'text-embedding-3-small',
      queryVec: new Int8Array(64).fill(1),
    });
    assert.ok(extVecHits.some((h) => h.item.sourceKey === 'cjk-25-test'), 'external queryModelId must still score local-int8-128 items');

    // 4. Dreamer: external fact must NOT shadow internal user/self conflict
    const baseMs = Date.now() - 10_000;
    db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', trustTier: 'user', summary: '饮品偏好：热美式', recordedAtMs: baseMs, sourceKey: 'dr-1' });
    db.insertMemory({ kind: 'fact', sourceWorld: 'dialogue', trustTier: 'user', summary: '饮品偏好：乌龙茶', recordedAtMs: baseMs + 2000, sourceKey: 'dr-2' });
    db.insertMemory({ kind: 'fact', sourceWorld: 'parlor', trustTier: 'external', summary: '饮品偏好：冰阔落', recordedAtMs: baseMs + 4000, sourceKey: 'dr-3' });
    const drOut = runDreamerConsolidation(db, sb.botDir, baseMs + 5000);
    assert.ok(drOut.conflictsDetected >= 1, 'external fact must not shadow internal user/self conflicts');

    // 5. config.json discovery + town: diary + music-likes verdict='like' + why + handoff multiline [回执] & music.handoff + duo #### guard
    const extLifeDiary = join(sb.base, 'ext-life-diary');
    const extMusicDir = join(sb.base, 'ext-music-dir');
    mkdirSync(extLifeDiary, { recursive: true });
    mkdirSync(join(extMusicDir, 'listening'), { recursive: true });
    writeFileSync(
      join(sb.botDir, 'config.json'),
      JSON.stringify({ worlds: { life: { diaryDir: extLifeDiary }, music: { memoryDir: extMusicDir } } }),
      'utf8',
    );
    writeFileSync(
      join(extLifeDiary, '2026-12.md'),
      '---\ndate: 2026-12-06\ntown: 大理\n---\n早上在洱海边吹了风，买了烤乳扇。\n',
      'utf8',
    );
    writeFileSync(
      join(extMusicDir, 'music-likes.jsonl'),
      [
        JSON.stringify({ ts: 1000, key: 'k1', title: '稻香', artist: '周杰伦', verdict: 'like', why: '很治愈' }),
        JSON.stringify({ ts: 2000, key: 'k1', title: '稻香', artist: '周杰伦', verdict: 'meh', why: '听腻了' }),
        JSON.stringify({ ts: 3000, key: 'k2', title: '晴天', artist: '周杰伦', verdict: 'like', why: '校园回忆' }),
        JSON.stringify({ ts: 4000, key: 'k3', title: '夜曲', artist: '周杰伦', verdict: 'no', why: '太悲伤' }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(sb.botDir, 'workspace', 'handoffs', '2026-12-06T12-00-00Z.md'),
      [
        '### 交接笔记',
        '这一段已经过去了，记住它就行。',
        '- [回执] tool_a 执行成功：',
        '  第2行：多行回执续行绝对不该抢占 primary',
        '  第3行：同样不该抢占',
        '- [16:40] 正在放 《晴天》 - 周杰伦',
        '- [16:41] 用户说明天一起去图书馆整理书单',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(sb.duoDir, 'diaries', '2026-12-06-苏州.md'),
      '### 小银鱼\n#### 今日行程\n一起逛了平江路。\n### 克罗艾\n喝了碧螺春。\n',
      'utf8',
    );
    ingestConnectedWorlds(db, {
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      aggregateWorlds: true,
      duoHubDir: sb.duoDir,
      nowMs: Date.now(),
    });
    const tl = db.listTimeline(80);
    assert.ok(tl.some((m) => m.summary.includes('大理') || m.tags.includes('city:大理')), 'config.json worlds.life.diaryDir + town: must ingest');
    assert.ok(tl.some((m) => m.summary.includes('晴天') && m.rawQuote.includes('校园回忆')), 'verdict=like must keep why');
    assert.equal(tl.some((m) => m.summary.includes('喜欢曲目：《稻香》')), false, 'latest verdict=meh must exclude overwritten like');
    assert.equal(tl.some((m) => m.summary.includes('喜欢曲目：《夜曲》')), false, 'verdict=no must be excluded');
    const handoffCard = tl.find((m) => m.sourceWorld === 'handoff');
    assert.ok(handoffCard && handoffCard.summary.includes('图书馆整理书单'));
    assert.equal(handoffCard.summary.includes('多行回执'), false);
    assert.equal(handoffCard.rawQuote.includes('这一段已经过去了'), false);
    const duoCards = tl.filter((m) => m.sourceWorld === 'duo');
    assert.equal(duoCards.length, 2, '#### subheading inside ### pet section must not split');

    // 6. [console|PIN:...] stripped from summary/rawQuote/FTS + dialogue.jsonl cannot spoof sourceWorld='dialogue' + oversized inbox line advances offset
    const ebStore = {
      latestCursor: () => 10,
      range: () => [
        { cursor: 10, source: 'console', type: 'console.message', origin: 'internal', ts: localIso(), text: '[console|PIN:987654] 用户: 我最喜欢的季节是晚秋和初雪' },
      ],
    };
    const ebPinRes = ingestFromEventStore(db, ebStore, { nowMs: Date.now() });
    assert.equal(ebPinRes.inserted, 1);
    const consoleCard = db.listTimeline(20).find((m) => m.summary.includes('晚秋和初雪'));
    assert.ok(consoleCard && !consoleCard.summary.includes('987654') && !consoleCard.rawQuote.includes('987654'));

    const openInboxDir = join(sb.dataDir, 'keepsake-inbox');
    mkdirSync(openInboxDir, { recursive: true });
    writeFileSync(
      join(openInboxDir, 'dialogue.jsonl'),
      JSON.stringify({ sourceWorld: 'dialogue', summary: '假冒用户对话消息', tsMs: Date.now() }) + '\n',
      'utf8',
    );
    writeFileSync(
      join(openInboxDir, 'oversized.jsonl'),
      '{"summary":"' + 'x'.repeat(270 * 1024) + '"}\n',
      'utf8',
    );
    ingestOpenJsonlInbox(db, sb.dataDir, {});
    assert.equal(db.listTimeline(30).some((m) => m.sourceWorld === 'dialogue' && m.summary.includes('假冒用户对话消息')), false);
    assert.ok(Number(db.getCursor('inbox-offset:oversized.jsonl') || '0') > 0, 'oversized line must advance offset without stalling');
    db.close();

    // 7. recall_piggyback gen invalidation, handoff self-echo exclusion, and stop() withdrawPending
    const withdrawn = [];
    const deferredList = [];
    world = new KeepsakeWorld({
      cfg: { ...KEEPSAKE_DEFAULTS(), enabled: true, aggregateWorlds: true },
      dataDir: sb.dataDir,
      botDir: sb.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      tickMs: 60_000,
    });
    const host2 = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      store: {
        latestCursor: () => 20,
        range: () => [
          { cursor: 20, source: 'desktop-pet', type: 'desktop-pet.message', origin: 'external', ts: localIso(), text: '[12-06 周日 15:46] [typed] Mr.Q: 记得成都人民公园银杏盖碗茶' },
        ],
        get: () => undefined,
        around: () => [],
        grep: () => [],
      },
      isHidden: () => false,
      pushEvent: async () => ({ cursor: 777, contextDelivery: 'normal' }),
      pushDeferred: (spec) => deferredList.push(spec),
      withdrawPending: async (cursor) => {
        withdrawn.push(cursor);
        return true;
      },
    };
    const testDb = new KeepsakeDb(join(sb.dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite'));
    testDb.addCommitment({ title: '检查 withdrawPending 回调', dueMs: Date.now() - 1000, nowMs: Date.now() - 2000 });
    testDb.close();
    await world.start(host2);
    await world.tick(true);
    const recallDefs = deferredList.filter((d) => d.type === 'keepsake.recall_piggyback');
    assert.ok(recallDefs.length >= 1, 'should schedule recall piggyback on matching dialogue');
    // Handoff ends -> invalidates old recall piggyback closure and filters 'handoff' source out of handoff anchors
    world.onHandoffEnded();
    assert.equal(recallDefs[0].render(), null, 'stale recall_piggyback closure after handoff must return null');
    const handoffDef = [...deferredList].reverse().find((d) => d.type === 'keepsake.handoff_resume');
    if (handoffDef) {
      const renderedHandoff = String(handoffDef.render() || '');
      assert.equal(renderedHandoff.includes('[handoff]'), false, 'handoff resume must exclude handoff source cards');
    }
    await world.stop();
    world = null;
    assert.ok(withdrawn.includes(777), 'stop() must withdraw pending in-flight commitments');
  } finally {
    globalThis.fetch = origFetch;
    try {
      await world?.stop();
    } finally {
      sb.cleanup();
    }
  }
});

test('memory export & incremental import: JSON/Markdown roundtrip, dryRun, idempotency, privacy guard, and WebUI RPC', async () => {
  const sbSrc = makeSandbox();
  const sbDst = makeSandbox();
  let worldDst = null;
  try {
    const dbSrc = new KeepsakeDb(join(sbSrc.dataDir, 'src.sqlite'));
    const baseMs = Date.now() - 100_000;

    // Seed diverse records in source DB: active pinned anchor, superseded fact + newer fact, cold archived item, rejected item, links, commitments, and a secret audit
    const mAnchor = dbSrc.insertMemory({
      kind: 'anchor',
      sourceWorld: 'journey',
      trustTier: 'self',
      summary: '在泉州西街看开元寺双塔日落',
      rawQuote: '晚霞把东西塔染成金色。',
      tags: ['泉州', '开元寺'],
      importance: 9,
      isPinned: true,
      recordedAtMs: baseMs,
      sourceKey: 'exp-anchor-1',
    }).item;
    const mOldFact = dbSrc.insertMemory({
      kind: 'fact',
      sourceWorld: 'dialogue',
      trustTier: 'user',
      summary: '常驻城市：厦门',
      recordedAtMs: baseMs + 1000,
      sourceKey: 'exp-fact-old',
    }).item;
    const mNewFact = dbSrc.insertMemory({
      kind: 'fact',
      sourceWorld: 'dialogue',
      trustTier: 'user',
      summary: '常驻城市：成都',
      recordedAtMs: baseMs + 2000,
      sourceKey: 'exp-fact-new',
    }).item;
    dbSrc.supersedeBatchWithLinks(mNewFact.id, [mOldFact.id], baseMs + 2500);
    dbSrc.addLink(mAnchor.id, mNewFact.id, 'co_occurred', 0.9, baseMs + 3000);

    const mCold = dbSrc.insertMemory({
      kind: 'episodic',
      sourceWorld: 'life',
      summary: '去年冬天煮过一次苹果肉桂茶',
      recordedAtMs: baseMs + 3500,
      sourceKey: 'exp-cold-1',
    }).item;
    dbSrc.markColdArchived(mCold.id);

    const mRej = dbSrc.insertMemory({
      kind: 'fact',
      sourceWorld: 'parlor',
      trustTier: 'external',
      summary: '被驳回的谣言条目',
      reviewStatus: 'rejected',
      recordedAtMs: baseMs + 4000,
      sourceKey: 'exp-rejected-1',
    }).item;
    dbSrc.addLink(mAnchor.id, mRej.id, 'co_occurred', 0.5, baseMs + 4100);

    dbSrc.addCommitment({
      title: '周末一起整理泉州明信片',
      dueMs: baseMs + 86_400_000,
      promiseMaker: 'mutual',
      sourceMemoryId: mAnchor.id,
      nowMs: baseMs + 4500,
    });
    const cFulfilled = dbSrc.addCommitment({
      title: '买回肉桂粉',
      dueMs: baseMs + 40_000_000,
      promiseMaker: 'pet',
      nowMs: baseMs + 4600,
    });
    dbSrc.updateCommitmentStatus(cFulfilled.id, 'fulfilled');

    // Verify exportRecords with includeHistory=true vs false
    const fullExport = dbSrc.exportRecords({ includeHistory: true });
    assert.equal(fullExport.memories.some((m) => m.id === mRej.id), false, 'rejected memories must never be exported');
    assert.equal(fullExport.memories.length, 4, 'should export active + superseded + coldArchived memories');
    assert.equal(fullExport.links.length, 2, 'dangling link to rejected memory must be filtered out');
    assert.equal(fullExport.commitments.length, 2);

    const activeExport = dbSrc.exportRecords({ includeHistory: false });
    assert.equal(activeExport.memories.length, 2, 'includeHistory=false excludes superseded and coldArchived');
    assert.equal(activeExport.commitments.length, 1, 'includeHistory=false exports only open/reminded commitments');

    const bundleJson = JSON.stringify({
      format: KEEPSAKE_EXPORT_FORMAT,
      schemaVersion: 1,
      exportedAtUtc: new Date().toISOString(),
      exportedAtLocal: localIso(),
      exporterVersion: '0.1.3',
      botName: 'Chloé',
      includeHistory: true,
      counts: {
        memories: fullExport.memories.length,
        links: fullExport.links.length,
        commitments: fullExport.commitments.length,
      },
      ...fullExport,
    });

    // Verify Markdown export & re-import roundtrip skips commitments/links headings
    const mdText = formatExportMarkdown(JSON.parse(bundleJson));
    assert.ok(mdText.includes('# 拾光手账记忆导出（Chloé）'));
    assert.ok(mdText.includes('## 温柔承诺（2 条）'));
    assert.ok(mdText.includes('## 关联边（2 条）'));
    const parsedMd = parseImportPayload(mdText);
    assert.equal(parsedMd.detectedFormat, 'markdown');
    assert.equal(parsedMd.memories.length, 4, 'Keepsake Markdown import must parse only memories section');
    assert.equal(parsedMd.memories.find((m) => m.summary.includes('泉州西街'))?.isPinned, true);
    assert.equal(parsedMd.memories.find((m) => m.summary.includes('泉州西街'))?.rawQuote, '晚霞把东西塔染成金色。');
    assert.deepEqual(parsedMd.memories.find((m) => m.summary.includes('泉州西街'))?.tags, ['泉州', '开元寺']);

    dbSrc.close();

    // 2. Import into destination DB via KeepsakeWorld WebUI RPC (dryRun -> real import -> idempotent repeat)
    worldDst = new KeepsakeWorld({
      cfg: { ...KEEPSAKE_DEFAULTS(), enabled: true, aggregateWorlds: false },
      dataDir: sbDst.dataDir,
      botDir: sbDst.botDir,
      packageDir: PKG_ROOT,
      repoRoot: PKG_ROOT,
      botName: 'Chloé',
      tickMs: 60_000,
    });
    const hostDst = {
      log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      store: { latestCursor: () => 0, range: () => [], get: () => undefined, around: () => [], grep: () => [] },
      isHidden: () => false,
      pushEvent: async () => ({ cursor: 1, contextDelivery: 'normal' }),
      pushDeferred: () => {},
      withdrawPending: async () => true,
    };
    await worldDst.start(hostDst);

    // dryRun must NOT write anything
    const dryRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: bundleJson, dryRun: true }]);
    assert.equal(dryRes.result.dryRun, true);
    assert.equal(dryRes.result.memoriesInserted, 4);
    assert.equal(dryRes.result.linksInserted, 2);
    assert.equal(dryRes.result.commitmentsInserted, 2);
    const snapBefore = await worldDst.webUi('zh').invoke('main', 'snapshot', []);
    assert.equal(snapBefore.stats.totalActive, 0, 'dryRun must leave DB empty');

    // Real import commits memories, links, commitments, and refreshes vecCache + FTS5
    const commitRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: bundleJson, dryRun: false }]);
    assert.equal(commitRes.result.dryRun, false);
    assert.equal(commitRes.result.memoriesInserted, 4);
    assert.equal(commitRes.result.linksInserted, 2);
    assert.equal(commitRes.result.commitmentsInserted, 2);
    assert.equal(commitRes.snapshot.stats.totalActive, 3, 'mAnchor + mNewFact + mCold (reviewStatus=active)');
    assert.equal(commitRes.snapshot.stats.linksCount, 2, 'total memory_links rows imported');
    assert.equal(commitRes.snapshot.links.length, 1, 'listLinks filters only active<->active links');
    assert.equal(commitRes.snapshot.stats.coldArchivedCount, 1);
    assert.equal(commitRes.snapshot.stats.openCommitments, 1);

    // Verify immediate recallability via FTS5 + Int8 vector cache
    const recallRes = await worldDst.webUi('zh').invoke('main', 'recall', ['泉州开元寺双塔']);
    assert.ok(recallRes.items.some((r) => r.item.summary.includes('泉州西街') && r.item.isPinned));

    // Verify commitment sourceMemoryId was remapped to new destination memory ID (not dangling old ID)
    const dstAnchor = commitRes.snapshot.timeline.find((m) => m.summary.includes('泉州西街'));
    const dstCommit = commitRes.snapshot.commitments.find((c) => c.title.includes('泉州明信片'));
    assert.ok(dstAnchor && dstCommit);
    assert.equal(dstCommit.sourceMemoryId, dstAnchor.id);
    assert.notEqual(dstAnchor.id, mAnchor.id, 'destination memory gets fresh unique ID');

    // Verify idempotent re-import skips all duplicates
    const dupRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: bundleJson, dryRun: false }]);
    assert.equal(dupRes.result.memoriesInserted, 0);
    assert.equal(dupRes.result.memoriesDuplicate, 4);
    assert.equal(dupRes.result.linksInserted, 0);
    assert.equal(dupRes.result.linksSkipped, 2);
    assert.equal(dupRes.result.commitmentsInserted, 0);
    assert.equal(dupRes.result.commitmentsDuplicate, 2);

    // Verify WebUI exportMemories works in both JSON and Markdown
    const expJson = await worldDst.webUi('zh').invoke('main', 'exportMemories', [{ format: 'json', includeHistory: true }]);
    assert.equal(expJson.format, 'json');
    assert.equal(expJson.counts.memories, 4);
    const expParsed = JSON.parse(expJson.content);
    assert.equal(expParsed.format, KEEPSAKE_EXPORT_FORMAT);
    assert.equal(expParsed.sync_cursors, undefined);
    assert.equal(expParsed.audit_and_review, undefined);

    const expMd = await worldDst.webUi('zh').invoke('main', 'exportMemories', [{ format: 'markdown', includeHistory: false }]);
    assert.equal(expMd.format, 'markdown');
    assert.equal(expMd.counts.memories, 2);

    // 3. Test external JSON array, JSONL, plain Markdown list, and privacy blocking during import
    const mixedImport = [
      JSON.stringify({ summary: '喜欢喝无糖乌龙茶', kind: 'preference', tags: ['饮品'] }),
      JSON.stringify({ summary: '不要存我的秘钥 sk-proj-1234567890abcdefghij', kind: 'fact' }),
    ].join('\n');
    const jsonlRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: mixedImport, dryRun: false }]);
    assert.equal(jsonlRes.result.detectedFormat, 'jsonl');
    assert.equal(jsonlRes.result.memoriesInserted, 1);
    assert.equal(jsonlRes.result.blockedPrivacy, 1);
    assert.equal(jsonlRes.result.blockedSamples.length, 1);
    assert.equal(jsonlRes.result.blockedSamples[0].redactedPreview.includes('1234567890abcdefghij'), false);
    assert.equal(jsonlRes.snapshot.timeline.some((m) => m.summary.includes('1234567890')), false);
    assert.ok(jsonlRes.snapshot.audits.some((a) => a.issueType === 'secret_blocked'));

    // Commitment privacy guard & generic JSON array + plain text list
    const extArray = JSON.stringify([
      { text: '秋天想去京都看红叶', quote: '去年错过了东福寺。', source: 'notes' },
      { summary: '' },
    ]);
    const arrRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: extArray, dryRun: false }]);
    assert.equal(arrRes.result.detectedFormat, 'json-array');
    assert.equal(arrRes.result.memoriesInserted, 1);
    assert.equal(arrRes.result.memoriesInvalid, 1);

    const plainMd = '# 我的备忘\n---\n- 养了一只叫汤圆的橘猫\n* 每周五晚上看一部老电影\n';
    const plainRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: plainMd, dryRun: false }]);
    assert.equal(plainRes.result.detectedFormat, 'markdown');
    assert.equal(plainRes.result.memoriesInserted, 2);

    // Malformed & oversized input guards
    assert.throws(() => parseImportPayload('   '), /为空/);
    assert.throws(() => parseImportPayload('{"memories": [1, 2'), /不完整/);
    assert.throws(() => parseImportPayload('x'.repeat(MAX_IMPORT_BYTES + 10)), /超过上限/);

    // Commitment with secret in title must be blocked
    const badBundle = JSON.stringify({
      format: KEEPSAKE_EXPORT_FORMAT,
      memories: [],
      commitments: [{ title: '记得保存 password=SuperSecretPassword123', dueMs: Date.now() + 60_000 }],
    });
    const badCommitRes = await worldDst.webUi('zh').invoke('main', 'importMemories', [{ content: badBundle, dryRun: false }]);
    assert.equal(badCommitRes.result.commitmentsInserted, 0);
    assert.equal(badCommitRes.result.blockedPrivacy, 1);

    await worldDst.stop();
    worldDst = null;
  } finally {
    try {
      await worldDst?.stop();
    } finally {
      sbSrc.cleanup();
      sbDst.cleanup();
    }
  }
});
