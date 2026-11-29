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
  { id: 'cron-1', name: '每日站会摘要', prompt: '读取 ~/notes/standup 目录下今天的笔记，汇总成三条要点，写到 summary.md。', scheduleKind: 'cron', scheduleValue: '0 9 * * 1-5', enabled: true, nextRunAt: NOW + 3600, lastRunAt: NOW - DAY, lastStatus: 'ok', createdAt: NOW - 9 * DAY, updatedAt: NOW - DAY },
  { id: 'cron-2', name: '检查磁盘空间', prompt: '运行磁盘占用检查，超过 85% 的盘列出最大的十个目录。', scheduleKind: 'interval', scheduleValue: '120', enabled: true, nextRunAt: NOW + 1800, lastRunAt: NOW - 5400, lastStatus: 'error: 命令超时', createdAt: NOW - 5 * DAY, updatedAt: NOW - 5400 },
  { id: 'cron-3', name: '月底导出账单', prompt: '把本月账单导出为 CSV 并放到 exports 目录。', scheduleKind: 'once', scheduleValue: String(NOW + 2 * DAY), enabled: false, lastStatus: '', createdAt: NOW - 2 * DAY, updatedAt: NOW - 2 * DAY },
];

const text = (value) => ({ type: 'text', value });
const use = (toolUseId, name, input) => ({ type: 'toolUse', value: { toolUseId, name, input: JSON.stringify(input) } });
const result = (toolUseId, output, success = true) => ({ type: 'toolResult', value: { toolUseId, output, success } });
const T0 = todayAt(8, 47);

/** 排查 nginx 502 这个会话落库的消息：一句提问、三步工具、一段结论。 */
const nginxMessages = [
  { id: 'm1', role: 'user', createdAt: T0, parts: [text('nginx 一直报 502，帮我查一下原因并恢复服务')] },
  { id: 'm2', role: 'assistant', createdAt: T0 + 4, reasoningContent: '先确认 error.log 的位置，读最近 200 行，再看 upstream 是哪个服务。',
    parts: [use('t1', 'file_read', { tool_title: '读取 /var/log/nginx/error.log 末 200 行', path: '/var/log/nginx/error.log', tail: 200 })] },
  { id: 'm3', role: 'user', createdAt: T0 + 6, parts: [result('t1', '2026/11/27 08:14:02 [error] 1187#0: *4410 connect() failed (111: Connection refused) while connecting to upstream, upstream: "http://127.0.0.1:3001/api/orders"')] },
  { id: 'm4', role: 'assistant', createdAt: T0 + 9, parts: [
    use('t2', 'shell', { tool_title: 'ss -ltnp | grep 3001', command: 'ss -ltnp | grep 3001' }),
    use('t3', 'shell', { tool_title: 'pm2 status', command: 'pm2 status' }),
  ] },
  { id: 'm5', role: 'user', createdAt: T0 + 12, parts: [result('t2', ''), result('t3', '│ 0  │ orders-api │ fork │ 15 │ errored │ 0% │ 0b │')] },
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
  { id: 'l6', role: 'assistant', createdAt: T0 - 380, parts: [use('e2', 'shell', { tool_title: 'npm test -- billing', command: 'npm test -- billing' })] },
  { id: 'l7', role: 'user', createdAt: T0 - 360, parts: [result('e2', 'FAIL tests/billing.test.ts > 阶梯边界\n  expected 520 to be 519.99', false)] },
  { id: 'l8', role: 'assistant', createdAt: T0 - 350, parts: [text('测试挂了一条：阶梯边界上多算了一分钱，是先四舍五入再求和造成的。我把求和挪到四舍五入之前，再跑一遍。')] },
  { id: 'l9', role: 'user', createdAt: T0 - 200, parts: [text('继续')] },
  { id: 'l10', role: 'assistant', createdAt: T0 - 190, parts: [text('改好了，`billing` 的 14 条测试全部通过。改动只在 `charge.ts` 一个文件里，对外的函数签名没有变。')] },
];

const messagesOf = { [SESSION]: nginxMessages, 'sess-invoice': longMessages };

