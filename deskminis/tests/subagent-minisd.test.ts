/**
 * 子代理的整机测试：真引擎（startMinisd）+ 测试里起的本地假 OpenAI 端点。
 *
 * 不用引擎自带的假供应商：它每个实例只发一次工具调用，子代理（与父共用同一个槽位的实例）只会回一句话，
 * 也停不住在「正在跑」的状态。本地端点按请求的系统提示分得出父与子（子代理的系统提示以「你是 DeskMinis 的子代理」开头），
 * 能让子代理调工具、要批准、挂在流式请求里，由测试决定什么时候放。
 *
 *  - 一次完整的委派：读接口（有、没有、非法参数）、事件的形状与归属、批准卡上的 agent、子历史 id 不出引擎（全部广播与接口应答里搜不到）；
 *  - 子代理的系统提示：带这个会话的助手规则与按模型的纪律块（index.ts 的接线）；
 *  - 从父此刻在用的槽位起跑：父降级过之后，子代理的请求不再先发给坏掉的首槽位；
 *  - 删除：带着正在跑的子代理删除会话（本机删除、对端墓碑各一次），子代理的行全清、没有以子历史 id 发出的 sync.dirty。
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import WebSocket from 'ws';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { startMinisd } from '../src/minisd/index';
import { ModelCatalog } from '../src/minisd/providers/model-catalog';
import { makeSeen } from '../src/minisd/sync/lifecycle';
import { SUBAGENT_MESSAGES_METHOD, SUBAGENT_TOOL_NAME } from '../src/shared/subagent';
import { buildAssistantBlock } from '../src/minisd/assistants/prompt';
import { buildDisciplineBlock } from '../src/minisd/agent/model-discipline';

const cleanups: (() => Promise<void> | void)[] = [];
const savedFake = process.env.DESKMINIS_FAKE_PROVIDER;
afterEach(async () => {
  for (const f of cleanups.splice(0).reverse()) { try { await f(); } catch { /* 收尾尽力 */ } }
  vi.restoreAllMocks();
  if (savedFake === undefined) delete process.env.DESKMINIS_FAKE_PROVIDER; else process.env.DESKMINIS_FAKE_PROVIDER = savedFake;
});

const CHILD_MARK = '你是 DeskMinis 的子代理';

// ---------- 本地假 OpenAI 端点 ----------

type Reply = { text: string } | { tool: { name: string; args: Record<string, unknown>; id?: string } } | { hang: true } | { status: number };
interface Hit { url: string; who: 'parent' | 'child'; body: any; closed: boolean }

