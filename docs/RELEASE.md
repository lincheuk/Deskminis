# 发布检查单（Windows）

> 章程：**正式安装包只来自 main 上由 CI 打包并验收过的提交**（`.github/workflows/package.yml`，GitHub 的 Windows runner），
> 不从个人电脑上传。真 key 冒烟、手动冒烟与更新交接演练仍在 Windows 真机上做。
> 安装包必须在 Windows 上构建——electron-builder 在 Linux 交叉构建
> Windows 目标需要 wine（已实测确认不可行），且随包桥 / keyring 均为 Windows 原生件。

## 0. 发版总清单（0.3.0，照着做）

按顺序做，每一步的细节在后面对应的节里。任何一步有 FAIL 就停下，先处理再往下走。
打包、打包验收与建草稿 Release 由 CI 做；标着「真机」的几步在自己的 Windows 电脑上做。

1. [ ] **0.3.0 这次先做**：删掉源码仓 Releases 里那个 v0.3.0 草稿——它构建自本地 master `6ca4ad6`（没推到远端），
       比 main 少了 11 月的命令执行隔离，不能拿来发。不删的话第 4 步的预检会拒绝（这个版本号已经有 Release）。
2. [ ] 把根 `CHANGELOG.md` 里 `## 0.3.0 — 待发布` 的「待发布」改成发布当天的日期，走 PR 合并到 main，
       等 main 上这个提交的 CI「Typecheck, build, test」变绿（Windows 专属的单测在这里跑）。记下这个提交。
3. [ ] 真机 · 发版冒烟（第 2 节「发版冒烟」）：检出第 2 步的提交，`npm ci`，设好 `ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY` 后跑
       `npm run smoke:release`，结果表里没有 FAIL（退出码 0；「清理」那一行也要是 PASS）。五个用例：Anthropic 官方端点跑
       Fable 5.1 / Opus 5.5 多轮工具调用加一次 `memory_write`、DeepSeek V4 多轮工具调用、把上下文窗口改小后真的压缩一次、
       参数带 `C:\Program Files\…` 的 MCP 试连、命令隔离开着时 shell 里起 `ping -t` 后点停止不留残留。
4. [ ] 建草稿 Release（第 4 节第 1–3 步）：GitHub 的 Actions 页 → Package → Run workflow，分支选 main，勾上 draft_release。
       它在 main 当前的提交上打包（第 1 节）、做打包验收（第 2 节），全过之后在 Releases 建 `v0.3.0` 草稿、传上四件并下载回来再核对一遍；
       更新演练用的高一版安装包放在这次运行的 Artifacts 里。确认这次运行用的提交就是第 3 步冒烟过的那个。
5. [ ] 真机 · 手动冒烟（第 3 节）：从草稿 Release 里下载安装版与便携版，各点一遍。
6. [ ] 真机 · **更新交接演练**（第 3 节末尾）：**发版阻断项，单独一步，不过不发。** 0.3.0 → 0.3.1 这第一次自动更新
       由 0.3.0 装机的代码执行，发出去就改不了。
7. [ ] 发布（第 4 节第 4 步）：到草稿页点 Publish release，不勾 pre-release。**这一下是对外的**，点之前确认第 3、5、6 步都过了。
8. [ ] 发布后核对（第 4 节第 5、6 步）：装好的新版里点「设置 → 关于 → 现在检查」应显示「已是最新」；再用装着 0.1.1 的机器检查一次。

草稿建好之后才发现要改代码：删掉草稿，修复走 PR 合并到 main，再从第 2 步后半接着做——等 main 上这个新提交的 CI 变绿、记下它，
第 3 步冒烟的就是它（没发布过的版本号可以接着用，见第 6 节）。

## 1. 构建

**正式安装包由 CI 构建。** `.github/workflows/package.yml`（Package）在 GitHub 的 `windows-latest` runner 上跑 `npm ci` → `npm run dist`，
紧接着做第 2 节的打包验收；Node 与 npm 的版本同 `ci.yml`。main 上每次推送和每个 PR 都跑一遍（打包坏了当场就知道），
四件产物留在那次运行的 Artifacts 里（`deskminis-windows`，保留 14 天）；手动触发并勾上 draft_release 时才建草稿 Release（第 4 节）。

本地构建只用来自测，或者排查 CI 上的打包失败，产物不上传：

```powershell
git clone https://github.com/lincheuk/Deskminis && cd Deskminis/deskminis
npm ci            # postinstall 自动 electron-rebuild better-sqlite3
npm test          # 应全绿（Linux 上会跳过 Windows 专属的用例，见 TESTING.md「Linux 与纯 Node」；它们在 Windows 上必须过）
npm run typecheck
npm run dist      # 产物在 dist/：Setup.exe + Setup.exe.blockmap + portable.exe + latest.yml
npm run verify:release   # 紧接着核对 dist/ 这四件与随包文件（见第 2 节）
```

