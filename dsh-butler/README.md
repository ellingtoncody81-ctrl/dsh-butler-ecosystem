# 超级管家（Super Butler）

在「项目 lead → worker」之上再加一层：**一个常驻管家会话替你盯着所有项目** —— 汇报全局进展、把你的需求优化成简报下发给各 lead、模型失效/项目卡住时主动告警。架构参照官方 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的 Router/Worker、持久效果队列与 relay/notice 投递模式，适配本地聊天驱动的多项目场景。

## 功能

- **登记（无工具，仅命令）**：管家身份**只能**由用户在目标会话输入 `/butler` 建立或接管；模型侧**没有** `butler_register` 工具，任何会话都无法自封或抢占。接管时会向被顶替的旧管家投递一条 `[Butler handover]` 通知，说明其权限已失效、不要重新登记。官方 fork 会保留源会话 live：若注册管家仍是 live，但调用方是**已校验的 seed-fork**（`isSeeded` + 继承事件前缀指纹匹配），管家身份会自动迁移到该 fork（旧管家 live 也不阻塞）；普通同工作区会话仍会被拒绝，防止身份抢占事故复发。**工具可见性**：`ctx.tools.register` 是全局注册，因此插件对**非管家会话**用 agent 作用域的 `tools.restrict({ deny })` 隐藏全部 16 个 `butler_*` 工具（与当前已注册名字取交集，容忍注册顺序或局部缺名）；`/butler` 登记 / 身份迁移时对相应会话解除，原管家若仍存活则重新隐藏；guard 仍保留为执行期兜底。所以普通会话的请求 schema 里不再出现管家工具。
- `butler_report`：全局进展汇总 —— 所有工作区项目计划（读 plan-keeper 的 `plan_keeper` 存储域）、存活会话及状态、健康标记、发件箱待投递/失败消息，以及只读的 **Cold sessions** 小节。**仅限登记管家会话调用**（guard 硬拒绝）。每个 live 会话附一行 `handover: <当前状态摘要>`（读取该会话的 `.butler/sessions/<sid8>/handover.md` 的「当前状态」段；没有文件或内容为空时显示 `—`）。Cold sessions 用官方 `sessionQuery.listSessions()` 判定 persisted 且无 live Agent 的普通会话（跨全部 workspace），用官方 `sessionController.list()` 提供标题与最后活动时间；按最后活动倒序、每行 `短id  工作区目录名  标题  相对时间`，排除 `workspaceRegistry.archivedSessionIds`，超过 20 条写 `... and N more`，没有冷会话时省略整个小节；只读，不唤醒任何会话。
- `butler_send`：把**自包含简报**投递给任意会话（不限子代理树）。**仅限登记管家会话调用**。`targetSessionId` 接受完整 id 或唯一前缀（例如 8 位短 id）；投递前通过官方 `sessionQuery`/`sessionPersistence`/`workspaceRegistry` 索引校验会话必须存在（live 或 cold 持久化）：不存在→立即报错并给出候选，歧义前缀→报错列候选，**绝不把猜错的 id 写进 outbox**。持久发件箱 + 两阶段投递：先持久化投递意图，再 steer（目标存活时秒级入队、在其下一步骤边界进入上下文；冷会话会先 resume 仅加载再投递），再持久化结果。崩溃恢复为至少一次投递，**重试上限 3 次**后标记 failed；消息前缀带短 id（`[Butler brief #xxxxxxxx]`）供接收方去重。**`delivered` = 已投入对方收件箱，不等于已消费/已执行**；返回文案明确写 `NOT consumed yet`，冷目标会明确说明「butler is resuming the cold target now」（管家主动 resume，不需要用户手动打开会话）。只有目标轮次**完成**（`turn/end completed/max-tokens`）才标记 `consumedAt`；若轮次中止或会话转 cold 时 brief 尚未消费，会转回 `pending` 重投（尝试上限后标 failed 并记录 `failureReason`/`failureDetail`，可读如 `unknown session id`）。**插件重启不会重投 `delivered` 记录**（2026-12-15 回滚：启动重投曾在一次重启中重发 16 条消息）。启动时 `archiveDeliveredBacklog()` 会把所有 `delivered` 且 `consumedAt` 为空的积压记录一次性标为 `canceled`（`archivedAt`/`archivedReason`，幂等），之后不再出现在活跃计数或投递队列里；7 天后按已取消记录清理。已投递记录保留 7 天。（`attachHandover` 选项已移除，真实使用 0 次。）所有其他接受 `targetSessionId`/会话 id 的 `butler_*` 工具也使用同一套存在性校验与前缀解析。
- `butler_read_reply`：**读被派发会话的最终回答正文** —— 从该会话的 raw log（`.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd`，多帧 zstd）里倒序找 `assistant/message` 中**含文本**的消息，返回全文。`targetSessionId` 复用完整 id/唯一前缀解析与存在性校验；`lastN` 默认 1（最多 20）；`maxChars` **默认 0 = 不截断**，只有显式给正值才截断并明确标注「已截断：原文 N 字符」。最后一条 assistant 消息只有 tool-call（无文本）时会继续往前找，并报告跳过的条数（`skippedNoText`）；返回 `turn`/`time`（ISO + 本地时间）/`chars`/`truncated`/`text`/`title`/`logFile`/`sizeBytes`，超过 200,000 字符的消息照常返回并标 `large`。只读、不唤醒目标。解析规则：目录名带不带 `session-` 前缀都能找到；支持 `DSH_HOME` 覆盖；找不到 log 或没有文本回答时给出明确错误。仅限登记管家。
- **系统内存哨兵**：每 `memoryWatchIntervalMs`（默认 60 秒）读取一次可用物理内存；低于 `memoryWatchFreeMb`（默认 1024 MB）时向登记管家发一条**去重告警**（同一 episode 最多每 30 分钟一次，内存恢复后重新武装）。背景：2026-12-18 13:56 桌面端渲染进程 OOM 并非 DSH 自身堆失控——Windows 事件 2004 记录外部 `python.exe` 占用 28.2 GB 提交内存，renderer 仅约 601 MB 被挤死；主机侧插件读不到 renderer 堆与提交内存，故用可用物理内存作为最廉价的代理信号。告警文本会指向工作区只读诊断脚本 `.butler/tools/mem-watch.ps1`（打印提交占用/上限、页面文件、Top 私用内存进程及其父进程是否存活）。
- **健康哨兵（持久化）**：观察模型请求失败等事件，计数与停滞基线落盘（重启不丢）。同一会话连续 N 次模型错误（默认 3）→ 告警管家；同时监听 `turn/end`（`reason.kind=error`）和 `assistant/attempt` 的流错误 finish chunk，补齐不经过 `agent/request-error` 的 `PI_AI_ERROR` 等中断告警；按 turn 去重、连续失败 turn 逐个告警，并区分上游流中断/服务端 500/缺凭据/不支持的模型名。**长轮次提醒**：一个会话的**当前轮**运行超过 stallMinutes（默认 15）→ 向管家发一条**提醒（非命令）**，提示先查进展迹象再判断，**不得仅因超时要求目标会话停工或收轮**（每轮只提醒一次，新轮次重新武装）。计时基准是**本轮开始时间**，会话从空闲转为运行时重置 —— 轮次之间的空闲时间不会被误算成运行时长。
- `butler_models`：**显示每个存活会话的代理名、状态、工作区、当前模型（provider/model）与思考强度** —— 弥补官方子代理目录不显示模型的缺口。仅限登记管家。
- `butler_set_model`：**切换任意存活会话（lead/worker/管家自己）的模型与思考强度**。路由经 LLM 目录校验（provider 注册、model 可解析、effort 在目录内）；切换持久化、**从目标下一步骤生效**（运行中的步骤保持原模型）。省略 effort = 适配器默认（不继承旧值）。**子代理保护**：若目标是 subagent，切前读取其 `subagent/model-selection-policy` 投影（`allowedModels`）与 `subagent/descriptor` 的 `agentProvider/agentModel`；请求路由不在 `allowedModels` 内，或 descriptor 路由已不在 `allowedModels` 内时**拒绝切换**（原因：冷 resume 会 `NOT_RESUMABLE`，而 policy 投影与 descriptor 都是 first-wins，追加事件无法修复）。此时请改用允许的路由或重建子代理；设置里新增路由只影响新会话。仅限登记管家。
- `butler_goal`：**跨会话操控 goal 模式** —— 对任意存活会话执行 `get` / `create` / `edit` / `pause` / `resume` / `complete` / `block`。先 `get` 读当前 goal；其余变更内部使用当前 `id + revision` 作为官方 CAS ref。`create` 在已有非 `complete` goal 时透传 `GOAL_ALREADY_EXISTS`；无 goal 的变更透传 `GOAL_NOT_FOUND`；冷会话被拒绝并要求先 `butler_send`（绝不自动 resume）。`block` 缺 reason 时使用 `{ code: 'blocked-by-butler', message: 'Blocked by the registered butler' }`（官方要求 lower-kebab-case code）；每次成功状态变更写 `goal_audit` 表（target/action/before→after phase/ref/actor/time）。仅限登记管家。
- **会话交接文件（handover.md，无专用工具）**：每个会话唯一固定文件 `<workspace>/.butler/sessions/<sid8>/handover.md`（交接：目标/当前状态/决策/待办/坑与失败尝试/证据），由会话用普通 `read`/`write`/`edit` 维护（**只写自己的**；接手旧工作时先读旧文件，再把状态写回自己）。根会话创建时插件自动补空骨架（`provisionSessionFiles`，已有内容绝不覆盖；路径只由校验过的 session id 派生，拒绝穿越）；`butler_report` 为每个 live 会话读取「当前状态」一行摘要。原 `butler_session_files` 工具已移除（真实使用 0 次）；`plan.md` 仍是退役文件，路径助手只认 `handover`。
- `butler_set_team`：为**根会话**开启/关闭 Agent Teams（子代理会被 DSH 拒绝 `TEAM_LEAD_REQUIRED`）。在线会话原地切换；冷会话 resume→切换→**立即释放**，不会被唤醒。仅限登记管家。
- `butler_new_session`：创建**平级的独立新会话**（不是子代理！）—— 出现在侧栏会话列表、可像普通会话一样打开对话、**不挂在管家名下**。可指定工作目录、agent preset、可选首条消息（经持久发件箱投递）。走 `ctx.sessionController.create()`，并**通过 `workspaceRegistry.create()` + `attachSession()` 把会话挂进工作区分组**（否则侧栏不可见）。仅限登记管家。
  - ⚠️ **已知缺陷（本次修复）**：此前管家被要求「开个新会话」时会误用 `subagent` 工具，结果生成的是挂在当前会话名下的子代理（侧栏显示为「N 个子智能体」），而非独立会话。现已写入角色指引：**「新会话/新对话/并行跑」一律用 `butler_new_session`，禁止用 subagent 冒充**；subagent 只用于用户不需要单独打开的委派子任务。
  - ⚠️ **已知缺陷（本次修复）**：更早版本只调 `sessionController.create()` 而不登记工作区，导致新会话**不出现在侧栏**、用户无法进入。现已在创建后 `attachSession()` 到对应工作区。