const PERM = {
  requestId: 'perm-1',
  req: { sessionId: SESSION, kind: 'shell', detail: 'pm2 restart orders-api', toolTitle: '重启 orders 服务', note: '这条命令要在沙箱外运行，所以需要你批准' },
  meta: { timeoutMs: 90_000, toolUseId: 't4' },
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
 *   'idle'（会话没在跑）、'approve'（回合卡在一张权限卡上）、'empty'（一个会话也没有）。
 */
export function startEngine(opts) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const unknown = new Set();
  const approving = () => opts.scene() === 'approve';
  const run = () => ({
    runId: RUN, sessionId: SESSION, generation: 1, epoch: 1, state: 'running', step: 'tools', toolBatches: 3,
    origin: { kind: 'user' }, promptId: 'p1', userMessageId: 'm1', createdAt: Date.now() - 72_000, updatedAt: Date.now(),
  });
  const methods = {
    'state.attach': (p) => ({
      protocol: 1, epoch: 1, instanceId: 'ui-shots', lastSeq: 0, revision: 1, mode: 'snapshot', reason: 'no-cursor',
      snapshot: {
        epoch: 1, instanceId: 'ui-shots', revision: 1, lastSeq: 0, takenAt: Date.now(),
        sessions: opts.scene() === 'empty' ? [] : sessions,
        runs: approving() ? [run()] : [], executions: [], artifacts: [], inputs: [],
        live: approving() ? [{ runId: RUN, sessionId: SESSION, generation: 1, epoch: 1, text: '', thinking: '', seq: 0 }] : [],
        pendingPermissions: approving() ? [{ ...PERM, askedAt: Date.now() - 1000, remainingMs: 89_000 }] : [],
        ...(p?.sessionId ? { session: { sessionId: p.sessionId, exists: sessions.some(s => s.id === p.sessionId), messages: messagesOf[p.sessionId] ?? [] } } : {}),
      },
    }),
    'chat.sessions.list': () => (opts.scene() === 'empty' ? [] : sessions),
    'chat.sessions.listRetained': () => [{ id: 'ret-1', title: '旅行预算表', deletedBy: 'A1B2C3D4E5F6', deletedAt: NOW - 7200, retainedAt: NOW - 7000, messageCount: 14, unseenCount: 3, annotationCount: 1 }],
    'chat.messages.list': (p) => messagesOf[p?.sessionId] ?? [],
    'chat.contextInfo': () => contextInfo,
    'chat.annotations.list': () => [],
    'chat.input.list': (p) => ({ sessionId: p?.sessionId, inputs: [] }),
    'provider.instances.list': () => providers,
    'provider.getDefault': () => ({ id: 'prov-anthropic' }),
    'provider.runtime.resolve': () => ({ runtime: { reasoning: { state: 'supported' } }, status: {}, thinkingPreview: {} }),
    'provider.catalog.get': () => ({}),
    'provider.catalog.providers': () => ({ providers: [] }),
    'modelgroup.list': () => modelGroups,
    'assistants.list': () => assistants,
    'skills.list': () => skills,
    'cron.list': () => cronJobs,
    'control.status': () => ({ paused: false }),
    'permission.getPreset': () => ({ preset: 'ask' }),
    'mcp.servers.list': () => ({ servers: [{ name: 'filesystem', enabled: true, transport: 'stdio', command: 'npx' }], statuses: [{ name: 'filesystem', status: 'connected', toolCount: 11 }] }),
    'workspace.get': () => ({ root: 'C:\\Users\\veron\\AppData\\Roaming\\DeskMinis\\sessions\\sess-nginx\\workspace', isDefault: true }),
    'files.list': (p) => (p?.dir ? [] : files),
    'attachments.status': () => ({ attachments: [] }),
    // 定稿图里这一轮还没有改动（改动 0）
    'checkpoints.list': () => ({ groups: [], coveredToolUseIds: [], truncated: false, usage: checkpointUsage }),
    'checkpoints.usage': () => checkpointUsage,
    'remote.status': () => ({ devices: [{ fingerprint: 'A1B2C3D4E5F6', name: '办公室台式机', online: true, authenticated: true }], pairing: null, policy: 'authenticated' }),
    'sandbox.status': () => sandbox,
    'search.provider.get': () => ({ kind: 'none', hasKey: false }),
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
    'audit.list': () => ({ rows: [], total: 0 }),
    'proc.trees.snapshot': () => ({ trees: [] }),
    'state.outcomes': () => ({ outcomes: [] }),
    'terminal.attach': () => ({ cols: 80, rows: 12 }),
  };
  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      const msg = JSON.parse(String(raw));
      const fn = methods[msg.method];
      if (!fn) { unknown.add(msg.method); ws.send(JSON.stringify({ id: msg.id, error: { message: `未知方法: ${msg.method}` } })); return; }
      ws.send(JSON.stringify({ id: msg.id, result: fn(msg.params) }));
    });
  });
  return new Promise((resolve) => wss.on('listening', () => resolve({
    port: wss.address().port,
    /** 界面问过而这里没有准备数据的方法；截图脚本收尾时列出来，免得画面悄悄缺一块。 */
    unknown: () => [...unknown].sort(),
    close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()); }),
  })));
}