- **国内网络下 `npm ci` 可能卡在下载 Electron**（`RequestError: connect ETIMEDOUT …:443`，出在 `node install.js` 那一步）：
  Electron 的下载器默认不读 `HTTPS_PROXY`，直连 GitHub 超时。二选一，设好后重跑 `npm ci`：
  ```powershell
  $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"   # 走镜像
  $env:ELECTRON_GET_USE_PROXY = "1"; $env:GLOBAL_AGENT_HTTPS_PROXY = "http://127.0.0.1:<代理端口>"   # 或走本机代理
  ```
  注意 `npm ci` 一开头就清空 `node_modules`：它失败之后仓库处于不可用状态，不是原来那份还在。
- **构建前先清空 `dist/`**（`Remove-Item dist -Recurse -Force`），并确认 `npm run dist` 的退出码是 0：
  `verify:release` 只能证明四件彼此一致，证明不了它们出自这一次构建——这次构建中途失败时，上一次成功构建留在 `dist/` 里的产物照样全 PASS。
- 若 `dist/` 被其它进程占用（EBUSY）：构建到临时目录，再用
  `$env:DESKMINIS_M5_UNPACKED` / `$env:DESKMINIS_M5_SETUP` 指向产物跑验收，
  发布校验用 `npm run verify:release -- --dist <临时目录的绝对路径>`（见下）。

## 2. 打包验收与发版冒烟（自动断言）

```powershell
npm run e2e:m5
npm run verify:release
```

Package 工作流在 `npm run dist` 之后跑的就是这两条，有一项 FAIL 那次运行就失败、不建草稿。`e2e:m5` 在 CI 里另设了
`DESKMINIS_M5_PROBE_DIR`（多跑一遍包内的行为探针），失败时证据在那次运行的 Artifacts `m5-probe-evidence` 里。
发版冒烟（本节后半）要真 key、要花钱，不进 CI，发版前在真机上跑。

`e2e:m5` 覆盖：extraResources 桥件随包、原生模块 asar 解包、打包态垫片 stdout / 退出码、
含空格安装路径。全 PASS 才继续。

> **F12 安装保护**：`e2e:m5` 使用正式版同一个 appId，但现在安装前检查HKCU/HKLM的32/64位安装登记及运行进程。存在任何登记/DeskMinis进程，或无法可靠读取时，拒绝启动安装器；不会为了验收自动卸载已有版本。请使用没有正式安装的隔离Windows测试环境。卸载本次临时安装前再次核对每条登记路径只指向本次目录，且DeskMinis已经退出；变化或归属不明时保留目录并报FAIL，不启动卸载器。不要用改名/删除登记绕过此保护。
>
> F12本地可重复入口：`npm run verify:windows -- --evidence <新目录>`，记录源码SHA、文件摘要、锁定依赖/原生ABI、全量/类型/构建命令、退出码与原文。干净已审查检出可加`--package --install`构建本地NSIS/portable、核对发布文件并验收临时安装卸载；没有npm命令时可传`--npm-cli <npm-cli.js>`。所有产物仅留本地，构建强制`--publish never`。自动步骤退出0不代表双真实设备、真API、历史旧版升级或独立审查已完成，JSON会列未核验项。
>
> 以下收尾建议也适用于保护加入前的历史临时安装；新脚本失败时不会删除未确认归属的安装目录。
>
> **「§6-1 收尾」那一行是 FAIL**：这份临时安装没卸干净，脚本就不删临时目录（`%TEMP%` 下的 `DeskMinis Install …`：临时安装在它的
> `Program Files\DeskMinis` 里，`old-uninstaller.exe` 是脚本拷出来跑的那份卸载程序）。那一行先写哪里没成，破折号后面按剩下的情形
> 写怎么收拾，临时目录的完整路径也写在那里。四种情形（W3-e2ef 起）：
>
> | 破折号后面写着 | 剩下的情形 | 怎么收拾 |
> |---|---|---|
> | 安装位置登记已清 | 安装位置登记不在了，「应用和功能」那条也没了（卸载程序最后才删两处登记，文件与快捷方式在那之前）；只剩没删掉的文件，多半被占用 | 删掉临时目录 |
> | 卸载程序还在 | 登记还在，卸载程序没卸成：没起来、刚开头就退出或被结束，或者拷它的时候出错 | 到「应用和功能」里卸载 DeskMinis（数据保留），再删临时目录 |
> | 卸载程序已经不在了 | 登记还在，卸到一半（比如超时被结束，文件删了一部分），或者装上了却找不到卸载程序 | 「应用和功能」里卸不掉（它要跑的正是那份已经没了的卸载程序）：按下面「登记还在、卸载程序没了」处理，再删临时目录 |
> | 先在 PowerShell 里查登记 | reg 查不了登记（拒绝访问，或组策略禁用了注册表工具），不知道它还在不在 | 照那一行给的 `Test-Path` 查：`False` 不用再卸；`True` 照那一行接着写的办（卸载程序在不在，脚本已经看过了）。最后删临时目录 |
>
> 收拾完按第 3 节安装。
>
> **中途按了 Ctrl+C**：脚本当场退出，收尾不跑，临时目录原样留着。到「应用和功能」里找 DeskMinis：有就在那里卸载（卸载程序在临时安装里，数据保留；
> 卸载时说找不到卸载程序，就按下一段处理），没有就不用卸。然后删掉临时目录，按第 3 节安装。
>
> **登记还在、卸载程序没了**——卸到一半（上表第三种），或用 W3-e2e 之前的脚本跑过（那时只删目录、不卸载）：
> `HKCU` 下的安装位置登记还指着那个临时目录，照常重装会被**静默装进那个 Temp 路径**（安装向导没有目录页，只在第一页用一行小字写着路径；
> 0.3.0 真机验证实测），「应用和功能」里直接卸载也卸不掉。按这个顺序处理（真机验证实测有效）：
> 照常装一次（会装进那个 Temp 路径）→ 在「应用和功能」里卸载它（这回卸载程序在，能卸干净，数据保留）→ 按第 3 节再装，
> 向导第一页的路径应当是 `…\AppData\Local\Programs\DeskMinis`。也可以先删掉两处登记再装（PowerShell；GUID 由 appId 算出，
> 与脚本里的 `appGuid` 一致），开始菜单与桌面上指向 Temp 的 DeskMinis 快捷方式一并删掉：
>
> ```powershell
> Remove-Item -Recurse 'HKCU:\Software\ecb7325e-e9df-5c5e-b187-bf7bd15b6aa7'
> Remove-Item -Recurse 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\ecb7325e-e9df-5c5e-b187-bf7bd15b6aa7'
> ```

