# DSH 管家生态

> **把 AI 从「单会话工人」升级成「多会话指挥官」。**

在 DSH 里同时跑多个会话时，真正的痛点不是模型不够强，而是**没人管**：

- 不知道哪个会话卡住了、哪个跑偏了
- 想知道进度，得挨个点进去问
- 长项目上下文一压缩，之前的约定全忘
- 想让 A 会话给 B 会话传个话，只能复制粘贴

这套生态解决的就是这一层：**不是让 agent 更会写代码，而是让 agent 会管项目。**

---

## 两个插件

| 插件 | 角色 | 一句话 |
|---|---|---|
| **dsh-butler** | 指挥官 | 站在所有会话之上：汇总进度、跨会话派活、管理会话生死 |
| **plan-keeper** | 记忆体 | 项目计划独立存盘，压缩不失忆，并发不覆盖 |

单装任何一个都能用，合起来才是完整的「超级管家」。

---

## 十四个能力

### 1. 一个入口，指挥全局

```
你："现在几个项目到哪了？"
管家：加固验证 14/14 全完成；xashcs2 等 2 个会话空闲；1 个告警待处理
```

`butler_report` 聚合：项目计划进度、所有存活会话及其模型路由、健康标记、发件箱统计，以及**每个会话的交接摘要**。
**不用开十个标签页翻。**

### 2. 跨会话派活，且知道结果

`butler_send` 把自包含简报投进目标会话的持久发件箱：

| 目标状态 | 行为 |
|---|---|
| **live** | 立即进入上下文（运行中在下一步边界注入，空闲时直接开一轮） |
| **cold** | **自动唤醒后送达**——不需要用户先手动点开会话 |
| **不存在的 id** | 不报错，保持排队（已知盲区，见限制） |

派活后自动武装 watch：目标收轮时管家收到完成通知。同一 turn 的多条通知会**合并成一条**。

可选 `attachHandover: true`，投递时自动附上目标会话的交接文件摘要。

### 3. 会话与工作区治理

| 工具 | 作用 |
|---|---|
| `butler_new_session` | 在任意目录建**独立根会话**，自动登记工作区（侧栏可见） |
| `butler_archive_session` | 归档，侧栏隐藏，历史保留；**运行中的会话会被拒绝**，绝不静默中断 |
| `butler_restore_session` | 恢复到原工作区分组 |
| `butler_list_archived` | 列出所有归档会话及其归属 |
| `butler_delete_workspace` | 只删工作区**注册**，目录和会话日志一律保留；有未归档会话时拒绝 |

### 4. 模型与团队控制

**看清楚谁在用哪个模型：**

```
butler_models → 每个存活会话：代理名、状态、工作区、provider/model@effort
```

**指哪打哪：**

```
butler_set_model { targetSessionId, provider, model, reasoningEffort? }
```

校验四道：provider 已注册 → model 可解析 → effort 在该模型目录内 → **该 provider 有可用凭据**。

最后一道是血泪教训：切到没有 API key 的 provider 会成功返回，然后会话连续失败跑不起来。现在会直接拒绝：

```
provider "deepseek-official" has no stored credential (DEEPSEEK_API_KEY);
switching would leave the session unable to run
```

生效从目标**下一步**开始（运行中的步骤保持原模型）。省略 effort 走适配器默认，**不继承旧值**。

**团队模式：**

```
butler_set_team { targetSessionId, enabled }
```

只对**根会话**生效，子代理会被 Team service 以 `TEAM_LEAD_REQUIRED` 拒绝。

### 5. Goal 模式跨会话控制

跟用户在界面上做的事完全一样，只是换成管家代劳：

```
butler_goal { targetSessionId, action: 'create', objective: '...', maxGoalRounds: 5 }
butler_goal { targetSessionId, action: 'pause' | 'resume' | 'complete' | 'block' }
butler_goal { targetSessionId, action: 'get' }
```