- `butler_archive_session`：**归档会话** —— 从侧栏隐藏但**不删除历史**。走官方 `workspaceRegistry.archiveSession()`；**运行中/活跃的会话会被拒绝并说明原因，绝不静默中断**（不传 `stopActivity`）。仅限登记管家。
- `butler_restore_session`：**恢复归档会话** —— 回到**原工作区分组**、侧栏重新可见。走官方 `unarchiveSession()`。仅限登记管家。
- `butler_list_archived`：列出已归档会话及其**所属工作区**。仅限登记管家。
  - 限制：官方 `archivedSessionIds` 只存 id，**不记录归档时间**；标题/prompt 也不在 registry 中，故列表只给 sessionId + 工作区。
- `butler_compact`：**远程压缩任意会话的上下文** —— 调用官方 `ctx.compaction.compactNow()`（与人类 `/compact` **同一个入口**），把较早的一段历史替换成**一个摘要节点**（不删日志，可回放），随后用官方 `ctx.tokenMeter` 度量并返回**压缩前后 token 对比**（`beforeTokens` / `afterTokens` / `savedTokens` / `ratio` / `shadowedItems`）。仅限登记管家。**正在运行的会话会被拒绝**（压缩需要空闲 agent，绝不静默打断一轮）；目标是自己则拒绝；没有路由模型的会话拒绝；历史太短时返回 `compacted:false`（无事可做，不算失败）。冷会话会先 resume 加载（不跑轮次、不调模型），压缩后**只在仍由本次持有**时释放。
- `/butler`：用户亲自输入即登记/接管管家并初始化；`/butler report`：请求全局汇报（仅管家会话的工具调用会被放行）。