`verify:release`（`deskminis/scripts/verify-release.mjs`，零依赖）逐项核对 `dist/`，每项一行 PASS / FAIL / SKIP，
FAIL 后面写着中文原因；有 FAIL 退出码 1，**有一项 FAIL 就不能上传**（CI 里它跑两遍：打完包一遍，建好草稿后把草稿里的四件下载回来再一遍）：

1. `latest.yml` 在——electron-updater 靠它发现新版，漏了自动更新就永远查不到；
2. 能按 electron-builder 的输出形状读懂它（认不出的结构直接 FAIL，不去猜）；
3. 里面的 `version` 等于 `package.json` 的版本（不等说明 `dist/` 里是旧产物）；
4. `files[0]` 是 `DeskMinis-<版本>-Setup.exe`，安装包的大小与 sha512 和 `latest.yml` 记的一致，
   顶层 `path` / `sha512` 与 `files[0]` 一致——sha512 不符照样上传，所有用户下载完都会报 `ERR_CHECKSUM_MISMATCH`；
5. `Setup.exe.blockmap` 在、是 gzip、块长之和等于安装包大小（不是旧安装包的块表）——缺了下一版没法差分下载；
6. 便携版 `DeskMinis-<版本>-win-x64-portable.exe` 在且非空；
7. `win-unpacked/resources/app-update.yml`（装到用户机器上的更新源）与 `electron-builder.yml` 的 `publish` 段一致——
   这一项装上就改不了，是最后一道闸；
8. 随包的 `LICENSE.txt` 与 `THIRD-PARTY-NOTICES.md` 在 `win-unpacked/resources/` 下，且与仓库根的原件一致。

四件必须出自同一次 `npm run dist`：**不要单独重新打包其中一件**（比如只重打安装包），`latest.yml` 与 blockmap 记的是那一次的安装包。

### 发版冒烟 `npm run smoke:release`（真 key）

`deskminis/scripts/smoke-release.mjs` 把「真 key 冒烟」做成一条命令：`npm run smoke:release` 先构建（`electron-vite build`），
再用 electron 以 node 模式起引擎（`out/main/minisd.js`），经 WebSocket 走 JSON-RPC 跑下面五个用例；已经构建过、只想重跑时用
`node scripts/smoke-release.mjs`（参数相同，只是不先构建）。在 `deskminis/` 下的 PowerShell 里：

```powershell
$env:ANTHROPIC_API_KEY = "<你的 Anthropic key>"   # 用例 anthropic 要它；不设就标「跳过（缺 ANTHROPIC_API_KEY）」
$env:DEEPSEEK_API_KEY  = "<你的 DeepSeek key>"    # 用例 deepseek 要它；不设就标「跳过（缺 DEEPSEEK_API_KEY）」
                                                 # 用例 compact 两把里有哪把就跑哪边的模型，两把都没有才跳过
# $env:DEEPSEEK_MODEL = "deepseek-v4-flash"      # 可选，缺省就是它；要跑 deepseek 时只收 deepseek-v4 族，别的按参数错误退出
npm run smoke:release
Remove-Item Env:ANTHROPIC_API_KEY, Env:DEEPSEEK_API_KEY   # 跑完清掉；这样设的变量只在当前这个 PowerShell 窗口里有效
```

参数都写在同一个 `--` 后面（npm 只吃掉第一个 `--`），例如 `npm run smoke:release -- --mock --only deepseek,mcp-spaces`：

| 参数 | 作用 |
|---|---|
| `--mock` | `anthropic`、`deepseek`、`compact` 三个用例改连脚本自己起的本地假端点（Anthropic 与 OpenAI 兼容各一个，按剧本回工具调用），不要 key、不花钱——用来确认脚本本身能跑（Linux 上也行），**不能代替真 key 那一遍** |
| `--only <用例,…>` | 只跑列出的用例（逗号分隔，可选 `anthropic`、`deepseek`、`compact`、`mcp-spaces`、`shell-stop`；也可写成 `--only=…`），没选的标「跳过（--only 未选）」 |
| `--memory-vault` | 不碰系统凭据库：引擎用内存凭据库（`DESKMINIS_TEST=1`），key 只在引擎进程的内存里 |
| `--help` | 打印用法 |

