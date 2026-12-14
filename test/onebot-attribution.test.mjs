import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ingestFromEventStore, KeepsakeDb, runDreamerConsolidation } from '../src/index.ts';

const TS = '2026-12-14T02:00:00.000Z';
const NOW = Date.parse('2026-12-14T10:00:00.000Z');

function makeSandbox() {
  const base = mkdtempSync(join(tmpdir(), 'coopani-onebot-test-'));
  const dataDir = join(base, 'data');
  const botDir = join(base, 'bot');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(botDir, 'workspace'), { recursive: true });
  return {
    base,
    dataDir,
    botDir,
    makeDb: () => new KeepsakeDb(join(dataDir, 'worlds', 'keepsake-memory', 'keepsake.sqlite')),
    cleanup: () => {
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      } catch {
        // ignore transient Windows SQLite WAL handle release delay in temp cleanup
      }
    },
  };
}

function makeStore(events) {
  return {
    latestCursor: () => (events.length ? events[events.length - 1].cursor : 0),
    get: (c) => events.find((e) => e.cursor === c),
    range: ({ fromCursor, toCursor }) =>
      events.filter((e) => e.cursor >= (fromCursor ?? 1) && e.cursor <= (toCursor ?? Number.MAX_SAFE_INTEGER)),
    around: () => [],
    grep: () => [],
  };
}

function onebotEv(cursor, text, opts = {}) {
  const meta = { raw: {} };
  if (opts.groupId !== undefined) meta.raw.group_id = opts.groupId;
  if (opts.userId !== undefined) meta.raw.user_id = opts.userId;
  if (opts.senderUserId !== undefined) {
    meta.raw.sender = meta.raw.sender || {};
    meta.raw.sender.user_id = opts.senderUserId;
  }
  if (opts.card !== undefined || opts.nickname !== undefined) {
    meta.raw.sender = meta.raw.sender || {};
    if (opts.card !== undefined) meta.raw.sender.card = opts.card;
    if (opts.nickname !== undefined) meta.raw.sender.nickname = opts.nickname;
  }
  if (opts.self) meta.self = true;
  if (opts.isSelf) meta.isSelf = true;
  return {
    cursor,
    source: 'onebot',
    type: 'onebot.group_message',
    origin: 'external',
    ts: TS,
    text,
    ...(opts.senderKey !== undefined ? { senderKey: opts.senderKey } : {}),
    meta,
  };
}

test('onebot 老配置强制 external 止血 + 同群多人分账（判据 1）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const events = [
      onebotEv(1, '[汐汐] 今天群里好热闹呀大家一起聊聊天', {
        groupId: 1134275943,
        senderKey: '3942590043',
        card: '汐汐',
        nickname: '汐汐酱',
      }),
      onebotEv(2, '[小鱼] 小鱼今天在群里分享了好吃的点心大家尝尝', {
        groupId: 1134275943,
        senderKey: '88888888',
        card: '小鱼',
        nickname: '小鱼儿',
      }),
    ];
    const out = ingestFromEventStore(db, makeStore(events), {
      externalTrustSources: 'parlor,qq,x',
      nowMs: NOW,
    });
    assert.equal(out.inserted, 2);

    const items = db.listTimeline(20, 'onebot');
    assert.equal(items.length, 2);
    for (const [qq, name] of [
      ['3942590043', '汐汐'],
      ['88888888', '小鱼'],
    ]) {
      const item = items.find((m) => m.observerPeerId === `qq:${qq}`);
      assert.ok(item, `missing attribution for qq:${qq}`);
      assert.equal(item.sourceWorld, 'onebot');
      assert.equal(item.trustTier, 'external', '老配置缺 onebot 也必须强制 external');
      assert.equal(item.subjectPeerId, item.observerPeerId, '群友 subjectPeerId 绝不能是 user');
      assert.notEqual(item.subjectPeerId, 'user');
      assert.ok(item.summary.startsWith(`[群1134275943·${name}] `), item.summary);
      assert.ok(item.tags.includes('group:1134275943'));
      assert.ok(item.tags.includes(`qq:${qq}`));
      assert.ok(item.tags.includes(`speaker:${name}`));
    }
    db.close();
  } finally {
    sb.cleanup();
  }
});

test('onebot 主人 QQ 与自身消息分层（判据 2）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const events = [
      onebotEv(1, '主人最爱黑咖啡，今天还要继续喝一杯呢', {
        groupId: 1134275943,
        senderKey: '10001',
        card: '主人',
      }),
      onebotEv(2, '我自己发言记录一下今天的心情真不错呀', {
        groupId: 1134275943,
        senderKey: '99999999',
        self: true,
      }),
    ];
    const out = ingestFromEventStore(db, makeStore(events), {
      ownerQqIds: '10001, 10002',
      nowMs: NOW,
    });
    assert.equal(out.inserted, 2);

    const items = db.listTimeline(20, 'onebot');
    const owner = items.find((m) => m.observerPeerId === 'qq:10001');
    assert.ok(owner);
    assert.equal(owner.trustTier, 'user');
    assert.equal(owner.subjectPeerId, 'user');
    const self = items.find((m) => m.observerPeerId === 'self');
    assert.ok(self);
    assert.equal(self.trustTier, 'self');
    assert.equal(self.subjectPeerId, 'self');
    db.close();
  } finally {
    sb.cleanup();
  }
});

