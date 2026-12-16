# Antigravity 会话引擎(任务包 1)

> 范围:ACP 客户端、Antigravity 会话、绑定、权限、改动记录、给界面用的 RPC。界面与提问卡(任务包 2)、Deskminis MCP 服务器(任务包 3)、AGY 子代理(任务包 4)不在这里。
> 依据:agy 1.5.31 与 2026-12-16 在 Windows 上的真机探针。条款红线:只把 AGY 当一个完整的代理来用(ACP 会话),不当模型代理,不碰它的凭据和私有文件。

## 接入点

| 地方 | 做法 |
| --- | --- |
| 绑定 | 新绑定值 `agent:antigravity`(`src/shared/antigravity.ts`)。渲染端 `lib/models/binding.ts` 保留 `agent:` 前缀,不再补成 `provider:`;`Composer.vue` 对它不找思考档的 provider。 |
| 发消息 | `index.ts` 的 `chat.prompt`:幂等、运行中守卫、附件校验、运行账本、落 user 消息、收尾照旧;认出这个绑定后跳过 provider 解析、能力预检和 Deskminis 自己的 MCP 连接,只把 `runAgentLoop` 换成 `AcpSessionManager.runTurn`。不另调模型取标题。 |
| 上下文占用 | `chat.contextInfo` 回最近一次 `usage_update` 的 used / size,没有就回 `null`(渲染端按空处理)。 |
| 换绑 | 从 Antigravity 换到别的模型(或这一条显式指定了别的模型)时关掉这个会话的 agy 进程并丢掉 AGY 会话 id;再换回来开新的 AGY 会话、带上 Deskminis 的记录,否则 AGY 看不到中间那几轮。 |
| 进程 | 每个 Deskminis 会话一个 `agy acp`,经 `spawnCommandOwned`(kind `acp`)进进程账本和不许脱离的作业,正常完整性,不进低完整性沙箱。找 agy:PATH → `%LOCALAPPDATA%\agy\bin\agy.exe` → 设置里的 `antigravity.cliPath`。环境:`childEnv` 再去掉 6 个谷歌密钥变量,加 `AGY_CLI_DISABLE_AUTO_UPDATE=true`。不加 `--disable-telemetry`、`--process-per-session` 等参数。 |
| 存储 | 迁移 [20] 新表 `antigravity_sessions`(会话 → AGY 会话 id、选的模型、思考档、上次的模式),只在本机,不同步;删会话、彻底删除、墓碑清除时一并删。 |
| 关停 | `session/close`,再关 stdin,4 秒没退再经进程账本结束进程树。引擎退出时这一步和别的回收共用 1 秒的预算(见「已知限制」)。 |

## 握手、登录与会话

- `initialize`:`protocolVersion: 1`,`clientInfo` 报 Deskminis 的名字和版本(版本取主进程传下来的 `DESKMINIS_APP_VERSION`),不声明文件、终端和提问能力。`agentInfo.version` 低于 1.5.31 就拒绝并提示升级。
- 会话方法回 `-32000` 时报「没有登录 Antigravity」(错误码 `ANTIGRAVITY_AUTH_REQUIRED`)。`antigravity.login` 起一个临时的 `agy acp`,发 `authenticate`(`oauth-personal`),agy 自己开浏览器,Deskminis 最多等 5 分钟(真机一次约 50 秒)。给 agy 的环境去掉 `ELECTRON_RUN_AS_NODE` 与 `CHROME_CRASHPAD_PIPE_NAME`:真机上无界面运行的引擎带着 `ELECTRON_RUN_AS_NODE=1`,agy 继承后登录页出不来,`authenticate` 一直等到超时。
- 有存下的 AGY 会话 id 就 `session/resume`(重传 `cwd` 与 `mcpServers: []`)。回 `-32000` 时保留 id、报没登录(登录后还能接上原会话);回别的错误(实测找不到会话是 `-32603`)就丢掉 id、`session/new`,把 Deskminis 的记录按约 16k token(留最新的)拼在这条消息前面,并在对话里提示「原来的 Antigravity 会话已经不在,已用 Deskminis 的记录接上」。没有 id 时直接 `session/new`,有记录就带上。会话换了工作区时关掉旧进程,用新目录 resume 同一个 AGY 会话。
- 每次建好或接上会话,用 `session/set_config_option` 依次对齐 `mode`(规划档 `plan`,其余 `default`)、`model`、`thought_level`(按这个会话存下的选择,没有就用当前值),之后以 `config_option_update` 刷新。会话中途换档位就再切一次 `mode`。配置项的字段名认 ACP v1(`id` / `group`)和 v2 草案(`configId` / `groupId`)两种,模型选项扁平和分组都能解析。

