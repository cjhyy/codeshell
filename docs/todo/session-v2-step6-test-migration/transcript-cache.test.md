# 本地转录缓存（渲染层 + Main 缓存进程）→ 机制已删除

主聊天、云端已经改读共享客户端，渲染层不再保存任何会话正文。本批删掉：
渲染层 `sessionPersistence.ts` 的转录快照（内存表、按会话排队写、迁移旧 `codeshell.transcript.*`、按字节裁剪）、
`transcripts.ts` 的 `loadTranscript` / `loadPersistedTranscript` / `saveTranscript` / `clearTranscript` 与 localStorage 配额回收、
刷盘前监听（`subscribeBeforeFlush` / `subscribeSessionPersistenceFlush`，只为让流事件先进转录再序列化快照），
Main 的 `session-transcript-cache{,-store,-worker}.ts`、IPC `sessionCatalog:{write,read,delete}Transcript`、
预加载同名方法、`shared/session-catalog.ts` 的缓存类型、Host 业务 `transcripts/{read,write,delete}` 以及 build-main 的缓存 worker 入口。

旧 `codeshell.transcript.*` 键和 Main 缓存目录不再读也不清理（不做兼容层或自动迁移；旧数据由 §6.1 脚本处理）。

## main/session-transcript-cache-worker.test.ts（整文件删除，2 条）

| 旧用例 | 结论 | 说明 |
|---|---|---|
| shutdown refuses new work and drains accepted writes before terminating | 机制已删除 | 缓存 worker 已删 |
| an individual failed write is returned to its caller without poisoning later requests | 机制已删除 | 同上 |

## scripts/session-transcript-cache.test.mjs（整文件删除，22 条）

全部为缓存存储本身的合并、裁剪、去重、迁移、删除与校验，机制已删除：
withdrawn Host cache edits cannot create or delete cached or legacy content ·
projects main-call history from the exact session without rewriting its output ·
a slow legacy renderer cannot overwrite the main-call cache scope ·
backs up original legacy JSON once and never overwrites a newer projection ·
reads a bounded tail while retaining a single large message and fixing pointers ·
serializes writes and isolates projects with dotted ids ·
replaces a full random-id disk fold without duplicating the same history ·
keeps earlier pages across random-id tails and distinct repeated user intents ·
a delayed second window cannot erase a completed reply or subsequent legacy-only turns ·
a new Main epoch resets the cached cursor instead of inheriting an older high sequence ·
expanding a saved tail prepends older messages before the known suffix ·
a repeated first answer cannot outrank the later stable anchor of an expanded page ·
a refolded unfinished reply keeps its streaming pointer attached to the merged id ·
a stale high-sequence snapshot cannot regress done text, while genuine completion advances it ·
random-id old folds preserve newer tail and merge progress after a durable user anchor ·
merges a distinct new window intent after the existing continuation and keeps terminal tools ·
upgrades an existing dual-alias cache without moving the request after its tool ·
does not identify distinct steers by their equal request text ·
keeps an ambiguous steer separate from conflicting durable client identities ·
deletion removes sensitive snapshots and fences delayed writes and reimports ·
rejects failed writes without corrupting a snapshot or poisoning the queue ·
validates ids, JSON and message arrays at the main boundary。

历史分页、重复意图、steer 身份、流式指针的现行覆盖在 `migrated/` 下（mergeHistoryWindows / hydrateOrder.steer / transcriptHydration / useTranscriptBuckets 各 items 测试）。
`evals/harness/cases.json` 的 `ordinary-steer-cache-cursor` 去掉了这个文件，其余失效路径改指向对应的 `migrated/*.items.test.tsx`。

## renderer/sessionPersistence.test.ts（删 14 条，改 2 条）

