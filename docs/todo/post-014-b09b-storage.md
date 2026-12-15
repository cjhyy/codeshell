# 0.14 后 B09b · 日志与文件读写交接

2026-12-15，`codex/perf/post014-storage-2puff939`，`.worktrees/drive-codex-2puff939`。

**保留 N82 PF-5，另退回 N47 PL-3 的限流重放边界。** 维持 [B09a](post-014-b09a-cache-tui.md) 对 N78 PF-1、N79 PF-2、N81 PF-4、N137 FE-16 的源码与本地夹具结论。N80、N83 仍仅交叉验证。没有新增整项销账。N10 IN-11 和 N86 PF-11 留给 B13，未据单机时长判断 CI 稳定性。

## 基线与证据

- 已抓取的 `origin/main` 为 `405a25d0f`，与本地 0.14 集成 `0bf4954d6` 的左右差为 0/37。根包仍为 `0.13.0-rc.1`。沿现有锁定工作树接续，未切换分支或重放父提交。
- [B08](post-014-b08-browser-plugins.md) `7098ebe76` 到 B09a `058c58c64` 共 21 文件（+697 / −109）。复查 B09a 到接手点 `2b8d2d223` 的 10 个提交、45 文件（+1429 / −458），接手时索引、工作区和未跟踪清单均干净。含本次两笔修复，到 `78e67a000` 合计仍为 45 文件（+1689 / −486）。交接文档另提。
- macOS arm64，Bun 1.4.5，Node 26.13.1。复用本组原临时索引副本、独立缓存和 `bun install --frozen-lockfile --ignore-scripts` 的 946 包。接手时逐文件核对 10,828 个路径，两个索引同树 `3d88209a7001cec6f9a9e786d2a3d41f5df2c8ab`，锁文件一致，副本无指向外部的链接。核过 Node、Bun、Git 和 git-upload-pack 的实际目标与 SHA-256。最终代码树为 `be9e07eaad046421fc6e64495264355638237543`。每次按改动路径比对副本，计数插桩仅放临时副本，移出后复核索引及工作区再跑原样分片。
- 子进程清空继承环境，使用隔离 HOME、TMPDIR 和仓库守护 runner。外层限制用户目录读取、网络和可执行路径。夹具使用临时文件、进程、仓库、消息端口和回环服务。分片 23 有清空 TMPDIR 的子进程，额外写权限限于系统临时区随机六位后缀的专用文档解析目录。未向共享依赖写入。
- 本树忽略目录 `artifacts/b09b/` 保留前次 README、checks、gates、timings、phases、diagnostics、sites 和探针归档。新增 `resume/` 保存本次原始输出、失败、摘要及调用点，均不提交。对照前次 21 份性能原始输出和 95 行分段数据，重新计算并核对归档中的计数、时间和页摘要。前次 `last-17` 收到 SIGTERM，无完整报告，未算通过。

## B09a 复核

| 主键 | 复核路径与依据 |
| --- | --- |
| N78 PF-1 | Server `panels/http → management.runtimePanel → runtime.currentPanel/authorized` 复查作用域、根、禁用和修订，异步检查前后重读项目 pin。32 项修订缓存与 Core `inspectRuntimePanelApp` 的 64 项物理树校验缓存分别生效，后者返回独立副本。前次管理与运行时定向 25 过，过滤 88，含换版、解绑、回滚和撤权。本次分片 17 覆盖包快照和注册表。 |
| N79 PF-2 | `TranscriptRunCache` 按路径限 4 项、单项 16 MiB / 5 万事件、合计 32 MiB，稳定 2 秒才凭戳命中。完整行及前缀相同才增量复用，外部拿不到模板引用。复读 `94dd476c7` 的子进程截断、原子恢复、同 ID 目录重建、边界缺失拒绝接纳和旧证据保留，连同归档及变更失效用例复跑。 |
| N81 PF-4 | `2ab360a9e` 让 App 截取当前代理快照，条数、选择、ChatMessageList 及流式目标都取可见记录。Profiler 验证主聊天尾行更新 12 次、旧行 0 次，代理视图中隐藏主流带来的提交 0 次。 |
| N137 FE-16 | `02da174d7` 的 Commander 选项以 run 显式值优先，其次取根选项。新进程替换 run 与启动函数，实测三组参数分别收到 low、high、medium。与可见列表两项合计 5 过，过滤 4。其他命令、PTY 和语音沿用上批夹具记录。 |
| N82 有界读 | `451b0444c` 和 `ba40f4338` 的原生声明 1 MiB 与设置 4 MiB 上限均含打开后增长，严格写失败保留原字节。声明、设置、缓存与归档四文件本次定向 54 过。 |
| N47 PL-3 | `bd6f02da3` 必须随基线保留。Core 在批准后由 process、host-authority、stdio 转交 AbortSignal 和无 id 撤回帧。AgentBridge 在退出、启动失败和终止时撤回，Main 合并连接与请求信号，存储线程在读取会话后和写锁中重查时限、授权与共享许可。运行时、HostScheduler、Worker 路由在途撤回定向本次 5 过，过滤 75。前次并发同 id 及重放夹具只留下一个只读任务。已经领取许可的写不保证回滚，断线后须重读。 |

