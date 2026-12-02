// 截图用的假引擎：一个只会按固定数据应答的 WebSocket JSON-RPC 服务。
// 界面只经 WebSocket 和引擎说话，所以换掉这一头就能在没有模型、没有 Windows 的机器上把每个画面摆出来。
// 数据照定稿图里的那一屏写（排查 nginx 502），好让截图和定稿图逐处对得上。
import { WebSocketServer } from 'ws';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const todayAt = (h, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); return Math.floor(d.getTime() / 1000); };

export const SESSION = 'sess-nginx';
const RUN = 'run-nginx-1';

const sessions = [
  { id: 'sess-invoice', title: '跑通发票工具并补全 README', createdAt: NOW - 9 * DAY, updatedAt: NOW - 3 * DAY, pinnedAt: NOW - 2 * DAY },
  { id: 'sess-dl', title: '整理下载目录', createdAt: todayAt(0, 20), updatedAt: todayAt(0, 40) },
  { id: 'sess-weekly', title: '周报草稿：十一月第四周', createdAt: todayAt(0, 5), updatedAt: todayAt(0, 10) },
  { id: SESSION, title: '排查 nginx 502 日志', createdAt: todayAt(0) - DAY + 8 * 3600, updatedAt: todayAt(0) - DAY + 9 * 3600 },
  { id: 'sess-csv', title: '把报价单 Excel 转成 CSV', createdAt: NOW - 5 * DAY, updatedAt: NOW - 4 * DAY },
  { id: 'sess-rust', title: '学习 Rust 所有权', createdAt: NOW - 30 * DAY, updatedAt: NOW - 20 * DAY },
];

