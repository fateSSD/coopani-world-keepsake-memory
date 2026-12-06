# coopani-world-keepsake-memory（拾光手账）

**拾光手账**（需 Coopanion 0.2.22+）是一个零宿主补丁、零原生编译依赖的 Cortico World 伴侣长期记忆中枢（`kind: "world"`, `api: 6`）。

## 核心架构

- **免编译六表底座**：基于 Node.js 原生内置 `node:sqlite`（`WAL` + `FTS5` + 内存 Int8 量化向量，带纯 JS 二元索引回退），所有私有数据落盘于 `<dataDir>/worlds/keepsake-memory/keepsake.sqlite`，绝不修改 `PARTNER.md`、`CONSTITUTION.md` 或 `.git/`。
- **只读串联全生态**：增量只读读取 `模拟鱼生`、`环游世界`（严禁碰 `state.json`）、`陪听`、`僵毁`、`炉石`、`工坊传书`（强制 `trust_tier=external`）与 `workspace/handoffs/`；并默认开启基于宿主 `EventStoreReader` 的**全局事件总线增量摄取**，无需单独写适配器即可兼容 `parlor`、`postcard`、`bookfish`、`checkin` 等任意第三方扩展事件及用户主对话输入（命中外部信任名单强制降权为 `external` 信任级并按来源每日限流 20 条防刷屏）。
- **开放只读投递协议**：第三方扩展也可选择向 `<dataDir>/keepsake-inbox/*.jsonl` 追加一行标准 JSON（`summary`/`kind` 记忆行或 `type: "commitment"` 承诺行）实现零耦合深度联动。
- **双时态与卡片关联**：用户改口或状态变迁时为旧事实写入 `valid_until` 封口并留存轨迹，配合 `memory_links` 实现跨扩展 1 跳关联回忆。
- **分层遗忘与温柔承诺**：普通流水按 ACT-R/艾宾浩斯曲线淡出，情感锚点（`anchor`）三倍稳定，未完成承诺与星标记忆锁定不衰减；承诺提醒遵守「非睡眠、非游戏高危、单次提醒、60 分钟节流」四重门控。
- **芦苇色四视图手账**：提供「今日时光笺」「温柔承诺簿」「记忆星图列表」「审核与隐私抽屉」，支持手工点亮星标、裁决矛盾与复制 `PARTNER.md` 同步建议。
