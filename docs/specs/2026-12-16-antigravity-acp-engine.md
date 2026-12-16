# Antigravity ACP 客户端与会话引擎设计说明（任务包 1）

> **实现范围**：仅涵盖任务包 1（ACP 客户端、Antigravity 会话引擎、模型绑定兼容、外部 diff 文件检查点、零依赖测试替身与预留 RPC）。不包含任务包 2（前端 UI 设置与控制栏）、任务包 3（Deskminis 内置 HTTP MCP 服务端）与任务包 4（Antigravity 子代理协同）。

## 1. 核心目标与绑定契约

- 引入系统级智能体绑定 `agent:antigravity`（定义于 [antigravity.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/shared/antigravity.ts)）。
- 渲染端绑定读取统一经过 [binding.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/renderer/src/lib/models/binding.ts) 与 [Composer.vue](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/renderer/src/ui/Composer.vue)：`normalizeBinding` 保留 `agent:` 前缀，`describeBinding` 识别为 `kind: 'agent'`，禁止将其拆作 `provider:` 或在找不到槽位时回落为默认模型。
- 后端 `chat.prompt` 与 `chat.contextInfo` 在 [index.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/index.ts) 内按会话绑定直接分支，**不复制**幂等去重、运行中互斥锁、附件校验、`RunLedger`、用户消息落库和终态提交链；普通模型与 Antigravity 共用同一个 `emitRunEvent` 与 `inputQueue`。

## 2. `agy` 进程管理、环境变量与合规红线

- **查找顺序**：显式测试注入 → `PATH`（Windows 优先 `.exe`，兜底 `.cmd/.bat`）→ Windows `%LOCALAPPDATA%\agy\bin\agy.exe` → `settings` 中的 `antigravity.cliPath` 手工路径（[env.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/env.ts)）。
- **状态检查按需触发**：`antigravity.status` 仅启动一次性短进程运行 `agy --version` 与 `agy login --status` 并做短时内存缓存，**绝不**为查看状态预先拉起常驻 `agy acp` 进程。
- **环境隔离与普通权限运行**：通过 `childEnv` 剥离全部 `DESKMINIS_*` 变量，同时剥离 `GEMINI_API_KEY`、`GOOGLE_API_KEY`、`GOOGLE_APPLICATION_CREDENTIALS`、`GOOGLE_GENAI_USE_VERTEXAI`、`GOOGLE_CLOUD_PROJECT`、`GOOGLE_CLOUD_LOCATION`，并注入 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。
- **作业对象托管**：通过 `spawnCommandOwned`（`kind: 'acp'`）在 Windows 作业对象内以普通完整性运行 `agy acp`（不启用低完整性命令隔离沙箱，保证内置浏览/认证与子工具能力正常），且在 [SecDiagnostics.vue](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/renderer/src/ui/settings/SecDiagnostics.vue) 补齐显示名称。
- **参数与访问红线**：严格禁止传入 `--process-per-session`、`--disable-telemetry`、`--dangerously-skip-permissions`、`--ide-mcp-port`，且永不读取 `~/.gemini` 等 Antigravity 私有目录。

## 3. ACP v1 协议交互与会话生命周期