const providers = [
  { id: 'prov-anthropic', name: 'Anthropic', hasApiKey: true, modelId: 'claude-sonnet-4-5', kind: 'anthropic' },
  { id: 'prov-local', name: 'Ollama 本机', hasApiKey: false, modelId: 'qwen3:14b', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1' },
];
const modelGroups = [{ id: 'grp-main', name: '主力 + 兜底', memberIds: ['prov-anthropic', 'prov-local'] }];

/** 设置 → 模型：编辑表单里那张规格卡要的 RuntimeModel（形状照 shared/runtime-model.ts）。
 *  四种结论各摆一行（可用、未确认、不可用、不支持），好看能力表在每种情况下的样子。 */
const cap = (state, extra = {}) => ({ state, catalog: { value: state !== 'unsupported', source: 'endpoint' }, endpoint: 'confirmed', transport: 'implemented', ...extra });
const runtimeModel = (p) => ({
  modelId: p?.modelId ?? 'claude-sonnet-4-5', kind: 'anthropic', protocol: 'anthropic',
  endpoint: { class: 'official', host: 'api.anthropic.com', catalogProviderId: 'anthropic' },
  catalog: { record: 'endpoint', name: 'Claude Sonnet 4.5', fetchedAt: Date.now() - 3 * 3600_000, stale: false },
  limits: {
    contextWindow: { value: 200000, source: 'endpoint', declared: 1000000, note: '目录写的是 1,000,000；官方端点要另开测试头才有，这里按 200,000 计。' },
    maxInputTokens: { source: 'none' },
    maxOutputTokens: { value: 64000, source: 'endpoint' },
  },
  requestMaxTokens: 64000,
  input: {
    text: cap('supported'), image: cap('supported'), audio: cap('unsupported'), video: cap('unsupported'),
    pdf: cap('unavailable', { transport: 'app-missing', reason: '模型支持，DeskMinis 还没有接入 PDF 原生输入；先转成文本或图片再发' }),
  },
  output: { text: cap('supported'), image: cap('unsupported'), audio: cap('unsupported'), video: cap('unsupported') },
  toolCall: cap('supported'),
  structuredOutput: cap('unknown', { endpoint: 'unconfirmed', reason: '目录说支持，当前端点没有确认' }),
  reasoning: { ...cap('supported'), param: 'budget', control: { budget: { min: 1024, max: 64000 } } },
  overrides: { invalid: [] },
});
const catalogStatus = () => ({ primarySource: 'models.dev', apiUrl: 'https://models.dev/api.json', source: 'models.dev', fetchedAt: Date.now() - 3 * 3600_000, stale: false, modelCount: 2318 });

const assistants = [
  { id: 'as-code', name: '代码助手', avatar: '代', rules: '先读后改；每次改动前说明方案，改完跑一遍测试。', prompts: ['帮我读懂这个项目：从入口开始，讲清核心模块和它们的关系', '看一下当前工作区的目录结构，告诉我这个项目怎么跑起来'], skillIds: [], modelBinding: 'provider:prov-anthropic' },
  { id: 'as-write', name: '写作助手', avatar: '写', rules: '用简洁的中文书面语；先给提纲再展开。', prompts: ['把这段话改得更简洁'], skillIds: [] },
  { id: 'as-data', name: '数据整理', avatar: '数', rules: '处理表格前先确认列含义；输出 Markdown 表格。', prompts: [], skillIds: [], modelBinding: 'group:grp-main' },
];

const skills = [
  { id: 'pdf-toolkit', name: 'pdf-toolkit', description: '合并、拆分、OCR、表单填写等 PDF 处理能力。', isEnabled: true, useCount: 4 },
  { id: 'docx-report', name: 'docx-report', description: '按模板生成 Word 报告，支持目录、页眉页脚与图表。', isEnabled: true, useCount: 1 },
  { id: 'xlsx-cleaner', name: 'xlsx-cleaner', description: '清洗脏表格：表头错位、合并单元格、日期格式统一。', isEnabled: false, useCount: 0 },
];

/** 设置 → 权限：命令隔离开着，不许读的位置照定稿图那五项。 */
const sandbox = {
  setting: true, state: 'on', restartNeeded: false,
  sensitive: {
    busy: false, extra: [],
    items: [
      { id: 'ssh', label: 'SSH 密钥（.ssh）', defaultOn: true, enabled: true, paths: [{ path: 'C:\\Users\\veron\\.ssh', state: 'protected' }] },
      { id: 'git', label: 'Git 明文凭据（.git-credentials）', defaultOn: true, enabled: true, paths: [{ path: 'C:\\Users\\veron\\.git-credentials', state: 'missing' }] },
      { id: 'netrc', label: '.netrc / _netrc', defaultOn: true, enabled: true, paths: [{ path: 'C:\\Users\\veron\\.netrc', state: 'missing' }, { path: 'C:\\Users\\veron\\_netrc', state: 'missing' }] },
      { id: 'aws', label: 'AWS（.aws）', defaultOn: true, enabled: true, paths: [{ path: 'C:\\Users\\veron\\.aws', state: 'protected' }] },
      { id: 'azure', label: 'Azure CLI（.azure）', defaultOn: true, enabled: true, paths: [{ path: 'C:\\Users\\veron\\.azure', state: 'missing' }] },
    ],
  },
};

const cronJobs = [
  { id: 'cron-1', name: '每日站会摘要', prompt: '读取 ~/notes/standup 目录下今天的笔记，汇总成三条要点，写到 summary.md。', scheduleKind: 'cron', scheduleValue: '0 9 * * 1-5', enabled: true, nextRunAt: NOW + 3600, lastRunAt: NOW - DAY, lastSessionId: 'sess-weekly', lastStatus: 'ok', createdAt: NOW - 9 * DAY, updatedAt: NOW - DAY },
  { id: 'cron-2', name: '检查磁盘空间', prompt: '运行磁盘占用检查，超过 85% 的盘列出最大的十个目录。', scheduleKind: 'interval', scheduleValue: '120', enabled: true, nextRunAt: NOW + 1800, lastRunAt: NOW - 5400, lastStatus: 'error: 命令超时', createdAt: NOW - 5 * DAY, updatedAt: NOW - 5400 },
  { id: 'cron-3', name: '月底导出账单', prompt: '把本月账单导出为 CSV 并放到 exports 目录。', scheduleKind: 'once', scheduleValue: String(NOW + 2 * DAY), enabled: false, lastStatus: '', createdAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY },
];

const text = (value) => ({ type: 'text', value });
const use = (toolUseId, name, input) => ({ type: 'toolUse', value: { toolUseId, name, input: JSON.stringify(input) } });
const result = (toolUseId, output, success = true) => ({ type: 'toolResult', value: { toolUseId, output, success } });
// 这一轮从 72 秒前开始：批准中的画面里「已用」读作 1 分 12 秒，不随截图的钟点变
const T0 = NOW - 72;

const SUBAGENT = 'subagent_run';
/** 已经做完的那次委派：交给它的任务、它交回的要点（父会话里那次调用的结果）。 */
const AGENT_DONE_TASK = '读 ~/.pm2/logs/orders-api-error.log，找出 orders-api 今天第一次退出的时间和报错。只读，不要重启任何服务。\n交回：第一次退出的时间、报错首行、出处（文件:行）。';
const AGENT_DONE_RESULT = '子代理「查清 orders-api 为什么崩溃」做完了。它交回的要点：\n\n- 08:14:01 起 orders-api 连不上 Postgres（`ECONNREFUSED 127.0.0.1:5432`），进程退出，pm2 重启 15 次后放弃，标成 errored。出处：`~/.pm2/logs/orders-api-error.log` 第 2207 行。\n- Postgres 在 08:13:58 因为磁盘写满停了，出处：`/var/log/postgresql/postgresql-15-main.log` 第 88 行。\n- 没做完的：没有看磁盘现在还剩多少。';
/** 还在做的那次委派（「子代理」「子代理批准」「子代理实时」三个画面）：主代理派它时说的话、标题、任务。
 *  任务写得长一点，好看面板里超过 6 行收起的样子。 */
const AGENT_LIVE_INTRO = '重启之前，我再派一个子代理把这一周的崩溃记录翻一遍，看是不是每次都是同一个原因。';
const AGENT_LIVE_TITLE = '翻查 orders-api 近一周的崩溃记录';
const AGENT_LIVE_TASK = [
  '翻查 orders-api 近七天的崩溃记录，判断是不是每次都是同一个原因。',
  '1. 读 ~/.pm2/logs/orders-api-error.log 和 orders-api-out.log，列出每次退出的时间；',
  '2. 对每次退出，找报错首行；',
  '3. 在 /var/log/syslog 里看同一分钟内有没有磁盘、内存相关的告警；',
  '4. 在 /var/log/postgresql/ 下看 Postgres 同一时刻的状态；',
  '5. 只读，不要重启任何服务，不要改配置。',
  '交回：每次崩溃一行（时间、报错首行、出处 文件:行），最后一句结论。',
  '如果日志被轮转过，先说明能看到的最早日期。',
].join('\n');
/** 子代理自己的记录（读接口 chat.subagent.messages 的应答），键是 agentKey。消息 id 与时间只要自洽。 */
const agentRecords = (approving) => ({
  'ma1:0': [
    { id: 's1', role: 'user', createdAt: T0 + 13, parts: [text(AGENT_DONE_TASK)] },
    { id: 's2', role: 'assistant', createdAt: T0 + 14, reasoningContent: '先在 pm2 的错误日志里找第一次退出的那一刻，再顺着报错去看它连的服务。',
      parts: [use('c1', 'file_grep', { tool_title: '在 ~/.pm2/logs 里搜 Error', pattern: 'Error', path: '~/.pm2/logs' })] },
    { id: 's3', role: 'user', createdAt: T0 + 15, parts: [result('c1', 'orders-api-error.log:2207: Error: connect ECONNREFUSED 127.0.0.1:5432\norders-api-error.log:2213: Error: connect ECONNREFUSED 127.0.0.1:5432')] },
    { id: 's4', role: 'assistant', createdAt: T0 + 16, parts: [
      text('报错都是连不上 5432，也就是 Postgres。再看 Postgres 自己的日志。'),
      use('c2', 'file_read', { tool_title: '读取 postgresql-15-main.log 第 80–100 行', path: '/var/log/postgresql/postgresql-15-main.log', offset: 80, limit: 20 }),
    ] },
    { id: 's5', role: 'user', createdAt: T0 + 17, parts: [result('c2', '2026-11-27 08:13:58 PANIC: could not write to file "pg_wal/xlogtemp.1123": No space left on device')] },
    { id: 's6', role: 'assistant', createdAt: T0 + 18, parts: [text('- 08:14:01 起 orders-api 连不上 Postgres（`ECONNREFUSED 127.0.0.1:5432`），进程退出，pm2 重启 15 次后放弃，标成 errored。出处：`~/.pm2/logs/orders-api-error.log` 第 2207 行。\n- Postgres 在 08:13:58 因为磁盘写满停了，出处：`/var/log/postgresql/postgresql-15-main.log` 第 88 行。\n- 没做完的：没有看磁盘现在还剩多少。')] },
  ],
  'ma2:0': [
    { id: 'v1', role: 'user', createdAt: T0 + 22, parts: [text(AGENT_LIVE_TASK)] },
    { id: 'v2', role: 'assistant', createdAt: T0 + 24, reasoningContent: '先列出 pm2 的日志文件，确认轮转到哪天，再按「exited with code」找每次退出。',
      parts: [
        use('d1', 'file_list', { tool_title: '列出 ~/.pm2/logs', path: '~/.pm2/logs' }),
        use('d2', 'file_grep', { tool_title: '搜 exited with code', pattern: 'exited with code', path: '~/.pm2/logs' }),
      ] },
    { id: 'v3', role: 'user', createdAt: T0 + 26, parts: [
      result('d1', 'orders-api-error.log\norders-api-error.log.1\norders-api-out.log'),
      result('d2', 'orders-api-out.log:88: [PM2] App [orders-api:0] exited with code [1] via signal [SIGINT]\n…共 4 处'),
    ] },
    { id: 'v4', role: 'assistant', createdAt: T0 + 30, parts: [
      text('七天里 orders-api 退出过 4 次。还要看系统日志里同一时刻有没有磁盘或内存告警。'),
      use('d3', 'file_read', { tool_title: '读取 /var/log/syslog', path: '/var/log/syslog' }),
    ] },
    // 「子代理」画面里这一步已经读完；「子代理批准」画面里它在等批准，结果还没有
    ...(approving ? [] : [{ id: 'v5', role: 'user', createdAt: T0 + 34, parts: [result('d3', 'Nov 27 08:13:57 web-01 kernel: EXT4-fs warning (device sda1): ext4_dx_add_entry: Directory index full!')] }]),
  ],
});

/** 排查 nginx 502 这个会话落库的消息：一句提问、三步工具、一次计划更新、一次做完的委派、一段结论。 */
const nginxMessages = [
  { id: 'm1', role: 'user', createdAt: T0, parts: [text('nginx 一直报 502，帮我查一下原因并恢复服务')] },
  { id: 'm2', role: 'assistant', createdAt: T0 + 4, reasoningContent: '先确认 error.log 的位置，读最近 200 行，再看 upstream 是哪个服务。',
    parts: [use('t1', 'file_read', { tool_title: '读取 /var/log/nginx/error.log 末 200 行', path: '/var/log/nginx/error.log', tail: 200 })] },
  { id: 'm3', role: 'user', createdAt: T0 + 6, parts: [result('t1', '2026/11/27 08:14:02 [error] 1187#0: *4410 connect() failed (111: Connection refused) while connecting to upstream, upstream: "http://127.0.0.1:3001/api/orders"')] },
  { id: 'm4', role: 'assistant', createdAt: T0 + 9, parts: [
    use('t2', 'shell_execute', { tool_title: 'ss -ltnp | grep 3001', command: 'ss -ltnp | grep 3001' }),
    use('t3', 'shell_execute', { tool_title: 'pm2 status', command: 'pm2 status' }),
  ] },
  { id: 'm5', role: 'user', createdAt: T0 + 12, parts: [result('t2', ''), result('t3', '│ 0  │ orders-api │ fork │ 15 │ errored │ 0% │ 0b │')] },
  // 查原因的那一步交给子代理：委派发出时计划里进行中的是「确认 orders-api 的状态」，右栏「计划」里这一步因此可以点开
  { id: 'mp0', role: 'assistant', createdAt: T0 + 12, parts: [use('tp0', 'plan_update', { tool_title: '更新计划', steps: [
    { title: '读日志，找到出错的上游', status: 'completed' },
    { title: '确认 orders-api 的状态', status: 'in_progress' },
    { title: '重启 orders-api', status: 'pending' },
    { title: '验证 502 已消失', status: 'pending' },
  ] })] },
  { id: 'mp0r', role: 'user', createdAt: T0 + 12, parts: [result('tp0', '计划已更新：共 4 步，已完成 1 步，进行中的是第 2 步「确认 orders-api 的状态」。')] },
  { id: 'ma1', role: 'assistant', createdAt: T0 + 13, parts: [
    text('orders-api 为什么会 errored，我派一个子代理去翻它的日志。'),
    use('call_0', SUBAGENT, { tool_title: '查清 orders-api 为什么崩溃', task: AGENT_DONE_TASK }),
  ] },
  { id: 'ma1r', role: 'user', createdAt: T0 + 13, parts: [result('call_0', AGENT_DONE_RESULT)] },
  // 查清前两步、动手重启之前更新一次计划：右栏「计划」读的是记录里最后一次成功的 plan_update，内容照定稿图那四项
  { id: 'mp1', role: 'assistant', createdAt: T0 + 14, parts: [use('tp1', 'plan_update', { tool_title: '更新计划', steps: [
    { title: '读日志，找到出错的上游', status: 'completed' },
    { title: '确认 orders-api 的状态', status: 'completed' },
    { title: '重启 orders-api', status: 'in_progress' },
    { title: '验证 502 已消失', status: 'pending' },
  ] })] },
  { id: 'mp2', role: 'user', createdAt: T0 + 15, parts: [result('tp1', '计划已更新：共 4 步，已完成 2 步，进行中的是第 3 步「重启 orders-api」。')] },
  { id: 'm6', role: 'assistant', createdAt: T0 + 20, tokenUsage: { inputTokens: 58210, outputTokens: 412 },
    parts: [text('从日志看，全部 502 都指向 `127.0.0.1:3001`，这个上游在 08:14 之后没有再响应。`pm2 status` 显示 `orders-api` 处于 errored 状态。接下来重启它。')] },
];

/** 长一点的历史，用来看滚动、导航轨和 Markdown 各种块。 */
const longMessages = [
  { id: 'l1', role: 'user', createdAt: T0 - 600, parts: [text('把 src/billing 里按损耗折算的计费逻辑讲一下，再给我一个改成按阶梯计费的方案')] },
  { id: 'l2', role: 'assistant', createdAt: T0 - 590, parts: [text('## 现在的算法\n\n计费入口在 `src/billing/charge.ts`，一共三步：\n\n1. 读出本期用量，按 **损耗系数** 折算；\n2. 乘以单价，四舍五入到分；\n3. 写入 `invoices` 表，并发一条 `invoice.created` 事件。\n\n```ts\nexport function charge(usage: number, price: number): number {\n  return Math.round(usage * LOSS_FACTOR * price * 100) / 100;\n}\n```\n\n> 损耗系数目前写死为 1.08，没有按客户区分。\n\n| 阶梯 | 用量区间 | 单价 |\n| --- | --- | --- |\n| 一 | 0 – 1000 | 0.52 |\n| 二 | 1000 – 5000 | 0.48 |\n| 三 | 5000 以上 | 0.41 |\n\n改成阶梯计费只需要替换第 2 步，前后两步不动。详见 [计费说明](https://example.com/billing)。')] },
  { id: 'l3', role: 'user', createdAt: T0 - 400, parts: [text('好，按这个改，改完跑测试')] },
  { id: 'l4', role: 'assistant', createdAt: T0 - 395, parts: [use('e1', 'file_edit', { tool_title: '按阶梯计费改写 charge()', path: 'src/billing/charge.ts', old_string: 'return Math.round(usage * LOSS_FACTOR * price * 100) / 100;', new_string: 'return Math.round(tiered(usage) * 100) / 100;' })] },
  { id: 'l5', role: 'user', createdAt: T0 - 390, parts: [result('e1', '已修改 src/billing/charge.ts')] },
  { id: 'l6', role: 'assistant', createdAt: T0 - 380, parts: [use('e2', 'shell_execute', { tool_title: 'npm test -- billing', command: 'npm test -- billing' })] },
  { id: 'l7', role: 'user', createdAt: T0 - 360, parts: [result('e2', 'FAIL tests/billing.test.ts > 阶梯边界\n  expected 520 to be 519.99', false)] },
  { id: 'l8', role: 'assistant', createdAt: T0 - 350, parts: [text('测试挂了一条：阶梯边界上多算了一分钱，是先四舍五入再求和造成的。我把求和挪到四舍五入之前，再跑一遍。')] },
  { id: 'l9', role: 'user', createdAt: T0 - 200, parts: [text('继续')] },
  { id: 'l10', role: 'assistant', createdAt: T0 - 190, parts: [text('改好了，`billing` 的 14 条测试全部通过。改动只在 `charge.ts` 一个文件里，对外的函数签名没有变。')] },
];

/** 「子代理」「子代理批准」两个画面：结论之后又派了一个子代理，回合还在跑，这次委派的结果还没到。 */
const delegatingMessages = [...nginxMessages,
  { id: 'ma2', role: 'assistant', createdAt: T0 + 22, parts: [
    text(AGENT_LIVE_INTRO),
    use('call_0', SUBAGENT, { tool_title: AGENT_LIVE_TITLE, task: AGENT_LIVE_TASK }),
  ] },
];

const messagesOf = { [SESSION]: nginxMessages, 'sess-invoice': longMessages };

const PERM = {
  requestId: 'perm-1',
  req: { sessionId: SESSION, kind: 'shell', detail: 'pm2 restart orders-api', toolTitle: '重启 orders 服务', note: '这条命令要在沙箱外运行，所以需要你批准' },
  meta: { timeoutMs: 90_000, toolUseId: 't4' },
  origin: 'tool',
};

/** 子代理要读工作区外的文件：卡仍在父会话名下，带着是哪个子代理要的。 */
const AGENT_PERM = {
  requestId: 'perm-agent-1',
  req: { sessionId: SESSION, kind: 'file-read', detail: '/var/log/syslog', toolTitle: '读取 /var/log/syslog', note: '这个文件在工作区外，所以需要你批准',
    agent: { key: 'ma2:0', title: '翻查 orders-api 近一周的崩溃记录' } },
  meta: { timeoutMs: 90_000, toolUseId: 'd3' },
  origin: 'tool',
};

/** 扩展市场：定稿图里的六个技能（四态扫描结论各有一条、一条已装）；MCP 一类故意留空，好看空态。 */
const marketSources = [{ id: 'clawhub', name: 'ClawHub', tier: 'community', kinds: ['skill'], available: true, reachable: 'ok' }];
const marketItem = (name, author, description, downloads, stars, verdict) => ({
  id: `clawhub:${name}`, kind: 'skill', name, author, description, stats: { downloads, stars }, verdict, sourceTier: 'community',
});
const marketSkills = [
  marketItem('pdf-toolkit', 'anthropics', '合并、拆分、OCR、表单填写等 PDF 处理能力。', 18200, 412, 'ok'),
  marketItem('xlsx-cleaner', 'datafolk', '清洗脏表格：表头错位、合并单元格、日期格式统一。', 6100, 133, 'ok'),
  marketItem('git-flow', 'devtools-cn', '分支模型与发布流程的一组命令与检查清单。', 3000, 58, 'unscanned'),
  marketItem('shell-oneliners', 'someone', '常用单行命令合集，包含会修改系统配置的脚本。', 940, 21, 'warn'),
  marketItem('free-credits', 'unknown', '声称可以领取免费额度。', 77, 2, 'malicious'),
  marketItem('docx-report', 'anthropics', '按模板生成 Word 报告，支持目录、页眉页脚与图表。', 15400, 356, 'ok'),
];
const marketReadme = (it) => `---\nname: ${it.name}\nlicense: MIT\n---\n\n## 能做什么\n\n${it.description}\n\n- 只读写你指定的文件，不联网\n- 处理前先列出要改的内容，确认后再动手\n\n## 用法\n\n在对话里直接说要做的事，例如「把这三个 PDF 合并成一个」。\n`;

const files = [
  { name: 'error.log', path: 'error.log', kind: 'file', size: 48211, mtime: NOW - 600 },
  { name: 'notes', path: 'notes', kind: 'dir', size: 0, mtime: NOW - 4000 },
  { name: 'restart.sh', path: 'restart.sh', kind: 'file', size: 211, mtime: NOW - 86000 },
];

const checkpointUsage = {
  usedBytes: 0, blobCount: 0, checkpointCount: 0, quotaBytes: 1 << 30, retentionDays: 30, maxFileBytes: 50 << 20,
  protectedBytes: 0, overQuota: false,
};

const contextInfo = {
  live: true, usedTokens: 61300, windowTokens: 200000, remaining: 200000 - 61300,
  budget: null,
};

/**
 * @param {{ scene: () => string }} opts scene() 返回当前要摆的画面：
 *   'idle'（会话没在跑）、'approve'（回合卡在一张权限卡上）、'empty'（一个会话也没有）、
 *   'agent'（回合在等一个还在做的子代理）、'agent-approve'（那个子代理卡在一张权限卡上）、
 *   'agent-live'（会话没在跑；界面发一条消息之后，这里像真引擎一样推出流式正文、委派的 toolStart 和子代理的落库通知）。
 *   'agent'、'agent-approve' 是重载或重连接上的回合（快照带着 live 尾巴，委派那一行由历史画出）；
 *   'agent-live' 是本窗口发起的回合（普通模式，委派那一行由 toolStart 建的卡画出，走 LiveTurn）。
 */
export function startEngine(opts) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const unknown = new Set();
  const approving = () => opts.scene() === 'approve';
  const delegating = () => opts.scene() === 'agent' || opts.scene() === 'agent-approve';
  /** 回合在跑的画面：批准中、两个子代理画面。 */
  const running = () => approving() || delegating();
  const pending = () => (approving() ? [PERM] : opts.scene() === 'agent-approve' ? [AGENT_PERM] : []);
  const messages = (id) => (id === SESSION && delegating() ? delegatingMessages : messagesOf[id] ?? []);
  const run = () => ({
    runId: RUN, sessionId: SESSION, generation: 1, epoch: 1, state: 'running', step: 'tools', toolBatches: 3,
    origin: { kind: 'user' }, promptId: 'p1', userMessageId: 'm1', createdAt: Date.now() - 72_000, updatedAt: Date.now(),
  });
  /** 'agent-live'：收下 chat.prompt 之后推的事件，与真引擎同序：先流出这一轮的正文，带工具调用的消息落库后发 toolStart，
   *  子代理起跑后每落一条消息发一次落库通知。不带 ev 戳与 run 戳：界面直接交给处理器、不按代次过滤。 */
  const delegateLive = (ws) => {
    const send = (event) => ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'chat.event', params: { sessionId: SESSION, event } }));
    send({ kind: 'textDelta', text: AGENT_LIVE_INTRO });
    send({ kind: 'toolStart', toolUseId: 'call_0', name: SUBAGENT, title: AGENT_LIVE_TITLE, input: JSON.stringify({ tool_title: AGENT_LIVE_TITLE, task: AGENT_LIVE_TASK }), messageId: 'ma2', index: 0 });
    for (const m of agentRecords(false)['ma2:0']) send({ kind: 'agent', agent: 'ma2:0', event: { kind: 'messagePersisted', messageId: m.id } });
  };
  const methods = {
    'state.attach': (p) => ({
      protocol: 1, epoch: 1, instanceId: 'ui-shots', lastSeq: 0, revision: 1, mode: 'snapshot', reason: 'no-cursor',
      snapshot: {
        epoch: 1, instanceId: 'ui-shots', revision: 1, lastSeq: 0, takenAt: Date.now(),
        sessions: opts.scene() === 'empty' ? [] : sessions,
        runs: running() ? [run()] : [], executions: [], artifacts: [], inputs: [],
        live: running() ? [{ runId: RUN, sessionId: SESSION, generation: 1, epoch: 1, text: '', thinking: '', seq: 0 }] : [],
        pendingPermissions: pending().map(x => ({ ...x, askedAt: Date.now() - 1000, remainingMs: 89_000 })),
        ...(p?.sessionId ? { session: { sessionId: p.sessionId, exists: sessions.some(s => s.id === p.sessionId), messages: messages(p.sessionId) } } : {}),
      },
    }),
    'chat.sessions.list': () => (opts.scene() === 'empty' ? [] : sessions),
    'chat.sessions.listRetained': () => [{ id: 'ret-1', title: '旅行预算表', deletedBy: 'A1B2C3D4E5F6', deletedAt: NOW - 7200, retainedAt: NOW - 7000, messageCount: 14, unseenCount: 3, annotationCount: 1 }],
    'chat.messages.list': (p) => messages(p?.sessionId),
    // 只有 'agent-live' 画面会发消息：应答照桩的形状（不带 run 身份），随后推这一轮的事件
    'chat.prompt': (p, ws) => { if (opts.scene() === 'agent-live') setTimeout(() => delegateLive(ws), 100); return { ok: true }; },
    // 子代理自己的过程：本机有记录的两次给出记录，别的（别处发起的、没起跑的）是 null
    'chat.subagent.messages': (p) => ({ messages: p?.sessionId === SESSION ? agentRecords(opts.scene() === 'agent-approve')[`${p.messageId}:${p.index}`] ?? null : null }),
    'chat.contextInfo': () => contextInfo,
    'chat.annotations.list': () => [],
    'chat.input.list': (p) => ({ sessionId: p?.sessionId, inputs: [] }),
    'provider.instances.list': () => providers,
    'provider.getDefault': () => ({ id: 'prov-anthropic' }),
    'provider.runtime.resolve': (p) => ({ runtime: runtimeModel(p), status: catalogStatus(), thinkingPreview: {} }),
    'provider.catalog.get': catalogStatus,
    'provider.catalog.providers': () => ({ providers: [{ id: 'anthropic', api: 'https://api.anthropic.com' }, { id: 'openrouter', api: 'https://openrouter.ai/api/v1' }] }),
    'modelgroup.list': () => modelGroups,
    'assistants.list': () => assistants,
    'skills.list': () => skills,
    'cron.list': () => cronJobs,
    'control.status': () => ({ paused: false }),
    'permission.getPreset': () => ({ preset: 'ask' }),
    // 设置 → 权限：点档位要这句应答才会真的换过去（看「完全访问」那行提醒用）
    'permission.setPreset': () => ({ ok: true }),
    // 设置 → MCP：连上、连不上、停用三种各一台
    'mcp.servers.list': () => ({
      servers: [
        { name: 'filesystem', enabled: true, transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', 'D:\\Docs'] },
        { name: 'fetch', enabled: true, transport: 'stdio', command: 'uvx', args: ['mcp-server-fetch'] },
        { name: 'github', enabled: false, transport: 'streamable-http', url: 'https://api.githubcopilot.com/mcp/' },
      ],
      statuses: [
        { name: 'filesystem', status: 'connected', toolCount: 11 },
        { name: 'fetch', status: 'error', toolCount: 0, lastError: '找不到命令 uvx' },
        { name: 'github', status: 'idle', toolCount: 0 },
      ],
    }),
    'workspace.get': () => ({ root: 'C:\\Users\\veron\\AppData\\Roaming\\DeskMinis\\sessions\\sess-nginx\\workspace', isDefault: true }),
    'files.list': (p) => (p?.dir ? [] : files),
    'attachments.status': () => ({ attachments: [] }),
    // 定稿图里这一轮还没有改动（改动 0）
    'checkpoints.list': () => ({ groups: [], coveredToolUseIds: [], truncated: false, usage: checkpointUsage }),
    'checkpoints.usage': () => checkpointUsage,
    // 形状照 shared/pairing.ts 的 PairedDeviceView。pairing 照现行引擎报告策略（默认 legacy）：定稿图没画认证配对的策略行，
    // 但真实产品里它在，截图要看它排在同步开关下面的样子
    'remote.status': () => ({ devices: [{ peerFingerprint: 'A1B2C3D4E5F6', peerName: '办公室台式机', roomId: 'room-office', createdAt: NOW - 30 * DAY, online: true, lastSeenAt: NOW, pairingProtocol: 2, canUpgradePairing: false }], pairing: { policy: 'legacy', defaultPolicy: 'legacy' } }),
    // 设备页点开「生成配对码」、拨同步开关时要的应答，截图用 --click 看这几个状态
    'remote.pair.begin': () => ({ pairingCode: '0K7M2Q9X4R8T', myFingerprint: 'F0E1D2C3B4A5', expiresIn: 300, protocol: 2, attempts: 5 }),
    'remote.pair.cancel': () => ({ ok: true }),
    'control.pause': () => ({ syncPaused: true }),
    'control.resume': () => ({ syncPaused: false }),
    'sandbox.status': () => sandbox,
    'search.provider.get': () => ({ kind: 'tavily', hasKey: true }),
    'market.sources.list': () => ({ sources: marketSources }),
    'market.installed': (p) => ({ items: p?.kind === 'skill' ? [{ id: 'clawhub:docx-report' }] : [] }),
    'market.search': (p) => ({
      items: p?.kind === 'skill' ? marketSkills.filter(it => !p?.q || it.name.includes(p.q) || it.description.includes(p.q)) : [],
    }),
    'market.detail': (p) => { const item = marketSkills.find(it => it.id === p?.id); return { item, readme: item ? marketReadme(item) : '' }; },
    'market.installPlan': (p) => {
      const it = marketSkills.find(x => x.id === p?.id) ?? marketSkills[0];
      return {
        id: it.id, kind: it.kind, source: { id: 'clawhub', name: 'ClawHub', tier: 'community' }, name: it.name, verdict: it.verdict,
        files: ['SKILL.md', 'scripts/run.py', 'scripts/util.py'], contentHash: '9f2c4e1a7b3d5c80e6f1',
      };
    },
    'market.checkUpdates': () => ({
      updates: [{ id: 'clawhub:docx-report', kind: 'skill', name: 'docx-report', current: '1.2.0', latest: '1.3.1', verdict: 'ok' }],
      unsupported: [], errors: 0,
    }),
    // 设置 → 诊断：三块进页就取的状态，加上点「运行自检」才取的那一块
    'audit.list': () => ({ total: 132, rows: [
      { id: 'au-132', eventType: 'permission.denied', sessionId: SESSION, payload: { req: { tool: 'shell', command: 'systemctl restart nginx' }, outcome: 'timeout', origin: 'tool' } },
      { id: 'au-131', eventType: 'context.compacted', sessionId: 'sess-invoice', payload: { trigger: 'auto', before: 182400, after: 41200 } },
      { id: 'au-130', eventType: 'proc.recovered', sessionId: null, payload: { epoch: 3, trees: 1, unverified: 0 } },
    ] }),
    'proc.trees.snapshot': () => ({
      epoch: 3, takenAt: NOW, ownership: { state: 'active' },
      trees: [
        { id: 'pt-3', epoch: 3, kind: 'shell', sessionId: SESSION, root: { pid: 18244 }, protection: 'job', startedAt: NOW - 120 },
        { id: 'pt-2', epoch: 3, kind: 'mcp', ownerRef: 'filesystem', root: { pid: 9120 }, protection: 'job', startedAt: NOW - 3600 },
        { id: 'pt-1', epoch: 3, kind: 'terminal', sessionId: 'sess-dl', root: { pid: 7736 }, protection: 'job', startedAt: NOW - 5400, endedAt: NOW - 4800, endKind: 'exited', exitCode: 0 },
      ],
    }),
    'diagnostics.dryRun': () => ({
      overall: 'warning', estimatedTokens: 3180,
      promptPreview: '你是 DeskMinis，运行在用户 Windows 电脑上的桌面 agent。\n工作区：C:\\Users\\veron\\AppData\\Roaming\\DeskMinis\\sessions\\sess-nginx\\workspace\n…',
      checks: {
        providers: { status: 'ready', detail: '2 个模型配置可用' },
        defaultProvider: { status: 'ready', detail: 'Anthropic · claude-sonnet-4-5' },
        fallbackChain: { status: 'ready', detail: '主力 + 兜底：2 个成员' },
        modelCatalog: { status: 'ready', detail: 'models.dev，3 小时前更新' },
        bridgeNode: { status: 'warning', detail: 'windows 桥不可用：未找到 node.exe 且随包垫片缺失。windows 桥不可用，主流程不受影响' },
        syncState: { status: 'ready', detail: '同步正常' },
        processOwnership: { status: 'ready', detail: '作业对象已生效' },
        skills: [{ status: 'ready', detail: 'pdf-toolkit' }, { status: 'ready', detail: 'docx-report' }],
        pairing: [{ peerFingerprint: 'A1B2C3D4E5F6', peerName: '办公室台式机', address: '192.168.1.24' }],
      },
    }),
    'state.outcomes': () => ({ outcomes: [] }),
    'terminal.attach': () => ({ cols: 80, rows: 12 }),
  };
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      const fn = methods[msg.method];
      if (!fn) { unknown.add(msg.method); ws.send(JSON.stringify({ id: msg.id, error: { message: `未知方法: ${msg.method}` } })); return; }
      ws.send(JSON.stringify({ id: msg.id, result: fn(msg.params, ws) }));
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({
    port: wss.address().port,
    /** 界面问过而这里没有准备数据的方法；截图脚本收尾时列出来，免得画面悄悄缺一块。 */
    unknown: () => [...unknown].sort(),
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  })));
}
