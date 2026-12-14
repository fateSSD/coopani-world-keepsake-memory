状态: 待验收
任务: keepsake-memory 单 2（QQ/OneBot 发言人归属 + Dreamer 防外部记忆污染 + ownerQqIds + 按群分桶日配额）
仓库: coopani-world-keepsake-memory（main，基线 HEAD 607bea21da3a1ea97b3bf411ec6611961a2002b6，工作区干净）
执行: 小银鱼

## 一、做了什么（文件:行）

### src/config.ts
- `KeepsakeConfigSection` 新增热更新项 `ownerQqIds: string`（`src/config.ts:30`）。
- `KEEPSAKE_DEFAULTS()`：`externalTrustSources` 默认值补入 `onebot`（`src/config.ts:44`），`ownerQqIds: ''`（`src/config.ts:46`）。
- `keepsakeConfigGroups()` 补齐中英文 schema，`'x-hot': true`（`src/config.ts:155-163`）。

### src/event-bus-adapter.ts
- 新增 `OneBotSpeaker` 接口与导出纯函数 `parseOneBotSpeaker(ev)`（`src/event-bus-adapter.ts:68-100`）：
  - `qqId`：`senderKey` → `meta.raw.user_id` → `meta.raw.sender.user_id`；
  - `displayName`：`meta.raw.sender.card` → `nickname` → 正文 `[抬头]` / `抬头:` 提取；
  - `groupId`：`meta.raw.group_id` 仅接受纯数字串，否则视为私聊；
  - `isSelf`：`meta.self === true || meta.isSelf === true`。
- `ingestFromEventStore()` opts 新增 `ownerQqIds`（`src/event-bus-adapter.ts:155`）；默认值补 `onebot`（`:164`）；`ownerQqSet` 由 `parseCsvSet` 构建（`:166`）；`ingestOpenJsonlInbox()` 默认值同步补 `onebot`（`:350`）。
- 按群分桶日配额：`onebot:<groupId>` / 私聊 `onebot:dm`，其他来源保持 `eb-day:<today>:<bucket>`（`src/event-bus-adapter.ts:222-227`），每桶独立 `DAILY_CAP_PER_SOURCE = 20`。
- 三档强制归属（`src/event-bus-adapter.ts:243-261`）：`isSelf` → `self/self/self`；QQ 命中 `ownerQqSet` → `user/qq:<id>/user`；其余一律 `external/qq:<id>或qq-name:<name>或onebot`，且 `subjectPeerId = observerPeerId`。**不读取 `externalSet.has('onebot')`**，老配置漏配也强制止血。
- 群聊/私聊摘要前缀、核心归属 tags 优先拼接、去重、上限 10（`src/event-bus-adapter.ts:261-272`）；`sourceWorld` 仍严格保持 `'onebot'`（`:296`）。

### src/dreamer.ts
- 步骤 1：图谱边只用 `activeTrusted = activeOnly.filter(m => m.trustTier !== 'external')`（`src/dreamer.ts:60-64`），external 不再经 `co_occurred`/`same_city` 连入 self/user。
- 步骤 2：`recent24hItems` 基于 `activeTrusted`，并额外排除 `sourceWorld === 'onebot' && observerPeerId === 'onebot'` 的升级前旧错标记录（`src/dreamer.ts:84-89`）；过滤后为空则不生成反思卡（`:90`）。`summary`/`rawQuote` 仅由可信条目构成（`:92-104`）。
- 步骤 3 既有 `if (item.trustTier === 'external') continue;` 保持不动（`src/dreamer.ts:123`）。

### src/world.ts
- 调用 `ingestFromEventStore()` 时透传 `ownerQqIds: this.cfg.ownerQqIds`（`src/world.ts:315`）。

### test/onebot-attribution.test.mjs（新增，策划单允许）
- 判据 1：老配置 `externalTrustSources: 'parlor,qq,x'` + 同群两群友归属/前缀/tags（`:71`）。
- 判据 2：主人 QQ + `meta.self` 分层（`:118`）。
- 判据 3：混合发言后反思卡无群友专属词、外部召回守卫、黑咖啡仍可召回（`:155`）。
- 判据 4：22/5/3 → 20/5/3 按群分桶（`:215`）。
- 判据 5：缺 `meta.raw.sender` / 缺 `meta` 降级不抛错（`:259`）。

未改：SQLite 表结构、`web/panel-0.1.3.*`、`describe.json`、版本号、策划仓任何文件；未 push、未改远程。

## 二、测试命令

`package.json` 无 `test` 脚本，按策划单约定执行：

```
cd D:/coopanion/coopani-world-keepsake-memory
npx tsx --test test/*.mjs
```

退出码 0。

## 三、原始输出（完整，未截断）

