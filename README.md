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

## 八个能力

### 1. 一个入口，指挥全局

```
你："现在几个项目到哪了？"
管家：加固验证 14/14 全完成；xashcs2 等 2 个会话空闲；1 个告警待处理
```

`butler_report` 聚合：项目计划进度、所有存活会话及其模型路由、健康标记、发件箱统计。
**不用开十个标签页翻。**

### 2. 跨会话派活，且知道结果

`butler_send` 把自包含简报投进目标会话的持久发件箱：

| 目标状态 | 行为 |
|---|---|
| **live** | 立即进入上下文（运行中在下一步边界注入，空闲时直接开一轮） |
| **cold** | **自动唤醒后送达**——不需要用户先手动点开会话 |
| **不存在的 id** | 不报错，保持排队（已知盲区，见限制） |

派活后自动武装 watch：目标收轮时管家收到完成通知。**多条简报各自独立通知，不会合并。**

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

校验三道：provider 已注册 → model 可解析 → effort 在该模型目录内。生效从目标**下一步**开始（运行中的步骤保持原模型）。省略 effort 走适配器默认，**不继承旧值**。

**团队模式：**

```
butler_set_team { targetSessionId, enabled }
```

只对**根会话**生效，子代理会被 Team service 以 `TEAM_LEAD_REQUIRED` 拒绝。

### 5. 计划跨压缩持久化

plan-keeper 把计划存成**独立的工作区数据**，压缩后重新注入：

- **CAS 并发控制**：`expectedRevision` 不匹配就拒绝，两个会话同时改不会互相覆盖
- **写权限闸门**：有 owner 的步骤只有 owner / lead / 管家能改
- **进度可见**：`project_plan_read` 任何同工作区会话都能读

### 6. 远程压缩会话上下文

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

---

**dsh-butler（12 个）**

| 工具 | 一句话 |
|---|---|
| `butler_report` | 全局进度报告 |
| `butler_send` | 跨会话投递简报 |
| `butler_models` | 观测所有存活会话的模型路由 |
| `butler_set_model` | 切换指定会话模型 |
| `butler_set_team` | 开关团队模式（仅根会话） |
| `butler_new_session` | 新建独立会话并登记工作区 |
| `butler_archive_session` | 归档会话 |
| `butler_restore_session` | 恢复归档会话 |
| `butler_list_archived` | 列出归档会话 |
| `butler_delete_workspace` | 删除工作区注册 |
| `butler_compact` | 远程压缩指定会话的上下文 |
| `butler_answer_question` | 代答目标会话的提问卡（信息不足时） |

**plan-keeper（5 个）**

| 工具 | 一句话 |
|---|---|
| `project_plan_write` | 创建工作区项目计划（CAS 保护） |
| `project_plan_read` | 读取完整计划与步骤笔记 |
| `project_plan_update` | 按步更新（状态/笔记/owner/证据） |
| `plan_write` / `plan_read` | 会话级计划读写 |

**权限模型**：全部 `butler_*` 工具由**单调 guard** 保护，只有通过 `/butler` 登记的管家会话能调用。
会话分叉（rewind 插件编辑消息）后，身份会**自动迁移**到新会话（要求：根会话 + 同 cwd + 晚于登记时间）。

---

### 7. 模型故障自动捕获

模型请求失败时，管家**主动告警**，不用你去问：

| 场景 | 捕获方式 |
|---|---|
| 请求超时 / HTTP 4xx·5xx / 限流 / 鉴权失败 | 监听 `agent/request-error` |
| 内容审核拒绝 / 模型不存在 / 上下文超限 | 同上（按错误码分类） |
| **首 token 卡死**（不报错但无响应） | 监听 `assistant-stream` 的 `start` 帧，90 秒无 chunk 判卡死 |
| 恢复 | 报过警的会话恢复后通知你 |

告警带**可操作信息**：会话、路由（provider/model@effort）、错误码、requestId、建议动作。

派发的会话收轮时，同一 turn 的多个任务**合并成一条通知**，不会一次刷屏。

### 8. 工具集降级监测

DSH 有一种静默故障：会话运行到中途，`pwsh` / `read` / `write` 等核心工具会突然消失，只报 `Error: unknown tool`，不弹窗、不写日志。

原因是宿主层的预设挂载在某些时序下拿不到完整工具表。管家在 `agent/pre-step` 阶段检查核心工具是否齐全：

```
CORE_TOOLS = ['pwsh', 'read', 'write', 'edit', 'glob', 'grep']
```

**任一缺失即告警**，并按严重度分级（缺 `pwsh`/`read`/`write` 为 critical）。告警按“发作期”去重——只在正常→降级的那一次边沿提醒，恢复后重新武装。

实测该状态通常 1–3 轮内自愈，所以提示是「再发一条消息」而不是「新开会话」。

---

## 三条设计原则

### ① 证据，而非自报

「我完成了」不算数。执行方必须写证据文件：

```
.butler/evidence/<主题>.md  →  验证项 + 实际输出 + 三态结论（已验证/未验证/阻塞）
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
| watch 通知 | 派活后自动跟踪，但需验证重启后的恢复行为 |
| `butler_list_archived` | 不提供归档时间和标题（官方 registry 只有 id 数组） |
| 冷会话唤醒 | 唤醒后会**常驻内存**（设计取舍：可用性优先于内存） |
| `butler_set_model` 对子代理 | 源码无层级检查，但运行时行为未验证 |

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
- 追求全自动无人值守的人（这套设计刻意保留了人工确认点）

---

## 许可

[MIT](LICENSE) —— 随便用，商用也行，保留版权声明即可。