- **握手与版本门禁**（[client.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/client.ts)）：发 `{ protocolVersion: 1, clientCapabilities: {}, clientInfo }`（暂不声明 `fs`/`terminal`/`elicitation`）；若服务端 `agentInfo.version` 低于 `1.5.31` 则关闭进程并抛出明确升级错误（`ANTIGRAVITY_VERSION_TOO_LOW`）。
- **未登录保护**：JSON-RPC `-32000` 统一翻译为「没有登录 Antigravity」（错误码 `ANTIGRAVITY_AUTH_REQUIRED`），且当 `session/resume` 返回 `-32000` 时**保留**数据库记录的 `agy_session_id` 不清除。
- **会话持久化与恢复回退**（[MIGRATIONS[20]](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/store/db.ts) & [manager.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/manager.ts)）：
  - 新增 `antigravity_sessions` 表记录 `session_id`、`agy_session_id`、`selected_model`、`thought_level`、`last_mode`；删除会话、彻底删除保留副本或对端墓碑物理清除时同步清理。
  - 重用或重连时携带 `cwd` 与 `mcpServers: []` 调用 `session/resume`；若返回 `-32603` 等非未登录错误，自动回退 `session/new`，向流推送提示「原来的 Antigravity 会话已经不在，已用 Deskminis 的记录接上」，并在首条消息前按约 `16k` tokens 预算逆序截取近期有效历史（[prompt-content.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/prompt-content.ts)）。
  - 每次 `session/new` / `session/resume` 后**必显式调用 `session/set_config_option`**：按权限档设置 `mode`（`plan` 档传 `'plan'`，其余传 `'default'`，覆盖 `1.5.7+` 默认的 `'auto'`），并显式对齐 `model`（同时兼容扁平与分组选项，以及 `id` / `configId`）与 `thought_level`。

## 4. 消息不可变、权限桥接与外部 diff 检查点

- **历史可读性与不可变**（[turn.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/turn.ts)）：消息一经 `chat.appendMessage` 落库永不修改；思考块始终排在文本与 `toolUse` 前；含 `toolUse` 的 `assistant` 消息必紧跟一一配对的 `user(toolResult)`（并发或嵌套到达的新工具暂存队列等待当前批次落定），确保中途切回普通模型 100% 合法可直发；工具输入序列化成带 `tool_title` 的合法 JSON 对象；`plan` 通知转为 `plan_update` 调用（只保留至多 1 个 `in_progress` 以匹配 `readPlanSteps`）。
- **权限四档映射**（[protocol.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/acp/protocol.ts)）：`mcp_*` / `call_mcp_tool` / `_meta.is_mcp_tool_call` 映射为 `kind: 'mcp'`；`execute` 映射为 `'shell'`；文件改写映射为 `'file-write'`。在 Deskminis「本会话允许」或「完全访问」放行时向 AGY 回 `allow_once`（绝不选 `allow_always`）；拒绝或超时回 `reject_once`；取消回 `cancelled`。
- **外部检查点与 CRLF 对齐**（[store.ts](file:///home/antigravity/lincheuk/Deskminis/deskminis/src/minisd/checkpoints/store.ts)）：工具 `completed` 且带 `diff` 时通过 `CheckpointStore.recordExternalWrite` 直接记录 `applied` 行（支持新建文件 `oldText = null` 与磁盘 CRLF/LF 自动对齐），可经既有的 `checkpoints.list` / `checkpoints.restore` 一键还原。
- **取消与运行中 Steer**：取消时先将全部挂起权限回 `cancelled`，发无 `id` 的 `session/cancel` 通知并启动 15 秒强杀兜底；退出会话时先发 `session/close` 再关 `stdin`。Steer 在前段 `prompt` 收尾后将已收片段与用户补充落库，再在同一 `agy_session_id` 上发送后续 `session/prompt` 并标 `delivered`。

## 5. 为任务包 2 / 3 / 4 预留的对齐点

- **任务包 2（设置与界面）**：提供业务 RPC `antigravity.status({ force? })`、`antigravity.setPath({ path })`、`antigravity.login()`、`antigravity.session.setConfig({ sessionId, configId, value })`；`chat.contextInfo` 在无 `usage_update` 时返回 `null`、有值时返回 `{ windowTokens, usedTokens, remaining }`；`chat.event` 失败带 `ANTIGRAVITY_AUTH_REQUIRED` / `ANTIGRAVITY_VERSION_TOO_LOW` / `ANTIGRAVITY_NOT_FOUND` 错误码。
- **任务包 3（内置 HTTP MCP）**：`client.ts` 中的 `newSession` 与 `resumeSession` 均在同一入口传入 `mcpServers: []`，后续只需接入真实描述符数组。
- **任务包 4（子代理）**：`turn.ts` 当前将 AGY 内部调用记作标准步序并已通过 `runRecorder` 记入 `tool_executions`，保留扩展位。
