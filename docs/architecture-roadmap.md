# Pi Pocket 架构演进路线图：目标状态与实现路径

本文档记录 Pi Pocket 在文件组织与代码封装方面的现状诊断、架构决策（ADR）、最终目标状态以及分阶段演进路径，作为后续重构与模块治理的统一参考。

> 相关文档：[AGENTS.md](../AGENTS.md)（安全编辑与验证规范）、[docs/index.md](index.md)（文档索引）、[types/pocket.d.ts](../types/pocket.d.ts)（公开扩展 API 契约）。

---

## 进度与交接追踪（Progress & Handoff）

每次完成一个独立切片并提交到 `jj` 后更新本表，便于其他 Agent 接手时快速定位当前状态与下一步入口。

| 批次                             | 状态   | 内容摘要                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 关键指标变化（基线 → 当前）                                                                                                                                               |
| :------------------------------- | :----- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Phase 0**                      | 已完成 | 新增 `scripts/check-arch.mjs`（`npm run check:arch`）与 `test/docs-contract.test.ts`（锁定 41 个文档定义）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | 基线建立：`126` 顶层 / `60` cycles / `2` SCCs / `4,603`L `app.ts` / `70` `PocketApp` refs / `51` `HttpError` refs                                                         |
| **Phase 1A**                     | 已完成 | 新增 `AppError` 与 `src/server/http/errors.ts` 映射，首批迁移 15 个核心文件至 `AppError`，补齐 `test/errors.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `httpErrorOutsideHttp`: `51` → `36`                                                                                                                                       |
| **Phase 1B**                     | 已完成 | 下沉 `app.ts` 中的 `readGitHeadSync`（至 `git.ts`）与 subagent 状态统计/裁剪助手（至 `subagent-runs.ts`），补齐 `test/subagent-runs.test.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `appLines`: `4,603` → `4,467`                                                                                                                                             |
| **Phase 1C**                     | 已完成 | 窄 `Deps` 接口试点：`worktree-inventory.ts` 与 `worktree-auto-cleanup.ts` 改为结构化 `Deps` 接口并脱离 `PocketApp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `pocketAppRefs`: `70` → `68`；`serverCycles`: `60` → `58`                                                                                                                 |
| **Phase 1D-1**                   | 已完成 | `background.ts` 改为 `BackgroundTasksDeps` 接口并脱离 `PocketApp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `pocketAppRefs`: `68` → `67`；`serverCycles`: `58` → `57`                                                                                                                 |
| **Phase 1D-2**                   | 已完成 | `extension-request.ts` 与 `linked-sessions.ts` 改为结构化 `Deps` 接口并脱离 `PocketApp`（并顺带修复 `linked-sessions.ts` 重试判定兼容 `AppError("conflict")`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `pocketAppRefs`: `67` → `65`；`serverCycles`: `57` → `55`                                                                                                                 |
| **Phase 1D-3**                   | 已完成 | 再迁移 12 个核心文件从 `HttpError` → `AppError`（`pending-approvals`、`pip`、`auth`、`upload-content`、`shell`、`extension-compaction`、`extension-request`、`extension-sessions`、`repo-watches`、`themes`、`watches`、`app/owner-settings`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `httpErrorOutsideHttp`: `36` → `24`                                                                                                                                       |
| **Phase 1E-1**                   | 已完成 | 扩展捕获点兼容 `AppError.code`，并再迁移 12 个核心文件从 `HttpError` → `AppError`（`surfaces/*`、`inbox`、`upload-references`、`providers`、`custom-providers`、`extension-commands`、`session-cleanup`、`memory`、`schedules`、`hooks`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `httpErrorOutsideHttp`: `24` → `12`                                                                                                                                       |
| **Phase 1E-2**                   | 已完成 | 迁移最后 11 个非 HTTP 核心文件与 `errors.ts`（`ChooseModelError extends AppError`）至 `AppError`；`check-arch.mjs` 排除 HTTP 入口 `http.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `httpErrorOutsideHttp`: `12` → `0`（累计 `51` → `0`）                                                                                                                     |
| **Phase 1F-1a**                  | 已完成 | 消除全部 6 条非 `app.ts` 循环依赖与 `themes.ts -> http/io.ts` 越层依赖（`LOCAL_CLASSIFIER_SPEC`、`opened`、`InboxDelivery`、`ApprovalRequestLike`、`SubmitRequest`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `serverCycles`: `55` → `49`；`serverSccCount`: `2` → `1`                                                                                                                  |
| **Phase 1F-1b**                  | 已完成 | 23 个低耦合模块（3 处注释 + 20 个 2–7 属性模块）脱离 `PocketApp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `pocketAppRefs`: `65` → `42`；`serverCycles`: `49` → `31`                                                                                                                 |
| **Phase 1F-2**                   | 已完成 | 17 个中等耦合模块（8–12 属性）改为结构化 `Deps` 接口并脱离 `PocketApp`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `pocketAppRefs`: `42` → `25`；`serverCycles`: `31` → `15`                                                                                                                 |
| **Phase 1F-3a**                  | 已完成 | 8 个核心模块（13–15 属性：`providers`、`schedules`、`watches`、`commands/fork`、`commands/queue`、`commands/sessions`、`transcript-recall`、`workspace`）脱离 `PocketApp`，并在 `app.ts` 补齐显式字段类型标注避免 TS7022                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `pocketAppRefs`: `25` → `17`；`serverCycles`: `15` → `7`                                                                                                                  |
| **Phase 1F-3b**                  | 已完成 | 拆解最后 8 个非 HTTP 模块（`running`、`alerts`、`session-cleanup`、`app/owner-settings`、`room`、`commands`、`pip`、`app/host-factory`），清零全部服务端循环依赖并收口 Phase 1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `pocketAppRefs`: `17` → `9`（仅剩 `main.ts` 与 8 个 `http/*`）；`serverCycles`: `7` → `0`；`serverSccCount`: `1` → `0`                                                    |
| **Phase 2.1**                    | 已完成 | 迁移 18 个基础设施模块与 `heic-convert.d.ts` 至 `src/server/infra/`（将纯函数 `snippet` 下沉至 `fence.ts` 并由 `projection.ts` 重导出以保证零环），新增 `eslint.config.js` `infra/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `serverRootFiles`: `126` → `108`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                              |
| **Phase 2.2**                    | 已完成 | 迁移 11 个工作区与 Git 模块至 `src/server/workspace/`（`workspace`、`isolated-workspace`、`worktrees*`、`branches`、`git`、`github`、`files`、`file-policy`、`changes`），新增 `eslint.config.js` `workspace/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `serverRootFiles`: `108` → `97`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                               |
| **Phase 2.3**                    | 已完成 | 迁移 6 个产物/上传模块与 `guides/artifact-bridge.md` 至 `src/server/artifacts/`（含 `app/artifact-reads.ts`），更新 `BRIDGE_GUIDE` 路径并新增 `eslint.config.js` `artifacts/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `serverRootFiles`: `97` → `92`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.4**                    | 已完成 | 迁移 23 个模型/供应商/配额/分类器模块至 `src/server/models/`（含 `local-classifier/*` 与 `app/skills-context.ts`），新增 `eslint.config.js` `models/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `serverRootFiles`: `92` → `72`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.5**                    | 已完成 | 迁移 12 个执行与后台任务模块至 `src/server/execution/`（`background`、`processes`、`shell`、`deadline`、`job-supervision`、`schedules`、`goals`、`watches`、`repo-watches`、`hooks`、`when`、`running`），新增 `eslint.config.js` `execution/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `serverRootFiles`: `72` → `60`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.6**                    | 已完成 | 迁移 5 个个人助手与记忆召回模块至 `src/server/assistant/`（`pip`、`pip-compact`、`assistant-turns`、`memory`、`transcript-recall`），新增 `eslint.config.js` `assistant/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `serverRootFiles`: `60` → `55`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.7**                    | 已完成 | 迁移 5 个多 Agent 协作模块至 `src/server/orchestration/`（`linked-sessions`、`subagent-runs`、`stall-facts`、`extension-sessions`、`extension-compaction`），新增 `eslint.config.js` `orchestration/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `serverRootFiles`: `55` → `50`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.8**                    | 已完成 | 迁移 23 个核心对话模块与 `commands/`（共 29 个文件）至 `src/server/conversation/`（`commands/`、`commands`、`room`、`projection`、`transcripts`、`compaction`、`compaction-evidence`、`session-compact`、`session-cleanup`、`entry-format`、`entry-presentation`、`requests`、`resend`、`inbox`、`attribution`、`seen`、`turn-notes`、`pending-approvals`、`titles`、`conversation-usage`、`export`、`hidden`、`alerts`、`reveal`），新增 `eslint.config.js` `conversation/` 边界规则                                                                                                                                                                                                                                                                                                                              | `serverRootFiles`: `50` → `27`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.9a**                   | 已完成 | 迁移 11 个扩展宿主模块（含 `app/host-factory.ts`）至 `src/server/extension-host/`（`host`、`reload`、`extension-web`、`extension-points`、`extension-commands`、`extension-request`、`extension-settings`、`extension-document-imports`、`dropin-config`、`tool-schema`、`host-factory`），同步修正 `extension-document-imports.ts` 中 `package.json` 相对 URL 并新增 `eslint.config.js` `extension-host/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                | `serverRootFiles`: `27` → `17`；`serverCycles`: `0`；`serverSccCount`: `0`                                                                                                |
| **Phase 2.9b**                   | 已完成 | 迁移 13 个微内核模块（含 `app/owner-settings.ts`，移除空的 `src/server/app/`）至 `src/server/kernel/`（`app`、`app-events`、`config`、`auth`、`secrets`、`errors`、`paths`、`versions`、`build`、`timing`、`folder-favorites`、`project-model`、`owner-settings`），同步修正 `config.ts` 中 `APP_ROOT` 相对 URL、更新 `test/agent-messages.test.ts` 源码断言路径，并新增 `eslint.config.js` `kernel/` 边界规则                                                                                                                                                                                                                                                                                                                                                                                                     | `serverRootFiles`: `17` → `5`（仅剩 `main.ts`、`docs.ts`、`http.ts`、`browser.ts`、`themes.ts`）；`serverCycles`: `0`；`serverSccCount`: `0`                              |
| **Phase 3.1**                    | 已完成 | 拆分 `models/local-classifier.ts` 纯窗口化与截断核心至 `src/server/models/local-classifier/windows.ts`（`buildTokenWindows`、`truncateTokenIds`、`prioritizeEndpoints`），保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `largeServerFileCount`: `14` → `13`（`local-classifier.ts`: `1,509`L → `1,346`L）                                                                                         |
| **Phase 3.2**                    | 已完成 | 拆分 `models/limit-gate.ts` 纯策略与错误描述核心至 `src/server/models/limit-gate-policy.ts`（`LimitTuning`、`DEFAULT_TUNING`、`WaitView`、`describeLimit`、`span`、`failure`、`recordResponse`、`NO_WAIT`/`noWait`），保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `largeServerFileCount`: `13` → `12`（`limit-gate.ts`: `1,586`L → `1,288`L）                                                                                               |
| **Phase 3.3**                    | 已完成 | 拆分 `workspace/worktree-auto-cleanup.ts` 状态与类型至 `src/server/workspace/worktree-auto-cleanup-state.ts`，拆分 `workspace/worktree-inventory.ts` 底层 Git/锁/大小巡检至 `src/server/workspace/worktree-inventory-inspect.ts`，保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `largeServerFileCount`: `12` → `10`（`worktree-auto-cleanup.ts`: `1,578`L → `1,394`L；`worktree-inventory.ts`: `1,889`L → `1,012`L）                                      |
| **Phase 3.4**                    | 已完成 | 拆分 `conversation/session-compact.ts` 纯序列化与提示构建至 `src/server/conversation/session-compact-serialize.ts`，拆分 `conversation/session-cleanup.ts` 磁盘/保留策略辅助至 `src/server/conversation/session-cleanup-policy.ts`，保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `largeServerFileCount`: `10` → `8`（`session-compact.ts`: `1,664`L → `550`L；`session-cleanup.ts`: `1,691`L → `1,412`L）                                                  |
| **Phase 3.5**                    | 已完成 | 拆分 `assistant/pip.ts` 为 `pip-format.ts`、`pip-model-guard.ts`、`pip-checkout.ts`、`pip-read.ts`；拆分 `assistant/transcript-recall.ts` 纯索引/脱敏/校验核心至 `src/server/assistant/transcript-recall-core.ts`，保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `largeServerFileCount`: `8` → `6`（`pip.ts`: `2,032`L → `1,439`L；`transcript-recall.ts`: `2,693`L → `1,472`L）                                                           |
| **Phase 3.6**                    | 已完成 | 按平台拆分 `execution/processes.ts` 为 `processes-shared.ts`、`processes-posix.ts`、`processes-windows.ts`；拆分 `execution/background.ts` 为 `background-core.ts`、`background-logs.ts`、`background-tell.ts`、`background-turns.ts`、`background-stop.ts`、`background-watch.ts`，保持原有导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `largeServerFileCount`: `6` → `4`（`processes.ts`: `2,103`L → `34`L；`background.ts`: `3,119`L → `1,488`L）                                                               |
| **Phase 3.7**                    | 已完成 | 拆分 `extensions/subagents.ts` 为 `subagents/reporter.ts` 与 `subagents/stall-watch.ts`；拆分 `extensions/antigravity.ts` 为 `antigravity/cli.ts` 与 `antigravity/viewer-helpers.ts`；拆分 `orchestration/linked-sessions.ts` 为 `linked-sessions-core.ts`、`linked-sessions-delivery.ts`、`linked-sessions-read.ts`、`linked-sessions-manage.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `largeServerFileCount`: `4` → `1`（`subagents.ts`: `2,353`L → `665`L；`antigravity.ts`: `2,986`L → `1,484`L；`linked-sessions.ts`: `3,144`L → `1,394`L）                  |
| **Phase 3.8**                    | 已完成 | 拆解 `kernel/app.ts`（`PocketApp` 组合根）为 `app-types.ts`、`app-commits.ts`、`app-clients.ts`、`app-sessions.ts`、`app-open.ts`、`app-close.ts`、`app-wiring.ts`、`app-deps.ts`，并同步更新 `test/agent-messages.test.ts` 源码契约断言                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `largeServerFileCount`: `1` → `0`；`appLines`: `4,467` → `947`（`-78.8%`）；`serverCycles`: `0`；`serverSccCount`: `0`；`pocketAppRefs`: `9`；`httpErrorOutsideHttp`: `0` |
| **Phase 4 (Structure & Naming)** | 已完成 | **服务端**：将 `http.ts`/`browser.ts`/`themes.ts` 归入同名目录 `index.ts`；将 `kernel/app/`、`execution/background/`、`execution/processes/`、`assistant/pip/`、`orchestration/linked-sessions/`、`workspace/worktrees/`、`conversation/commands/`、`models/local-classifier/` 家族收敛为子目录（保留 `kernel/app-events.ts` 为跨域事件总线）；去除目录内重复前缀并统一路由命名为 `*-routes.ts`。**前端**：提取 `web/sessions/message-gist.js` 消除全部 2 条循环依赖；按界面域分组归入 `core/`、`sessions/`、`transcript/`、`composer/`、`pip/`、`panels/`、`sheets/`、`styles/` 并修正易混命名（`theme-palettes.js`、`model-picker.js`、`pocket-models.js`）。**测试**：辅助模块归入 `test/support/`，测试按域归入 `test/{server,web,extensions,launcher}/`，重命名晦涩测试文件并更新 `scripts/test.mjs` 递归发现 | `serverRootFiles`: `5` → `2`；`serverCycles`: `0`；`webRootFiles`: `121` → `2`；`webCycles`: `2` → `0`；`appLines`: `944`                                                 |
| **Phase 4.1**                    | 已完成 | 拆分 `web/core/ui.js`（2,537L）为无环模块 `format.js`、`primitives.js`、`markdown.js`、`sheet.js` 及薄聚合导出入口 `ui.js`（81L），保持导出 API 完全兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `largeWebFileCount`: `9` → `8`（`ui.js`: `2,537`L → `81`L）；`webCycles`: `0`                                                                                             |
| **Phase 4.2**                    | 已完成 | 拆分 `web/transcript/activity.js`（`activity-steps.js`）、`web/transcript/index.js`（`items.js`）、`web/transcript/diff.js`（`diff-view.js`），保持导出 API 完全兼容，清零 `web/transcript/` 大文件                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | `largeWebFileCount`: `8` → `5`（`activity.js`: `682`L；`index.js`: `1,232`L；`diff.js`: `960`L）；`webCycles`: `0`                                                        |
| **Phase 4.3**                    | 已完成 | 拆分 `web/pip/index.js`（1,780L）为无环 DAG `state.js` ← `panel-parts.js` ← `index.js`（538L），并拆分 `web/sessions/running-board.js`（1,769L）为 `running-timeline.js` ← `running-board.js`（1,108L），保持全部公开导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `largeWebFileCount`: `5` → `3`（`pip/index.js`: `538`L；`running-board.js`: `1,108`L）；`webCycles`: `0`                                                                  |
| **Phase 4.4**                    | 已完成 | 拆分 `web/panels/extension-ui.js`（3,298L）为 6 文件无环 DAG：`extension-spec.js` ← `extension-guard.js` ← `extension-state.js` ← `extension-slots.js` ← `extension-api.js` ← `extension-ui.js`（789L），保持全部公开导出与启动副作用注册不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `largeWebFileCount`: `3` → `2`（`extension-ui.js`: `789`L）；`webCycles`: `0`                                                                                             |
| **Phase 4.5**                    | 已完成 | 拆分 `web/composer/index.js`（2,725L）为 5 文件无环 DAG：`helpers.js` ← `parts.js` / `input-edits.js` / `keys.js` ← `index.js`（1,351L），保持全部公开导出与 `composer` 槽位注册不变                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `largeWebFileCount`: `2` → `1`（`composer/index.js`: `1,351`L）；`webCycles`: `0`                                                                                         |
| **Phase 4.6**                    | 已完成 | 拆分 `web/sessions/sessions.js`（4,376L）为 6 文件无环 DAG：`session-groups.js` ← `session-row.js` ← `rail.js` / `session-selection.js` / `session-list-chrome.js` ← `sessions.js`（1,484L），保留 `Drawer` 在 `sessions.js` 内并保持全部 20 个公开导出兼容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `largeWebFileCount`: `1` → `0`（`sessions.js`: `1,484`L）；`webCycles`: `0`                                                                                               |

**下一接手点**：服务端与前端的全部 >1,500 行大文件均已拆分清零（当前 `npm run check:arch` 棘轮基线：**`2` 顶层** / **`0` cycles** / **`0` SCCs** / **`0` large server files** / `944`L `kernel/app/index.ts` / **`9` `PocketApp` refs** / **`0` `HttpError` refs**；`web/` **`2` 顶层** / **`0` cycles** / **`0` large web files**）。架构路线图 Phase 0–4.6 已全部完成。

**已知基线测试提示**：在当前环境全量并发 `npm test` 下存在 3 个单跑仍复现的既有失败（`test/server/watch-tree.test.ts:73`、`test/web/mobile-ui.test.ts:207`、`test/web/transcript-reading-ui.test.ts:175`）及 2 个高负载并发抖动（`test/server/limit-gate.test.ts`、`test/web/composer-ui.test.ts`，单跑通过）。验证变更时请对受影响测试做定向或单跑确认。

---

## 1. 现状诊断与架构决策（ADR）

### 1.1 量化基线

当前仓库约 **316,705 行代码（619 个源码/样式/测试文件）**：

| 目录 / 范围                    | 文件数 | 代码行数 | 说明                                   |
| :----------------------------- | -----: | -------: | :------------------------------------- |
| `src/server/`（顶层平铺）      |    127 |   71,232 | 业务域服务、OS 基础设施、纯工具混杂    |
| `src/server/extensions/`       |     63 |   34,835 | 内置热重载扩展（含资源与子模块）       |
| `src/server/http/`             |     16 |    4,589 | HTTP/SSE 传输适配器                    |
| `src/server/surfaces/`         |     13 |    4,189 | 交互卡片子域                           |
| `src/server/commands/`         |      6 |    3,323 | 命令子模块                             |
| `src/server/browser/`          |      9 |    2,785 | 浏览器控制子域                         |
| `src/server/app/`              |      4 |    1,325 | 从 `app.ts` 拆出的少量装配辅助模块     |
| `src/server/local-classifier/` |      2 |      977 | 本地分类器子模块                       |
| `src/server/themes/`           |      3 |      619 | 主题子模块                             |
| `src/launcher/`                |      7 |    2,838 | 启动器与进程看门狗                     |
| `web/`（顶层平铺）             |    134 |   91,344 | 前端原生 ESM 模块（148 个 `.js` 总计） |
| `web/sheets/`                  |     28 |   13,525 | 弹层/设置面板                          |
| `web/themes/`                  |      4 |    1,900 | 主题样式资源                           |
| `test/`                        |    202 |   79,694 | Vitest 单元与集成测试                  |
| `types/`                       |      1 |    3,530 | `types/pocket.d.ts` 公开契约           |

服务端共有 **215 个非 `.d.ts` 的 TypeScript 文件**，依赖与耦合统计如下：

- **模块扇出 Top 5**：`app.ts` (77)、`host.ts` (23)、`commands.ts` (19)、`pip.ts` (18)、`http/conversation-routes.ts` (17)。
- **模块扇入 Top 5**：`errors.ts` (80)、`app.ts` (67)、`docs.ts` (58)、`config.ts` (54)、`host.ts` (43)。
- **循环依赖**：服务端 **60 条**；前端 `web/` **2 条**。
- **跨层耦合分布（占 215 个服务端 `.ts` 文件比例）**：
    - `@earendil-works/pi-durable`：97 个（45%）
    - `PocketApp` 类型/实例引用：70 个（33%）
    - `node:fs`：67 个（31%）
    - `HttpError`：65 个（30%）
    - `@earendil-works/pi-ai` / `pi-coding-agent`：55 个（26%）
    - `node:child_process`：14 个（7%）

### 1.2 核心结构性痛点

1. **巨型上帝对象与双向循环依赖**
    - `src/server/app.ts` 共 **4,603 行**，`PocketApp` 持有 **54 个公开 `readonly` 属性、66 个私有字段、114 个公开方法/getter、52 个私有方法**。
    - 它同时承担装配根（Composition Root）、Service Locator 与具体业务逻辑（如 Git HEAD 读取、Subagent 状态统计与裁剪、Session 列表聚合），导入 77 个模块又被 67 个模块反向导入，是 60 条循环依赖的核心枢纽。
2. **目录过度扁平，抽象层级混杂**
    - `src/server/` 根目录平铺 127 个文件，把业务域服务（如 `linked-sessions.ts` 2,997L、`background.ts` 3,066L）、OS 基础设施（如 `processes.ts` 2,103L、`sqlite-purge.ts`、`lock.ts`、`no-follow.ts`）和纯工具（`fence.ts`、`when.ts`、`entry-format.ts`）混在同一层级。
    - `web/` 根目录同样平铺 134 个文件，但循环依赖控制良好（仅 2 条），核心问题是体量集中于少数巨文件。
3. **传输层语义与全局持久化 Schema 穿透封装边界**
    - `HttpError`（`src/server/errors.ts`）被 65 个服务端文件（30%）直接使用，核心逻辑直接抛出 HTTP 状态码异常。
    - `src/server/docs.ts`（1,228 行）集中定义了 **41 个** `defineDoc` / `defineDocFamily`（另有 `extension-points.ts`、`extensions/session-tags.ts`、`extensions/agent-teams.ts` 各 1 个），被 58 个文件全局导入。
4. **核心与扩展职责边界不对称**
    - `src/server/background.ts`（3,066L）把主体逻辑放在核心，`src/server/extensions/background.ts`（389L）只是薄壳；而 `src/server/extensions/subagents.ts`（2,353L）与 `src/server/extensions/antigravity.ts`（2,986L）则把重度编排放在扩展侧，同时穿透依赖核心内部文件。
5. **超大单文件内“决策逻辑”与“副作用”混写**
    - `background.ts`、`linked-sessions.ts`、`transcript-recall.ts`、`pip.ts`、`worktree-inventory.ts`、`processes.ts` 等 >1,500 行文件将纯规则计算、格式化、状态判断与 `node:fs` / `child_process` / `pi-durable` 事务提交交织在一起，抬高了阅读与单元测试成本。

### 1.3 架构决策（ADR）

- **决策：不采用经典战术 DDD 四层样板重构，而是演进为「微内核 + 战略 DDD 限界上下文（模块化单体）+ Functional Core / Imperative Shell」。**
- **否定经典战术 DDD（`domain/ + application/ + infrastructure/ + interfaces/` 与 Entity / ValueObject / AggregateRoot / Repository 封装）的原因**：
    1. **复杂度类型不匹配**：Pi Pocket 是本地有状态 Agent Runtime 与系统编排器，核心复杂度在 OS 进程组/锁、Git worktree 状态、CDP 浏览器控制、SSE 流式投影、上下文压缩与崩溃幂等重放，强套 OOP 战术 DDD 只会产生贫血类与映射样板。
    2. **与 `pi-durable` 原子事务模型冲突**：45% 服务端文件直接参与跨文档原子提交（`Tx`）。引入 `Repository` 接口强行隔离 `pi-durable` 会破坏跨文档原子性，或退化为将 `Tx` 透传进所有接口的冗余抽象。
    3. **运行期与兼容性约束**：`docs.ts` 的 `kind` 是存量持久化数据契约，`src/server/extensions/*.ts` 依赖文件监听热重载，`types/pocket.d.ts` 是外部 drop-in 扩展稳定 API，休克式全面重写风险收益比极差。
- **保留与强化的既有优良基因**：
    - `pi-durable` 文档与原子事务（崩溃恢复与幂等重放）。
    - 微内核 + 热重载扩展机制（`host.ts` / `host-factory.ts` / `reload.ts`）。
    - 轻量化读写分离（`commands.ts` 写侧 + `room.ts` / `projection.ts` 读侧投影）。
    - 已经自然出现的子域目录（`browser/`、`surfaces/`、`themes/`、`commands/`、`local-classifier/`、`app/`、`http/`）。

---

## 2. 最终目标状态（Target End-State）

### 2.1 服务端目标目录蓝图（`src/server/`）

按**限界上下文 / 能力域**组织目录。小域保持单文件或少量文件；大域按「纯逻辑（policy/format）+ 状态协调（service）+ 本地文档（docs）」自然拆分，不强行凑齐四层目录。

```text
src/server/
├── main.ts                  # 服务启动入口（保持 bin/pi-pocket.js 与构建入口稳定）
├── docs.ts                  # 只读汇总 barrel：重导出并注册各域 defineDoc，保证兼容
├── kernel/                  # 微内核：装配根 PocketApp、AppEventBus、config、auth、secrets、
│                            #   errors（AppError）、paths、versions、build、timing、main-lifecycle、
│                            #   folder-favorites、project-model、app/owner-settings 等
├── conversation/            # 核心对话上下文：commands/、room、projection、transcripts、
│                            #   compaction、compaction-evidence、session-compact、session-cleanup、
│                            #   entry-format、entry-presentation、requests、resend、inbox、
│                            #   attribution、seen、turn-notes、pending-approvals、titles、
│                            #   conversation-usage、export、hidden、alerts、reveal
├── orchestration/           # 多 Agent 协作上下文：linked-sessions、subagent-runs、stall-facts、
│                            #   extension-sessions、extension-compaction
├── execution/               # 执行与后台任务上下文：background/、processes/、shell、deadline、
│                            #   job-supervision、schedules、goals、watches、repo-watches、hooks、
│                            #   when、running
├── workspace/               # 工作区与 Git 上下文：workspace、isolated-workspace、worktrees/
│                            #   （worktrees、worktree-inventory、worktree-auto-cleanup）、
│                            #   branches、git、github、files、file-policy、changes
├── models/                  # 模型、供应商与配额上下文：models、model-facts、model-images、
│                            #   model-names、model-refresh、providers、custom-providers、
│                            #   pi-only-providers、limit-gate、limits、usage、spend、
│                            #   cache-keeper、classify、classifier-activity、
│                            #   local-classifier/、lancet、prompts、skills、prompt-replay
├── assistant/               # 个人助手上下文：pip/、pip-compact、assistant-turns、memory、
│                            #   transcript-recall/
├── artifacts/               # 产物与上传上下文：artifacts、artifact-state、artifact-download、
│                            #   artifact-reads、upload-content、upload-references、guides/
├── browser/                 # （已有）浏览器控制上下文：browser、browser/*
├── surfaces/                # （已有）交互卡片上下文：surfaces/*
├── themes/                  # （已有）主题上下文：themes、themes/*
├── extension-host/          # 扩展宿主平台：host、host-factory、reload、extension-web、
│                            #   extension-points、extension-commands、extension-request、
│                            #   extension-settings、extension-document-imports、dropin-config、
│                            #   tool-schema
├── extensions/              # （已有，保持热重载入口文件名不变）内置扩展插件
├── http/                    # （已有）HTTP/SSE 传输适配器（唯一依赖 HttpError / Hono 的层）
└── infra/                   # 无业务语义的底层设施：managed-storage、sqlite-purge、lock、
                             #   no-follow、heic、heic-worker、zip、net、public-fetch、
                             #   onnx-runtime、socket-path、npm-install、fence、secret-scan、
                             #   icon-mask、icon-render、icon-store、push
```

> 说明：上表为归属目标蓝图，迁移时若个别模块（如 `push.ts` 或 `skills.ts`）在实测依赖中更贴近相邻域，可按“最小跨界边数”原则微调并在 PR 中记录。

### 2.2 依赖方向与核心不变量

```mermaid
flowchart TD
    HTTP["http/ (传输适配 + HttpError 映射)"]
    EXT["extensions/ (热重载插件)"]
    HOST["extension-host/ (PocketHost / ExtensionWeb)"]
    KERNEL["kernel/ (Composition Root)"]
    DOMAINS["业务域: conversation / orchestration / execution / workspace / models / assistant / artifacts / browser / surfaces / themes"]
    INFRA["infra/ (无业务语义底层设施)"]

    HTTP --> KERNEL
    HTTP --> DOMAINS
    EXT --> HOST
    HOST --> DOMAINS
    KERNEL --> HOST
    KERNEL --> DOMAINS
    DOMAINS --> INFRA
    KERNEL --> INFRA
```

必须维持的 **7 条架构不变量**：

1. **窄接口注入（告别 `app: PocketApp` 泛传）**：各域构造函数与导出函数只接收自己实际需要的 `Deps` 端口切片（例如 `BackgroundDeps`、`WorktreeDeps`、`LinkedSessionsDeps`），禁止业务域反向依赖 `PocketApp` 具体类。`PocketApp` 仅保留装配、启动、关闭与跨模块连线职责。
2. **有向无环图（0 循环依赖）**：`src/server/` 内部模块导入图保持无环。跨域事件通知通过 `AppEventBus` 或明确的单向端口完成。
3. **错误边界隔离**：业务域统一抛出语义化 `AppError`（含 `code: "not_found" | "forbidden" | "conflict" | "invalid" | "too_large" | "unavailable"` 等），仅在 `src/server/http/` 统一映射为 HTTP 状态码与 `HttpError` 响应。
4. **持久化 Schema 零破坏**：各域可拥有本地 `docs.ts` 定义本域文档，但 `src/server/docs.ts` 保留只读汇总重导出与统一注册入口。所有已有 `defineDoc` / `defineDocFamily` 的 `kind`、`version`、`scope`、`history`、`fork` 保持 **100% 不变**。
5. **扩展边界清晰**：`src/server/extensions/*.ts` 仅依赖 `extension-host/` 公开契约（`PocketHost`、`ExtensionWeb`）、`pi-durable` / `pi-schema` 以及明确标记公开的纯工具；禁止穿透依赖其他域内部实现文件。
6. **Functional Core / Imperative Shell**：体量 >1,000 行或规则复杂的模块，将纯计算、规则校验、裁剪/格式化、状态转移判定与 `node:fs` / `child_process` / `pi-durable` 提交分离，使纯核心可脱离磁盘与数据库高速单测。
7. **自动化护栏固化**：通过 `eslint.config.js` 的 `no-restricted-imports` 约束：
    - `infra/` 不得反向导入业务域、`kernel/`、`http/`、`extension-host/`、`extensions/`；
    - 业务域不得导入 `http/` 或 `kernel/app.ts`；
    - `extensions/` 不得导入 `http/`、`kernel/` 或其他域内部私有文件；
    - 跨域导入优先走域入口文件（facade）。

### 2.3 前端目标目录蓝图（`web/`）

前端当前循环依赖极少（仅 2 条），无需引入 DDD 概念，按**界面域**渐进归拢并拆解巨文件：

```text
web/
├── app.js                   # 启动入口（保持 index.html 与 scripts/build.mjs 稳定）
├── core/                    # store、store-state、api-client、back、host、notices、person-storage、
│                            #   view-cache、view-merge、session-cache、safe-mode、auth-flow、
│                            #   signin、ui、theme、taps、gestures、clock、text-hash、viewport-sizes
├── sessions/                # 会话列表与家族视图（拆解 sessions.js 4,376L）、session-tabs、
│                            #   session-tree、session-draft、family-route、linked-sessions、
│                            #   places-rail、rail-pins、running-board、running-fetch、peeks、
│                            #   subagents、subagents-board、team-bar、agent-*
├── transcript/              # 对话流渲染：transcript、transcript-activity、transcript-approvals、
│                            #   transcript-entries、transcript-live、transcript-messages、
│                            #   transcript-shared、turns、activity-fold、entry-presentation、
│                            #   diff、diff-parse、highlight、markdown-ext、math、rich、jump
├── composer/                # 输入区（拆解 composer.js 2,725L）：composer-*、quote-*、commands、
│                            #   calls、model-confirm、model-favorites、model-refresh
├── pip/                     # 语音与助手模式：pip、pip-attachments、pip-window、assistant-*、
│                            #   speech、voice、pocket-models、local-model-setup
├── panels/                  # 侧栏与扩展宿主 UI（拆解 extension-ui.js 3,298L）：browser*、
│                            #   files*、panel-*、dock、launcher、home、history、slots、
│                            #   surface-registry、surfaces*、window-controls、artifact-bridge
├── sheets/                  # （已有）弹层与设置面板
└── themes/                  # （已有）主题样式资源
```

重点拆解的 4 个前端巨文件：

- `web/sessions.js`（4,376 行）→ 拆分为状态筛选/分组纯逻辑、列表渲染、拖拽/右键菜单、会话操作协调。
- `web/extension-ui.js`（3,298 行）→ 拆分为模块生命周期注册表、面板/槽位挂载、表单/设置渲染、命令 UI 桥接。
- `web/composer.js`（2,725 行）→ 拆分为草稿与输入状态、附件/引用处理、斜杠命令补全、提交与快捷键控制。
- `web/ui.js`（2,537 行）→ 按基础组件类别拆分，保持 `ui.js` 作为薄聚合导出。

### 2.4 目标量化验收标准

| 指标                                     | 当前基线                            | 目标状态                            |
| :--------------------------------------- | :---------------------------------- | :---------------------------------- |
| `src/server/` 根目录平铺文件数           | 126（`.ts`，不含 `.d.ts`）          | ≤ 5（仅入口、汇总 `docs.ts` 等）    |
| `src/server/` 循环依赖链条数             | 60（2 个强连通分量）                | 0                                   |
| `src/server/app.ts`（`PocketApp`）行数   | 4,603                               | ≤ 800（纯装配根）                   |
| 接收 `PocketApp` 参数的服务端文件数      | 70（33%）                           | ≤ 5（仅 `kernel/` 与 `http/` 入口） |
| 直接引用 `HttpError` 的非 `http/` 文件数 | 51（不含 `http/` 与 `errors.ts`）   | 0                                   |
| >1,500 行的服务端热点文件数              | 14（含 `extensions/`）              | 0（或仅纯数据/声明表）              |
| `web/` 根目录平铺文件数                  | 121（`.js`）                        | ≤ 5（仅启动入口与静态资源）         |
| `web/` 循环依赖链条数                    | 2                                   | 0                                   |
| 工程检查与测试                           | `build` / `check` / `lint` / `test` | 每一阶段结束后全绿                  |

---

## 3. 分阶段实现路径（Phased Implementation Path）

采用**渐进式小步交付**，每个阶段甚至每个域迁移都是独立可回滚、可全量测试的提交批次，避免“休克式”全仓大搬家。

### Phase 0 — 基线守护与契约锁定

目标：在不修改业务行为的前提下建立可量化的架构监控与回归基线。

1. **固化依赖/循环检查脚本**（[scripts/check-arch.mjs](../scripts/check-arch.mjs)，`npm run check:arch`）：输出 `src/server/` 与 `web/` 的循环依赖数、强连通分量数、`PocketApp` 引用数、`HttpError` 跨层使用数以及顶层文件数，并以棘轮基线防止重构期间回退。
2. **锁定持久契约清单**：
    - 通过单元测试 [test/docs-contract.test.ts](../test/docs-contract.test.ts) 锁定 `src/server/docs.ts` 中全部 41 个 `defineDoc` / `defineDocFamily` 的 `kind`、`version`、`scope`、`family`、`history`、`fork` 契约及 `kind` 唯一性（确保后续拆分文件绝不改动存储定义）。
    - 保持 `types/pocket.d.ts` 与 `test/types-file.ts` 作为公开扩展 API 的硬门槛。
3. **验证门槛**：运行 `npm run build && npm run check && npm run lint && npm test` 确认基线通过。

### Phase 1 — 封装解耦（不改路径，最高 ROI）

目标：**先治依赖，再挪目录**。此阶段尽量不移动文件位置，专注于切断循环依赖与隔离错误语义。

1. **引入领域错误 `AppError` 并隔离 `HttpError`**：
    - 在 `src/server/errors.ts` 中定义语义化 `AppError`（错误码 + 消息 + 可选上下文），保留 `HttpError` 兼容过渡。
    - 在 `src/server/http/` 入口（如 `router.ts` / `io.ts`）统一将 `AppError` 映射为 HTTP 状态码响应。
    - 分批将核心服务中的 `throw new HttpError(...)` 替换为 `throw new AppError(...)`。
2. **`PocketApp` 瘦身（下沉非装配逻辑）**：
    - 将 `readGitHeadSync`、Subagent 状态统计与裁剪（`subagentState` / `forBoard` / `countSubagents` / `failedSubagents`）、Session 列表视图拼装等逻辑下沉到对应职责模块。
    - 目标：让 `app.ts` 不再承载与生命周期/模块装配无关的业务计算。
3. **用窄 `Deps` 接口替代 `app: PocketApp` 传参（试点先行）**：
    - **首批试点 3 个高耦合域**：`worktrees`（`worktree-inventory.ts` / `worktree-auto-cleanup.ts`）、`background.ts`、`linked-sessions.ts`。
    - 每个模块导出明确的 `type <Module>Deps = { ... }`，由 `PocketApp` 构造时传入最小切片。
    - 试点验证循环依赖下降与单元测试 mock 成本降低后，再按批次覆盖其余 ~67 个引用 `PocketApp` 的文件（含 `commands/`、`room.ts`、`pip.ts`、`session-cleanup.ts` 等）。

### Phase 2 — 服务端按限界上下文渐进迁移

目标：将 `src/server/` 从扁平结构迁入第 2.1 节的域目录。**推荐迁移顺序（由低扇入/独立性高到高耦合核心）**：

1. `infra/`（无业务语义，风险最低，最先建立边界）
2. `workspace/`（含 `worktrees/`、`git`、`files`、`changes` 等）
3. `artifacts/`（含上传与产物读取）
4. `models/`（模型、供应商、限流、用量、本地分类器）
5. `execution/`（后台任务、进程、调度、目标、监控、hooks）
6. `assistant/`（`pip`、记忆、历史召回）
7. `orchestration/`（`linked-sessions`、`subagent-runs`、`stall-facts`）
8. `conversation/`（`commands/`、`room`、`projection`、`transcripts`、`compaction` 等）
9. `extension-host/` 与 `kernel/`（最后收敛 `host*`、`reload`、`app.ts` 等高扇入枢纽）

**单域迁移标准作业程序（SOP）**：

1. 移动本域文件至 `src/server/<domain>/`，更新域内及外部导入路径。
2. 若本域包含 `defineDoc` / `defineDocFamily`，可迁至 `src/server/<domain>/docs.ts`，并在根 `src/server/docs.ts` 中重导出且保持注册不变。
3. 提供清晰的域入口文件（按需使用 `index.ts` 或主模块门面），收口外部依赖。
4. 在 `eslint.config.js` 中为该域追加 `no-restricted-imports` 边界规则，防止后续回流。
5. 运行 `npm run format && npm run build && npm run check && npm run lint && npm test`（必要时辅以 `node test/serve.ts` 做冒烟验证）。

### Phase 3 — 热点巨文件内部分离（Functional Core / Imperative Shell）

目标：拆解 >1,500 行热点文件，分离纯规则与 IO/事务副作用：

| 热点文件（当前行数）                 | 拆解重点（纯核心 vs 命令式外壳）                                                      |
| :----------------------------------- | :------------------------------------------------------------------------------------ |
| `background.ts` (3,066L)             | 抽出限流/超时/输出裁剪/状态判定纯逻辑；隔离日志读写、flock 与 `pi-durable` watch 任务 |
| `linked-sessions.ts` (2,997L)        | 抽出报告格式与长度裁剪、权限/角色判定纯函数；隔离会话启动/消息投递/幂等记录协调       |
| `extensions/antigravity.ts` (2,986L) | 将可复用的步骤/协议解析与编排逻辑下沉至子模块，保持扩展入口文件轻量                   |
| `transcript-recall.ts` (2,670L)      | 分离查询解析、切片/打分纯逻辑与索引/存储读取                                          |
| `extensions/subagents.ts` (2,353L)   | 抽出报告格式化、模型选择规则与停滞判定纯逻辑；核查与 `orchestration/` 的职责边界      |
| `processes.ts` (2,103L)              | 分离跨平台命令/状态解析纯函数与 `child_process` / `/proc` 探测实现                    |
| `pip.ts` (1,937L)                    | 分离提示构建、上下文选择策略与会话/事务编排                                           |
| `worktree-inventory.ts` (1,868L)     | 分离归属分类、清理资格判定纯规则与目录扫描/Git 命令执行                               |
| `session-cleanup.ts` (1,647L)        | 分离保留策略与清理计划计算，与实际删除副作用解耦                                      |
| `session-compact.ts` (1,635L)        | 分离压缩边界与证据提取逻辑，与事务提交解耦                                            |
| `limit-gate.ts` (1,586L)             | 分离退避/等待窗口计算状态机与定时器/通知调度                                          |
| `worktree-auto-cleanup.ts` (1,534L)  | 分离自动清理候选评分/安全判定与执行器                                                 |

> 说明：如 `local-classifier.ts`（1,510L）、`extension-web.ts`（1,480L）、`browser/page.ts`（1,480L）等接近 1,500 行的模块，可在其对应域迁移时一并评估拆分。

### Phase 4 — 前端 `web/` 渐进式按界面域归拢与大文件拆解

1. **优先消除 2 条循环依赖**：`peeks.js -> running-board.js -> sessions.js -> peeks.js` 与 `peeks.js -> running-board.js -> sessions.js -> rail-pins.js -> peeks.js`（抽取共享事件/只读状态或通过回调解耦）。
2. **按界面域逐个迁移目录**：`core/` → `composer/` → `pip/` → `transcript/` → `sessions/` → `panels/`。每次保存后用 `node --check web/<file>.js` 确保浏览器可实时加载，并通过 `npm run build`（esbuild 校验完整 `web/app.js` ESM 图）验证。
3. **拆解 4 个巨文件**：`sessions.js`、`extension-ui.js`、`composer.js`、`ui.js`（具体目标见第 2.3 节）。

---

## 4. 演进约束与安全护栏

与 [AGENTS.md](../AGENTS.md) 严格对齐，所有重构提交均须遵守：

1. **存储数据不可变**：严禁重命名 `src/server/docs.ts` 中的文档 `kind`，也不得修改其 `scope`、`history` 或 `fork` 配置（Pi Durable 会在读取时校验）。
2. **热重载入口稳定**：`src/server/extensions/*.ts` 入口文件名及默认导出签名保持不变；确保 `~/.pi-pocket/extensions/` 下的用户 drop-in 扩展与 `src/server/extension-document-imports.ts` 解析钩子继续无缝工作。
3. **公开 API 兼容**：`types/pocket.d.ts` 保持向后兼容，`npm run check`（含 `node test/types-file.ts`）必须通过。
4. **前端热刷安全**：`web/**` 修改会实时刷新已打开的浏览器，每次保存须保持 ESM 图可加载；避免出现中间态语法错误或断链导入。
5. **非线上数据验证**：功能验证使用独立数据目录（`node test/serve.ts`），不要在正在使用的线上数据上测试。
6. **服务重启安全**：修改 `src/server/**`（非 `extensions/*.ts`）需要重启服务才能生效；在自身工具调用运行期间不要重启，完成验证后提示使用 Menu → Restart server。
7. **每步必查**：每次迁移或解耦批次完成后执行：
    - `npm run format`
    - `npm run build`
    - `npm run check`
    - `npm run lint`
    - `npm test`（日常小步迭代可先跑 `npm run test:changed` 与 `npm run test:unit`，批次收口跑全量 `npm test`）