### N47 需交还 Host 组

前次 `redwindow` 和本次 `review-n47-window` 独立失败。生产 `main/native-plugin-host-capabilities.ts` 私有路由配合固定时钟、授权与自动化替身，先在 10 秒内完成 30 个 list。第 9 秒创建请求收到 RATE_LIMITED，调用 workerExited，第 10.001 秒重放相同帧，原截止时间为第 12 秒。两次均观察到 **1 次模拟创建，期望 0**。未真正创建或执行计划任务。

按安装键限流的分支直接回复并返回，控制器没有取消，finally 会删掉该 id，退出时已无法撤回。成功写入的 creationKey 去重也覆盖不到首次被拒的请求。请 Host 组在不延长原截止时间和不扩大 512 项容量的前提下，覆盖失败 id、满表、退出和换代，验证旧帧在原截止前被拒、到期后超时且新 id 可用。前次归档的建议补丁仅供参考，未应用，未修改 Host、共享审批或总台账。

## N82 PF-5　按方法核对

以下 Core 路径相对 `packages/core/src/`。以候选树的 TypeScript 调用表达式分组，检索 `packages/` 与 `scripts/` 中已跟踪的 JS/TS 源码，排除测试、夹具、声明、smoke、e2e 入口及同名业务操作。按功能核对文件系统调用，静态调用点、所在方法、导入文件分开计数。未把目录 rename、链接发布或同名局部函数当作普通替换。接手与最终的调用点分别见 `sites.tsv`、`resume/sites.tsv`，不覆盖动态别名、原生代码或未跟踪文件。历史估数不作为验收数。

### 同步文件写入

`utils/file-mutex.ts` 已在模块内导出 writeFileAtomic。Core 生产仍为 **21 文件、24 方法、24 个直接调用点**，另有仓库脚本 `cleanup-legacy-source-mocks.ts` 一处。当前 internal 和 extension 仅导出相关锁及 mutateJsonFile，没有新增跨包入口。原 mode 数字或选项、默认创建父目录、可用 createParent 关闭、独占硬链接、同目录 pid/UUID/wx 与 Windows 替换重试保留。独占时清理多余临时硬链接。写前的目录锁和锁内重载由原调用方持有，普通写没有隐式 flush。

| 位置 | 直接方法 |
| --- | --- |
| 状态、成本、凭据、目录、追踪 | CronStore.saveUnlocked、UsageLedger.persist、CredentialStore.write、writeCatalogAtomic、ModelRequestKeyStore.keyFor、ModelTraceStore.writeJson |
| 运行、插件、恢复 | OperationRecoveryFiles.save、PluginProcess.launch、FileRunStore.writeJson、Heartbeat.write、saveSessionMemory |
| 会话 | FileHistory.captureRedoBackup、FileHistory.saveIndex、MemoryManager.saveLocked、MemoryManager.writeIndex、TurnDiffTracker.persist |
| 设置、工具、基础函数 | SettingsManager.atomicWriteJson、SettingsManager.writeBackup、writeSettingsSchemaFile、executeIsolatedInstruction、credentialFileCommand、BackgroundJobHistory.writeSnapshot、mutateJsonFile、syncOpenRouterCatalogCached |

新增 **3 处严格替换** 共用 publishStagedFile 的写入部分。replacePrivateFile 保留 0600、父目录由调用方检查、单次 rename、严格清理、UTF-8 字节和各自暂存名。没有给撤权回调增加重试。普通替换在每次 Windows 共享冲突重试前也核对暂存文件身份。创建失败不删除重名文件。关闭后及清理前比对 dev/ino 和普通文件类型。替换成功后不再清理已移走的临时名。