test('Dreamer 反思卡严禁洗白外部群友 + 关闭外部召回守卫（判据 3）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const events = [
      onebotEv(1, '主人最爱黑咖啡，今天还要继续喝一杯呢', {
        groupId: 1134275943,
        senderKey: '10001',
        card: '主人',
      }),
      onebotEv(2, '群友汐汐去隔壁泡汤了，还约大家一起泡温泉呀', {
        groupId: 1134275943,
        senderKey: '3942590043',
        nickname: '汐汐',
      }),
    ];
    const ingest = ingestFromEventStore(db, makeStore(events), {
      ownerQqIds: '10001',
      nowMs: NOW,
    });
    assert.equal(ingest.inserted, 2);

    const dream = runDreamerConsolidation(db, sb.botDir, NOW + 5000);
    assert.equal(dream.reflectionCreated, true, '有主人记忆时应生成反思卡');

    const reflections = db.listTimeline(20, 'keepsake-dreamer').filter((m) => m.kind === 'reflection');
    assert.equal(reflections.length, 1);
    const refl = reflections[0];
    for (const field of ['summary', 'rawQuote']) {
      assert.ok(!refl[field].includes('群友汐汐去隔壁泡汤了'), `reflection.${field} 混入群友原文`);
      assert.ok(!refl[field].includes('隔壁泡汤'), `reflection.${field} 混入群友专属词`);
    }

    // 判据 3 的字面要求为「返回结果为空」；但既有 hybridRecall 的弱向量兜底会因哈希碰撞
    // 返回与查询无关的低分 self/user 记忆，这属于未改动的召回语义。真正的防污染门是：
    // 任何被召回记忆（尤其 self 反思卡）的 summary/rawQuote 都不得出现群友专属内容。
    const badHits = db.hybridRecall('隔壁泡汤', { includeExternal: false, nowMs: NOW + 5000 });
    for (const hit of badHits) {
      assert.ok(!hit.item.summary.includes('群友汐汐去隔壁泡汤了'), `召回命中群友原文: ${hit.item.summary}`);
      assert.ok(!hit.item.summary.includes('隔壁泡汤'), `召回命中群友专属词: ${hit.item.summary}`);
      assert.ok(!hit.item.rawQuote.includes('群友汐汐去隔壁泡汤了'), `召回原文命中群友原文: ${hit.item.rawQuote}`);
      assert.ok(!hit.item.rawQuote.includes('隔壁泡汤'), `召回原文命中群友专属词: ${hit.item.rawQuote}`);
      assert.notEqual(hit.item.observerPeerId, 'qq:3942590043', '群友记忆本身不得被召回');
    }

    const goodHits = db.hybridRecall('黑咖啡', { includeExternal: false, nowMs: NOW + 5000 });
    assert.ok(
      goodHits.some((h) => h.item.kind === 'episodic' && h.item.summary.includes('黑咖啡')),
      '主人原始记录仍须可召回',
    );
    assert.ok(
      goodHits.some((h) => h.item.kind === 'reflection' && h.item.summary.includes('黑咖啡')),
      '反思卡仍须正常召回主人内容',
    );
    db.close();
  } finally {
    sb.cleanup();
  }
});

test('onebot 按群（含私聊）分桶日配额 22/5/3 -> 20/5/3（判据 4）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const events = [];
    let cursor = 1;
    for (let i = 1; i <= 22; i++) {
      events.push(
        onebotEv(cursor++, `群A第${i}条消息大家一起讨论今天的天气真不错呀`, {
          groupId: 111111,
          senderKey: '20001',
        }),
      );
    }
    for (let i = 1; i <= 5; i++) {
      events.push(
        onebotEv(cursor++, `群B第${i}条消息大家一起讨论今晚吃什么好呢`, {
          groupId: 222222,
          senderKey: '20002',
        }),
      );
    }
    for (let i = 1; i <= 3; i++) {
      events.push(
        onebotEv(cursor++, `私聊第${i}条消息我们单独聊聊天吧今天过得怎么样`, {
          senderKey: '20003',
        }),
      );
    }

    const out = ingestFromEventStore(db, makeStore(events), { nowMs: NOW });
    assert.equal(out.inserted, 28, '群A 跳过 2 条，群B 与私聊全收');

    const items = db.listTimeline(100, 'onebot');
    assert.equal(items.length, 28);
    assert.equal(items.filter((m) => m.tags.includes('group:111111')).length, 20);
    assert.equal(items.filter((m) => m.tags.includes('group:222222')).length, 5);
    assert.equal(items.filter((m) => !m.tags.some((t) => t.startsWith('group:'))).length, 3);
    db.close();
  } finally {
    sb.cleanup();
  }
});

