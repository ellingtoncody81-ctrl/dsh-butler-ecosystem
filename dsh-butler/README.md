# 超级管家（Super Butler）

在「项目 lead → worker」之上加一层常驻管家：**你只跟管家说话**，它负责派工、盯进度、核验结果、处理模型故障与长轮次告警。架构参照 [dsh-superagent-prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) 的 Router/Worker、持久发件箱与 notice 投递模式。

## 功能

- **登记与可见性**：管家身份只能由用户在目标会话输入 `/butler` 建立或接管（无模型侧登记工具）。16 个 `butler_*` 工具对非管家会话在 schema 层隐藏（`tools.restrict`），guard 保留为执行期兜底；**身份被顶替/迁移时，旧管家不仅失去工具，还会移除 `butler:role` 系统提示段**。
- `butler_report`：全局汇总 —— 存活会话及状态、健康标记、只读 Cold sessions 小节、发件箱。
- `butler_send`：把自包含简报投递给任意会话（完整 id 或唯一前缀，先校验存在性）。持久发件箱两阶段投递；`delivered` = 已入收件箱，不等于已消费（`NOT consumed yet`），目标轮次完成才标记 consumed，失败重试上限 3 次。冷**根**会话会先 resume（仅加载）再投递；**冷子代理不会被独立唤醒**：插件先保证其根会话存活（必要时唤醒根），再用 `ctx.subagents.prompt` 把它恢复到根的子代理树里投递，团队归属与 `send_message`/`list_agents` 保持可用。冷子代理不走这条路：解析不到根或该 DSH 版本无 `subagents.prompt` 时直接拒绝并说明原因。根有 paused/disarmed goal 时附提示：按约定用 `butler_goal resume`，不要再发「继续」。
- `butler_read_reply`：读被派发会话的**最终回答全文**（raw log 多帧 zstd；倒序找含文本的 `assistant/message`，跳过只有 tool-call 的消息并报告条数）。`targetSessionId` 同前缀解析；`lastN` 默认 1（最多 20）；`maxChars` **默认 0 不截断**，显式正值才截断并标注「已截断：原文 N 字符」；>200,000 字符照常返回并标 `large`。只读、不唤醒目标。
- `butler_models` / `butler_set_model`：查看每个存活会话的代理名/状态/工作区/当前模型与思考强度；按用户要求切换模型与 effort（经 LLM 目录校验、从目标下一步骤生效；子代理必须落在其 `allowedModels` 内）。
- `butler_goal`：跨会话操作 goal 模式（`get/create/edit/pause/resume/complete/block`，CAS + 持久审计）。冷目标拒绝并要求先 `butler_send`；子代理目标提示改控其根。**目标模式故障自动停后，恢复用 `butler_goal { action: "resume" }`，而不是再发「继续」**。
- `butler_set_team`：为**根会话**开关 Agent Teams。在线会话原地切换；冷**根**会话 resume→切换→**立即释放**，不会被唤醒；冷**子代理**会被拒绝并提示（独立唤醒会丢团队归属），请改操作其根会话。
- `butler_new_session`：创建平级独立会话（非子代理），并挂进工作区分组；`butler_archive_session` / `butler_restore_session` / `butler_list_archived`：归档/恢复/查看（归档不删历史；运行中的会话拒绝归档）；`butler_delete_workspace`：只删侧栏注册，日志保留，仍有未归档会话时拒绝。
- `butler_answer_question`：代答**普通委托提问**（先列 pending 再答；答案要覆盖该 call 的全部问题）。**批准工具调用、计划审批（approval / plan-review intent）永远留在 UI，不代答**。规则按 `questionAnswerRules` 快速匹配，否则告警管家动态回答；等待超时（默认 90 秒）自动交回界面。
- `butler_compact`：对**空闲**会话调用官方压缩入口并报告 token 前后；拒绝运行中或自身会话；冷根/普通会话先 resume 后操作；冷子代理拒绝。
- `butler_repair_tools` / `butler_tool_diagnose`：工具集降级的诊断与修复（dispose→resume 重挂 preset；运行中需 `force`；冷子代理拒绝）。
- **哨兵**：
  - 健康哨兵（持久化）：连续 N 次模型失败告警；本轮因模型错误中断时按 turn 告警一次；长轮次提醒（信息，不是命令，按本轮开始时间计时）。
  - 无响应告警：请求超过 `firstTokenTimeoutMs`（默认 5 分钟）仍无 token → 提醒「可能是慢，不一定是卡死」；**同一 (session, turn) 只告警一次**，跨 step 去重。中转站 60–90 秒才回属正常。
  - 系统内存哨兵：可用物理内存低于阈值（默认 1024 MB）告警（同 episode 30 分钟去重），告警指向只读诊断脚本 `.butler/tools/mem-watch.ps1`。
  - 崩溃报告巡检：启动时（回看 10 分钟）与之后每 60 秒扫描 DSH Desktop 的 `crash-*.log`，把新报告摘要 + 主机内存 + 最大会话日志发给管家，每个文件只报一次。