- `profile/store.saveWorkspaceProfile` 原实现上先证实回调只执行一次、能看到完整私有暂存、旧文件仍可见、抛错不发布。现在仍在关闭后、替换前同步调用，随后只作暂存身份检查。函数本身没有额外目录锁。已有目录边界、大小与目标链接检查保留。
- `skills/management.editSkillMarkdown` 保留受管目录、锁内 revision、暂存名及成功后失效缓存。没有改整包安装。
- `context/tool-result-storage.saveReplacement` 仅预览旁文件替换，未动正文、历史消费或回执。

### 异步注册表

`utils/registry-file.publishRegistryFile` 接 **2 处**。UTF-8、wx、0600、全部异步、关闭写句柄并核对暂存名后再 rename。两个域仍各自控制锁、父目录、目标类型、序列化、大小和解析容错。

| 调用 | 权限、故障、可见顺序 |
| --- | --- |
| `panel-apps/registry.writeRegistryUnlocked` | 发布后按只读、禁止跟随链接和非阻塞方式重开，核对同一文件再对句柄 chmod。权限失败返回错误，新版已可见。清理严格，缺失可忽略。 |
| `themes/installer.writeRegistry` | 先对写句柄 chmod，失败不发布。关闭后再发布，清理尽力且保留主错误。 |

Windows 不走 POSIX chmod。两个注册表双写不丢记录，父目录或叶子链接均拒绝，局部写入、关闭和 rename 失败保留原件。测试还覆盖 chmod 前后可见性和同名冲突。这些锁只保护协作写者。路径身份检查与 rename/unlink 仍是分开的系统调用。极端 umask 或策略拒绝新文件重新以只读方式打开时，面板按发布后失败处理。若首个描述符 stat 本身失败，无法证明临时名归属时不强删。Windows 共享冲突由模拟平台及故障注入覆盖，未在原生 Windows 执行。

### 未移入普通写入的实现

Core 中仍有 **29 文件、39 个方法、60 个 rename 调用点**，包括基础函数自身的三处。按实际操作逐项归类如下。

| 方法或模块 | 不共用普通替换的依据 |
| --- | --- |
| `session/run-input-commit.stageRunInput / recoverRunInput` | 状态租约内写 `run-input.pending.json`，nanoid(8)、wx、0600、flush。状态 CAS 决定接纳，恢复核对 runId、用户消息、clientMessageId，按事件 id 避免重复，transcript.sync 后清理。留给会话输入维护者。当前 finally 无条件清理临时名，须单测 wx 碰撞、换名、落盘失败、CAS 前后中断和恢复一次。 |
| `session/session-state-file.writeStateAtomically` | 带标签暂存、可选文件及目录刷盘、publishInput 和状态订阅顺序。仅共用 replaceFileAtomically。暂存写未指定 wx，未传入所有权证明，需由状态事务维护者连同清理逻辑核查。 |
| `SessionOutputJournal.persistProof` | 保持状态锁、独占暂存、定位循环写、文件与目录 fsync、原错误和 Windows 重试。原先只区分创建成功与否。本次在关闭后、每次重试和失败清理前比对已创建文件的 dev/ino，不发布也不删除顶替者。 |
| `output-coverage-state.write`、`OutputHistoryRecovery.apply`、`output-journal-identity-migration.publishState` | 分别有身份再验及多错误、恢复计划及提交后丢确认、迁移租约及物理证明。修尾与手动恢复另有证据及备份验证。 |
| `output-storage-prototype/io.writeStateUnderLease`、`async-io.writePreparedAsyncStateUnderLease` | 实验租约和故障检查点，生产构建排除。 |
| `settings/recovery.replace`、`storage/encrypted-grant.GrantFile.write` | 前者先耐久备份、重验 revision，可删除且区分已提交但耐久性未知。后者目录 0700、私有 fd、fsync 和只探测不发布分支。 |
| `CronStoreOwner.acquire`、`OperationArchives.retain`、`SessionManager.publishSessionAtomically`、`project-memory-root.copyIntoPlace` | 分别是目录抢占、归档保留、整会话及记忆树的发布。 |
| `panel-apps/installer` 的 replaceInstalledDirectory、publish、installReviewedPanelAppFromRoot、uninstallPanelApp | 目录换代、保留版本、回退、隔离与卸载。 |
| `plugins` 的 installPluginFromPath、detachPluginDirectory、reinstallAtomic、addMarketplace、snapshotOf、replaceDirectory | 整树安装、分离、备份恢复、市场切换和不可变快照。 |
| `profile/catalog-store` 的 adoptLegacyRepoDir、promoteStagedRepo、reclaimOrphanedTrees | 老路径归属判定、仓库换代和孤树回收。 |
| `skills/management` 的 commitSkillDirectory、removeOwnedSkill 和 `themes/installer` 的 installReviewedThemeDirectory、uninstallTheme | 安装树、旧目录隔离和异常回滚。 |
| `cost-ledger/receipt-files` 的 detachSessionUsage、migrateFile，MemoryManager.moveToTrash、migrateFlatLayout | 原对象转移、收据归档与旧布局迁移。 |
| PluginProcess.writeLog、storage/database.openWriter、NotificationQueue.quarantineCorruptFile | 日志轮换、数据库和损坏通知隔离，旧内容必须留下。 |