/** 父与子各一份脚本，按各自的请求先后取；用完回一句「完成」。路径以 /fail/ 开头的一律 429。 */
async function mockLlm(script: { parent?: Reply[]; child?: Reply[] }) {
  const hits: Hit[] = [];
  const cursor = { parent: 0, child: 0 };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', c => { raw += String(c); });
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const sys = String(body.messages?.find((m: any) => m.role === 'system')?.content ?? '');
      const who: Hit['who'] = sys.startsWith(CHILD_MARK) ? 'child' : 'parent';
      const hit: Hit = { url: String(req.url), who, body, closed: false };
      hits.push(hit);
      res.on('close', () => { hit.closed = true; });
      if (hit.url.startsWith('/fail/')) {
        res.writeHead(429, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'rate limited (mock)' } }));
        return;
      }
      const reply = script[who]?.[cursor[who]++] ?? { text: '完成' };
      if ('status' in reply) { res.writeHead(reply.status, { 'content-type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if ('hang' in reply) { res.flushHeaders(); return; }
      const w = (o: unknown): void => { res.write(`data: ${JSON.stringify(o)}\n\n`); };
      if ('text' in reply) {
        w({ choices: [{ index: 0, delta: { content: reply.text } }] });
        w({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      } else {
        w({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: reply.tool.id ?? 'call_0', type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] } }] });
        w({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
      }
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
  return { hits, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// ---------- 引擎与连接 ----------

function rpcClient(port: number, token: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`);
  let idc = 0;
  const pending = new Map<number, (v: any) => void>();
  const notifications: { method: string; params: any }[] = [];
  /** 这条连接收到的全部应答（含错误），外泄检查用。 */
  const responses: unknown[] = [];
  ws.on('message', data => {
    const msg = JSON.parse(String(data));
    if (msg.id !== undefined && pending.has(msg.id)) { responses.push(msg); pending.get(msg.id)!(msg); pending.delete(msg.id); }
    else if (msg.method) notifications.push({ method: msg.method, params: msg.params });
  });
  const ready = new Promise<void>((res, rej) => { ws.on('open', () => res()); ws.on('error', rej); });
  const raw = (method: string, params?: unknown): Promise<any> => {
    const id = ++idc;
    return new Promise(res => { pending.set(id, res); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
  };
  const call = async (method: string, params?: unknown): Promise<any> => {
    const r = await raw(method, params);
    if (r.error) throw new Error(`${method}: ${r.error.message}`);
    return r.result;
  };
  return { ready, raw, call, notifications, responses, close: () => ws.close() };
}
type Client = ReturnType<typeof rpcClient>;

async function boot() {
  vi.spyOn(ModelCatalog.prototype, 'refresh').mockResolvedValue(true);
  const dataDir = mkdtempSync(join(tmpdir(), 'dm-sub-e2e-'));
  process.env.DESKMINIS_TEST = '1';
  delete process.env.DESKMINIS_FAKE_PROVIDER;
  const srv = await startMinisd({ dataDir, host: '127.0.0.1', port: 0, permTimeoutMs: 60_000 });
  cleanups.push(() => srv.close());
  const c = rpcClient(srv.port, srv.authToken);
  await c.ready;
  cleanups.push(() => c.close());
  return { dataDir, c };
}

/** 建一个接到假端点的配置实例与一个会话（先改名：自动命名会多发一次请求）。返回会话 id。 */
async function sessionOn(c: Client, binding: (base: string) => Promise<string>, base: string): Promise<string> {
  const s = await c.call('chat.sessions.create', {});
  await c.call('chat.sessions.rename', { sessionId: s.id, title: '子代理整机' });
  await c.call('chat.sessions.setModelBinding', { sessionId: s.id, binding: await binding(base) });
  return s.id;
}
const instance = (c: Client, name: string, baseUrl: string) =>
  c.call('provider.instances.create', { name, kind: 'openai-compat', baseUrl, modelId: `mock-${name}`, apiKey: 'k', capabilityOverrides: { toolCall: true } });

function readDb<T = any>(dir: string, sql: string, ...args: unknown[]): T[] {
  const db = new Database(join(dir, 'minis.db'), { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).all(...args) as T[]; } finally { db.close(); }
}

async function waitFor<T>(what: string, cond: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await cond();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时: ${what}`);
    await new Promise(r => setTimeout(r, 10));
  }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const runEvents = (c: Client, sid: string) => c.notifications.filter(n => n.method === 'chat.event' && n.params?.sessionId === sid && n.params.event);
const ended = (c: Client, sid: string) => runEvents(c, sid).some(n => n.params.event.kind === 'turnEnd' || n.params.event.kind === 'error');
const childRows = (dir: string, ids: string[]) => ids.flatMap(id => [
  ...readDb(dir, 'SELECT id FROM messages WHERE session_id=?', id),
  ...readDb(dir, 'SELECT id FROM compact_markers WHERE session_id=?', id),
  ...readDb(dir, 'SELECT id FROM subagents WHERE id=?', id),
]);

describe('整机：一次完整的委派', () => {
  it('读接口、事件、批准卡上的 agent 都对；子历史 id 不出现在任何广播与接口应答里', async () => {
    const outsideDir = mkdtempSync(join(tmpdir(), 'dm-sub-e2e-out-'));
    const outside = join(outsideDir, 'secret.txt');
    writeFileSync(outside, '外部文件的内容', 'utf8');
    const llm = await mockLlm({
      parent: [{ tool: { name: SUBAGENT_TOOL_NAME, args: { tool_title: '查外部文件', task: '读 secret.txt 并总结' } } }, { text: '好的' }],
      child: [{ tool: { name: 'file_read', args: { path: outside, tool_title: '读文件' }, id: 'call_0' } }, { text: '结论：内容是一句话。' }],
    });
    const { dataDir, c } = await boot();
    const sid = await sessionOn(c, async base => `provider:${(await instance(c, 'main', `${base}/v1`)).id}`, llm.base);

    const started = await c.call('chat.prompt', { sessionId: sid, text: '帮我查一下', promptId: 'sub-e2e-1' });
    const card = await waitFor('子代理要批准', () => c.notifications.find(n => n.method === 'permission.request'));
    const caller = (await c.call('chat.messages.list', { sessionId: sid })).find((m: any) => m.role === 'assistant');
    const agent = { key: `${caller.id}:0`, title: '查外部文件' };
    expect(card.params.req).toMatchObject({ sessionId: sid, kind: 'file-read', detail: outside, agent });
    // 补发（待批卡快照）里同样带着
    const attached = await c.call('state.attach', { sessionId: sid });
    expect(attached.snapshot.pendingPermissions.map((p: any) => p.req)).toMatchObject([{ sessionId: sid, agent }]);
    await c.call('permission.respond', { requestId: card.params.requestId, decision: 'allow-once' });
    await waitFor('回合结束', () => ended(c, sid));

    // 父历史只多一对调用与结果
    const msgs = await c.call('chat.messages.list', { sessionId: sid });
    expect(msgs.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(msgs[2].parts).toMatchObject([{ type: 'toolResult', value: { output: '子代理「查外部文件」做完了。它交回的要点：\n结论：内容是一句话。', success: true } }]);

    // 读接口
    const got = await c.call(SUBAGENT_MESSAGES_METHOD, { sessionId: sid, messageId: caller.id, index: 0 });
    expect(got.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(got.messages[0].parts).toEqual([{ type: 'text', value: '读 secret.txt 并总结' }]);
    expect(got.messages.every((m: any) => m.sessionId === sid)).toBe(true);
    expect(await c.call(SUBAGENT_MESSAGES_METHOD, { sessionId: sid, messageId: caller.id, index: 1 })).toEqual({ messages: null });
    for (const bad of [{ sessionId: sid, messageId: caller.id, index: -1 }, { sessionId: sid, messageId: 7, index: 0 }, { sessionId: sid, messageId: caller.id, index: 0.5 }, { sessionId: 'x', messageId: caller.id, index: 0 }]) {
      expect((await c.raw(SUBAGENT_MESSAGES_METHOD, bad)).error, JSON.stringify(bad)).toBeDefined();
    }

    // 事件：包了一层的两种，以父会话、父运行的身份发；流里没有子代理的裸终态；end 先于父那次调用的 toolEnd
    const evs = runEvents(c, sid);
    const frames = evs.filter(n => n.params.event.kind === 'agent');
    expect(frames.every(n => n.params.run.id === started.runId && n.params.event.agent === agent.key)).toBe(true);
    expect(frames.map(n => n.params.event.event)).toEqual([
      ...got.messages.map((m: any) => ({ kind: 'messagePersisted', messageId: m.id })), { kind: 'end', success: true },
    ]);
    expect(evs.filter(n => n.params.event.kind === 'turnEnd' || n.params.event.kind === 'error').map(n => n.params.event.kind)).toEqual(['turnEnd']);
    const iEnd = evs.findIndex(n => n.params.event.kind === 'agent' && n.params.event.event.kind === 'end');
    const iToolEnd = evs.findIndex(n => n.params.event.kind === 'toolEnd');
    expect(iEnd).toBeGreaterThan(-1);
    expect(iEnd).toBeLessThan(iToolEnd);
    // 审计里的卡也带着
    const audits = (await c.call('audit.list', { sessionId: sid, limit: 200 })).rows as any[];
    expect(audits.filter(r => (r.eventType ?? r.event_type) === 'permission.request').map(r => r.payload.req.agent)).toEqual([agent]);

    // 外泄：子历史 id 只在库里
    const [childId] = readDb<{ id: string }>(dataDir, 'SELECT id FROM subagents WHERE session_id=?', sid).map(r => r.id);
    expect(childId).toBeTruthy();
    await waitFor('这个会话的 sync.dirty 已发出（下面的搜索不是空的）', () => c.notifications.some(n => n.method === 'sync.dirty' && n.params.sessionId === sid));
    for (const [m, p] of [
      ['chat.sessions.list', {}], ['chat.runs.snapshot', { sessionId: sid }], ['state.attach', { sessionId: sid }], ['state.attach', {}],
      ['chat.contextInfo', { sessionId: sid }], ['audit.list', { limit: 500 }], ['sync.list', {}], ['sync.pull', { sessionId: sid }],
      ['state.outcomes', { refs: [{ kind: 'prompt', sessionId: sid, promptId: 'sub-e2e-1' }] }],
    ] as const) await c.raw(m, p);
    await sleep(400);
    const wire = JSON.stringify([c.notifications, c.responses]);
    expect(wire).toContain(caller.id);
    expect(wire).not.toContain(childId);
  }, 30_000);
});

describe('整机：子代理的系统提示', () => {
  it('带着这个会话的助手规则与按子代理所用模型的纪律块（规则按父会话取，不按子历史 id）', async () => {
    const llm = await mockLlm({
      parent: [{ tool: { name: SUBAGENT_TOOL_NAME, args: { tool_title: '查', task: '查一下' } } }, { text: '好' }],
      child: [{ text: '查完了' }],
    });
    const { c } = await boot();
    const preset = await c.call('assistants.create', { name: '严谨助手', rules: '所有结论都要给出处。' });
    const s = await c.call('chat.sessions.create', {});
    await c.call('chat.sessions.rename', { sessionId: s.id, title: '子代理整机' });
    await c.call('chat.sessions.applyAssistant', { sessionId: s.id, assistantId: preset.id });
    await c.call('chat.sessions.setModelBinding', { sessionId: s.id, binding: `provider:${(await instance(c, 'main', `${llm.base}/v1`)).id}` });
    await c.call('chat.prompt', { sessionId: s.id, text: '开始' });
    await waitFor('回合结束', () => ended(c, s.id));
    const child = llm.hits.filter(h => h.who === 'child');
    expect(child).toHaveLength(1);
    const sys = String(child[0].body.messages.find((m: any) => m.role === 'system').content);
    expect(sys).toContain(buildAssistantBlock({ name: '严谨助手', rules: '所有结论都要给出处。' }));
    const discipline = buildDisciplineBlock(child[0].body.model, {});
    expect(discipline).not.toBe('');
    expect(sys).toContain(discipline);
  }, 30_000);
});

describe('整机：子代理从父此刻在用的槽位起跑', () => {
  it('父在模型组里降级过：子代理的请求直接发给接手的成员，不先发给 429 的首槽位', async () => {
    const llm = await mockLlm({
      parent: [{ tool: { name: SUBAGENT_TOOL_NAME, args: { tool_title: '查', task: '查一下' } } }, { text: '好' }],
      child: [{ text: '查完了' }],
    });
    const { c } = await boot();
    const sid = await sessionOn(c, async base => {
      const a = await instance(c, 'primary', `${base}/fail/v1`);
      const b = await instance(c, 'backup', `${base}/ok/v1`);
      return `group:${(await c.call('modelgroup.create', { name: '主备', memberIds: [a.id, b.id] })).id}`;
    }, llm.base);
    await c.call('chat.prompt', { sessionId: sid, text: '开始' });
    await waitFor('回合结束', () => ended(c, sid), 15_000);
    expect(runEvents(c, sid).find(n => n.params.event.kind === 'error')).toBeUndefined();
    expect(llm.hits.map(h => [h.who, h.url.split('/')[1]])).toEqual([['parent', 'fail'], ['parent', 'ok'], ['child', 'ok'], ['parent', 'ok']]);
  }, 30_000);
});

describe('整机：带着正在跑的子代理删除会话', () => {
  /** 父发起委派，子代理挂在流式请求里；返回会话 id、子历史 id 与端点记录。 */
  async function running() {
    const llm = await mockLlm({
      parent: [{ tool: { name: SUBAGENT_TOOL_NAME, args: { tool_title: '慢查', task: '慢慢查' } } }],
      child: [{ hang: true }],
    });
    const b = await boot();
    const sid = await sessionOn(b.c, async base => `provider:${(await instance(b.c, 'main', `${base}/v1`)).id}`, llm.base);
    await b.c.call('chat.prompt', { sessionId: sid, text: '开始' });
    await waitFor('子代理挂在流式请求里', () => llm.hits.some(h => h.who === 'child'));
    await waitFor('任务说明已落库并通知', () => runEvents(b.c, sid).some(n => n.params.event.kind === 'agent'));
    const childIds = readDb<{ id: string }>(b.dataDir, 'SELECT id FROM subagents WHERE session_id=?', sid).map(r => r.id);
    expect(childIds).toHaveLength(1);
    expect(childRows(b.dataDir, childIds).length).toBeGreaterThan(1);
    return { ...b, sid, childIds, llm };
  }
  const dirtyIds = (c: Client) => c.notifications.filter(n => n.method === 'sync.dirty').map(n => n.params.sessionId as string);

  it('本机删除：等子代理随父运行停下再删，子代理的消息、压缩记录、映射行全清，没有以子历史 id 发出的 sync.dirty', async () => {
    const { c, dataDir, sid, childIds, llm } = await running();
    expect(await c.call('chat.sessions.delete', { sessionId: sid, confirm: true })).toEqual({ ok: true });
    // 子代理那次流式请求被中止
    await waitFor('子代理的流式请求已断开', () => llm.hits.find(h => h.who === 'child')!.closed);
    expect(childRows(dataDir, childIds)).toEqual([]);
    expect(readDb(dataDir, 'SELECT id FROM subagents')).toEqual([]);
    expect(readDb(dataDir, 'SELECT id FROM messages WHERE session_id=?', sid)).toEqual([]);
    await sleep(500);
    expect(childRows(dataDir, childIds)).toEqual([]);
    expect(dirtyIds(c)).toContain(sid);
    for (const id of childIds) expect(dirtyIds(c)).not.toContain(id);
    expect(JSON.stringify([c.notifications, c.responses])).not.toContain(childIds[0]);
  }, 30_000);

  it('对端墓碑：先停下运行再落墓碑（收尾写下的结果对端没见过 → 保留副本，子代理的行随父留着）；覆盖全部消息的墓碑到来时一起清掉；全程没有以子历史 id 发出的 sync.dirty', async () => {
    const { c, dataDir, sid, childIds, llm } = await running();
    const seenNow = readDb<{ id: string }>(dataDir, 'SELECT id FROM messages WHERE session_id=?', sid).map(r => r.id);
    const tomb = { v: 1, opId: 'MMMM-SUBAGENT', originDeviceId: 'aabbccddeeff', at: 1, seen: makeSeen(seenNow) };
    const r1 = await c.call('sync.push', { sessionId: sid, payload: { messages: [], markers: [], lifecycle: tomb } });
    expect(['deferred', 'applied']).toContain(r1.tombstone);
    await waitFor('会话进入保留列表', async () => (await c.call('chat.sessions.listRetained', {})).some((x: any) => x.id === sid), 15_000);
    await waitFor('子代理的流式请求已断开', () => llm.hits.find(h => h.who === 'child')!.closed);
    // 保留副本：父的内容与子代理的过程一起留着（恢复之后还能点开）
    expect(childRows(dataDir, childIds).length).toBeGreaterThan(1);

    const all = readDb<{ id: string }>(dataDir, 'SELECT id FROM messages WHERE session_id=?', sid).map(r => r.id);
    const covering = { v: 1, opId: 'ZZZZ-SUBAGENT', originDeviceId: 'ffeeddccbbaa', at: 1, seen: makeSeen(all) };
    await c.call('sync.push', { sessionId: sid, payload: { messages: [], markers: [], lifecycle: covering } });
    await waitFor('保留副本被清掉', async () => !(await c.call('chat.sessions.listRetained', {})).some((x: any) => x.id === sid), 15_000);
    expect(childRows(dataDir, childIds)).toEqual([]);
    expect(readDb(dataDir, 'SELECT id FROM subagents')).toEqual([]);
    await sleep(500);
    for (const id of childIds) expect(dirtyIds(c)).not.toContain(id);
    expect(JSON.stringify([c.notifications, c.responses])).not.toContain(childIds[0]);
  }, 30_000);
});
