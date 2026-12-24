# DSH 管家（dsh-butler）

给 DeepSeek Harness 加一个常驻「总管」会话：你只跟管家说话，它替你派工、盯进度、核验结果、处理模型故障与长轮次告警。**它不写代码，它管那些写代码的会话。**

包含两个目录：

- [`dsh-butler/`](dsh-butler/) —— 插件本体（v0.4.4）
- 根 `README.md` —— 本文件

## 安装

1. 在 DSH 的 **Plugins 页面**安装/启用本地包 `<本仓库路径>/dsh-butler`（或在 profile 配置里加入 `@local/dsh-butler`）。
2. 重启 DSH（或重载该插件）。
3. 在你想当管家的那个会话里输入 `/butler`。之后只有这个会话能看到并调用管家工具，其他会话既看不到也调不了。

## 能做什么

- **派工**：把自包含简报投给任意会话（`butler_send`），冷会话会被唤醒后再投递；冷子代理则经其根会话的团队通道恢复，不掉团队归属。
- **看进度**：`butler_report` 汇总存活/冷会话、健康告警、发件箱；`butler_read_reply` 读被派发会话的**最终回答全文**。
- **验证与纠偏**：核验证据（不是只信自报）；读取结果绝不用 turn outline 预览。
- **模型与团队**：`butler_models` / `butler_set_model` 切换路由；`butler_set_team` 开关根会话的 Agent Teams；`butler_goal` 操控目标模式。
- **会话治理**：新建/归档/恢复/列出归档/删除工作区注册、压缩上下文（`butler_compact`）、修复工具集降级（`butler_repair_tools`）。
- **代答提问卡**：普通委托提问可由 `butler_answer_question` 代答；**批准工具调用、计划审批 intent 永远留在界面，不代答**。
- **主动告警**：完成通知、模型故障/中断/恢复、长轮次提醒、无响应（默认 5 分钟、同一 turn 只报一次）、工具集降级、系统内存不足、Desktop 崩溃报告巡检。

所有能力细节、配置表、限制与已知问题见 [`dsh-butler/README.md`](dsh-butler/README.md)。

## 使用要点

- 你只需要一个入口：**和管家对话**。例如「现在各会话什么进度？」「让那个会话把 X 重做一遍」「把那个卡住的会话换到 flash」「这个会话压缩一下」「那个提问卡你答一下，选通过」。
- 管家是**用户授权**的：`/butler` 只能由你输入；模型侧没有登记工具，也调不动 `plugin_manager` 变更类操作（插件重载由你在 Plugins 页面做）。
- 提问卡代答有超时（默认 90 秒），超时会自动交回界面，不会让会话一直等。
- 进度是智能体自报的：管家会要求核验证据，但插件不自动验证真实性。
- 不要在管家/lead 的会话里直接改插件正在用的文件；改完请重载插件。

## 开发

```bash
cd dsh-butler
node --test --test-reporter=tap logic.test.js manifest.test.js
```

## 许可

[MIT](LICENSE)