另查到 Desktop 49、Server 25、Chat 7、Host 3、Optimization Lab 2、Coding 1 个源码落点及脚本 27 个。均按 rename 调用点列在本地明细。跨包尚需各自维护者按写者租约、同步或异步、权限、耐久性和回滚分别核对。尤其 Desktop 的 Mimi 存储适配、项目/设置、Chat 投递与检查点、Server 面板存储/队列、Host 房间元数据需独立接线。没有扩展 Core 公共导出，也没有改平行组文件。

### 有界读取

**普通同步读取由 10 文件 12 处变为 16 文件 18 个方法 19 处。** 原有 loadUserCatalog、readExistingCatalog、原生声明 readBounded、readCatalogFromDir 两处、FileRunStore.readJson/readJsonl、Heartbeat.read、auto-dream.loadState、loadSessionMemory、readSettingsText、readBoundedJsonFile。新增 readWorkspaceProfile、cloneOriginRepo、listHumanRepos、installedPanelAppUpdatedAt、readKnownMarketplaces、readInstalledPlugins、readCatalogPluginManifest。仍按域返回缺失值、空集合、null 或带原因的错误。普通读取拒绝叶子符号链接和特殊文件，打开后复核，最多上限加一，未超限的增长可完整读取。

**异步文本 2 处** 为面板 readRegistryUnlocked 和主题 readBoundedText（注册表及声明）。短读继续，跨块 UTF-8 一次解码。下表仅统计工具文件外的直接调用，避免嵌套重复。

| 接口 | 方法及边界 |
| --- | --- |
| readBoundedDescriptor 共 3 处 | pluginHookIntegrity 的本地 readBoundedRegularFile 仍检查规范路径、所属安装树和 dev/ino，区分缺失、错误及摘要。pluginCommandsLoader.readCommandFile 保留不可访问处理，readBoundedSkillFile 保留 FIFO 与大小诊断。 |
| readDescriptorInto 共 10 处 | turn-diff.readBounded 拒绝低于上限的增长。readSettingsHookSnapshot 和 readInstalledPluginSnapshot 保留父链、来源、单链接、前后身份与摘要。recovery.readBytes 保留缺失及配置错误。ProfileExportReader.read、retainedPanelAppManifestSync 保留精确长度、目录和包校验。TranscriptRunCache.read、日志 readBounded、readManifest、readPublishedOutputHead 只按原定位长度读，保留戳、校验和及错误语义。 |
| readHandleInto 共 5 处 | readBoundedPackageFile、readAssetBytes 拒绝长度变化。readLocalManifest 与 skills/github.readBoundedFile 继续从零定位至上限加一。TranscriptRunCache.refresh 按初始长度读取，重验身份和旧前缀。 |

**继续保留或待接线的读法**