## 事件与落库对照

| ACP | Deskminis |
| --- | --- |
| `agent_message_chunk` / `agent_thought_chunk` | `textDelta` / `thinkingDelta`;落库时 thinking 在 text 前面 |
| `tool_call` / `tool_call_update` | `toolStart` / `toolEnd`(只显示,执行在 AGY)。落成 assistant 的 `toolUse`(input 是带 `tool_title` 的 JSON)加紧跟的 user `toolResult`;一批没落定前到的新工具先排队。agy 自己的子代理(`invoke_subagent`)照普通步骤显示 |
| 回合结束时 agy 还没回报结果的工具 | 补一条失败的 `toolResult`(写明「Antigravity 没有回报这一步的结果」),界面不会一直转 |
| `plan` | 落成一次 `plan_update` 调用,右栏照常还原;多个 `in_progress` 只留第一个 |
| `session_info_update` | 会话标题(只在还是「新会话」时改);首轮结束还没有就截第一句话,上限同 `auto-title.ts` |
| `usage_update` | 记下上下文占用;也是插话的落点(见下) |
| `config_option_update` / `available_commands_update` | 刷新配置项 / 斜杠命令,经 `antigravity.status` 给界面 |
| `session/prompt` 回包 | `end_turn` → `endTurn`,`max_tokens` → `maxTokens`,`refusal` → `refusal`,`cancelled` 走停止路径(界面写「已停止」),`max_turn_requests` 报错「Antigravity 单轮请求次数已达上限」,其余按 `endTurn` |

消息只追加不改写;`toolStart` 带已落库的 assistant 消息 id;换回普通模型时 Deskminis 自己的循环可以直接回放这段记录(测试里实跑了一次)。

**插话**:回合还在跑时再发一条 `session/prompt`。agy 把前一条以 `end_turn` 答掉,在新的那条下继续这一轮,不打断工具和它自己的子代理(T3 Code 的 Antigravity 适配器按这个行为实现)。只在落点上发:当前回复已以 `usage_update` 收尾,且没有等结果的工具批(补充不能插在 `toolUse` 与 `toolResult` 之间,和普通循环一样落在工具结果之后)。回合结束时还没发出去的,答完后接着发。只有最近一条 prompt 答完才算这一轮结束;那条 prompt 答完才把补充标为已投递。

**停止**:`chat.cancel` → 挂着的权限请求回 `cancelled`,发 `session/cancel` 通知;15 秒内 `session/prompt` 没以 `cancelled` 返回就按已停止收尾并结束这个会话的 agy 进程。已在 agy 那边跑起来的步骤记为已开始(不记成「没开始、没有副作用」)。

## 权限对照

`session/request_permission` 一律交给现有网关的 `decidePermission`,档位和会话授权由网关管。

| ACP | `PermissionRequest.kind` | detail |
| --- | --- | --- |
| name 以 `mcp_` 开头、`call_mcp_tool`、`_meta.is_mcp_tool_call` | `mcp` | 服务器名 |
| kind `execute` | `shell` | 命令 |
| kind `edit` / `write` / `delete` / `move`,或带路径 / diff 的其它 | `file-write` | 路径;有改前内容时 diff 进 `preview` |
| kind `read` / `search` | `file-read` | 路径或查询 |
| kind `fetch` | `web-fetch` | 网址 |
| 其余 | `mcp` | 工具名 |