## 全局工具使用约定

插件挂载时在**全局 system prompt 层**注册 `butler:conventions` 段（order `9200`，早于管家角色段 `9300`）。它适用于**所有工作区、所有会话、所有 agent**，不依赖某个工作区的 `AGENTS.md`（后者保留，作为双保险，不冲突）。

段内容（每次请求约 530 字符）：

```
## 工具使用边界
`mcp__playwright__*` 只用于联网浏览，不要用它处理本地文件或命令：
- 读本地文件用 read / glob / grep；写用 write / edit；命令用 pwsh
- 看本地成果（SVG/PNG/HTML）用系统默认程序打开，不要起浏览器自动化
- browser_run_code_unsafe 无 node 动态 import，import('node:fs') 必失败
- 插件重载交给用户（Plugins 页面或重启），不要调 `plugin_manager`
## 会话文件约定
每个会话只维护一个文件：`.butler/sessions/<session-id前8位>/handover.md`（用 read/write/edit 维护；只写自己的，接手旧工作先读旧文件，状态写回自己）。
- `handover.md` —— 交接：目标/当前状态/决策/待办/坑与失败尝试/证据
- 计划不要写进 md：用 plan-keeper 的 `project_plan_*`（工作区级）
不要在工作区根目录或 `.butler/evidence/` 新建散装 md；证据写进 handover.md 的「证据」段。
```