- CronStore.loadUnlocked 区分严格分块校验和旧容错分支。readOperationFile 复查单链接、时间和名称，GrantFile.read 有授权格式与缺失契约。ModelTraceStore.readStoredJson 验目录、身份和损坏元数据，iterateProfileReferences 对大小变化报错。这些可再评估只提取循环，外层不能直接通用化。
- sources 的 readSnapshot 和 collection-local.snapshot 分别保留解析预算预留、选择身份与读取许可。constrained-process/resources.read 对父链及授权重复核验。managed-runtime.readVerifiedFile、pluginTreeDigest.hashFile 涉及来源或流式摘要。npmTar.readExactly 指定非零偏移。没有扩大安装、运行时或授权边界。
- readSessionListState 按初始大小，readLastUserMessage、readTranscriptLastMessage、trigger-journal.latest、worker-integration.tail 和 RingFile 用尾部窗口。Read 工具 readSample、database.checkHeader、FileRunStore.appendJsonl 仅查前缀或尾字节。输出存储的跨区读、旧前缀、屏障、修复、迁移、覆盖、原型以及 transcript 追加、归档审计、历史按范围消费各有位置、凭据及截断要求。
- 后续需核查 **检查大小后仍读到 EOF** 的独立入口。包括 Chat delivery-queue、Desktop project-store 的同名局部 readBoundedRegularFile，CronStore 非严格加载，插件 installer/preview 的 listSkills、assertCcMcpPreviewComplete 和 installFromNpm.verifyExtractedPackage。静态识别只说明函数内分离检查和读取，需结合调用方的私有暂存目录和外部可变性再测。暂未改跨包、安装与授权契约。

### 标记、日期、TCP 与 D15

- 先跑历史格式与变更失效测试，再让缓存直接引用 transcriptAuditStamp。原 dev、ino、mode、size、mtimeNs、ctimeNs 顺序、冒号分隔不变。chmod、同长回写、时间回拨、旧归档前缀与接纳重读组合，合并前后均 22 项通过。输出日志的五字段继续省略 mode，七个生产模块及两个原型模块使用原标记模块。插件来源另含 nlink，不能混用。
- 前次 Desktop 用时钟夹具写实际本地日志，Asia/Singapore 与 America/Los_Angeles 各 4 项通过。当地 12 月 30 日 23:59:59 到次日 00:00:01 切到新文件，记录 t 分别跨 UTC 16:00 和 08:00，保留 Z。未改 Desktop。
- TCP 已删除。包、入口和脚本无 agent-server-tcp 引用，engine-bypass 和包边界复验。D15 的 `panel-app:job-hunt-hq` 及九个工具、审核快照、授权、安装均未改。后续见 B09a 文档 D15 小节，需配套版本、旧装回滚、逐项审核和撤权验证。未触碰外部面板仓。

## 日志复用的边界与回归

| 阶段 | 真实夹具及修复 |
| --- | --- |
| 前次同步追加 | 未优化时 12 次连续追加打开 12 次，轮换又打开已写段 2 次，重启重扫 21,045,250 字节。优化后分别为 1、0、0。只复用同一写者刚成功刷过正文及水位的正文描述符，模块上限 32 个，微任务清空，失败释放，退役段移出。Windows 或真实与有效 UID/GID 不同时不保留。独立读者、其他写者、锁、水位和清单均独立获取。延迟关闭失败发警告，不能回滚已刷盘的发布。 |
| 前次接纳值 | 仅自有且已经为 0600 的锚文件跳过重复 fchmod。去掉 ctime 变化后，第一版完整 98 暴露热写者接受被改动的接纳 hash，原版和优化版的单独回归也都失败。修复后比较原接纳值，允许真实侧文件水位推进。元数据曾在 1 MiB 检查后再按新长度分配，实际读取 1,052,672 字节。改按已检查长度分配，读完复验。 |
| 本次暂存归属 | 独占创建碰撞的旧测试不能证明创建后仍拥有同名文件。刷盘失败、正常发布前、共享冲突重试三处换入另一个真实文件，首跑 0 过 3 败，分别发生误删和两次错误发布。用 `isStagedFile` 在操作前核对普通文件和设备、inode，关闭错误不能触发二次 close。日志、互斥、Profile、面板及主题组合 101 过。 |
| 本次归属与水位 | 修改或移除会话绑定、水位单独前移、同序号错偏移、读页时切换覆盖归属、刷盘时替换锚/活动段/水位或同长损坏已发布前缀，首跑 9 败。现在读页首尾及写者重验时比较持久绑定。相同序号要求偏移及 hash 一致，水位超前必须重新核对已验证的正文边界。写完记录戳，刷盘后及写水位后检查路径和戳。水位也须仍是刷过的同一文件，缓存只承接已检查的戳。 |
| 本次固定块与最终读取 | 4 KiB 水位和 32 KiB 清单在检查后增长一字节，首跑 2 败，现检查最终长度。最终读取 state 时同长改写或换 inode，首跑 1 过 2 败，现用打开时的五字段戳对照读取后的命名文件。四文件定向合计 21 过，过滤 62，含原文件操作预算、同级写者、合法增长和批量刷盘失败。 |

