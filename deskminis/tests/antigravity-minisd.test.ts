import { describe, it, expect, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMinisd, type MinisdHandle, type StartMinisdOpts } from '../src/minisd/index';
import {
  ANTIGRAVITY_BINDING,
  ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE,
  ANTIGRAVITY_RESUMED_WITH_HISTORY_NOTICE,
} from '../src/shared/antigravity';
import { readPlanSteps } from '../src/shared/plan';
import { collectPlan } from '../src/renderer/src/lib/plan/collect';
import {
  assertPaired,
  cardsOf,
  eventsOf,
  mockLlm,
  readDb,
  rpcClient,
  waitFor,
  type Client,
} from './run-ledger-fixture';

const FAKE_AGENT = join(__dirname, 'acp-fake-agent.mjs');

interface EnvHarness {
  handle: MinisdHandle;
  client: Client;
  root: string;
  workspace: string;
  logFile: string;
  stateFile: string;
  readLogs: () => any[];
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function setupMinisdWithFakeAgy(opts: {
  extraAgentEnv?: Record<string, string>;
  cancelTimeoutMs?: number;
  closeTimeoutMs?: number;
  permTimeoutMs?: number;
  existingRoot?: string;
} = {}): Promise<EnvHarness> {
  const root = opts.existingRoot ?? mkdtempSync(join(tmpdir(), 'dm-agy-e2e-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const logFile = join(root, 'agy-calls.ndjson');
  const stateFile = join(root, 'agy-state.json');

  // 在当前进程环境塞入将被隔离剥离的密钥与 DESKMINIS_* 环境变量以验证实际子进程隔离效果
  const savedTest = process.env.DESKMINIS_TEST;
  const savedGemini = process.env.GEMINI_API_KEY;
  const savedGoogle = process.env.GOOGLE_API_KEY;
  const savedCreds = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const savedVertex = process.env.GOOGLE_GENAI_USE_VERTEXAI;
  const savedProj = process.env.GOOGLE_CLOUD_PROJECT;
  const savedLoc = process.env.GOOGLE_CLOUD_LOCATION;

  process.env.DESKMINIS_TEST = '1';
  process.env.GEMINI_API_KEY = 'leak-gemini-key';
  process.env.GOOGLE_API_KEY = 'leak-google-key';
  process.env.GOOGLE_APPLICATION_CREDENTIALS = '/tmp/leak-creds.json';
  process.env.GOOGLE_GENAI_USE_VERTEXAI = 'true';
  process.env.GOOGLE_CLOUD_PROJECT = 'leak-proj';
  process.env.GOOGLE_CLOUD_LOCATION = 'us-central1';

  const restoreEnv = (): void => {
    const restore = (k: string, v: string | undefined) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('DESKMINIS_TEST', savedTest);
    restore('GEMINI_API_KEY', savedGemini);
    restore('GOOGLE_API_KEY', savedGoogle);
    restore('GOOGLE_APPLICATION_CREDENTIALS', savedCreds);
    restore('GOOGLE_GENAI_USE_VERTEXAI', savedVertex);
    restore('GOOGLE_CLOUD_PROJECT', savedProj);
    restore('GOOGLE_CLOUD_LOCATION', savedLoc);
  };

  let handle!: MinisdHandle;
  let client!: Client;
  try {
    const startOpts: StartMinisdOpts = {
      dataDir: root,
      host: '127.0.0.1',
      port: 0,
      ...(opts.permTimeoutMs !== undefined ? { permTimeoutMs: opts.permTimeoutMs } : {}),
      acp: {
        command: process.execPath,
        argsPrefix: [FAKE_AGENT],
        cancelTimeoutMs: opts.cancelTimeoutMs ?? 250,
        closeTimeoutMs: opts.closeTimeoutMs ?? 1000,
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          FAKE_AGY_LOG: logFile,
          FAKE_AGY_STATE: stateFile,
          ...(opts.extraAgentEnv ?? {}),
        },
      },
    };
    handle = await startMinisd(startOpts);
    client = rpcClient(handle.port, handle.authToken);
    await client.ready;
  } catch (e) {
    restoreEnv();
    throw e;
  }

  cleanups.push(async () => {
    try { client.close(); } catch { /* 已关 */ }
    try { await handle.close({ graceMs: 1_500 }); } catch { /* 已关 */ }
    restoreEnv();
    if (!opts.existingRoot) {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* 容错 */ }
    }
  });

  const readLogs = () => {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, 'utf8')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map(l => JSON.parse(l));
  };