边界说明：`mcp__playwright__*` 是联网浏览器自动化；本地文件读取/检索/写入用 `read` / `glob` / `grep` / `write` / `edit`，本地命令用 `pwsh`，本地 SVG/PNG/HTML 成果用系统默认程序打开。不要尝试在 `browser_run_code_unsafe` 中动态 `import('node:fs')`。

安全兜底（2026-12-14 事故）：`dsh-butler` 在 `tools.guard` 中拒绝**所有 agent 发起的 `plugin_manager` 变更类 action**（`set_plugin` / `set_bundle` / `install_bundle` / `remove_bundle` / `set_version_exemption`），只读的 `list_*` 仍允许。插件重载只能由用户在 Plugins 页面操作或重启 DSH；官方 `plugin_manager` 的配置回滚、锁不跨重载、30 秒超时修复未在 asar 内实施（见 handover 事故记录）。

## 使用方式（你只需要一个入口）

1. 确保 plan-keeper（计划守护）已启用 —— 项目计划是管家调度与汇报的数据底座。
2. 新开一个会话作为管家常驻窗口，输入 `/butler`。
3. **之后你只跟管家说话**：交代任务 → 管家自己建项目计划（project_plan_write）、直接派工（subagent 生成项目 lead，或 butler_send 给已有独立会话）、盯进度、纠正偏差、模型失效时主动提醒你。
4. 模型管理也交给管家：「各会话现在用什么模型？」（butler_models）；「把 A 项目的 lead 切到 XXX 模型、思考强度 high」（butler_set_model，先用 list_subagent_models 查可用路由）。
5. 你不需要碰任何其他指令；`/keep` 系列退居幕后，供管家和 lead 们内部使用。随时问「现在各项目什么进度？」即可。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `errorAlertThreshold` | `3` | 连续模型请求失败多少次后向管家告警 |
| `deliveryIntervalMs` | `3000` | 发件箱投递轮间隔（毫秒，≥250） |
| `stallMinutes` | `15` | **当前轮**运行超过多少分钟发一条长轮次提醒（信息，不是命令） |
| `questionAnswerRules` | `[]` | 规则快通道：匹配精确 session/question/answer 时零等待代答 |
| `questionAnswerTimeoutMs` | `90000` | 最长等待管家回答的毫秒数（1,000–120,000）；到期交回原 UI 路径 |
| `questionDeferToButler` | `true` | 规则未命中的普通提问默认挂起交给登记管家动态判断（owner 授权覆盖提问卡这一项） |
| `memoryWatch` | `true` | **系统内存哨兵**：可用物理内存低于阈值时向管家发一条告警（渲染进程 OOM 前预警） |
| `memoryWatchFreeMb` | `1024` | 触发告警的可用物理内存阈值（MB，≥64） |
| `memoryWatchIntervalMs` | `60000` | 内存检查间隔（毫秒，≥5000） |