每次追加仍取得状态锁，复查会话、修复标志、名称、身份、访问权、存储和水位。发生意外变化时拒绝发出游标，不尝试回滚已发生的 I/O。原锁只约束协作写者，路径校验与文件操作之间仍有时间窗口，文件戳受文件系统时间精度限制。恢复依赖持久文件、校验和及哈希链。未改变游标格式、保留容量、旧格式屏障和故障注入位置。

## 第 98 分片的前后对照

前批 B09a 首轮历史与保留故障分别用 58.29、41.68 秒，复跑 22.83、12.93 秒。另批 G 在 B06b 的单例探针报告 60.818 秒，其中 openSync 442 次合计 58.183 秒，fsync 432 次合计 47.84 毫秒。这些数据仅用于定位测量阶段。各探针覆盖范围不同，未与本树合并计数。

### 原样完整分片

守护入口为 `bun run test --shard 98`，48 个文件，每例 30,000 ms。表内除整组外均为毫秒。历史包括生成、写入、两路冷读和反向读取。保留故障包括真实写入、注入、恢复、重启与清理。每轮均保留，重复运行不累加通过数。本次三轮的 437 个用例名按重复次数逐项比对一致。

| 阶段 | 过 / 败 | 整组 s | 历史 / 保留故障 ms | 标准 / 密集正向 ms |
| --- | ---: | ---: | ---: | ---: |
| 前次 058c58c64 | 413 / 0 | 68.05 | 23214.31 / 14425.31 | 274.14 / 205.58 |
| 前次首版，水位回归失败 | 415 / 1 | 39.45 | 868.01 / 9803.56 | 171.37 / 158.44 |
| 前次修正接纳值 | 417 / 0 | 33.61 | 1033.32 / 9399.55 | 220.31 / 171.21 |
| 前次描述符上限 A | 420 / 0 | 42.40 | 1097.13 / 14979.29 | 282.69 / 219.82 |
| 前次描述符上限 B | 420 / 0 | 37.43 | 1143.82 / 11550.53 | 254.16 / 249.13 |
| 前次描述符上限 C | 420 / 0 | 37.82 | 960.49 / 12948.00 | 170.81 / 183.66 |
| 前次 2b8d2d223 ① | 421 / 0 | 62.26 | 1153.90 / 23416.10 | 239.26 / 233.07 |
| 前次 2b8d2d223 ② | 421 / 0 | 72.05 | 1635.39 / 21556.32 | 235.93 / 247.20 |
| 前次 2b8d2d223 ③ | 421 / 0 | 66.66 | 1659.30 / 19162.60 | 290.30 / 217.23 |
| 本次 78e67a000 ① | 437 / 0 | 87.89 | 2441.29 / 23960.36 | 821.94 / 333.83 |
| 本次 78e67a000 ② | 437 / 0 | 44.99 | 1228.97 / 15607.81 | 304.41 / 304.18 |
| 本次 78e67a000 ③ | 437 / 0 | 39.39 | 1371.35 / 10400.02 | 272.57 / 165.63 |

包括单例和计数轮在内，共核对 19 组分页输出。每组正文 8,141,439 字节，559 个工具结果，标准 27 页、密集 9 页，均为 **13,534 帧**。逐帧按顺序对 JSON 做 SHA-256，同轮两路完整摘要相等。每轮新会话有独立标识，跨轮不要求哈希相同。两路均强制冷校验，分别读取正文 17,600,299 和 18,397,363 字节。反向 8 页各 64 帧，每页读取 152,170 至 518,272 字节。逐轮完整摘要见本地 `resume/digests.tsv`。

本次原样分片的同轮摘要如下。

- `first-98`　`b7d8ac833533e11527030079b924422295319cafe63619075af1f8b62df2acb3`
- `verified-98`　`6fd3c3758a2f5860bfec615095201eb7698990fb1f01ae58ce04ab064c8a4531`
- `repeat-98`　`66d555c2fd24881a637c16427cff28bc06e8517cdabaad6ce423d821ef7819a0`

### 单例计数

用原守护 runner 按名称各跑一例，未修改测试负载。前次无插桩原始单跑为 21,770.04 / 18,146.43 ms。下表按 058c58c64 的 profile1、2b8d2d223 的 profile4 和本次 78e67a000 的 profile5 排列。计数覆盖正文、头、分段模块，后两轮还覆盖移入共用工具的读循环。计时含 JavaScript 包装和调度等待，未覆盖全部锁操作、旧解析器或目录清理内部调用。分段墙钟不等于某个系统调用独占的时间。