| 旧用例 | 结论 | 说明 |
|---|---|---|
| imports all legacy indices before removing them and transfers each exact transcript key after ACK | DIFFERS（改名保留） | 新名「imports all legacy indices before removing them, leaving every other key untouched」。只导入索引；旧 `codeshell.transcript.*` 不再上传也不删除 |
| failed migration preserves source data and retries remaining transcripts after index ACK | 机制已删除 | 不再迁移转录 |
| keeps new transcript content when an older background snapshot read resolves | 机制已删除 | 无转录读 |
| a fresh narrow read refreshes a previously expanded snapshot | 机制已删除 | 同上 |
| an older read cannot overwrite a newer read that completed first | 机制已删除 | 同上 |
| serializes transcript updates and deletion, preserving the failed head until retry | 机制已删除 | 无转录写 |
| project migration copies a complete snapshot while retaining source data until catalog ACK | 机制已删除 | 项目迁移只搬索引行 |
| isolates a malformed legacy snapshot while migrating valid records and preserving the bad key | 机制已删除 | 不读旧快照 |
| bounds acknowledged snapshot memory while protecting pending and streaming conversations | 机制已删除 | 无快照内存 |
| a failed project snapshot copy leaves the source available and rejects flush | 机制已删除 | 无快照复制 |
| flush drains events before snapshot readers and waits for their durable writes | 机制已删除 | 刷盘前监听已删 |
| project migration commits catalog only after snapshot copy and deletes source last | DIFFERS（合并为一条） | 新用例「project migration commits the destination catalog before emptying the source」：顺序为 catalog:new → catalog:old |
| project migration keeps the old catalog when snapshot copying fails | 机制已删除 | 没有复制步骤可失败 |
| immutable snapshot identity survives serialized-cache eviction … | 机制已删除 | 无序列化缓存 |
| skipping the same queued snapshot still retries a failed durable write | 机制已删除 | 同上 |
| a scoped flush stages and persists only its conversation, ahead of other queued writes | 机制已删除 | 作用域刷盘只剩目录补丁（inlineFailure 标记仍在，见 useRunController.launch 测试） |
| a scoped flush rejects when its conversation's write fails and keeps it queued | 机制已删除 | 同上 |

## renderer/transcripts.test.ts（删 5 条，改 1 条）

| 旧用例 | 结论 | 说明 |
|---|---|---|
| round-trips snapshotSeq through saveTranscript/loadTranscript | 机制已删除 | |
| round-trips the main-call cache scope with its counters | 机制已删除 | 上下文用量改读 session/status（89f195075） |
| round-trips the Main epoch together with its snapshot sequence | 机制已删除 | |
| defaults legacy saved transcripts without snapshotSeq to 0 | 机制已删除 | |
| defaults legacy active goals without paused to running | 机制已删除 | Goal 来自 Host 读口，见 migrated/workbenchGoal.items 11.2 |
| continues to read and write the legacy session-index and transcript keys | DIFFERS（改名保留） | 只测索引键 |

## renderer/transcripts.quota.test.ts（重写，4 条 → 2 条）

| 旧用例 | 结论 | 说明 |
|---|---|---|
| reclaims a completed cache so create, title, binding and reload retain the new session | DIFFERS | 没有缓存可回收；新用例「keeps the new identity in memory while storage is full and persists it once storage recovers」 |
| preserves $name cache and keeps the new identity in memory until storage recovers（10 例） | DIFFERS | 合入上面那条：存储满时新身份留在内存，恢复后写入 |
| a successful index write from another window supersedes an unpersisted fallback | 保留 | 种子改为只写索引 |
| does not remove caches for a non-quota storage failure | 机制已删除 | |
| oversized completed histories use disk hydration; local-only tails are preserved | 机制已删除 | |

## 其他只改搭建或删断言的文件

- `AppCodexSession.test.tsx`：legacy 模式「localStorage 已满」两例原靠回收转录缓存腾出空间写索引；现在断言新行在侧栏可见、索引尚未写入（DIFFERS）。另见 App-main-chat.test.md。
- `app/useAutomationSessionImport.test.tsx`：删去 `saveTranscript`/`loadTranscript` 断言；「不读历史」的断言（transcriptReads 为 0）保留。
- `app/useSessionHistorySync.test.tsx`：删去「删除会话清掉别名的本地转录」三处断言，其余（面板、队列、草稿、未读、运行状态）不变。
- `main/session-catalog-ipc.test.ts`：注册不再传缓存对象。
- `scripts/build-main.test.ts`：去掉缓存 worker 入口与其外部依赖断言。
