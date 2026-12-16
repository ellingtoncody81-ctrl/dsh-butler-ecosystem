# 计划守护（Plan keeper）

跨压缩的**工作区项目计划备忘录**：让智能体在上下文压缩、重启后仍能看到「目标、已完成、下一步、已尝试但失败的路线」，降低重复劳动的概率。v0.4 起只保留**工作区共享项目计划层**（`project_plan_read` / `project_plan_write` / `project_plan_update`）；会话级 `plan_write` / `plan_read` 已移除，旧会话计划记录原样留在磁盘上，不再读写。

## 能保证什么 / 不能保证什么（诚实定位）

**插件机制保证：**
- 项目计划持久落盘，重启不丢；每个模型步骤前重新注入，压缩后依然可见
- 项目计划整表写与按步更新都带修订号 CAS —— 过期写入被拒绝，并发不互相覆盖
- 整表写权限是**工具管线硬约束**（guard 单调拒绝）：仅项目 lead 会话或登记管家可写
- **步骤 owner 硬校验**：有 owner 的步骤仅其 owner（worker 名/路径尾段/会话 id）、lead 或管家可改；无主步骤可认领
- **完成证据门控**：把步骤标为 `completed` 必须附 `evidence`（命令+结果、文件路径或测试结果，12–2000 字符），裸声明被拒绝
- 首次创建的并发竞态由 claims 门闩串联，后写覆盖会被拒绝
- 失败路线（`tried`）随计划注入，且**关键行（进度/下一步/tried/协作规则）排在步骤列表之前** —— 预算截断只丢步骤细节，不丢防重复锚点

**插件不保证：**
- `evidence` 是调用方提交的**自述验证记录**，插件校验它的形式（非空、够长、不超长），**不执行也不复核**其中的命令 —— 真正的核验责任仍在 lead/管家
- 提示词能降低「重做已完成步骤」的概率，但**不能强制**模型遵守；它是记忆锚点，不是行为枷锁

## 功能（项目计划：每工作区一份，跨会话共享）

- `project_plan_write`：**lead/管家专属**（guard 硬拒绝其他会话）；必填 `expectedRevision`（首次创建传 0）；可传 `leadSessionId` 移交 lead。步骤可带 `owner`（负责人标签）、`notes`（决策/结果）、`tried`（已尝试但失败的路线）、`evidence`（完成证据）。
- `project_plan_read`：任何同工作区会话可读；含修订号、lead、全量 notes/tried/evidence；可传 `stepId` 单步读取。
- `project_plan_update`：按步 CAS 更新（status/notes/owner/title/tried/evidence）。**有主步骤仅 owner/lead/管家可改**（guard 硬校验，身份来自子代理运行时 namesOf）；无主步骤任何会话可认领。过期修订号被拒。**标为 `completed` 必须带 `evidence`**。

### 提示词注入
每步动态渲染工作区项目计划（含下一步的 tried 路线）。较旧的已完成步骤折叠为计数行（保留最新 N 条，默认 8，可配），注入段有 8000 字符硬上限与显式截断标记；全部完成后收缩为简短墓碑。

## 命令对照（只读 vs 执行，注意区分）

| 命令 | 类型 | 作用 |
|---|---|---|
| `/keep read` | **只读** | 读出工作区项目计划，不执行不改动 |
| `/keep project read` | **只读** | 同上（兼容旧写法） |
| `/keep` | **执行** | 派发指令：读取/建立项目计划并推进工作 |
| `/keep project` | **执行** | 同上（兼容旧写法） |

其他输入（包括旧的任务派发）现在返回错误提示；会话级计划请改用 handover.md。执行型命令的返回文本会明示「EXECUTION instruction sent」。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `injectProjectPrompt` | `true` | 工作区项目计划注入开关 |
| `promptCompletedLimit` | `8` | 注入中保留展开的最新已完成步骤数，更旧的折叠 |
| `injectPrompt` | `false` | 已废弃的无操作项，仅为兼容旧配置保留（会话计划已移除） |

配置入口：插件管理页本插件条目的配置表单，或 profile 的 `cordis.patch.yml` 中 plan-keeper 行。

## 测试（随包，可独立复跑）

```
node --test logic.test.js manifest.test.js
```

覆盖：输入校验、整表/按步 CAS（stale 拒绝、lead 移交、字段清空）、工作区键、渲染预算/折叠/墓碑/tried、证据门控、owner 匹配、创建门闩、清单与显示资源。无需 Harness 运行时。

## 数据位置与限制

- 落盘：`$DSH_HOME/storages/plan_keeper/`（项目计划按工作区路径哈希；`plans` 为旧会话计划遗留表，不再读写；`creations` 保存创建门闩）。
- 一个工作区只有一份项目计划；整表写会替换旧计划（lead 职责，写前确认目录）。
- 首次创建无 put-if-absent 原语：并发创建时后写覆盖，但失败方会被检测并报错转入 CAS 重试（创建后所有写入均受 CAS 保护）。
- 旧版本记录（v1/v2）自动兼容读取；无 lead 的旧记录在下次成功整表写时认领 lead。
- 停用插件移除工具/命令/注入；磁盘记录保留。