| 轮次 | 历史 / 保留故障 ms | 两例各自 openSync 次数 | 打开合计 ms | 两例各自 fsyncSync 次数 | 同步合计 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| profile1 | 17097.98 / 12330.38 | 659 / 2354 | 15997.68 / 6992.02 | 432 / 551 | 59.58 / 118.84 |
| profile4 | 3295.21 / 20589.08 | 448 / 1412 | 2382.01 / 12451.19 | 432 / 551 | 31.02 / 679.99 |
| profile5 | 5713.77 / 23193.14 | 448 / 1412 | 4080.62 / 16047.53 | 432 / 551 | 46.62 / 398.32 |

下表每格为 profile1 / profile5。打开与刷盘统计含失败尝试，读字节包含被计数的元数据。

| 阶段 | 墙钟 ms | 打开次数 | 打开 ms | 刷盘次数 | 读字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 历史准备 | 169.21 / 633.21 | 13 / 13 | 3.65 / 25.03 | 8 / 8 | 3761 / 3761 |
| 批间生成 | 3.48 / 2.38 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 212 批写入 | 16424.92 / 4062.02 | 426 / 215 | 15674.98 / 3293.33 | 424 / 424 | 6005 / 6005 |
| 标准正向 | 261.15 / 562.65 | 135 / 135 | 172.78 / 441.07 | 0 / 0 | 17909935 / 17909935 |
| 密集正向 | 189.08 / 384.42 | 45 / 45 | 116.86 / 283.44 | 0 / 0 | 18500575 / 18500575 |
| 反向八页 | 43.07 / 62.71 | 40 / 40 | 29.41 / 37.75 | 0 / 0 | 2748382 / 2748382 |
| 清理历史 | 6.56 / 5.7 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 保留准备 | 382.24 / 544.3 | 102 / 102 | 69.09 / 118.49 | 60 / 60 | 59148 / 59148 |
| 首次分段 | 293.13 / 440.74 | 78 / 72 | 98.42 / 115.49 | 54 / 54 | 235938 / 235938 |
| 66 次轮换 | 8040.69 / 4815.34 | 1452 / 594 | 5937.03 / 1278.3 | 396 / 396 | 4346628 / 4346628 |
| 六个失败点 | 600.18 / 183.26 | 100 / 22 | 473.72 / 55.89 | 21 / 21 | 197388 / 197388 |
| 旧格式拒绝 | 41.35 / 182.08 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| 首次恢复 | 1131.37 / 15265.76 | 186 / 186 | 126.75 / 14067.38 | 0 / 0 | 1431571724 / 1431571724 |
| 重启及追加 | 1177.22 / 315.55 | 246 / 246 | 159.73 / 257.55 | 20 / 20 | 1431655040 / 558998 |
| 再读游标 | 481.97 / 579.54 | 190 / 190 | 127.28 / 154.43 | 0 / 0 | 505568932 / 505568932 |
| 保留清理 | 181.56 / 865.28 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |

- 历史的 212 批写入中，正文读写打开 212 → 1 次，累计 15,227.89 → 19.59 ms。水位仍打开 212 次，432.60 → 3,250.82 ms。正文和水位各写 212 次，分别为 8,141,168 和 868,352 字节，每批仍有两次刷盘，合计 424 次，59.44 → 46.38 ms。整例计数另含准备阶段的 8 次刷盘。
- 保留故障仍有六份夹具，每份连续写 12 次 15 MiB 文本，再分别在第 1 到 6 个同步点注入失败。轮换时段文件的只读打开次数 858 → 66 次，注入阶段 72 → 0 次。轮换阶段仍向段文件写入 1,389,004,992 字节，仍有 396 次同步。校验旧版拒绝、原锚 inode、已保留游标和重启追加的断言均在。
- 首次恢复仍从段文件读取 1,431,095,496 字节，随后重启时重复读取从同样多降至 0，后续游标再读仍为 505,092,704 字节。首次恢复的 144 次段文件打开耗时依次为 87.42、11,002.35、13,977.19 ms。可重复确认的是减少了重复打开和重扫字节。**未证明保留故障整体加快，也未定位历史超时的唯一根因。** 下次应在目标 CI 及 Windows 保留原预算，记录首次和重复打开分布、段大小、刷盘和清理时长。这里不据单次通过关闭稳定性问题。