用例（缺对应环境变量的标「跳过（缺 XXX）」，不算失败）：

| 用例 | 要什么 | 测什么 |
|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | Anthropic 官方端点，`claude-fable-5-1` 与 `claude-opus-5-5` 各跑一个三轮会话：工作区里 `file_write` 再 `file_read`、`memory_write`、再追问一句。要求每轮正常结束、没有 error 事件、三次工具调用都成功、工作区文件与记忆文件里都有约定的标记——`memory_write` 之后系统提示变了，新一代 Claude 的思考块绑定（`drop_block`）在真端点上要过得去 |
| `deepseek` | `DEEPSEEK_API_KEY`（`DEEPSEEK_MODEL` 可选） | DeepSeek V4（缺省 `deepseek-v4-flash`）同样三轮；第二次请求起历史里带着工具调用，`reasoning_content` 回传不对就会 400，判失败 |
| `compact` | `ANTHROPIC_API_KEY` 或 `DEEPSEEK_API_KEY`，有哪把跑哪边的模型 | 上下文压缩。每个模型一个四轮会话，都不用工具：第一轮带一大段填充文字和一个暗号；第一轮过后按实测的请求大小把这个模型配置的上下文窗口手动改小，第四轮开头引擎就会压缩第一轮。要求每轮正常结束、没有压缩失败、确实写下了压缩记录、压缩之后还答得出暗号——摘要的格式校验很严，失败一次这次运行就不再压缩，用户最后会落到「上下文已满」 |
| `mcp-spaces` | 不要 key | 脚本把一个最小的 stdio MCP 服务器写进带空格的目录，参数里再带一个 `C:\Program Files\…` 形状的路径；用裸名 `node`（Windows 上经 cmd.exe 包裹）与 node 的绝对路径（Windows 上多半在 `C:\Program Files\nodejs\`）各登记一台并试连，都要列出工具 |
| `shell-stop` | 不要 key | 用本地假端点让模型调 `shell_execute` 跑长命令（Windows 上是 `ping -t 127.0.0.1`），进程表里看到引擎名下的 ping 之后取消这一回合，断言 5 秒内这些 ping 都没了（非 Windows 上本机缺 shell_execute 要起的程序或 ping 就跳过，跳过原因里写明缺哪个）。Windows 上先确认命令隔离开着——用户默认是开着的，没开直接判 FAIL |

- **隔离**：数据根、agent 根与日志目录一律是新建的临时目录（`DESKMINIS_DATA_DIR` / `DESKMINIS_AGENT_DIR` / `DESKMINIS_LOG_DIR`）。
  agent 根单独给，Windows 上引擎才开命令隔离，和平时用的一样（只给数据根时两者重叠，隔离不开）。命令隔离开着时引擎会给用户目录下
  放凭据的位置（`.ssh`、`.aws` 这些）打「沙箱不许读」的标签，所以交给引擎的 `USERPROFILE` / `APPDATA` 也指到临时目录里，真实的这些目录一个不碰。
  Windows 上凭据写进系统凭据库的
  `DeskMinis-smoke-<进程号>` 服务名下（`DESKMINIS_KEYRING_SERVICE`），结束时删掉本次写进去的条目并核对；系统凭据库探不通时自动改用
  内存凭据库，开头会说明原因；其它平台或带 `--memory-vault` 时一律用内存凭据库。不碰你真实的数据目录与凭据。
  key 只经 RPC 交给引擎（不进命令行，也不进引擎的环境变量），打印的每一行都先把 key 换成 `[已隐藏]`，结束前再扫一遍临时目录，
  有明文 key 判失败。真 key 会产生几次付费调用。
- **结果**：最后打一张 PASS / FAIL / SKIP 表——五个用例外加一行「清理」（先清凭据库，再停引擎并结束它名下没跟着退的进程、
  再清一遍凭据库、扫明文 key、删临时目录，哪一步没做成、或者引擎在冒烟途中自己退出了，这一行就是 FAIL），末尾一行汇总。**有 FAIL 就不发版**，先按表里写的原因处理。
- **压缩的通过率**：`compact` 每个模型只跑一次。这一条 FAIL 时先看「压缩失败：」后面引擎给的原因，再只跑它几遍看是偶发还是必现：
  `node scripts/smoke-release.mjs --only compact`（真 key 每个模型一次约 4.5 万输入 token）。压缩此前没在真模型上验过；
  要不要放宽摘要的格式校验，等有了通过率再定。
- **退出码**：`0` 没有 FAIL（跳过不算失败）；`1` 有 FAIL；`2` 参数错误、要跑 `deepseek` 而 `DEEPSEEK_MODEL` 不是 V4 族，
  或找不到构建产物 / electron（直接跑 `node scripts/smoke-release.mjs` 之前没有构建过，或没有 `npm ci`）。
  中途按 Ctrl+C、Ctrl+Break、关掉窗口或收到 SIGTERM：不再开始新的用例、不再给引擎发新请求，照样清理，只打「清理」那一行、
  不打结果表，再以 128+信号号退出（Ctrl+C 为 130）——这一遍不算数，要重跑。

## 3. 手动冒烟（安装版）

安装版与便携版都从草稿 Release 里下载（第 0 节第 4 步建的；草稿要登录 GitHub 才看得到，在 Releases 页最上面）。

- [ ] 干净机器 / 干净目录安装 `DeskMinis-<版本>-Setup.exe`；SmartScreen「未知发布者」
      属预期（未签名，README 已注明）。
- [ ] **覆盖安装运行中的 0.1.1**（手动升级这条路；自动更新那条见第 4 节第 6 步）：装 0.1.1（源码仓 Release `v0.1.1` 里的安装包），
      建两个会话、配一个 key，关窗藏到托盘；然后运行这一版的 Setup.exe。应当：安装选项页默认「仅为我安装」；
      提示「DeskMinis 正在运行」，点确定后旧版被结束（0.1.1 没有优雅退出，这里是硬结束）；装完两个会话与 key 都在（数据库迁移跑过）；
      开始菜单与桌面各只有一个快捷方式，「应用和功能」里只有一条 DeskMinis、版本是这一版。
- [ ] 任务栏 / 开始菜单 / 窗口图标是**蓝底三对话行**新图标（不是 Electron 默认图标）。
- [ ] 首启：欢迎屏正常，设置 → 模型 配一个 provider（配完确认「当前默认」高亮的是你选的那个）。
- [ ] **跑一回合带工具调用，权限卡出现且能批准 / 拒绝**——这一条是**必验项**：
      权限卡在 0.2.0 之后的界面重做里曾被整个漏掉，1890 例测试全绿也没拦住
      （只读的本地命令默认免询问，要用会改动系统或会联网的命令才触发，比如让 agent 跑 `npm view left-pad`）。
- [ ] 欢迎屏点一个助手卡 → 输入发送 → 会话带 emoji 前缀且规则生效。
- [ ] 定时任务：建一个「每 5 分钟」任务点「运行」→ ⏰ 会话出现、状态回流 ok。
- [ ] Office：让 agent 生成一份 `.docx`，在右栏「改动」里点开 → 预览区渲染出内容
      且顶部有「内容预览 ≠ 版式还原」提示条。
- [ ] 终端：标题栏终端钮拉出底部抽屉，敲一条命令有回显（它是在本会话工作区里另起的 PowerShell，
      与 agent 的 shell 不共享 cd 和环境变量）。
- [ ] 外链：让回复里带一条网页链接，点它——交给系统默认浏览器打开，应用里不多出窗口，主窗口也不被换成那个网页。
- [ ] 打包版快捷键：Ctrl+R 不重载界面、Ctrl+Shift+I 不开开发者工具；Ctrl 加 + / - / 0 能缩放，F11 能全屏
      （云端只用改名的 electron 模拟过打包形态，这一条要在装好的安装版上确认）。
- [ ] 用过一阵之后，`%LOCALAPPDATA%\DeskMinis\logs` 下有当天的 `minisd-<日期>.log`（按天日志），数据目录里没有 `logs`。
- [ ] 扩展市场：导航「扩展市场」能搜出条目（搜不到时看提示是「没有找到」还是「连不上市场」）。
- [ ] 任务面板：右栏「任务」tab 有上下文水位读数。
- [ ] 深浅双主题切一遍（设置 → 外观：跟随系统 / 浅色 / 深色 三态）。
- [ ] 单实例：点窗口的关闭按钮（只是隐藏到托盘），再双击桌面图标——原来的窗口回来，不起第二个。
- [ ] 让 agent 跑过命令、开过终端之后，从托盘「退出」：任务管理器里没有残留的 DeskMinis 进程，
      也没有它起的 powershell 留在后台（自己开着的 PowerShell 窗口不算，看「详细信息」页的命令行分辨）。
- [ ] **只结束主进程**：任务管理器「详细信息」页只结束命令行里不带 `--type=` 的那个 DeskMinis.exe（主进程）。
      几秒内其余 DeskMinis.exe 都应退出，agent 与终端起的进程也都跟着结束；再启动正常，不报「DeskMinis 已在运行」。
      引擎进程要是留了下来，它还握着数据目录锁——这是发布阻断项（引擎发现主进程不在之后会自己有序关停，见下一条的脚本）。
- [ ] **进程树回收的取证脚本**（机制与判定口径见 `docs/specs/2026-10-04-f09-process-lifecycle.md` 第 7 节）：对安装后的应用跑
      `tests/proc-lifecycle-probe.ts --host packaged --app <安装目录>\DeskMinis.exe --scenario all --entry all --evidence <目录> --expect clean`。
      脚本自带临时数据目录与 `--user-data-dir`，不碰正式数据。通过口径：退出码 0（没有残留、没有误伤无关进程、没有「没有结论」的格子）；
      证据 JSON 里每棵树的根 `protection` 是 `job`；`main-kill` 各格引擎自己退出。退出码 2 是环境问题（机器太忙、没等到），单独重跑那一格。
      诊断里「进程托管」一项显示已停用或带原因时，把原因记下来——那台机器上强杀后的回收不受保证。
- [ ] 「设置 → 关于 → 现在检查」：这时 Releases 里还没有这一版，显示「已是最新」属预期；发布之后按第 4 节第 5 步再核一次。
- [ ] 便携版同机再冒烟一次：**先从托盘「退出」安装版**——便携版与安装版共用 `%APPDATA%\DeskMinis`，
      安装版还在托盘里时双击便携版，只会把安装版的窗口叫出来。
- [ ] 便携版的「设置 → 关于 → 现在检查」显示「便携版不自动更新，请到发布页下载新版」，且不下载任何东西
      （靠便携启动器设的 `PORTABLE_EXECUTABLE_DIR` 认出便携版，这一条只能在真机上确认）。
- [ ] 托盘「检查更新…」弹出结果回执（已是最新 / 发现新版正在下载 / 失败原因），关掉即可，不挡主窗口。
- [ ] **任务栏固定**（W3-aumid，云端没法验）：从开始菜单启动 → 右键任务栏按钮「固定到任务栏」→ 从托盘「退出」→ 点固定项启动。
      任务栏上只能有一个 DeskMinis 按钮（固定项就是运行中的那个），不能是一个固定项加一个运行中的按钮。
- [ ] 断网后点「现在检查」：状态行是「更新失败 · 连不上更新服务器（离线或网络受限）」这样一句中文，
      没有英文堆栈和响应头。
- [ ] 更新出错的日志不带响应头：把装好的 `resources\app-update.yml` 里的 `repo:` 临时改成不存在的名字（例如 `Deskminis-nope`），
      从托盘退出再打开（这份文件一个进程只读一次），点「现在检查」（状态行说「发布页上还没有可用的版本……」），
      然后改回原样、再退出打开一次。当天按天日志里这次检查写下的 `[update]` 原文
      有 `HttpError: 404` 与请求地址，响应头一段只剩 `Headers: （响应头略）`，这之后写的行里搜不到 `set-cookie`
      （同一天早些时候旧版本写的行不算）。
- [ ] 安装目录 `resources\` 下有 `LICENSE.txt` 与 `THIRD-PARTY-NOTICES.md`（W1a-1 起随包；
      `extraResources` 的 `from: ../` 指向工程目录之外，缺了就退回在 `deskminis/` 下放拷贝并加一致性测试）。
      `verify:release` 第 8 项查的是 `win-unpacked`，这一条确认装出来的也有。
- [ ] 从旧版本升级装上之后第一次启动：数据目录里的 `sessions\<id>\` 下的工作区、附件等目录与 `shared\` 搬到了
      `%USERPROFILE%\AppData\LocalLow\DeskMinis`，老会话的附件、卸载的长输出能照常打开，「改动」面板能恢复升级前的改动。
- [ ] 卸载：数据目录保留（`deleteAppDataOnUninstall: false`）；`%LOCALAPPDATA%\DeskMinis`（日志）、
      `%USERPROFILE%\AppData\LocalLow\DeskMinis`（会话工作区与附件）与
      `%LOCALAPPDATA%\deskminis-updater`（安装程序留的自身副本与自动更新下载的安装包）也还在——README「数据存在哪」的彻底清理写的就是这几处。

### 更新交接演练（发版阻断项）

**每次发版前做一次，不过不发**（W3-upd）。0.3.0 → 0.3.1 这第一次自动更新由 0.3.0 装机的代码执行，发出去就改不了。
演练用的高一版安装包由 CI 打好：第 0 节第 4 步那次 Package 运行的 Artifacts 里的 `update-rehearsal`，版本号是下一个 patch 加
`-rehearsal.1`（0.3.0 这次是 `0.3.1-rehearsal.1`）。它只留在那次运行的 Artifacts 里，**绝不上传到 Releases**。

1. [ ] 装好草稿里的这一版，把安装目录 `resources\app-update.yml` 改成 `provider: generic` 与 `url: http://127.0.0.1:8000/`
       （`updaterCacheDirName` 那行留着）。