  return { handle, client, root, workspace, logFile, stateFile, readLogs };
}

async function createAntigravitySession(client: Client, workspace: string): Promise<string> {
  const created = await client.call('chat.sessions.create', {});
  expect(created.error).toBeUndefined();
  const sessionId = created.result.id as string;
  const wsRes = await client.call('workspace.set', { sessionId, root: workspace });
  expect(wsRes.error).toBeUndefined();
  const bound = await client.call('chat.sessions.setModelBinding', {
    sessionId,
    binding: ANTIGRAVITY_BINDING,
  });
  expect(bound.error).toBeUndefined();
  return sessionId;
}

describe('Antigravity ACP 引擎（minisd 全链路集成）', () => {
  it('未登录返回 -32000 → 「没有登录 Antigravity」并保留映射；antigravity.login 调 authenticate 后可正常对话且环境合规', async () => {
    const h = await setupMinisdWithFakeAgy({ extraAgentEnv: { FAKE_AGY_AUTH: '0' } });

    const status1 = (await h.client.call('antigravity.status', {})).result;
    expect(status1.installed).toBe(true);
    expect(status1.supported).toBe(true);
    expect(status1.loggedIn).toBe(false);
    // 查状态只能起短进程（--version + login --status），绝不提前启动 acp
    expect(h.readLogs().some(e => e.type === 'spawn' && e.argv.includes('acp'))).toBe(false);

    const sid = await createAntigravitySession(h.client, h.workspace);
    const p1 = await h.client.call('chat.prompt', { sessionId: sid, text: '你好' });
    expect(p1.error).toBeUndefined();

    await waitFor('收到未登录错误事件', () => eventsOf(h.client, sid).some(e => e.kind === 'error'));
    const errEv = eventsOf(h.client, sid).find(e => e.kind === 'error');
    expect(errEv.message).toBe(ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE);
    expect(errEv.code).toBe('ANTIGRAVITY_AUTH_REQUIRED');

    // 登录前先确认 contextInfo 还没 usage 时返回 null
    const emptyCtx = (await h.client.call('chat.contextInfo', { sessionId: sid })).result;
    expect(emptyCtx).toBeNull();

    // 调用 antigravity.login 完成 OAuth 登录
    const loginRes = (await h.client.call('antigravity.login', {})).result;
    expect(loginRes.ok).toBe(true);
    expect(loginRes.loggedIn).toBe(true);
    const authRpc = h.readLogs().find(e => e.type === 'rpc' && e.method === 'authenticate');
    expect(authRpc?.params).toEqual({ methodId: 'oauth-personal' });

    // 验证环境变量隔离与禁用参数未传
    const acpSpawn = h.readLogs().find(e => e.type === 'spawn' && e.argv.includes('acp'));
    expect(acpSpawn).toBeDefined();
    expect(acpSpawn.env.deskminisKeys).toEqual([]);
    expect(acpSpawn.env.strippedGoogleKeysPresent).toEqual([]);
    expect(acpSpawn.env.disableAutoUpdate).toBe('true');
    for (const forbidden of ['--process-per-session', '--disable-telemetry', '--dangerously-skip-permissions', '--ide-mcp-port']) {
      expect(acpSpawn.argv).not.toContain(forbidden);
    }
  });

  it('mode 显式对齐、权限档实时联动、分组模型配置持久化、流式思考正文与 usage/标题更新', async () => {
    const h = await setupMinisdWithFakeAgy({ extraAgentEnv: { FAKE_AGY_MODEL_SHAPE: 'grouped' } });
    const sid = await createAntigravitySession(h.client, h.workspace);

    // 运行前设置 model 与 thought_level，应入库并在首次启动后显式调 set_config_option 生效
    const preCfg = await h.client.call('antigravity.session.setConfig', {
      sessionId: sid,
      configId: 'model',
      value: 'claude-sonnet-4',
    });
    expect(preCfg.error).toBeUndefined();
    await h.client.call('antigravity.session.setConfig', {
      sessionId: sid,
      configId: 'thought_level',
      value: 'high',
    });

    await h.client.call('chat.prompt', { sessionId: sid, text: '[STREAM_THINK]' });
    await waitFor('首轮 turnEnd', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const evs = eventsOf(h.client, sid);
    expect(evs.filter(e => e.kind === 'thinkingDelta').map(e => e.text).join('')).toBe('先思考一下，准备作答。');
    expect(evs.filter(e => e.kind === 'textDelta').map(e => e.text).join('')).toBe('你好，这是流式正文。');

    // 确认即使 agent 默认 mode 返回 'auto'，也必显式调用 session/set_config_option 设为 'default'、model 与 thought_level
    const setCfgCalls = h.readLogs().filter(e => e.type === 'rpc' && e.method === 'session/set_config_option');
    expect(setCfgCalls.some(c => c.params.configId === 'mode' && c.params.value === 'default')).toBe(true);
    expect(setCfgCalls.some(c => c.params.configId === 'model' && c.params.value === 'claude-sonnet-4')).toBe(true);
    expect(setCfgCalls.some(c => c.params.configId === 'thought_level' && c.params.value === 'high')).toBe(true);

    // 验证 session_info_update 已更新标题，且 usage_update 已更新 chat.contextInfo
    const listRes = (await h.client.call('chat.sessions.list', {})).result as { id: string; title: string }[];
    expect(listRes.find(s => s.id === sid)?.title).toBe('流式测试会话标题');
    const ctx = (await h.client.call('chat.contextInfo', { sessionId: sid })).result;
    expect(ctx).toEqual({ windowTokens: 100000, usedTokens: 1234, remaining: 98766 });

    // 中途把 Deskminis 权限档切换为 'plan'，应立刻调 session/set_config_option(mode, 'plan')
    await h.client.call('permission.setPreset', { preset: 'plan' });
    await waitFor('plan 模式同步到活动会话', () =>
      h.readLogs().some(e => e.type === 'rpc' && e.method === 'session/set_config_option' && e.params.configId === 'mode' && e.params.value === 'plan'),
    );

    // 再发第二轮普通对话，验证同一 agy 进程被复用（只有 1 次 acp spawn）且收到最新 mode/model/thought_level
    const acpSpawnCount = h.readLogs().filter(e => e.type === 'spawn' && e.argv.includes('acp')).length;
    expect(acpSpawnCount).toBe(1);
    const turn2StartIdx = evs.length;
    await h.client.call('chat.prompt', { sessionId: sid, text: '第二轮校验' });
    await waitFor('第二轮 turnEnd', () => eventsOf(h.client, sid).slice(turn2StartIdx).some(e => e.kind === 'turnEnd'));
    const reply2 = eventsOf(h.client, sid).slice(turn2StartIdx).filter(e => e.kind === 'textDelta').map(e => e.text).join('');
    expect(reply2).toContain('mode=plan;model=claude-sonnet-4;thought=high');

    // 状态接口带上最近一次会话给出的模型、思考档列表与斜杠命令（给任务包 2 的设置页和模型按钮）
    const status = (await h.client.call('antigravity.status', {})).result;
    expect(status.commands).toEqual([{ name: 'usage', description: '查看用量' }]);
    expect(status.configOptions.find((o: any) => o.id === 'model')?.options.length).toBeGreaterThan(1);
    expect(status.configOptions.some((o: any) => o.id === 'thought_level')).toBe(true);
  });

  it('tool_call / plan 持久落库、中途切回普通 provider 历史合法可回放且首句标题兜底不发取标题请求', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);

    // 先跑一轮带 plan + tool_call 的对话，且故意不发送 session_info_update，验证首句兜底改名
    await h.client.call('chat.prompt', { sessionId: sid, text: '请帮我分析项目。[TOOL_AND_PLAN]' });
    await waitFor('工具与计划回合结束', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const sessionMeta = (await h.client.call('chat.sessions.list', {})).result as { id: string; title: string }[];
    expect(sessionMeta.find(s => s.id === sid)?.title).toBe('请帮我分析项目');

    const msgsRes = (await h.client.call('chat.messages.list', { sessionId: sid })).result as any[];
    expect(msgsRes.length).toBeGreaterThanOrEqual(4);
    assertPaired(msgsRes);

    // 前端读计划收集器语义核对（readPlanSteps 要求最多 1 个 in_progress，第二个应已折回 pending）
    const planCall = msgsRes.flatMap(m => m.parts).find(p => p.type === 'toolUse' && p.value.name === 'plan_update');
    expect(planCall).toBeDefined();
    const parsedSteps = readPlanSteps((JSON.parse(planCall.value.input) as { steps?: unknown }).steps);
    const expectedPlan = [
      { title: '分析需求', status: 'completed' },
      { title: '修改代码', status: 'in_progress' },
      { title: '运行第二项并行（应被折回 pending）', status: 'pending' },
    ];
    expect(parsedSteps).toEqual(expectedPlan);
    expect(collectPlan(msgsRes, [], false)).toEqual(expectedPlan);

    // 验证 toolUse.input 含 tool_title 供 steps/turns.ts 解析
    const readCall = msgsRes.flatMap(m => m.parts).find(p => p.type === 'toolUse' && p.value.name === 'read_file');
    expect(JSON.parse(readCall.value.input).tool_title).toBe('读取 README');

    // 起一个本地 fake OpenAI provider，把该会话改绑回普通模型继续发消息
    const llm = await mockLlm({ NORMAL_SWITCH: [{ text: '普通模型顺利接手' }] });
    cleanups.push(() => llm.close());
    const pCreated = await h.client.call('provider.instances.create', {
      name: 'mock-openai',
      kind: 'openai-compat',
      baseUrl: llm.baseUrl,
      modelId: 'gpt-mock',
      apiKey: 'sk-test',
    });
    const pid = pCreated.result.id as string;
    await h.client.call('chat.sessions.setModelBinding', { sessionId: sid, binding: `provider:${pid}` });

    // 切回普通模型后，原先的 agy acp 进程应优雅关闭
    await waitFor('切走绑定后关闭 agy 进程', () =>
      h.readLogs().some(e => e.type === 'rpc' && e.method === 'session/close')
      && h.readLogs().some(e => e.type === 'stdin-eof'),
    );

    const turn2Start = eventsOf(h.client, sid).length;
    await h.client.call('chat.prompt', { sessionId: sid, text: '[NORMAL_SWITCH] 请继续总结上面结果' });
    await waitFor('普通模型回合结束', () => eventsOf(h.client, sid).slice(turn2Start).some(e => e.kind === 'turnEnd'));

    // 普通模型真正收到了包含之前 ACP 工具/助手/用户的完整历史，且标题非默认故不发额外取标题请求
    expect(llm.hits).toHaveLength(1);
    const reqMessages = llm.hits[0].messages;
    expect(reqMessages.some((m: any) => m.role === 'tool')).toBe(true);
    expect(reqMessages.some((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls))).toBe(true);

    // 再换回 Antigravity：不接旧的 AGY 会话（它没见过普通模型那几轮），开新会话并带上 Deskminis 的记录
    await h.client.call('chat.sessions.setModelBinding', { sessionId: sid, binding: 'agent:antigravity' });
    const turn3Start = eventsOf(h.client, sid).length;
    const rpcBefore = h.readLogs().filter(e => e.type === 'rpc').length;
    await h.client.call('chat.prompt', { sessionId: sid, text: '换回来了' });
    await waitFor('换回 Antigravity 的回合结束', () => eventsOf(h.client, sid).slice(turn3Start).some(e => e.kind === 'turnEnd'));
    const methods = h.readLogs().filter(e => e.type === 'rpc').slice(rpcBefore).map(e => e.method);
    expect(methods).toContain('session/new');
    expect(methods).not.toContain('session/resume');
    const lastPrompt = h.readLogs().filter(e => e.type === 'rpc' && e.method === 'session/prompt').at(-1);
    expect(JSON.stringify(lastPrompt.params.prompt)).toContain('[NORMAL_SWITCH] 请继续总结上面结果');
  });

  it('权限四档：allow-once / allow-session（绝不发 allow_always）/ deny / 超时 reject_once / full 自动放行与 MCP 识别', async () => {
    const h = await setupMinisdWithFakeAgy({ permTimeoutMs: 180 });
    const sid = await createAntigravitySession(h.client, h.workspace);

    // 1. 询问档：MCP 工具带 allow-session；第二次调用不弹卡且仍向 AGY 回 allow_once
    await h.client.call('permission.setPreset', { preset: 'ask' });
    const pMcp1 = h.client.call('chat.prompt', { sessionId: sid, text: '[PERM_MCP] 第一次' });
    await waitFor('收到第一次 MCP 权限卡', () => cardsOf(h.client, sid).length === 1);
    const card1 = cardsOf(h.client, sid)[0].params;
    expect(card1.req.kind).toBe('mcp');
    await h.client.call('permission.respond', { requestId: card1.requestId, decision: 'allow-session' });
    await pMcp1;
    await waitFor('第一次 MCP 回合完成', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 1);

    const pMcp2 = h.client.call('chat.prompt', { sessionId: sid, text: '[PERM_MCP] 第二次' });
    await waitFor('第二次 MCP 回合完成（无新卡）', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 2);
    await pMcp2;
    expect(cardsOf(h.client, sid).length).toBe(1);
    const permOutcomes = h.readLogs().filter(e => e.type === 'perm-outcome');
    expect(permOutcomes).toHaveLength(2);
    expect(permOutcomes.every(o => o.outcome?.optionId === 'allow_once')).toBe(true);

    // 2. 拒绝（deny -> reject_once）
    const pDeny = h.client.call('chat.prompt', { sessionId: sid, text: '[PERM_SHELL] 拒绝测' });
    await waitFor('收到 shell 权限卡', () => cardsOf(h.client, sid).length === 2);
    await h.client.call('permission.respond', { requestId: cardsOf(h.client, sid)[1].params.requestId, decision: 'deny' });
    await pDeny;
    await waitFor('shell 拒绝回合完成', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 3);
    expect(h.readLogs().filter(e => e.type === 'perm-outcome').at(-1).outcome?.optionId).toBe('reject_once');

    // 3. 超时自动拒（permTimeoutMs = 180ms -> reject_once）
    await h.client.call('chat.prompt', { sessionId: sid, text: '[PERM_EDIT] 超时测' });
    await waitFor('收到 edit 权限卡并超时结束', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 4);
    expect(cardsOf(h.client, sid).length).toBe(3);
    expect(h.readLogs().filter(e => e.type === 'perm-outcome').at(-1).outcome?.optionId).toBe('reject_once');

    // 4. 完全访问档自动放行，不弹新卡
    await h.client.call('permission.setPreset', { preset: 'full' });
    await h.client.call('chat.prompt', { sessionId: sid, text: '[PERM_EDIT] full 放行测' });
    await waitFor('full 放行回合结束', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 5);
    expect(cardsOf(h.client, sid).length).toBe(3);
    expect(h.readLogs().filter(e => e.type === 'perm-outcome').at(-1).outcome?.optionId).toBe('allow_once');
  });

  it('取消流程：挂起权限立刻回 cancelled、发无 id 的 session/cancel 通知，假死不回超时强杀兜底', async () => {
    const h = await setupMinisdWithFakeAgy({ cancelTimeoutMs: 200 });
    const sid = await createAntigravitySession(h.client, h.workspace);

    // 1. 正常取消（带挂起权限请求）
    await h.client.call('chat.prompt', { sessionId: sid, text: '[WAIT_CANCEL][WITH_PERM]' });
    await waitFor('出现等待取消的权限卡', () => cardsOf(h.client, sid).length === 1);
    await h.client.call('chat.cancel', { sessionId: sid });
    await waitFor('收到已取消错误终态', () => eventsOf(h.client, sid).some(e => e.kind === 'error' && e.message === '已取消'));

    const logs = h.readLogs();
    const cancelNotif = logs.find(e => e.type === 'rpc' && e.method === 'session/cancel');
    expect(cancelNotif?.hasId).toBe(false);
    const permRes = logs.find(e => e.type === 'cancel-perm-outcome');
    expect(permRes?.outcome).toEqual({ outcome: 'cancelled' });

    // 2. 假死不响应取消 -> 200ms 后强杀进程并正常收尾不卡死运行队列
    const evStart2 = eventsOf(h.client, sid).length;
    await h.client.call('chat.prompt', { sessionId: sid, text: '[WAIT_CANCEL][HANG_CANCEL]' });
    await waitFor('流出一小段正文后再取消', () => eventsOf(h.client, sid).slice(evStart2).some(e => e.kind === 'textDelta'));
    await h.client.call('chat.cancel', { sessionId: sid });
    await waitFor('假死超时强杀收尾', () => eventsOf(h.client, sid).slice(evStart2).some(e => e.kind === 'error'));
  });

  it('运行中插话：回合没结束就在同一 agy_session_id 上再发一条 session/prompt，落库顺序为前段回答、补充、后段回答，并标记 delivered', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);

    const promptRes = (await h.client.call('chat.prompt', {
      sessionId: sid,
      promptId: 'p-steer-1',
      text: '[STEER_SLOW]',
    })).result;
    await waitFor('收到第一段流式正文', () => eventsOf(h.client, sid).some(e => e.kind === 'textDelta'));

    const steerRes = await h.client.call('chat.input.send', {
      sessionId: sid,
      mode: 'steer',
      runId: promptRes.runId,
      messageId: 'steer-msg-1',
      text: '补充：请用要点格式输出',
    });
    expect(steerRes.error).toBeUndefined();

    await waitFor('steer 全部完成后 turnEnd', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const logs = h.readLogs();
    const prompts = logs.filter(e => e.type === 'rpc' && e.method === 'session/prompt');
    expect(prompts).toHaveLength(2);
    expect(prompts[0].params.sessionId).toBe(prompts[1].params.sessionId);
    // 第二条是在第一条还没答完时发出的（假代理在回合进行中收到它）
    expect(logs.some(e => e.type === 'steer-accepted' && String(e.text).includes('补充：请用要点格式输出'))).toBe(true);

    const msgs = (await h.client.call('chat.messages.list', { sessionId: sid })).result as any[];
    const texts = msgs.map(m => ({ role: m.role, text: m.parts.filter((p: any) => p.type === 'text').map((p: any) => p.value).join('') }));
    expect(texts).toEqual([
      { role: 'user', text: '[STEER_SLOW]' },
      { role: 'assistant', text: '第一段未带补充的回答。' },
      { role: 'user', text: '补充：请用要点格式输出' },
      { role: 'assistant', text: '已按补充调整：补充：请用要点格式输出' },
    ]);
    expect(eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd')).toHaveLength(1);

    const inputs = (await h.client.call('chat.input.list', { sessionId: sid })).result.inputs as any[];
    expect(inputs.find(i => i.messageId === 'steer-msg-1')?.state).toBe('delivered');
  });

  it('工具还没回结果时到的插话不插进 toolUse 与 toolResult 之间，等这一批工具落定后再发', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);

    const promptRes = (await h.client.call('chat.prompt', {
      sessionId: sid,
      promptId: 'p-steer-tool',
      text: '[STEER_TOOL]',
    })).result;
    await waitFor('工具开始', () => eventsOf(h.client, sid).some(e => e.kind === 'toolStart'));

    const steerRes = await h.client.call('chat.input.send', {
      sessionId: sid,
      mode: 'steer',
      runId: promptRes.runId,
      messageId: 'steer-msg-tool',
      text: '补充：顺便看看日志',
    });
    expect(steerRes.error).toBeUndefined();

    await waitFor('turnEnd', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const logs = h.readLogs();
    expect(logs.some(e => e.type === 'steer-during-tool')).toBe(false);
    expect(logs.some(e => e.type === 'steer-accepted')).toBe(true);

    const msgs = (await h.client.call('chat.messages.list', { sessionId: sid })).result as any[];
    const shape = msgs.map(m => `${m.role}:${m.parts.map((p: any) => p.type).join('+')}`);
    // 和普通循环一样：补充落在工具结果之后、下一段回复之前
    expect(shape).toEqual([
      'user:text',
      'assistant:toolUse',
      'user:toolResult',
      'user:text',
      'assistant:text',
    ]);
    expect(msgs[3].parts[0].value).toBe('补充：顺便看看日志');
  });

  it('回合结束时 agy 还没回报结果的工具：补一条失败的 toolResult 并发 toolEnd，实时与重开一致', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);
    await h.client.call('chat.prompt', { sessionId: sid, promptId: 'p-lost', text: '[TOOL_UNREPORTED]' });
    await waitFor('turnEnd', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const end = eventsOf(h.client, sid).find(e => e.kind === 'toolEnd' && e.toolUseId === 'tc-lost');
    expect(end?.status).toBe('failed');
    const msgs = (await h.client.call('chat.messages.list', { sessionId: sid })).result as any[];
    const result = msgs.flatMap(m => m.parts).find((p: any) => p.type === 'toolResult' && p.value.toolUseId === 'tc-lost');
    expect(result?.value.status).toBe('failed');
    expect(result?.value.output).toContain('没有回报这一步的结果');
  });

  it('重开引擎后先调 session/resume（带 cwd 与 mcpServers:[]）；-32603 回退 session/new 并回灌历史与固定提示，-32000 保留原映射', async () => {
    const h1 = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h1.client, h1.workspace);
    await h1.client.call('chat.prompt', { sessionId: sid, text: '第一天记忆：秘钥暗号 BLUE_BIRD' });
    await waitFor('首日回合完成', () => eventsOf(h1.client, sid).some(e => e.kind === 'turnEnd'));
    const origRows = readDb<{ agy_session_id: string }>(h1.root, 'SELECT agy_session_id FROM antigravity_sessions WHERE session_id=?', sid);
    expect(origRows[0]?.agy_session_id).toBe('agy-sess-1');
    // 关闭第一代引擎（保持临时目录与 state.json 在，然后以原根目录重起）
    h1.client.close();
    await h1.handle.close({ graceMs: 1_500 });

    // 第二代：模拟登录过期（FAKE_AGY_AUTH=0），resume 遇到 -32000 绝不能清空原来的 agy_session_id
    const h2 = await setupMinisdWithFakeAgy({
      existingRoot: h1.root,
      extraAgentEnv: { FAKE_AGY_AUTH: '0' },
    });
    // 清掉 fake state 里的 loggedIn 模拟真实 OAuth 过期
    const stObj = JSON.parse(readFileSync(h2.stateFile, 'utf8'));
    stObj.loggedIn = false;
    writeFileSync(h2.stateFile, JSON.stringify(stObj), 'utf8');

    await h2.client.call('chat.prompt', { sessionId: sid, text: '重连试探' });
    await waitFor('未登录拒发', () => eventsOf(h2.client, sid).some(e => e.kind === 'error'));
    const stillKept = readDb<{ agy_session_id: string }>(h2.root, 'SELECT agy_session_id FROM antigravity_sessions WHERE session_id=?', sid);
    expect(stillKept[0]?.agy_session_id).toBe('agy-sess-1');
    h2.client.close();
    await h2.handle.close({ graceMs: 1_500 });

    // 第三代：恢复登录但远端会话丢失（FAKE_AGY_RESUME_FAIL=1 → -32603），应传 cwd/mcpServers:[] 尝试 resume 后自动回退 new 并带历史与提示
    stObj.loggedIn = true;
    writeFileSync(h2.stateFile, JSON.stringify(stObj), 'utf8');
    const h3 = await setupMinisdWithFakeAgy({
      existingRoot: h1.root,
      extraAgentEnv: { FAKE_AGY_RESUME_FAIL: '1' },
    });
    await h3.client.call('chat.prompt', { sessionId: sid, text: '还记得第一天的暗号吗？' });
    await waitFor('回退新建会话并完成', () => eventsOf(h3.client, sid).some(e => e.kind === 'turnEnd'));

    const resumeCall = h3.readLogs().filter(e => e.type === 'rpc' && e.method === 'session/resume').at(-1);
    expect(resumeCall?.params).toEqual({ sessionId: 'agy-sess-1', cwd: h3.workspace, mcpServers: [] });

    const capEv = eventsOf(h3.client, sid).find(e => e.kind === 'capability');
    expect(capEv?.notices).toContain(ANTIGRAVITY_RESUMED_WITH_HISTORY_NOTICE);

    const replyText = eventsOf(h3.client, sid).filter(e => e.kind === 'textDelta').map(e => e.text).join('');
    expect(replyText).toContain('BLUE_BIRD');
    // Windows 上库文件被开着的引擎占着时删不掉：先关第三代再删
    h3.client.close();
    await h3.handle.close({ graceMs: 1_500 });
    rmSync(h1.root, { recursive: true, force: true });
  });

  it('会话换了工作区：关掉旧 agy 进程，用新目录 resume 同一个 AGY 会话', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);
    await h.client.call('chat.prompt', { sessionId: sid, text: '第一轮' });
    await waitFor('第一轮结束', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 1);

    const ws2 = join(h.root, 'workspace2');
    mkdirSync(ws2, { recursive: true });
    expect((await h.client.call('workspace.set', { sessionId: sid, root: ws2 })).error).toBeUndefined();
    await h.client.call('chat.prompt', { sessionId: sid, text: '第二轮' });
    await waitFor('第二轮结束', () => eventsOf(h.client, sid).filter(e => e.kind === 'turnEnd').length === 2);

    const logs = h.readLogs();
    expect(logs.filter(e => e.type === 'spawn' && e.argv.includes('acp'))).toHaveLength(2);
    const agySid = readDb<{ agy_session_id: string }>(h.root, 'SELECT agy_session_id FROM antigravity_sessions WHERE session_id=?', sid)[0]?.agy_session_id;
    const resume = logs.find(e => e.type === 'rpc' && e.method === 'session/resume');
    expect(resume?.params).toEqual({ sessionId: agySid, cwd: ws2, mcpServers: [] });
    expect(logs.filter(e => e.type === 'rpc' && e.method === 'session/new')).toHaveLength(1);
  });

  it('ACP completed diff（修改 CRLF 文件 + 新建文件）自动进 file_checkpoints 并支持一键回滚恢复', async () => {
    const h = await setupMinisdWithFakeAgy();
    const sid = await createAntigravitySession(h.client, h.workspace);
    const modPath = join(h.workspace, 'existing.txt');
    const newPath = join(h.workspace, 'created.txt');
    const outsidePath = join(h.root, 'agy-own-plan.md');
    const originalContent = '第一行\r\n第二行原文\r\n';
    writeFileSync(modPath, originalContent, 'utf8');

    await h.client.call('chat.prompt', {
      sessionId: sid,
      text: `[CHECKPOINT_DIFF] target=${modPath} created=${newPath} outside=${outsidePath}`,
    });
    await waitFor('写 diff 回合完成', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    expect(readFileSync(modPath, 'utf8')).toContain('edited-by-agy');
    expect(readFileSync(newPath, 'utf8')).toBe('brand-new-file\n');
    expect(existsSync(outsidePath)).toBe(true);

    // 工作区外的写入（agy 自己的计划文件）不进改动记录；Windows 上假代理按真 agy 的 /C:/... 写法报路径
    const listRes = (await h.client.call('checkpoints.list', { sessionId: sid })).result as { groups: { changes: any[] }[] };
    const listed = listRes.groups.flatMap(g => g.changes);
    expect(listed.length).toBe(2);
    const modCp = listed.find(x => x.path.endsWith('existing.txt'));
    const newCp = listed.find(x => x.path.endsWith('created.txt'));
    expect(modCp?.state).toBe('applied');
    expect(newCp?.state).toBe('applied');

    // 先撤销新建文件（应当从磁盘删去），再恢复既有文件（应当还原 CRLF 精确原字节）
    const resNew = await h.client.call('checkpoints.restore', { sessionId: sid, ids: [newCp.id], confirm: true });
    expect(resNew.error).toBeUndefined();
    expect(existsSync(newPath)).toBe(false);

    const resMod = await h.client.call('checkpoints.restore', { sessionId: sid, ids: [modCp.id], confirm: true });
    expect(resMod.error).toBeUndefined();
    expect(readFileSync(modPath, 'utf8')).toBe(originalContent);
  });

  it('antigravity.setPath 持久化路径设置并刷新探测；删除会话时同步清理 antigravity_sessions', async () => {
    const h = await setupMinisdWithFakeAgy();
    const setRes = (await h.client.call('antigravity.setPath', { path: FAKE_AGENT })).result;
    expect(setRes.ok).toBe(true);
    expect(setRes.status.installed).toBe(true);

    const sid = await createAntigravitySession(h.client, h.workspace);
    await h.client.call('chat.prompt', { sessionId: sid, text: '删除前记录映射' });
    await waitFor('会话完成', () => eventsOf(h.client, sid).some(e => e.kind === 'turnEnd'));

    const beforeDel = readDb<{ session_id: string }>(h.root, 'SELECT session_id FROM antigravity_sessions WHERE session_id=?', sid);
    expect(beforeDel).toHaveLength(1);

    const delRes = await h.client.call('chat.sessions.delete', { sessionId: sid, confirm: true });
    expect(delRes.error).toBeUndefined();

    const afterDel = readDb<{ session_id: string }>(h.root, 'SELECT session_id FROM antigravity_sessions WHERE session_id=?', sid);
    expect(afterDel).toHaveLength(0);
  });
});