## 验证与失败记录

- 本次 `bun run typecheck` 内的完整构建及工作区检查通过，`typecheck:tests` 覆盖 Host、Link。变更文件 Prettier、修复文件 ESLint、全仓 lint、lint:baseline 均通过，81 个已知警告。Web 构建保留包体积提示。engine-bypass、test-shards、workflow-test-paths 及守护 runner 自检通过，覆盖 2,968 个测试文件、最大进程 57 文件、239 条工作流字面路径。architecture-budgets、engine-bypass-guard、package-boundaries、scheduler-unique 合计 33 过。
- **额外扫描仍有错误。** 临时将 Core 测试与 bun-types 一起交给 tsc，前次 B09a 对照和 2b8d2d223 均为 18 条。接手后初次把配置放到副本外，未解析到 Node 类型。按前次同一配置在临时副本根复测，仍报 18 条，去掉行列号的诊断全文与 B09a 一致。Web/Bun 类型 7、面板快照 5、原日志测试 5、主题 1。未改类型配置或扩大排除。
- 前次独占暂存冲突 6 过 3 败，关闭与换名 0 过 4 败，修正后组合 91 过。有界读增长 1 过 8 败，修复后 9 过。Hook 来源替换首测 45 过 1 败，原 inode 被移除先触发单链接拒绝，改为保留原件再换入另一 inode，扩展组合 78 过。早期两处 finally 显式抛错使 lint 失败，拆开严格和尽力清理后通过。
- 前次分片 23 首轮 387 过 6 败，次轮 389 过 4 败，涉及解析临时目录和夹具可执行权限。分片 95 首轮 341 过 29 败，涉及临时 file Git、本地脚本与 zip。仅修正隔离环境后原样通过。原始问题见前次 checks 和 diagnostics。本次接手先补齐 17、22、23、54、95、96、99，未计入下表。上文的红测、按名称过滤、独立夹具和额外扫描也不计入正式分片。

### 最终代码树完整分片

按 `bun run test --shard <索引>` 串行运行。表内每个索引仅取本次最后一轮已完成的原样分片。

| 分片 | 文件 | 通过 | 失败 | 跳过 | 整组 s |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 13 | 46 | 377 | 0 | 0 | 5.100 |
| 17 | 48 | 508 | 0 | 0 | 25.570 |
| 22 | 48 | 454 | 0 | 0 | 14.030 |
| 23 | 39 | 393 | 0 | 0 | 26.680 |
| 54 | 32 | 248 | 0 | 0 | 11.080 |
| 95 | 45 | 370 | 0 | 0 | 15.330 |
| 96 | 8 | 86 | 0 | 0 | 0.923 |
| 98 | 48 | 437 | 0 | 0 | 39.390 |
| 99 | 13 | 267 | 0 | 0 | 11.130 |

合计 **3,140 过，0 败，0 跳过**。

## 本地提交及验收边界

| 提交 | 改动 |
| --- | --- |
| `95c95f10b` | 日志接纳重验、短时复用、重扫和临时名 |
| `bf8d02fda` | 同步独占暂存与三个严格写者 |
| `f9c46dcf1` | 面板和主题共用异步发布 |
| `35d9a7ee3` | 读取预算、短读和域内复验 |
| `3fa4a3744` | 六字段 transcript 标记和定位读取 |
| `aa5f6d50f` | 防止替换错误临时文件，关闭写句柄后发布 |
| `e32d51923` | 描述符上限、身份与同步异常释放 |
| `8bd3f9297` | 严格及尽力清理分别处理 |
| `c5a2b88fe` | 本地面板和技能文件定位循环 |
| `2b8d2d223` | 日志元数据增长保护和两个固定块读循环 |
| `9ebbfad0f` | 接续修复暂存换名、清理与每次替换重试 |
| `78e67a000` | 接续修复会话绑定、实时状态、水位、固定块和刷盘期间的复验 |

先带入 B09a，再按表中顺序集成本组，交接文档另提。合并候选仍需复跑受影响分片和正式 CI。未执行整套 CI、分片 6、旧 external-session 验收、真实代理或模型、登录 shell、第三方服务、真实账号、浏览器或用户数据操作。未改通用引擎、Goal、手机、审批、D15 面板声明、跨仓配套、总清单、工作流、预算或锁文件。签名包、装机、真实宿主和跨平台验收另留。仅本地提交，未推送、开 PR、合入主线或发布。