2. [ ] 在那次 Package 运行页面底部的 Artifacts 里下载 `update-rehearsal`，解压到一个空目录（三个文件：
       `DeskMinis-0.3.1-rehearsal.1-Setup.exe`、它的 `.blockmap`、`latest.yml`），在那个目录里起个静态服务：`python -m http.server 8000`。
3. [ ] 重启 DeskMinis，等「有新版本可用」的框：说明写着会打开安装程序。**主窗口藏在托盘里时这个框看不看得见**，记下来。
4. [ ] 点「稍后再说」，再从托盘点「检查更新…」：安装提示重新弹出，回执说「已下载完成」；关于页「现在检查」同样。
5. [ ] 点「重启并安装」：DeskMinis 关闭、安装程序打开；保持默认选项往下点，最后一页点完成——打开的是演练版
       （关于页版本号 0.3.1-rehearsal.1），会话与设置都在。向导实际的样子与对话框说的对不上，发版前改文案。
6. [ ] 看当天的按天日志：有 `[update]` 的发现新版、下载完成、点了「重启并安装」，以及 `electron-updater:` 开头的
       `Install: isSilent: false …` 与启动安装程序那几行。
7. [ ] 卸载演练版，重新装回草稿里正式的这一版（数据保留，`app-update.yml` 随安装恢复）；解压出来的演练包删掉。

