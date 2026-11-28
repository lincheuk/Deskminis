# 测试分档与环境要求

从仓库的 `deskminis/` 目录运行。`npm test` 通过项目自己的 Electron Node 模式执行，原生模块必须与 Electron ABI 一致。另有一种不经过 Electron、用 Node 直接跑的方式，见「Linux 与纯 Node」。

## 默认档

`npm test` 执行默认全量。两条会写入真实系统剪贴板的往返用例默认跳过；剪贴板处理器的模拟执行器用例仍然执行。默认档不启用完整进程压力测试。

默认档仍包含下面两条真实剪贴板读取用例，保留真实桥管道与权限授权路径的覆盖。它们需要未锁屏、剪贴板可读的 Windows 桌面会话；锁屏或其它程序占用剪贴板时，读取可能失败。

| 测试文件（位于 `deskminis/tests/`） | 真实读取的检查 |
|---|---|
| `rpc.test.ts` | `permission.respond allow-session 且带 bridgeTriggers`：合并授权后经桥管道读取剪贴板，不再广播权限请求 |
| `bridge-minisd.test.ts` | `权限定域端到端`：首次读取触发授权，会话记忆使第二次读取不再询问 |

这两条用例继续默认运行，`DESKMINIS_TEST_CLIPBOARD` 开关只控制两条写入往返用例。读取失败时保留原日志，核对桌面会话与剪贴板可读性后记录复验结果；单独复验通过不能覆盖原失败，也不能仅凭复验通过断定是环境原因。

## 真实剪贴板档

在可用且未锁屏的 Windows 桌面会话中执行：

```powershell
$env:DESKMINIS_TEST_CLIPBOARD = '1'
npm test -- tests/bridge-handlers.test.ts tests/bridge-cli.test.ts
Remove-Item Env:DESKMINIS_TEST_CLIPBOARD
```

`npm run verify:windows -- --evidence <新的证据目录>` 在它的全量子进程中显式打开此开关。两条真实用例会短暂改写剪贴板，现有恢复逻辑只恢复文本；验收前应保存剪贴板中的图片、文件或其它格式。运行该档时不要同时使用剪贴板。默认档的两条真实读取用例仍须满足上节的桌面环境要求。

## 完整进程档

```powershell
$env:DESKMINIS_F09_FULL = '1'
npm test -- tests/proc-lifecycle-process.test.ts tests/proc-own-windows.test.ts
Remove-Item Env:DESKMINIS_F09_FULL
```

完整档覆盖 F09 默认省略的真实进程恢复与性能矩阵。修改子进程归属、启动器、强杀恢复、取消、超时、关停或打包内的进程控制后，以及正式发布验收前，必须运行。不要与其它真实进程验收同时运行。具体矩阵与限制见 [F09 规范](specs/2026-10-04-f09-process-lifecycle.md)。

## 已知受高负载影响的用例

以下清单来自 2026-10-07 质量审查及既有交付记录，不表示这些文件的所有失败都可归因于环境。用例保留原断言、超时和轮询参数，不设置自动重试；失败应保留原日志，再按同一提交、同一环境单独复验并记录结果。

| 测试文件（位于 `deskminis/tests/`） | 受影响的检查 |
|---|---|
| `run-recovery-process.test.ts` | 真实引擎与 shell 强杀、恢复时的握手和状态等待 |
| `crash-log-fork.test.ts` | fork 子进程崩溃日志落盘与退出等待 |
| `search-tools.test.ts` | 灾难性正则测试的事件循环计时断言 |
| `walk-scan.test.ts` | 大目录遍历期间的事件循环计时断言、中途取消的耗时断言（遍历的是仓库自己的 `node_modules`） |
| `convergence-pause.test.ts` | 对端断连、重连和暂停后的异步收敛等待 |
| `skill-zip-bomb.test.ts` | 大 ZIP 校验在负载下的执行时限 |
| `outbound-client.test.ts` | 真实 WebSocket 握手、保活和重连计时 |
| `sync-delete-e2e.test.ts` | 删除传播及保留副本的端到端收敛等待 |

一次完整任务交付仍须全量两遍、类型检查和构建。记录各次结果，区分已存在的失败、新增失败与未验证项；单独复验通过不能覆盖原全量失败。

## Linux 与纯 Node

引擎（`src/minisd`）要能脱离 Electron 运行，所以同一套用例也用 Node 直接跑，Linux 上应当全绿：