建完 goal，那个会话就**自己开始连续干活**，每轮自动续跑，上下文压缩也不断。

- 用官方 `ctx.goals` 服务，`GoalRef` 的 `id + revision` 做**乐观锁**
- 官方错误码**原样透传**：`GOAL_ALREADY_EXISTS`、`GOAL_INVALID_TRANSITION`、`GOAL_NOT_FOUND`
- 目标会话不 live 时明确拒绝，**绝不自动 resume**（见限制）
- 每次状态变更写审计：谁的、哪个会话、before/after phase

### 6. 提问卡代答（waterfall claim）

会话弹出 `ask_user_question` 卡时，管家可以**真正回答**，不需要人点：

```
butler_answer_question { targetSessionId }                      ← 先列出待答
butler_answer_question { targetSessionId, callId, answer: "通过" }
```

实现走官方扩展点 `user-questions/request` waterfall——**返回答案就是 claim 这个请求**。

```
会话提问
  → 监听器拦截（不调 next）
  → 登记等待表 + 发告警给管家
  → 管家调 butler_answer_question → resolve
  → 卡消失、tool result 落库、会话继续
  → 90 秒无人答 → next() 交回 UI（不会比没这套更差）
```

用 `AsyncLocalStorage` 挂 `tools/execute` 捕获**真实 callId**（普通提问没有 `wait.callId`），确保只答工具真正触发的、非嵌套的请求。

**批准工具调用、计划审批这类授予权限的卡永远不代答**——那是纯人工边界。

### 7. 会话文件规范：每个会话两个 md

以前证据文件到处飞，越积越乱。现在**一个会话只有两个文件**：

```
.butler/sessions/<会话id前8位>/
  handover.md    ← 交接：目标 / 当前状态（已验证·未验证·阻塞）/ 决策 / 待办 / 坑与失败尝试 / 证据
  plan.md        ← 计划：步骤表 + 变更记录
```

```
butler_session_files { targetSessionId, action: 'read'|'write'|'append'|'list', file: 'handover'|'plan' }
```

- 自动建目录，按固定骨架初始化
- 路径段做白名单校验，**拒绝路径穿越**
- `butler_report` 里每个会话带一行交接摘要
- 无法归属的历史证据归到 `.butler/sessions/_shared/handover.md`

### 8. 计划跨压缩持久化

plan-keeper 把计划存成**独立的工作区数据**，压缩后重新注入：

- **CAS 并发控制**：`expectedRevision` 不匹配就拒绝，两个会话同时改不会互相覆盖
- **写权限闸门**：有 owner 的步骤只有 owner / lead / 管家能改
- **进度可见**：`project_plan_read` 任何同工作区会话都能读

### 9. 远程压缩会话上下文

长会话上下文爆了怎么办？管家能直接压：

```
butler_compact { targetSessionId }
```

走官方 `ctx.compaction.compactNow`——和人工 `/compact` 是**同一个入口**。返回压缩前后的 token 实测值：

```
323,083 → 72,221 tokens (-250,862, 77.6% smaller)
987 history item(s) replaced by one summary node
```

**冷会话也支持**：自动 resume → 压缩 → 释放，不需要用户先点开。
运行中的会话会被拒绝（压缩需要空闲 agent，不静默中断）。目标可以是任意会话，唯独不能是自己。

### 10. 模型故障自动捕获

模型请求失败时，管家**主动告警**，不用你去问：

| 场景 | 捕获方式 |
|---|---|
| 请求超时 / HTTP 4xx·5xx / 限流 / 鉴权失败 | `agent/request-error` |
| 内容审核拒绝 / 模型不存在 / 上下文超限 | 同上（按错误码分类） |
| **回合异常终止** | `turn/end.reason.kind === 'error'` |
| **attempt 级失败** | `assistant/attempt` 的 finish reason（只记录，重试能救就不报） |
| **首 token 卡死**（不报错但无响应） | `assistant-stream` 的 `start` 帧，90 秒无 chunk 判卡死 |
| 恢复 | 报过警的会话恢复后通知你 |