拿不到 CI 的演练包时（比如过了 14 天的保留期），在 `deskminis/` 下自己打一个，同样绝不上传。参数要加引号：
PowerShell 会把没加引号的 `-c.extraMetadata.version=…` 在点号处拆开。

```powershell
npx electron-vite build
npx electron-builder --win nsis --publish never "-c.extraMetadata.version=0.3.1-rehearsal.1" "-c.detectUpdateChannel=false" "-c.directories.output=dist-rehearsal"
```

关掉 `detectUpdateChannel` 才会产出 `latest.yml`；打完在 `dist-rehearsal` 里起静态服务，演练完把它删掉。

## 4. 发布到源码仓的 Releases

安装包里写死的更新源是源码仓 `lincheuk/Deskminis` 自己的 Releases（`deskminis/electron-builder.yml` 的 `publish` 段）。
源码仓是公开的，github provider 匿名就能读，不需要 token。

- **发布账号就是更新的信任根**：安装包没有签名时，electron-updater 也就不核对签名——
  谁能往这个仓库的 Release 传资产，谁就能给所有装了 DeskMinis 的机器推送安装包。发布前确认 GitHub 账号开了两步验证，
  仓库没有别的写权限者，也没有第三方应用拿着写授权。签名之后的变化见第 7 节。