```bash
npm ci --ignore-scripts        # 不下载 Electron，也不为它重建原生模块
npm rebuild better-sqlite3     # 为当前的 Node 准备 better-sqlite3
npm run test:node              # 全量；CI 用的是 node scripts/ci-test.mjs stable --node
```

不开界面的引擎跑一整轮带命令执行的对话、再按信号关停，由 `headless-engine-process.test.ts` 验证（Windows 上跳过，那里关停走主进程的消息）。

Node 用与 Electron 自带的同一个大版本（现在是 22）。`node_modules` 里的 `better-sqlite3` 同一时刻只能对上一种 ABI：跑过 `npm rebuild better-sqlite3` 之后 `npm test` 会报 `NODE_MODULE_VERSION` 不匹配，要先 `npm run rebuild` 换回 Electron 的；反过来也一样。照上面带 `--ignore-scripts` 装的没有 Electron 本身，要用 `npm test` 得重新 `npm ci`。

在 Linux 上（`npm test` 与 `npm run test:node` 都一样）下面几类用例会跳过，不算失败：

| 跳过的用例 | 文件里的标记 | 原因 |
|---|---|---|
| 要起真的 `powershell.exe` 的（`shell`、`bridge-*`、`rpc` 里的几例） | `HAS_PS` | 测的是 PowerShell 驱动本身（GBK 兜底、`cmd /c`、桥）；别的平台上命令与终端用 bash 驱动，对应的用例在 `shell-posix.test.ts`，`terminal.test.ts` 按平台给命令、两边都跑 |
| 喂 Windows 路径或依赖 NTFS 特性的（`diagnostics` 认桥运行时的两例、`windows-package-stage` 的 junction） | `WIN` 或 `process.platform` | 输入本身只在 Windows 上出现 |
| 产品代码还没移植到别的平台的 | 注释 `POSIX 待移植` | 移植完成后去掉平台条件；`grep -rn "POSIX 待移植" tests` 列出全部 |

另有两类与平台无关的跳过：

- 要起 Electron 可执行文件的用例只在 `npm test` 下跑（按 `process.versions.electron` 判断），纯 Node 下不装 Electron：`windows-package-composition.test.ts` 里看 ASAR 默认拦截的两例。`smoke-release.test.ts` 的「整条 --mock」一组两种跑法都跑：`npm test` 下冒烟脚本用 Electron 起引擎，纯 Node 下带 `--node`，用同一个 Node 起。
- 以 root 身份跑时，`checkpoint-commit`、`checkpoint-restore` 里各有一例「只读文件」跳过（标记 `ROOT`）：root 不受权限位约束。

新加平台条件时，只给确实属于 Windows 的用例加；因为产品代码还没移植才过不了的，加条件的同时写上 `POSIX 待移植` 和原因。不要为了变绿去跳过别的用例。

## 持续集成（GitHub Actions）

`.github/workflows/ci.yml` 在推送到 main、每个 PR 以及手动触发时执行；下表前两个 job 在 `windows-latest` 上，最后一个在 `ubuntu-latest` 上。分组由 `deskminis/scripts/ci-test.mjs` 决定，本地可用同一脚本复现：

| CI job | 内容 | 失败时 |
|---|---|---|
| Typecheck, build, test | `npm ci`、`npm run typecheck`、`npm run build`，以及 `node scripts/ci-test.mjs stable`（默认档减去「已知受高负载影响的用例」中的 8 个文件） | PR 检查显示失败，上传 vitest JSON 报告；拦不拦合并取决于 main 的分支保护有没有把它设为必需检查 |
| Load-sensitive tests (non-blocking) | `node scripts/ci-test.mjs load-sensitive`：只跑这 8 个文件，逐个文件串行 | job 本身不判失败；发出警告并上传 JSON 报告，不重试 |
| Linux, plain Node | 按「Linux 与纯 Node」安装依赖，再 `node scripts/ci-test.mjs stable --node`（同一组文件，不经过 Electron） | 同第一行 |

「已知受高负载影响的用例」增删文件时，同步修改 `ci-test.mjs` 中的 `LOAD_SENSITIVE`。CI 不替代上面的完整交付要求：剪贴板档、完整进程档与发布验收仍须在 Windows 桌面会话中执行。负载敏感 job 的失败同样按上文约定保留日志并复验，不能因为它不阻塞就忽略。