`turn/end` 这一路是补上的关键缺口：有的失败**不产生 `agent/request-error`**，错误只挂在回合结束的 reason 上。漏掉它会让整轮失败静默无感。

告警带**可操作信息**：会话、路由、错误码、requestId、分类建议。`PI_AI_ERROR` 按 message 细分（上游流中断 / 服务端 500 / 缺凭据 / 模型名不被支持）。

### 11. 工具集降级监测

DSH 有一种静默故障：会话运行到中途，`pwsh` / `read` / `write` 等核心工具会突然消失，只报 `Error: unknown tool`，不弹窗、不写日志。

管家在 `agent/pre-step` 阶段检查核心工具是否齐全：

```
CORE_TOOLS = ['pwsh', 'read', 'write', 'edit', 'glob', 'grep']
```

**任一缺失即告警**，并按严重度分级。告警按"发作期"去重——只在正常→降级的那一次边沿提醒，恢复后重新武装。

配套两个工具：

| 工具 | 作用 |
|---|---|
| `butler_tool_diagnose` | 看每个 preset 的挂载诊断 + 每个存活会话的核心工具健康度 |
| `butler_repair_tools` | 对**非 live** 的降级会话走 resume 重新挂载预设树；对 live 会话明确拒绝（拿不到 dispose handle，不假装能修） |

### 12. 死亡螺旋防护：插件重载硬闸门

这条来自一次真实事故。

管家调 `plugin_manager` 做自热重载（禁用 → 重载 → 启用）。重载挂死，配置文件里留下 `disabled: true`，`re-enable` 永远没执行。重启后：

- 管家插件不加载
- **所有 `butler_*` 工具消失**
- 再调 `plugin_manager` 恢复，也挂死
- 只能杀进程 + 手改磁盘配置

根因是官方 `dsh-plugin-manager` 的三个叠加缺陷：配置先落盘失败不回滚、文件锁跨越重载、重载无超时。

本地无法安全修改 `app.asar`，所以在**管家侧**做硬闸门：

```js
// 只读操作放行，任何变更类操作直接拒绝
const readOnly = new Set(['list_plugins', 'list_bundles', 'list_version_exemptions'])
```

agent 发起的 `plugin_manager` 变更一律拒绝，并提示用户走 Plugins 页面或重启 DSH。

### 13. 全域工具约定注入

插件向**所有 agent**（不限管家、不限工作区）注入一段系统提示，长度控制在 150 字以内：

- `mcp__playwright__*` 只用于联网浏览，本地文件用 `read`/`write`/`pwsh`
- 本地成果用系统默认程序打开，不要起浏览器自动化
- 插件重载只能靠用户重启 DSH
- 每个会话只维护那两个 md

**约定写在插件里，而不是某个工作区的 AGENTS.md**——这样新建的工作区和会话自动继承。

### 14. 会话恢复自愈

冷会话被唤醒时会走 `ctx.agents.resume()`，而 resume 在某些时序下会让预设树挂载不全（工具从 80 个塌到 49 个，核心工具全丢）。

现在在 resume 的 setup 回调里**按记录的 preset 重新 mount**，并检查核心工具；失败最多三次后释放管家自己持有的 handle 并发 blocked 告警。

对其他 preset 不强行要求标准核心工具——不同 preset 的工具集本就不同。

---

## 工具清单

**dsh-butler（16 个）**