- **草稿由 CI 建，发布由人点**：Package 工作流用仓库自带的令牌建草稿，只有预检与建草稿两个作业有写权限，而且只认 main；
  草稿不会自己公开。main 开了分支保护之后，进 main 的改动都要走 PR、过 CI「Typecheck, build, test」。

1. **建草稿**（CI）：Actions 页 → Package → Run workflow，分支选 main，勾上 draft_release。先跑预检，有一条不满足就当场失败、不打包：
   选的是 main；这个提交的 CI「Typecheck, build, test」已经通过；Releases 里还没有 `v<版本>`（草稿也算）；
   根 `CHANGELOG.md` 有 `## <版本>` 这一段，而且不再写着「待发布」。预检过了才打包、验收（第 1、2 节），然后建草稿：
   tag 是 `v<版本>`（如 `v0.3.0`），指向打包的那个提交，发布时 GitHub 才真的创建它；标题 `DeskMinis v<版本>`；
   说明第一行写着构建自哪个提交、哪一次 CI 运行，后面是 `CHANGELOG.md` 里这一版的整段
   （历史：0.1.1 → `6c48c8b`；0.2.0 没有发布过）。
2. 草稿里是 **四个**资产，出自同一次 `npm run dist`：
   - `DeskMinis-<版本>-Setup.exe`
   - `DeskMinis-<版本>-Setup.exe.blockmap`——差分下载靠它；旧版本的 blockmap 要留在旧 Release 下，
     所以**旧 Release 不要删**，删了老用户就只能整包下载
   - `DeskMinis-<版本>-win-x64-portable.exe`
   - **`latest.yml`**——electron-updater 的版本清单，**缺了它自动更新永远查不到新版**；
     里面记着 Setup.exe 的文件名、sha512 与大小，资产不能改名、不能只换其中一个
3. **传上去的再验一遍**（CI 自动做）：建好草稿后，工作流把草稿里的四件下载回来再跑一次 `verify:release`——
   打包那台机器上自洽，不等于传上去的也对（上传中断被截断、漏传 `latest.yml` 或 blockmap，都只在这一步看得见）。
   第 7、8 项会 SKIP 并写明原因（下载回来的只有四件，没有 `win-unpacked`，属正常），其余必须全 PASS。
   这一步失败：删掉刚建的草稿，在那次运行的页面点「Re-run failed jobs」。想自己再核一遍时：
   ```powershell
   $d = Join-Path $env:TEMP "deskminis-release-check"
   Remove-Item $d -Recurse -Force -ErrorAction SilentlyContinue; New-Item -ItemType Directory $d | Out-Null
   gh release download v<版本> --repo lincheuk/Deskminis --dir $d   # 草稿要登录才下得到；没装 gh 就在网页上把四件下载进 $d
   npm run verify:release -- --dist $d
   ```
4. **发布**：手动冒烟与更新交接演练（第 3 节）都过了之后，打开草稿页点 Publish release。
   **不能勾 pre-release**（「Set as a pre-release」），「Set as the latest release」保持勾着：electron-updater 走
   `github.com/<owner>/<repo>/releases/latest` 找最新正式版，草稿和预发布它看不见。
5. 发布后在装好的新版里点「设置 → 关于 → 现在检查」，应显示「已是最新」（不是「更新失败」）。
6. 再用一台装着上一版的机器检查一次，应显示「有新版本 · <版本>」并开始下载。0.3.0 这一次用装着 0.1.1 的机器：
   0.1.1 写死的更新源也是这个仓库，当时仓库私有、检查一直 404，公开后应当能收到 0.3.0——这一跳没有验证过，
   收不到就把原因记下来，并在 CHANGELOG「已知边界」写明 0.1.1 要手动装一次。

