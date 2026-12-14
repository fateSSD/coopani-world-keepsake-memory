# Changelog

## v0.2.1 - 2026-12-14

- 修复 console/PIN 合成标记被误当作 OneBot 发言人昵称并回流到摘要/标签/反思：`parseOneBotSpeaker` 现在先 `stripConsolePinMarkers` 再抽取方括号昵称，并丢弃空串、含 `|`、以 `PIN:` 开头的标记型昵称候选，回退用 `qqId` 兜底；`[console|PIN:SAMPLE]` 不再进入 `summary` / `rawQuote` / `tags` 或全文索引。同步面板资产 `web/panel-0.2.1.{js,css}`，保留既有 `0.1.3` / `0.2.0` 面板资产。

## 0.2.0 - 2026-12-14

- Added `ownerQqIds` hot-updatable owner configuration (EN/ZH schema) and an explicit OneBot speaker-attribution model: `parseOneBotSpeaker` resolves group/QQ/nickname/self markers into self/owner/friend tiers (legacy configs missing `onebot` are forced to `external`), daily OneBot quota is bucketed per group at 20 messages, and core attribution tags are de-duplicated with a cap of 10.
- Hardened Dreamer consolidation against external-source pollution: reflection cards and graph edges now exclude `external`, and legacy OneBot records mislabeled as `self` within 24h before the upgrade are filtered out.

## 0.1.3 - 2026-12-07

- Added zero-token-overhead memory export & incremental import across WebUI (`exportMemories` / `importMemories`, `src/transfer.ts`, `web/panel-0.1.3.{js,css}`): supports full `keepsake-json` backup (memories + links + commitments + pins/bitemporal/cold-archive metadata), readable Markdown export, dry-run preview, auto-detection of JSON arrays / JSONL / Markdown / plain-text lists, strict 13-rule pre-truncation privacy guard, idempotent deduplication, and full dark-mode variable styling.

## 0.1.2 - 2026-12-06

- Adapted panel dark mode (`web/panel-0.1.2.{js,css}`): switched `.km-btn-warm` text color from hardcoded `#ffffff` to `var(--on-accent, #ffffff)` and bumped versioned asset paths to refresh the immutable browser cache.

## 0.1.1 - 2026-12-06

- Hardened privacy guard & zero-leak embedding: `vectorForText` and `memory_remember` check `checkPrivacyGuard` before any outbound Embedding HTTP call; refined `P02_OPENAI_SK_KEY` so bare `sk-proj-` / `sk-ant-` mentions do not false-positive; stripped `[console|PIN:...]` markers across event ingestion, FTS5, and redaction previews.
- Fixed real-world adapter paths & schemas: added `botDir/config.json` `worlds.life.diaryDir` and `worlds.music.memoryDir` discovery, `town:` diary frontmatter support, `music-likes.jsonl` latest-`ts` `verdict === 'like'` + `why` parsing, `listening/*.jsonl` `rec.ms` priority, `agent-bridge` `lstatSync` + `mtimeMs` ordering, anchored `duo` `### ` heading regex, and multiline `[回执]` + `music.handoff` filtering in `extractHandoffEssence`.
- Fixed CJK search & hybrid vector recall: prioritized multi-character tokens over unigrams in `buildSearchTokens`, deferred `.slice(0, 24)` until after filtering in `hybridRecall`, added `local-int8-128` compatibility scoring alongside external embeddings, and added `ensureSchemaMigrations()` for `cold_archived` / `last_reminded_at_ms` upgrades.
- Hardened event bus & inbox ingestion: bounded 256 KB chunk reading, symlink checks, per-file `try/catch`, daily source caps, `RESERVED_BUILTIN_WORLDS` bypass fix (`dialogue.jsonl`), `ev:${run}:${cursor}:${sha1}` uniqueness, generation-gated `recall_piggyback` with timestamp stripping & 10m TTL, `handoff` self-echo exclusion, `withdrawPending` on expiry/`stop()`, `Dreamer` external shadowing fix, and WebUI asset cache-busting (`web/panel-0.1.1.{js,css}`).

## 0.1.0 - 2026-12-06

- Initial implementation of `coopani-world-keepsake-memory` (拾光手账, `kind: "world"`, `api: 6`) covering M1–M3:
  - Six-table `node:sqlite` (`WAL` + `FTS5` + Int8 vectors) storage with pure-JS Bigram fallback and zero host patches or workspace writes.
  - 13 privacy guard rules blocking secrets, keys, credentials, and sensitive IDs.
  - Read-only ingestion adapters for `life`, `journey` (without touching `state.json`), `music`, `pz`, `hearthstone`, `agent-bridge` (`trust_tier=external`), `workspace/handoffs/`, and `duo` diaries.
  - Added universal `host.store` (`EventStoreReader`) incremental ingestion with external-source trust tiering (`parlor`, `qq`, `x`, etc.), noise filtering, per-source daily cap, user main dialogue capture, and open `<dataDir>/keepsake-inbox/*.jsonl` protocol.
  - Hybrid RRF retrieval (FTS5 + Int8 cosine + 1-hop Zettelkasten links), ACT-R/Ebbinghaus forgetting with anchor/commitment exemptions, 15-min quiet-gated commitment scheduler, and nightly Dreamer consolidation with bi-temporal invalidation & read-only `PARTNER.md` sync proposals.
  - Reed-paper four-view WebUI (`web/panel-0.1.0.js` + `web/panel-0.1.0.css`).