配置入口：插件管理页本插件条目的配置表单，或 profile 的 `cordis.patch.yml` 中 `butler` 行。

代答规则包含 `sessionId`、`questionId`、完整 `question` 和确切选项标签 `answer`；匹配时走规则快通道。未匹配时（且 `questionDeferToButler` 不为 false）由登记管家收到含会话 id、callId、全部问题/选项/detail/multiSelect 的告警，用 `butler_answer_question` 动态回答；答案文本匹配选项 label 时作为 `selected`，否则作为 `custom`。超时或取消会调用 `next()` 交回 Web UI。批准工具调用/计划审批等带 `intent` 的提问始终不接管；`butler_answer_question` 也只对普通问题生效。

代答请求在等待期间尚未交给 Web 客户端：若管家先答则不会弹卡，超时才会按原路径显示。`answered: true` 表示已提交给活跃 waterfall，仍应核验目标会话的 `tool/result`。

`butler_set_model` 在提交前检查目标 provider 的凭据可用性（只查询 `credentials.describe`/`describeRecord` 的 configured 状态，不读取也不写入凭据值）；配置了 API key 引用但未设置时拒绝切换并给出引用名，OAuth 路由检查已保存的登录记录。**子代理路由**：目标 `origin === 'subagent'` 时，还会在 `target.model.select()` 之前检查 `subagent/model-selection-policy` 的 `allowedModels`（`ctx.sessionProjections.stateOf(session, 'subagentModelSelectionPolicy')`）与 `subagent/descriptor` 的 `agentProvider/agentModel`；越界或已损坏的子代理一律拒绝（见上）。`butler_models` 会对无凭据的路由标注 `[no credential: …]`，并列出现有 provider 路由的凭据状态。`butler_report` 对 `MISSING_CREDENTIAL`/`AUTH`/401/403 等失败标记 `[credential issue]`。

## 数据位置

`$DSH_HOME/storages/butler/`：
- `global.json` — 当前登记管家与其登记时间
- `outbox/` — 简报与提醒消息（含投递状态、尝试次数、`targetInput`、`deliveredAt`/`consumedAt`、`requeuedAt`/`requeueReason`、`archivedAt`/`archivedReason`、`failureReason`/`failureDetail`；已投递保留 7 天）
- `question_audit/` — 普通卡代答的目标/答题会话与调用 ID、时间、裁决状态；先持久化 `attempted` 再提交，`waterfall-resolved` 不替代目标结果。
- `health/` — 每个会话的健康记录（错误计数、本轮开始时间、停滞标记），**持久化，重启不丢**
- `goal_audit/` — goal 控制的持久审计记录

