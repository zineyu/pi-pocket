# TODO

## Pi Pocket v2

- Ticket 01 的登录/多用户范围已按用户决定移除（无 login、accounts、sign-in links、`/api/me`，仅 CSRF + 设置）。后续 Ticket 02 与 Ticket 15 仍提到 `AuthService` 和首次启动登录链接，实施前需按该决定调整范围。
- v2 Web 初始连接存在小窗口：bootstrap 请求完成到 WebSocket 建立之间 emit 的持久事件可能漏掉（`App.tsx` 创建 sync client 时尚未拿到 `bootstrap.latestSeq`）。后续可把 bootstrap `latestSeq` 作为 `initialSeq` 或延迟建连，并给 `apps/web/src/lib/{ws,sync}.ts` 补单测。
- v2 `DurableRunner` 当前只有实例内 `#running`/`#inflight` 锁；若同一 `pocket.db` 被多个 runner 实例或进程同时打开，需要增加原子任务领取/租约机制。
- v2 `TurnQueue` 的 `session_queue` 未在服务启动时恢复 drain（崩溃重启后遗留排队项需要手动再提交才会被处理）；`steer` 目前按 FIFO 与 `followUp` 同序处理，尚未实现抢占语义。后续可在 `createPocketServer` 中调用队列恢复扫描并明确 steer 策略。
- v2 Ticket 05 后续可补：OAuth 登录流程与 account+model 双层 limit gate 同时关闭的集成测试；`/providers/login/:flowId/*` 历史别名路由可在后续收口到 `/api/auth/flows/:flowId/:action`。
- v2 Ticket 06 的 `/compact` 斜杠命令目前仅提示未开放，等待 Ticket 08 接入压缩端点；Web 生产包仍可考虑按需语言包或路由分包进一步缩小首屏体积。
- v2 Ticket 06 的 Theme 测试目前是 token 对比度与断点静态检查，后续可补真实浏览器（390px/1280px）的布局与截图回归。
- v2 Ticket 06 已新增 GET `/sessions/:id/queue` 与 `session_queue.position` 迁移，但 Web 尚未在选中会话时回填初始 queue（避免异步 hydrate 覆盖打开的撤销/重排）；刷新后已有排队项要等下一条 `queue.updated` 事件或本地操作才显示，后续可加版本号安全的初始 hydrate。
- v2 Web 的活动运行状态（`activeRuns`）和 run 错误也只来自非持久 WS 事件；刷新/重连后若 run 仍在进行，界面可能不显示 Stop/Interrupt 或 streaming 状态，直到下一条 `run.delta`/`run.finished`；后续可在 bootstrap 或新快照事件中恢复活动 run。
- v2 Ticket 07 InboxService 目前先检查 session 存在再校验 envelope；外部投递在 `agent.submit` 失败或并发同 key 时可能已消耗 rate-limit hit（可改为提交失败返还或幂等预留后计数）；未传 `source` 时按 tag 共用限流桶；`SlidingWindowLimiter` 的 `BEGIN IMMEDIATE` 假设当前 SQLite 连接没有外层事务。
- v2 Ticket 08 的 `messages_fts` 直接索引原始 `content_json`（会命中 JSON 键名等不可见字段）；`transcript_read` 范围超过 100 条时静默截断，后续可在结果中标注截断或改存纯文本索引。
- v2 Ticket 11 背景任务的原始日志文件当前无磁盘上限（输出 API 与报告尾部有界）；Windows 下进程组终止仅调用 `child.kill()`，子孙进程清理未验证；删除会话的服务层直调不会自动中止挂起的审批调用（HTTP DELETE 路由已先 abort）。
- v2 Ticket 12 统一 WatchService 当前是轮询骨架：PR/Repo 事件先全部投递（未套用 v1 的 fromWriter/mentionsPi 作者过滤与每类事件细粒度状态机），后续可补；schedules 的 held/rate_limited 重试使用注入时钟，外部测试时钟若固定会让该路径持续同点重试（内部投递不会触发）。
- v2 Ticket 14 RuntimeManager 全局交换锁覆盖整个 populate/swap/rollback，保证回滚串行正确但不同 runtime 的下载也会串行（可改为 per-id 锁提升并发）；PiP 会话仅按标题 `PiP Assistant · <userId>` 查找，用户手动同名会话可能被误认、重命名后下次会新建（可在 sessions 增加 pip 所有者标记）；安装路径仅检查直接父目录符号链接，未检查祖先目录；RuntimesPanel 仅在 voice 功能开启时显示入口。
- v2 Ticket 13 surface 校验较 v1 略宽松（Image/Button URL 仅基本约束，表列未覆盖全部 prop 限制）；artifact 旧版本下载沿用当前 mime（表无每版本 mime 列）；BrowserPanel 仅暴露 click 与文本/按键输入，move/down/up 指针动作仅服务端可用。真实 Chromium 启动路径仅静态审查/无头可用注入 CDP，未在 CI 启动真实浏览器。
- v2 Ticket 06 的 `Transcript` 目前直接使用 `@tanstack/solid-virtual` 重新导出的 core `Virtualizer` 并在 `onMount` 后手动接入，因为当前 `@tanstack/solid-virtual@3.14.4` 的包装会在元素插入文档前以 0×0 尺寸绑定 `ResizeObserver`；升级该依赖后可重新评估是否回到 `createVirtualizer`。
- v2 Ticket 15 `OwnerAccessService` 在 `listen()` 成功前就持久化首次 token 哈希：若首次启动失败或打印的链接未使用即丢失，明文 token 无法再次签发。`pocket_owner` cookie 未在 `/api/*` 或 `/ws` 上强制校验（符合 Ticket 01 的免登录覆盖），owner sign-in 目前只负责一次性交换与设置 cookie。
- v2 Ticket 15 的 2 秒强制退出定时器在挂起的 HTTP/WebSocket 连接拖慢 `server.close()` 时可能跳过 SQLite WAL checkpoint；必要时可延长超时或让 `close()` 先主动终止连接。E2E 通过 `e2e/server.ts` 直接启动源码服务，未端到端覆盖打包后的 `bin` 启动器（符号链接 bin 行为由回归测试和手工检查覆盖）。