- `/butler`：用户输入即登记/接管；`/butler report` 请求汇报；`/butler notice <sessionId> <text>` 广播通知。

## 全局工具使用约定

插件在全局 system prompt 注入 `butler:conventions`（order 9200，早于管家角色段 9300），适用于所有会话：`mcp__playwright__*` 只用于联网浏览；本地读写/检索用 `read`/`glob`/`grep`/`write`/`edit`，命令用 `pwsh`；本地成果用系统默认程序打开；插件重载交给用户（不要调 `plugin_manager`）；不在工作区根目录或 `.butler/evidence/` 新建散装 md（证据写进任务报告或会话正文）。guard 会拒绝一切 agent 发起的 `plugin_manager` 变更类 action，只读 `list_*` 允许。

## 用法

1. 新开一个会话作为管家窗口，输入 `/butler`。
2. 之后只跟管家说话：交代任务 → 它派工（`subagent` 或 `butler_send`）、盯进度、核验证据、纠偏、故障时提醒你。
3. 模型管理也交给它（`butler_models` / `butler_set_model`，可用路由见 `list_subagent_models`）。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `errorAlertThreshold` | `3` | 连续模型请求失败多少次后向管家告警 |
| `deliveryIntervalMs` | `3000` | 发件箱投递轮间隔（毫秒，≥250） |
| `stallMinutes` | `15` | 当前轮运行超过多少分钟发一条长轮次提醒（信息，不是命令） |
| `firstTokenTimeoutMs` | `300000` | 模型请求多少毫秒无任何 token 才发「长时间无响应」告警（默认 5 分钟，≥1000）；同一 (session, turn) 只告警一次 |
| `questionAnswerRules` | `[]` | 规则快通道：精确匹配 session/question/answer 即零等待代答 |
| `questionAnswerTimeoutMs` | `90000` | 最长等待管家回答的毫秒数（1,000–120,000），到期交回原 UI |
| `questionDeferToButler` | `true` | 普通提问默认挂起交给登记管家动态判断 |
| `memoryWatch` | `true` | 系统内存哨兵：可用物理内存低于阈值时告警 |
| `memoryWatchFreeMb` | `1024` | 触发内存告警的可用物理内存阈值（MB，≥64） |
| `memoryWatchIntervalMs` | `60000` | 内存检查间隔（毫秒，≥5000） |
| `crashWatch` | `true` | 崩溃报告巡检：启动（回看 `crashWatchLookbackMs`）与每 `crashWatchIntervalMs` 扫描 Desktop 的 `crash-*.log`，新报告发给管家（每文件一次；`DSH_DESKTOP_LOGS_DIR` 可覆盖目录） |
| `crashWatchIntervalMs` | `60000` | 崩溃报告扫描间隔（毫秒，≥5000） |
| `crashWatchLookbackMs` | `600000` | 启动时回溯多久内的崩溃报告（毫秒，默认 10 分钟） |

配置入口：插件管理页本插件条目的配置表单，或 profile 的 `cordis.patch.yml` 中 `butler` 行。

## 数据位置

- `$DSH_HOME/storages/butler/`：`global.json`（登记信息）、`outbox/`（简报/提醒，投递状态与失败原因；已投递保留 7 天）、`health/`（错误计数/本轮开始时间/停滞基线，持久化）、`question_audit/`、`goal_audit/`。
- `$DSH_HOME/sessions/<workspace>/<session>/session.v4.jsonl.zstd`：`butler_read_reply` 的只读数据源。

## 限制与已知问题

- 进度是智能体自报的：管家角色要求报完成前核验证据，但插件不自动验证真实性。
- 投递为至少一次语义：崩溃恢复可能重投（上限 3 次），接收方可按前缀短 id 去重；`delivered` 不等于已读/已执行。
- 冷子代理不能作为独立冷会话唤醒（会丢团队归属）；`butler_compact`/`butler_set_team`/`butler_repair_tools` 遇到冷子代理会拒绝并提示。目标模式故障自动停后应 `butler_goal resume` 而不是再发「继续」。
- 冷根/普通会话的简报由插件 `ctx.agents.resume()` 仅加载后投递，handle 保存在 `warmed` 直到插件卸载；失败/卸载时释放。
- 冷会话侧栏可见性是官方客户端缺陷：`session/disposed` 时 `api-session/removed` 会直接移除列表行，会话转 cold 后可能短暂从侧栏消失，刷新或重新打开后回来。
- 崩溃诊断受主进程限制：插件只读 `crash-*.log`（reason + error 级 console）；`exitCode`、渲染进程内存、最后 UI 操作需要改 DSH Desktop（app.asar）才会记录。本插件不改 DSH 本体。缓解：不要连续打开超大（>10MB）会话；再崩溃记下当时操作。
- 所有接受会话 id 的工具先解析（完整 id/唯一前缀）并确认存在；不存在或歧义立即报错列候选。模型切换仅对存活会话生效，从下一步骤开始。
- 停用插件移除工具/命令/哨兵/投递循环；磁盘上的登记、消息与健康记录保留。

## 开发与测试

```bash
node --test --test-reporter=tap logic.test.js manifest.test.js
```