工作区内的会话文件：
- `<workspace>/.butler/sessions/<sid8>/handover.md` — 每个会话唯一的交接文件（`sid8` = 去掉 `session-` 后的前 8 位），用普通 `read`/`write`/`edit` 维护。工作区计划用 plan-keeper 的 `project_plan_*`（会话级 `plan_write`/`plan_read` 已移除，旧记录不再读写）；旧 `plan.md` 已迁为 `_archived-plan.md`（只归档不删除，历史内容已并入 handover 证据段）。
- `.butler/evidence/_archived-2026-12-14/` — 旧散装证据的只读归档（原内容已并入对应 handover 的「证据」段）。

## 限制

- 计划进度是智能体**自报**的：管家角色指引要求「报完成前核验证据（文件/测试输出/回报），未核验的按未核验呈现」，但插件不自动验证工作真实性。
- 健康计数与停滞基线**已持久化**（重启保留）；7 天无活动的健康记录自动清理。
- 投递为**至少一次**语义：崩溃恢复可能重投（上限 3 次），接收方可按前缀短 id 去重；`delivered` 不等于对方已读/已执行。
- 长轮次提醒是**信息**不是命令：管家角色指引要求先看进展迹象（近期工具调用、新事件、项目步骤推进），只有观察到重复失败或完全无进展才考虑纠偏，且必须说明看到的证据；不得仅因超时催停。
- `butler_report` 的会话行会标注「工作区与其他会话共享」；会话级计划层已移除，不再有「该会话自己的计划目标」。
- 冷会话的简报会在投递轮由插件 `ctx.agents.resume()` 仅加载（不跑轮次、不调模型）后投递；resume 得到的 handle 保存在 `warmed` 中直到插件卸载，失败/卸载时释放，避免会话反复出现又消失。
- **冷会话侧栏可见性是官方客户端缺陷（非本插件造成）**：Host 的 `session.list`/`sessionQuery` 包含 cold 持久化会话，但官方 `dsh-api-session-controller` 在 `session/disposed` 时发出 `api-session/removed`，其 client manager 对非 subagent 直接移除列表行，而不是降级为 `agentAvailable:false`；因此会话转 cold（或 warmed handle 被释放）后可能从侧栏消失，直到下一次完整 list 刷新/重新 added。详见本会话 handover 的证据与源码行号。
- 16 个 `butler_*` 工具对非管家会话在 schema 层就不可见（agent 作用域 `tools.restrict`），并由 guard 硬限定登记管家（含身份迁移规则）；**登记只能由用户 `/butler` 完成**（无模型侧登记工具）。
- 所有接受会话 id 的 `butler_*` 工具都会先解析（完整 id/唯一前缀）并确认会话存在（live 或持久化）；不存在的 id 立即报错并给出候选，歧义前缀列出候选。解析数据优先来自官方 `sessionQuery.listSessions`，回退 `sessionPersistence`、`workspaceRegistry` 与 live agents。
- 模型切换仅对**存活**会话有效（冷会话先打开再切）；从目标下一步骤生效，运行中的步骤不变；省略思考强度=适配器默认，不继承旧值。
- 官方子代理目录 UI 本身仍不显示模型（本插件通过 butler_models/汇报提供该信息；目录行内显示需另行 UI 扩展）。
- **一个工作区只有一份项目计划**：同一目录下的多个会话共享同一份计划，整表写会覆盖旧计划。管家角色指引要求写前确认目录、不覆盖他人计划；报告会标注「工作区与其他会话共享」。彻底隔离需 plan-keeper 支持按 `projectId` 关联（尚未实现）。
- `butler_new_session` 创建的是独立会话，但**不会自动给它建项目计划**；如需按任务隔离，仍受上一行的工作区粒度限制。
- 停用插件移除工具/命令/哨兵/投递循环；磁盘上的登记、消息与健康记录保留。