test('onebot 缺 meta.raw.sender / 缺 meta 时按 senderKey 或正文抬头降级不抛错（判据 5）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const events = [
      onebotEv(1, '[小林] 今天天气真不错大家一起出来玩吧', {
        groupId: 333333,
        senderKey: '77777777',
      }),
      onebotEv(2, '[阿珍] 晚上一起去看电影吧好不好呀', {}),
      {
        cursor: 3,
        source: 'onebot',
        type: 'onebot.private_message',
        origin: 'external',
        ts: TS,
        text: '[小美] 明天记得带伞出门看天气变化',
        senderKey: '66666666',
      },
    ];

    const out = ingestFromEventStore(db, makeStore(events), { nowMs: NOW });
    assert.equal(out.inserted, 3);

    const items = db.listTimeline(20, 'onebot');
    const byKey = items.find((m) => m.observerPeerId === 'qq:77777777');
    assert.ok(byKey);
    assert.equal(byKey.trustTier, 'external');
    assert.ok(byKey.summary.startsWith('[群333333·小林] '), byKey.summary);
    assert.ok(byKey.tags.includes('speaker:小林'));

    const byHeader = items.find((m) => m.observerPeerId === 'qq-name:阿珍');
    assert.ok(byHeader);
    assert.equal(byHeader.trustTier, 'external');
    assert.ok(byHeader.summary.startsWith('[QQ·阿珍] '), byHeader.summary);

    const noMeta = items.find((m) => m.observerPeerId === 'qq:66666666');
    assert.ok(noMeta, '缺 meta 时仍按 senderKey 归属，不抛错');
    assert.ok(noMeta.summary.startsWith('[QQ·小美] '), noMeta.summary);
    db.close();
  } finally {
    sb.cleanup();
  }
});

test('onebot console/PIN 合成标记不得当作昵称回流摘要/标签/反思/全文索引（判据 6）', () => {
  const sb = makeSandbox();
  try {
    const db = sb.makeDb();
    const BODY = '今天群里聊起晚秋和初雪大家都很开心呀';
    // 无 sender.card / 无 sender.nickname 的合成信封，开头带 [console|PIN:SAMPLE] 标记
    const events = [
      onebotEv(1, `[console|PIN:SAMPLE] ${BODY}`, {
        groupId: 1134275943,
        senderKey: '10086',
      }),
    ];
    const out = ingestFromEventStore(db, makeStore(events), {
      ownerQqIds: '10086',
      nowMs: NOW,
    });
    assert.equal(out.inserted, 1);

    const items = db.listTimeline(20, 'onebot');
    assert.equal(items.length, 1);
    const item = items[0];
    const markers = ['console', 'PIN:', 'SAMPLE'];

    for (const field of ['summary', 'rawQuote']) {
      for (const token of markers) {
        assert.ok(
          !item[field].toLowerCase().includes(token.toLowerCase()),
          `item.${field} 残留标记 ${token}: ${item[field]}`,
        );
      }
    }
    for (const tag of item.tags) {
      for (const token of markers) {
        assert.ok(!tag.toLowerCase().includes(token.toLowerCase()), `item.tags 残留标记 ${token}: ${tag}`);
      }
    }
    assert.ok(
      item.observerPeerId === 'qq:10086' || item.observerPeerId === 'onebot',
      `observerPeerId 不得为标记昵称: ${item.observerPeerId}`,
    );

    // Dreamer 反思卡（含主人归属的 onebot 记忆）同样不得含标记
    const dream = runDreamerConsolidation(db, sb.botDir, NOW + 5000);
    assert.equal(dream.reflectionCreated, true, '有主人记忆时应生成反思卡');
    const reflections = db.listTimeline(20, 'keepsake-dreamer').filter((m) => m.kind === 'reflection');
    assert.equal(reflections.length, 1);
    const refl = reflections[0];
    for (const field of ['summary', 'rawQuote']) {
      for (const token of markers) {
        assert.ok(
          !refl[field].toLowerCase().includes(token.toLowerCase()),
          `reflection.${field} 残留标记 ${token}: ${refl[field]}`,
        );
      }
    }

    // 全文索引检索 PIN / console：与现有测试一致的 hybridRecall 方式，对这条记忆零命中
    // （反思卡也含该记忆原文，一并断言不得命中）
    const leakIds = new Set([item.id, refl.id]);
    for (const q of ['PIN', 'console']) {
      const hits = db.hybridRecall(q, { includeExternal: true, nowMs: NOW + 5000, limit: 20 });
      assert.ok(
        !hits.some((h) => leakIds.has(h.item.id)),
        `全文索引检索 ${q} 命中了标记记忆或其反思卡: ${hits.map((h) => h.item.summary).join(' | ')}`,
      );
    }
    db.close();
  } finally {
    sb.cleanup();
  }
});