| 工具 | 一句话 |
|---|---|
| `butler_report` | 全局进度报告（含各会话交接摘要） |
| `butler_send` | 跨会话投递简报 |
| `butler_models` | 观测所有存活会话的模型路由 |
| `butler_set_model` | 切换指定会话模型（含凭据校验） |
| `butler_set_team` | 开关团队模式（仅根会话） |
| `butler_goal` | 跨会话 Goal 模式控制 |
| `butler_answer_question` | 代答目标会话的提问卡 |
| `butler_session_files` | 读写会话的两个固定 md |
| `butler_new_session` | 新建独立会话并登记工作区 |
| `butler_archive_session` | 归档会话 |
| `butler_restore_session` | 恢复归档会话 |
| `butler_list_archived` | 列出归档会话 |
| `butler_delete_workspace` | 删除工作区注册 |
| `butler_compact` | 远程压缩指定会话的上下文 |
| `butler_tool_diagnose` | 预设挂载诊断 + 工具集健康度 |
| `butler_repair_tools` | 修复降级会话的工具集 |

**plan-keeper（5 个）**

| 工具 | 一句话 |
|---|---|
| `project_plan_write` | 创建工作区项目计划（CAS 保护） |
| `project_plan_read` | 读取完整计划与步骤笔记 |
| `project_plan_update` | 按步更新（状态/笔记/owner/证据） |
| `plan_write` / `plan_read` | 会话级计划读写 |

**权限模型**：全部 `butler_*` 工具由**单调 guard** 保护，只有通过 `/butler` 登记的管家会话能调用。
会话分叉（rewind 插件编辑消息）后，身份会**自动迁移**到新会话（要求：根会话 + 同 cwd + 晚于登记时间 + 原管家不 live）。

---

## 三条设计原则

### ① 证据，而非自报

「我完成了」不算数。执行方必须写证据：

```
.butler/sessions/<会话id前8位>/handover.md  →  「证据」段：验证项 + 实际输出 + 三态结论
```

管家只读文件，不采信口头汇报。**这套机制在开发过程中抓到过真实缺陷。**

### ② 不信任摘要字段

DSH 的会话投影里有 `turnOutline.response`，看着像回复，实际是**侧栏卡片的三行预览**（源码里硬编码 120 字符上限）。

拿它当证据核实必然断裂。管家强制：核实要读**原始会话日志**或**证据文件**。

### ③ 只移动，不删除

所有清理操作只做同盘 `MOVE` 到暂存区，附 `_MANIFEST.txt` 和 `_STOP.txt`。

**AI 可以收拾东西，不可以扔东西。** 最终删除永远由人来做。

---

## 已知限制

| 限制 | 说明 |
|---|---|
| 不存在的 sessionId 不报错 | 与 cold 会话同样处理，永久排队（`attempts ≥ 3` 后标记失败） |
| `butler_list_archived` | 不提供归档时间和标题（官方 registry 只有 id 数组） |
| 冷会话唤醒 | 唤醒后会**常驻内存**（设计取舍：可用性优先于内存） |
| `butler_goal` 不自动唤醒 | 目标不 live 时直接拒绝，避免 resume 触发的预设树挂载问题 |
| 插件重载 | 只能由用户重启 DSH 或走 Plugins 页面；官方 `dsh-plugin-manager` 的三个缺陷未在上游修复，仅做了本地防护 |
| 卡死检测的内存表 | `inflight` 由实时流事件填充；插件中途重启会丢失在飞请求的记录 |
| 提问卡代答边界 | 只答 `ask_user_question` 发的普通提问；审批、计划审批类永不代答 |

---

## 安装

```text
plugin_manager install_bundle target=<仓库路径>/dsh-butler
plugin_manager install_bundle target=<仓库路径>/plan-keeper
```

重启 DSH 生效。然后在侧栏目标会话里输入 `/butler` 登记为管家。

---

## 适合谁

- 同时跑 3 个以上 DSH 会话，靠记忆管理进度的人
- 做长周期项目，被上下文压缩反复坑的人
- 想让多个 agent 分工协作，又不想手动当传话筒的人

## 不适合谁

- 只开一个会话写代码的人（用不上指挥层）
- 追求全自动无人值守的人（这套设计刻意保留了人工确认点：审批与授权类操作永不代劳）

---

## 许可

[MIT](LICENSE) —— 随便用，商用也行，保留版权声明即可。