```text
✔ manifest, describe.json sync, config prefix, and pronoun hygiene (2.2475ms)
✔ all 13 privacy rules block secrets and log redacted audit entries (8.339ms)
✔ read-only adapters ingest six worlds + handoffs + duo without modifying workspace files (40.8312ms)
✔ ACT-R forgetting, bi-temporal invalidation, commitment 4-gate scheduler, and JS fallback (9.6791ms)
✔ KeepsakeWorld lifecycle, tools, and 2000-item FTS5/Int8 retrieval latency < 25ms (723.8772ms)
✔ universal event bus adapter captures third-party worlds & dialogue while filtering noise and enforcing trust/cap (17.9452ms)
✔ open keepsake-inbox jsonl protocol supports external third-party anchors, commitments, privacy, and dedup (10.4252ms)
✔ P0/P1 regressions: integer IDs, boilerplate handoff skip, YAML diary fix, hidden settlement, and vector isolation (27.5986ms)
✔ P0/P1 audit round-2: no raw sourceKey leak, newest-first journey diary, hearthstone per-section & thoughts, open-inbox security & incremental offset, recall-piggyback no echo, NaN cursor & cold archive (30.8391ms)
✔ keepsake 0.1.1 regressions: privacy pre-check, CJK search, schema migration, music-likes, PIN strip, and lifecycle (50.2969ms)
✔ memory export & incremental import: JSON/Markdown roundtrip, dryRun, idempotency, privacy guard, and WebUI RPC (27.4593ms)
✔ onebot 老配置强制 external 止血 + 同群多人分账（判据 1） (16.5662ms)
✔ onebot 主人 QQ 与自身消息分层（判据 2） (9.3393ms)
✔ Dreamer 反思卡严禁洗白外部群友 + 关闭外部召回守卫（判据 3） (13.2597ms)
✔ onebot 按群分桶日配额 22/5/3 -> 20/5/3（判据 4） (24.0187ms)
✔ onebot 缺 meta.raw.sender / 缺 meta 时按 senderKey 或正文抬头降级不抛错（判据 5） (9.8984ms)
ℹ tests 16
ℹ suites 0
ℹ pass 16
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 1058.3936
```

## 四、通过/失败计数

- 通过 16 / 失败 0（原有 11 + 新增 5）；cancelled 0、skipped 0、todo 0。
- 无失败段，原始输出如上完整贴出。

## 五、与策划单的偏差清单

1. **判据 3「返回结果为空」字面未满足（需复核）**：在 `hybridRecall('隔壁泡汤', { includeExternal: false })` 下实际返回 2 条**与查询无关**的低分记忆——`self` 反思卡与主人 `user`  episodic（得分约 0.008/0.007，来自既有本地 Int8 向量的哈希碰撞弱召回兜底），二者均不含「群友汐汐去隔壁泡汤了」或「隔壁泡汤」，群友 `external` 记忆本身未被召回。策划单同句括号给出真正判据「任何记忆包括 reflection 的 summary 与 rawQuote 均不得出现群友专属内容」，测试按此实质判据断言（并额外断言群友记忆不被召回）。要使结果字面为空必须改 `src/db.ts` 召回语义，超出策划单允许文件范围，故未改。请验收端裁定是否接受。
2. **`runDreamerConsolidation` 签名**：策划单判据文字写 `runDreamerConsolidation(db, nowMs)`，实际代码为 `(db, botDir, nowMs)`。测试按真实签名传入临时 `botDir`（不含 `PARTNER.md`），未改函数签名以免波及其它调用点。
3. **`parseOneBotSpeaker` 导出位置**：仅从 `src/event-bus-adapter.ts` 模块级导出，未在 `src/index.ts` 再次转出，以严格满足验收线 #2「仅改动 config.ts / event-bus-adapter.ts / dreamer.ts / world.ts 及 test/」。
4. **测试组织**：采用策划单允许的独立文件 `test/onebot-attribution.test.mjs`，未混入 `test/memory.test.mjs`。
5. **降级抬头提取**：策划单「正文抬头提取」按 `[抬头]` 方括号与 `抬头: 正文` 两种形式兼容实现，覆盖无 `meta.raw.sender` 及完全缺 `meta` 的信封。

## 六、遗留风险

- 升级前 24h 内已入库的旧 `onebot` 错标 `self` 反思卡：`dreamer.ts` 读取侧已过滤其渗进新反思卡，但历史库中的旧卡本身仍在（策划单明确不做回填/迁移）；若旧卡已含群友专属内容，历史召回仍可能命中，需按策划单约定在真机抽查确认。
- 按群分桶键写入 `db_cursors`（`eb-day:<date>:onebot:<groupId>` / `onebot:dm`），无需 schema 迁移；群 ID 变化会产生新桶。
- 真机 OneBot 扩展信封结构依赖 `01 问题报告.md` 实测样本，建议接入 QQ 群后抽查 2 条入库记录。