完全访问档由网关直接放行,不弹卡,和 stdio MCP 一样(agy 也是跑在 Deskminis 低完整性沙箱外的独立进程,Deskminis 管不到它内部怎么执行)。允许(一次或本会话)都回 `allow_once`,不回 `allow_always`(免得写进用户的 agy 配置);拒绝、超时回 `reject_once`;回合被停止回 `cancelled`;卡上没有对应选项也回 `cancelled`。真机实测:default 模式下 agy 写工作区文件、读工作区外的文件不来问,跑命令和调 MCP 会问,所以 Deskminis 不能承诺 AGY 写文件前一定弹卡,改动记录是兜底。

## 改动记录

`status` 为 completed、带 `type: "diff"` 的 `tool_call_update`(实测是整份文件的改前改后)经 `CheckpointStore.recordExternalWrite` 记成一条已应用的检查点:读磁盘上的当前内容,和 `newText` 对得上才记(只差换行符也算);磁盘是 CRLF、diff 是 LF 时改前内容按 CRLF 存;`oldText` 为 null 记为新建(恢复即删除)。只记工作区里的文件:agy 每轮还会往它自己的目录(`~/.gemini/antigravity-cli/brain/…`)写计划之类的文件,那些不算用户的改动。agy 1.5.31 在 Windows 上报的路径是 `/C:/Users/…`,先去掉开头的斜杠。内容存储、大小上限、恢复前的核对都复用现有的,右栏「改动」清单和恢复照常用。`run_command` 造成的改动没有 diff,不在内。

## 给界面用的接口(任务包 2 接)

- `antigravity.status({ force? })`:agy 在不在、路径、版本、是否够新、是否登录(`agy --version` 与 `agy login --status` 两个短进程,只认退出码;不启动 `agy acp`,结果缓存 30 秒),以及最近一次会话给出的配置项(模型、思考档、模式)与斜杠命令。
- `antigravity.setPath({ path })`:手填 agy 路径,存进设置并重新探测。
- `antigravity.login()`:见上。
- `antigravity.session.setConfig({ sessionId, configId, value })`:设这个会话的模型、思考档或模式;会话开着就立刻切,没开就存下来,下次建会话时对齐。

## 不做的事

界面与提问卡(任务包 2,建会话时不声明提问能力,agy 会把问题写在正文里);Deskminis MCP 服务器(任务包 3,`mcpServers` 先传空);AGY 子代理(任务包 4);客户端的文件与终端能力(agy 不调);额度显示;卡死超时(1.5.31 修了回合卡住,真卡住按停止);托管安装 agy;多账号;读 agy 的私有文件;钩子;`run_command` 造成的改动进改动记录。

## 已知限制

- 引擎退出时关 agy 和别的回收共用 1 秒的预算(`REAP_WAIT_MS`),agy 没在这之内退出,引擎退出时会随作业被结束。探针实测 `session/close` 加关 stdin 后 0.3 到 0.8 秒退出,一般来得及。
- 换绑只在本机生效:另一台设备上接着聊了、再回到这台用 Antigravity,这台仍会接上旧的 AGY 会话。
- agy 打不开浏览器时会往 stdout 打一行登录链接(第三方客户端的做法里见到过,本机没碰上),现在这一行和别的非 JSON 行一样被跳过,用户拿不到链接。要兜底的话由设置页(任务包 2)接。

## 真机验收(Windows,agy 1.5.31)

工具跑着时插话:一轮结束、补充落在工具结果之后、照补充做。改 CRLF 文件:改后仍是 CRLF,撤销还原原字节;新建文件撤销即删除(`oldText` 为 null)。登出后发消息报没登录、AGY 会话 id 保留;经 `antigravity.login` 登录约 50 秒完成。另有状态、首轮 mode、命令卡允许与拒绝、两种停止、规划档、重启续接、删会话与进程不残留,共 12 项。