## 5. 自动更新须知

- 更新源写死在安装目录的 `resources\app-update.yml`（打包时由 `publish` 段生成）：github provider，
  `lincheuk/Deskminis`。检查走 github.com 的 `releases.atom` 与 `/releases/latest` 两个网页端点，
  不走 API、不需要 token。**要换更新源，只能先在旧源发一个带新 `publish` 配置的过渡版**——装在用户机器上的旧版只认旧源。
  改源时 `deskminis/src/main/update-status.ts` 的 `RELEASES_PAGE_URL` 一起改（`tests/update-error-text.test.ts` 核对两边一致），
  根 `README.md` 的 Releases 链接也一起改（`tests/readme-claims.test.ts` 核对）。
- 已经发过版却显示「发布页上还没有可用的版本」，先看最新那个 Release 是不是误勾了 pre-release、是不是还停在 draft、
  `latest.yml` 有没有传上去。
- 失败原因由主进程译成一句中文（`src/main/update-status.ts` 的 `describeUpdateError`）；原始错误（状态行、请求地址、
  服务器回的错误正文——404 没有、限流与 5xx 有——堆栈与错误码）写进主进程的 stderr 与按天日志
  `%LOCALAPPDATA%\DeskMinis\logs\minisd-<日期>.log`，每行带 `[update]`。服务器回的响应头不写（GitHub 匿名访问也回会话 cookie），
  整段 releases.atom 也截掉，见 `updateErrorForLog`。
  更新的过程（发现新版、已是最新、下载完成、点了「重启并安装」）与 electron-updater 自己的记录（安装参数、启动安装程序）也在这里。
- 便携版不参与自动更新：主进程认出便携版（环境变量 `PORTABLE_EXECUTABLE_DIR`）就不检查、不下载，
  状态显示「便携版不自动更新，请到发布页下载新版」。
- 下载完成后只提示，不自动安装（`autoInstallOnAppQuit = false`），由用户选择何时重启。

## 6. 版本号与下一版

- **已经发布过的版本号永不复用**：发布后发现问题，一律升 patch 重新发，不在同一个 Release 下换一份构建。
  electron-updater 按版本号判断有没有新版，装了旧那份的机器永远不会再拉同号的新构建；删掉重传也一样。
  只建了草稿、没公开过的不算发布过：删掉草稿就能用同一个版本号重新建（Package 的预检见到同号的 Release 会拒绝，草稿也算，所以先删再触发）。

- 升版：改 `deskminis/package.json` 的 `version`（功能波升 minor，修补升 patch），
  随动 `tests/m5-packaging.test.ts` 版本钉（改锚要在 commit 申报）+ 根 `CHANGELOG.md` 新段
  （标题先写「待发布」，发版当天改成日期）
  + `package-lock.json` 根上的两处 `version`（手改即可，不必为此跑 `npm install`；
  `tests/license-consistency.test.ts` 核对锁根与清单一致）。
  产物名 / e2e-m5 默认路径 / 更新清单都从 package.json 版本派生，无其它硬编码点。
- 依赖：`dependencies` / `devDependencies` 由 `tests/deps-frozen.test.ts` 整体快照钉住（锁根的同名字段一并核对）。
  改依赖先征得用户点头，再同步改快照，并在 commit 正文申报；随包的间接依赖跟着变时，
  照 `tests/license-consistency.test.ts` 的提示同步根 `THIRD-PARTY-NOTICES.md` 第 6 节（非 MIT 的包与没带许可文件的包逐个登记）。
- README 不写死测试例数（`tests/readme-claims.test.ts` 会拦）；例数写在提交正文里。

## 7. 代码签名（有证书之后）

现在的安装包没有签名。签名不需要改代码或配置，只要在 `npm run dist` 之前，在同一个 PowerShell 里设好两个环境变量，
electron-builder 就会给安装版、便携版和里面的 exe 签名：

```powershell
$env:CSC_LINK = "C:\路径\证书.pfx"          # Windows 代码签名证书（OV 或 EV），导出成带私钥的 .pfx
$env:CSC_KEY_PASSWORD = "<pfx 的密码>"
```

- 证书要自己买（向证书颁发机构申请 OV 或 EV 代码签名证书）；`.pfx` 和密码不要进仓库，也不要放进 CI。
- **拿到证书时要先定在哪里签**：上面写的是本地构建时的签法，而正式安装包现在由 CI 构建（第 1 节），两者对不上。
  要么把证书交给 CI（改掉上一条「不放进 CI」，并改 `package.yml`），要么签名的版本改回本地构建再上传（改第 0、4 节）。
  没定之前不要发签名版。
- 签名之后，electron-builder 从证书里取发布者名称写进 `app-update.yml`，装了这一版的机器之后**只接受同一发布者签名的更新**。
  所以一旦开始签，之后每一版都要签，证书续期时发布者名称（证书主题里的 CN）要保持不变。没签名的旧版不核对，照常能更新到签名版。
- 签了之后，README「安装」一节和 CHANGELOG「已知边界」里「安装包没有代码签名」那两句要一起改掉，第 3 节第一条的 SmartScreen 说明也是。
