/** 子代理的数据侧：都是纯函数，直接调。
 *  - lib/agents/collect：collectAgents（每次委派一行）、agentState（行尾的状态）、agentByPlanStep（计划的一步归到哪个子代理）；
 *  - lib/steps/turns：buildTurns（消息 → 回合 → 块；委派单独成块）；
 *  - lib/steps/status：listedInFlow（委派不进步骤组）；lib/conn/in-doubt：读子代理过程的接口算只读。
 *
 *  历史消息照后端落库的形态造：assistant 消息里是 toolUse（input 是 JSON 字符串），结果在随后那条只装 toolResult 的 user 消息里；
 *  实时回合是 chat store 的 toolCards（toolStart 建卡时带 messageId / index，toolEnd 才带 success 与 output）。 */
import { describe, it, expect } from 'vitest';
import { agentByPlanStep, agentState, AGENT_STATE_TEXT, collectAgents, type AgentCall, type AgentState } from '../src/renderer/src/lib/agents/collect';
import { buildTurns } from '../src/renderer/src/lib/steps/turns';
import { listedInFlow, type StepStatus } from '../src/renderer/src/lib/steps/status';
import { collectPlan } from '../src/renderer/src/lib/plan/collect';
import { createHistoryMarkdownCache } from '../src/renderer/src/lib/markdown/history-cache';
import { parseMarkdown } from '../src/renderer/src/lib/markdown/parse';
import { isWriteMethod } from '../src/renderer/src/lib/conn/in-doubt';
import { PLAN_TOOL_NAME, type PlanStep } from '../src/shared/plan';
import { agentKey, SUBAGENT_MESSAGES_METHOD, SUBAGENT_TOOL_NAME } from '../src/shared/subagent';

const user = (id: string, text: string) => ({ id, role: 'user', parts: [{ type: 'text', value: text }], createdAt: 1 });
const asst = (id: string, ...parts: unknown[]) => ({ id, role: 'assistant', parts, createdAt: 2 });
/** 结果载体：只装工具结果的 user 消息。 */
const carrier = (id: string, ...parts: unknown[]) => ({ id, role: 'user', parts, createdAt: 3 });
const use = (toolUseId: string, name: string, input: unknown) => ({ type: 'toolUse', value: { toolUseId, name, input: JSON.stringify(input) } });
const result = (toolUseId: string, success: boolean, output = 'o', extra: Record<string, unknown> = {}) =>
  ({ type: 'toolResult', value: { toolUseId, output, success, ...extra } });
const text = (value: string) => ({ type: 'text', value });
const delegate = (toolUseId: string, title: string, task = `任务：${title}`) => use(toolUseId, SUBAGENT_TOOL_NAME, { tool_title: title, task });
const plan = (toolUseId: string, steps: PlanStep[]) => use(toolUseId, PLAN_TOOL_NAME, { tool_title: '更新计划', steps });
const tool = (toolUseId: string, title: string) => use(toolUseId, 'file_read', { tool_title: title, path: 'a.txt' });
/** 实时卡片：success 不传就是结果还没到。 */
const agentCard = (messageId: string, index: number, title: string, success?: boolean, output?: string) =>
  ({ name: SUBAGENT_TOOL_NAME, input: JSON.stringify({ tool_title: title, task: `任务：${title}` }), messageId, index, success, output });
const planCard = (steps: PlanStep[], success?: boolean) => ({ name: PLAN_TOOL_NAME, input: JSON.stringify({ tool_title: '更新计划', steps }), success });

const brief = (rows: AgentCall[]) => rows.map(r => [r.key, r.title, r.status]);

describe('collectAgents：父会话记录里的每次委派是一行', () => {
  it('没有委派就是空的：空会话、只有别的工具（哪怕入参里也有 task）', () => {
    expect(collectAgents([], [], false)).toEqual([]);
    const other = [user('u1', '做一下'), asst('a1', use('T1', 'memory_write', { tool_title: '记一下', task: '不是委派' })), carrier('r1', result('T1', true))];
    expect(collectAgents(other, [{ name: 'memory_write', input: JSON.stringify({ task: '不是委派' }), messageId: 'a9', index: 0 }], true)).toEqual([]);
  });

  it('历史里做完的一次：标题与任务取自入参，要点取自结果；key 是消息 id 加它是那条消息里第几个 toolUse（文本、别的工具都算在内数）', () => {
    const messages = [
      user('u1', '查一下登录超时'),
      asst('a1', text('我先读配置，再派人查。'), tool('T1', '读配置'), delegate('S1', '查清登录超时的原因', '读 auth/ 下的代码，回答超时从哪来')),
      carrier('r1', result('T1', true), result('S1', true, '子代理「查清登录超时的原因」做完了。它交回的要点：……')),
    ];
    expect(collectAgents(messages, [], false)).toEqual([{
      key: 'a1:1', messageId: 'a1', index: 1, title: '查清登录超时的原因', task: '读 auth/ 下的代码，回答超时从哪来',
      status: 'ok', output: '子代理「查清登录超时的原因」做完了。它交回的要点：……', fromCard: false,
    }]);
    expect(collectAgents(messages, [], false)[0].key).toBe(agentKey('a1', 1));
  });

  it('同一条回复里派三个：三行都在，按发出的顺序，下标各是各的', () => {
    const messages = [user('u1', '分三路查'), asst('a1', delegate('S1', '查前端'), delegate('S2', '查网关'), delegate('S3', '查数据库'))];
    expect(brief(collectAgents(messages, [], true))).toEqual([['a1:0', '查前端', 'pending'], ['a1:1', '查网关', 'pending'], ['a1:2', '查数据库', 'pending']]);
  });

  it('状态与对话流的步骤同一套判据：失败、结果未知、没有结果（回合在跑 / 不在跑 / 更早的回合）', () => {
    const messages = [
      user('u1', '第一回合'),
      asst('a1', delegate('S1', '没做完的'), delegate('S2', '引擎重启时在做的'), delegate('S3', '更早回合里悬空的')),
      carrier('r1', result('S1', false, '已达最大回合数 30'), result('S2', false, '[结果未知]', { status: 'unknown' })),
      user('u2', '第二回合'),
      asst('a2', delegate('S4', '最后一回合里没结果的')),
    ];
    const at = (live: boolean) => Object.fromEntries(collectAgents(messages, [], live).map(r => [r.title, [r.status, r.output]]));
    expect(at(false)).toEqual({
      没做完的: ['failed', '已达最大回合数 30'], 引擎重启时在做的: ['interrupted', '[结果未知]'],
      更早回合里悬空的: ['interrupted', null], 最后一回合里没结果的: ['interrupted', null],
    });
    // 最后一个回合还在跑：只有它里面没结果的那次是「结果还没到」，更早回合里悬空的仍是中断
    expect(at(true)).toMatchObject({ 更早回合里悬空的: ['interrupted', null], 最后一回合里没结果的: ['pending', null] });
  });

  it('toolUseId 逐轮重复、或是空串（OpenAI 兼容端点的常态）：两次委派仍是两行、key 不同', () => {
    for (const id of ['call_0', '']) {
      const messages = [
        user('u1', '查两件事'),
        asst('a1', delegate(id, '第一件')), carrier('r1', result(id, true, '第一件的要点')),
        asst('a2', delegate(id, '第二件')),
      ];
      const rows = collectAgents(messages, [], true);
      // 只钉身份。状态与要点按 toolUseId 配结果，与步骤、计划、改动清单共用一份配法（定稿 8.2 未决），这一例不覆盖
      expect(rows.map(r => [r.key, r.title])).toEqual([['a1:0', '第一件'], ['a2:0', '第二件']]);
    }
  });

  it('toolUseId 逐轮重复、或是空串：结果按位置配——只在紧跟那条 assistant 消息的结果消息里找，后一次委派不会拿到前一次的结果', () => {
    for (const id of ['call_0', '']) {
      const twoRounds = [
        user('u1', '查两件事'),
        asst('a1', delegate(id, '第一件')), carrier('r1', result(id, true, '第一件的要点')),
        asst('a2', delegate(id, '第二件')),
      ];
      // 第二件的结果还没到：回合在跑是「结果还没到」，不在跑是中断；都不是第一件的「完成」
      expect(collectAgents(twoRounds, [], true).map(r => [r.key, r.status, r.output])).toEqual([['a1:0', 'ok', '第一件的要点'], ['a2:0', 'pending', null]]);
      expect(collectAgents(twoRounds, [], false).map(r => [r.key, r.status, r.output])).toEqual([['a1:0', 'ok', '第一件的要点'], ['a2:0', 'interrupted', null]]);
      // 第二件也有了结果：各配各的
      const both = [...twoRounds, carrier('r2', result(id, false, '已达最大回合数 30'))];
      expect(collectAgents(both, [], false).map(r => [r.key, r.status, r.output])).toEqual([['a1:0', 'ok', '第一件的要点'], ['a2:0', 'failed', '已达最大回合数 30']]);
    }
  });

  it('同一条消息里几个调用同 id（空串）：按先后对上结果消息里同 id 的第几条；不只委派，别的调用也占自己那一条', () => {
    const messages = [
      user('u1', '一起做'),
      asst('a1', tool('', '读'), delegate('', '甲'), delegate('', '乙')),
      carrier('r1', result('', true, '读到了'), result('', true, '甲的要点'), result('', false, '乙没做完')),
    ];
    expect(collectAgents(messages, [], false).map(r => [r.key, r.status, r.output])).toEqual([['a1:1', 'ok', '甲的要点'], ['a1:2', 'failed', '乙没做完']]);
  });

  it('结果未知（引擎重启后补的 status: unknown）照样按位置配，按中断画', () => {
    const messages = [user('u1', '查'), asst('a1', delegate('S1', '甲')), carrier('r1', result('S1', false, '[工具执行被中断，结果未知]', { status: 'unknown' }))];
    expect(collectAgents(messages, [], false).map(r => [r.status, r.output])).toEqual([['interrupted', '[工具执行被中断，结果未知]']]);
  });

  it('任务为空被引擎退回的调用也是一行（点开看到的是那句退回的话）；没起标题的叫「子代理」', () => {
    const messages = [
      user('u1', '查一下'),
      asst('a1', use('S1', SUBAGENT_TOOL_NAME, { tool_title: '空任务', task: '  ' }), use('S2', SUBAGENT_TOOL_NAME, { task: '没起名字的任务' })),
      carrier('r1', result('S1', false, 'task 不能为空'), result('S2', true, '要点')),
    ];
    expect(collectAgents(messages, [], false).map(r => [r.key, r.title, r.task, r.status, r.output])).toEqual([
      ['a1:0', '子代理', '', 'failed', 'task 不能为空'],
      ['a1:1', '子代理', '没起名字的任务', 'ok', '要点'],
    ]);
  });

  it('实时卡片排在历史之后：key 来自 toolStart 带来的位置；结果没到是 pending（不看 lastTurnLive），toolEnd 之后带上结果', () => {
    const history = [user('u0', '上一回合'), asst('a0', delegate('S0', '上一回合派的')), carrier('r0', result('S0', true, '旧要点')), user('u1', '再查两件')];
    const cards = [agentCard('a1', 0, '先做的', true, '先做的要点'), { name: 'file_read', input: '{}', messageId: 'a1', index: 1, success: true }, agentCard('a1', 2, '后做的')];
    for (const live of [true, false]) {
      expect(collectAgents(history, cards, live)).toEqual([
        { key: 'a0:0', messageId: 'a0', index: 0, title: '上一回合派的', task: '任务：上一回合派的', status: 'ok', output: '旧要点', fromCard: false },
        { key: 'a1:0', messageId: 'a1', index: 0, title: '先做的', task: '任务：先做的', status: 'ok', output: '先做的要点', fromCard: true },
        { key: 'a1:2', messageId: 'a1', index: 2, title: '后做的', task: '任务：后做的', status: 'pending', output: null, fromCard: true },
      ]);
    }
    // 卡片上失败的（没做完、被取消）是失败，不是中断
    expect(collectAgents([], [agentCard('a1', 0, '被取消的', false, '[已取消]')], true).map(r => [r.status, r.output])).toEqual([['failed', '[已取消]']]);
  });
});

describe('计划的一步归到哪个子代理：按委派发出时计划里进行中的那一步', () => {
  const READ: PlanStep[] = [{ title: '读日志', status: 'in_progress' }, { title: '查上游', status: 'pending' }];
  const UPSTREAM: PlanStep[] = [{ title: '读日志', status: 'completed' }, { title: '查上游', status: 'in_progress' }];
  const steps = (messages: Parameters<typeof collectAgents>[0], cards: Parameters<typeof collectAgents>[1] = [], live = false) =>
    collectAgents(messages, cards, live).map(r => [r.key, r.planStep]);

  it('同一条回复里先更新计划再委派：归新计划里进行中的那一步——那次更新的结果要等整批跑完才到，没到也算', () => {
    const before = [user('u1', '排查 502'), asst('a1', plan('P1', READ)), carrier('r1', result('P1', true))];
    const batch = asst('a2', plan('P2', UPSTREAM), delegate('S1', '查上游的状态'));
    // 这一批还在跑：两个调用都没有结果
    expect(steps([...before, batch], [], true)).toEqual([['a2:1', '查上游']]);
    // 跑完落库以后归属不变
    expect(steps([...before, batch, carrier('r2', result('P2', true), result('S1', true))])).toEqual([['a2:1', '查上游']]);
    // 对照：委派写在更新计划前面，发出时进行中的还是上一份计划里的那一步
    expect(steps([...before, asst('a2', delegate('S1', '再读一遍日志'), plan('P2', UPSTREAM))], [], true)).toEqual([['a2:0', '读日志']]);
  });

  it('哪次更新算数与右栏「计划」同一句判据：引擎没认的那次不算，归属停在上一份计划', () => {
    const messages = [
      user('u1', '排查 502'), asst('a1', plan('P1', READ)), carrier('r1', result('P1', true)),
      asst('a2', plan('P2', UPSTREAM), delegate('S1', '查一下')), carrier('r2', result('P2', false, '入参不合法'), result('S1', true)),
    ];
    expect(steps(messages)).toEqual([['a2:1', '读日志']]);
    expect(collectPlan(messages, [], false)).toEqual(READ);
  });

  it('没有计划、或计划里没有进行中的步骤：归不上，但这一行不丢', () => {
    expect(collectAgents([user('u1', '查一下'), asst('a1', delegate('S1', '没有计划时派的'))], [], true)).toEqual([
      { key: 'a1:0', messageId: 'a1', index: 0, title: '没有计划时派的', task: '任务：没有计划时派的', status: 'pending', output: null, fromCard: false },
    ]);
    const allDone: PlanStep[] = [{ title: '读日志', status: 'completed' }, { title: '查上游', status: 'pending' }];
    const messages = [user('u1', '排查'), asst('a1', plan('P1', allDone), delegate('S1', '计划里没有进行中的')), carrier('r1', result('P1', true), result('S1', true))];
    const rows = collectAgents(messages, [], false);
    expect(rows.map(r => [r.key, 'planStep' in r])).toEqual([['a1:1', false]]);
    expect(agentByPlanStep(rows).size).toBe(0);
  });

  it('后来计划把这一步的标题改写了：按标题对不上了，子代理仍在列表里', () => {
    const renamed: PlanStep[] = [{ title: '读日志', status: 'completed' }, { title: '确认 orders-api 的状态', status: 'in_progress' }];
    const messages = [
      user('u1', '排查 502'),
      asst('a1', plan('P1', UPSTREAM), delegate('S1', '查上游的状态')), carrier('r1', result('P1', true), result('S1', true)),
      asst('a2', plan('P2', renamed)), carrier('r2', result('P2', true)),
    ];
    const rows = collectAgents(messages, [], false);
    const byStep = agentByPlanStep(rows);
    // 右栏按当前计划每一步的标题去查：一步都查不到
    expect(collectPlan(messages, [], false).map(s => byStep.get(s.title))).toEqual([undefined, undefined]);
    expect(brief(rows)).toEqual([['a1:1', '查上游的状态', 'ok']]);
    // 对照：标题没改写时查得到
    expect(collectPlan(messages.slice(0, 3), [], false).map(s => agentByPlanStep(collectAgents(messages.slice(0, 3), [], false)).get(s.title))).toEqual([undefined, 'a1:1']);
  });

  it('一步名下派过几个：取最近的那个；别的步骤各归各的', () => {
    const messages = [
      user('u1', '排查 502'),
      asst('a1', plan('P1', READ), delegate('S1', '读 nginx 的日志'), delegate('S2', '读应用的日志')),
      carrier('r1', result('P1', true), result('S1', true), result('S2', true)),
      asst('a2', delegate('S3', '日志再读一遍')), carrier('r2', result('S3', true)),
      asst('a3', plan('P2', UPSTREAM), delegate('S4', '查上游')), carrier('r3', result('P2', true), result('S4', true)),
    ];
    const rows = collectAgents(messages, [], false);
    expect(rows.map(r => [r.key, r.planStep])).toEqual([['a1:1', '读日志'], ['a1:2', '读日志'], ['a2:0', '读日志'], ['a3:1', '查上游']]);
    expect([...agentByPlanStep(rows)]).toEqual([['读日志', 'a2:0'], ['查上游', 'a3:1']]);
  });

  it('实时回合：计划卡在前、委派卡在后，归卡片上那份计划；最近的那个可以是还在做的实时卡', () => {
    const history = [user('u0', '排查'), asst('a0', plan('P1', READ), delegate('S0', '读日志')), carrier('r0', result('P1', true), result('S0', true)), user('u1', '继续')];
    const cards = [agentCard('a1', 0, '再读一遍'), planCard(UPSTREAM), agentCard('a1', 2, '查上游')];
    expect(steps(history, cards, true)).toEqual([['a0:1', '读日志'], ['a1:0', '读日志'], ['a1:2', '查上游']]);
    expect([...agentByPlanStep(collectAgents(history, cards, true))]).toEqual([['读日志', 'a1:0'], ['查上游', 'a1:2']]);
    // 卡片上失败的那次更新不算
    expect(steps(history, [planCard(UPSTREAM, false), agentCard('a1', 1, '查上游')], true)[1]).toEqual(['a1:1', '读日志']);
  });
});

describe('agentState：一行此刻的状态', () => {
  const row = (status: StepStatus, fromCard = false) => ({ status, fromCard });

  it('七个状态词', () => {
    expect(AGENT_STATE_TEXT).toEqual({ queued: '待开始', running: '进行中', waiting: '等你批准', ok: '完成', failed: '失败', stopped: '已停止', interrupted: '已中断 · 结果未知' });
  });

  it('用户按了停止：委派的结果落成 cancelled，这一行是「已停止」，不是「失败」', () => {
    const messages = [user('u1', '查'), asst('a1', delegate('S1', '甲')), carrier('r1', result('S1', false, '[已取消]', { status: 'cancelled' }))];
    const [r] = collectAgents(messages, [], false);
    expect(r.status).toBe('stopped');
    expect(AGENT_STATE_TEXT[agentState(r, {}, false)]).toBe('已停止');
    // 实时卡：toolEnd 带来同一个 status
    const live = collectAgents([user('u1', '查')], [{ name: SUBAGENT_TOOL_NAME, input: JSON.stringify({ tool_title: '甲', task: '查' }), messageId: 'a1', index: 0, success: false, status: 'cancelled', output: '[已取消]' }], true);
    expect(live.map(x => x.status)).toEqual(['stopped']);
  });

  it('结果已经在父会话记录里：按结果说话，不看别的', () => {
    for (const status of ['ok', 'failed', 'interrupted'] as const) {
      for (const fromCard of [false, true]) {
        expect(agentState(row(status, fromCard), undefined, false)).toBe(status);
        // 哪怕还留着一张卡、事件说的是另一回事，以落定的结果为准
        expect(agentState(row(status, fromCard), { done: status !== 'ok' }, true)).toBe(status);
      }
    }
  });

  it('结果还没到：有它要的卡在等 → 等你批准（它已经开始了也一样）', () => {
    expect(agentState(row('pending', true), { done: undefined }, true)).toBe('waiting');
    expect(agentState(row('pending', false), undefined, true)).toBe('waiting');
    // 它已经报了结束而它要的卡还挂着：先看卡
    expect(agentState(row('pending', true), { done: true }, true)).toBe('waiting');
    // 卡是别的子代理（或主代理）要的：这一行不说等你批准
    expect(agentState(row('pending', true), {}, false)).toBe('running');
  });

  it('结果还没到、它已经报了结束（同一批里先做完的）：按它报的，不等整批的结果', () => {
    expect(agentState(row('pending', true), { done: true }, false)).toBe('ok');
    expect(agentState(row('pending', true), { done: false }, false)).toBe('failed');
    expect(agentState(row('pending', false), { done: true }, false)).toBe('ok');
  });

  it('结果还没到、开始过（有条目）→ 进行中；没开始过、来自实时卡 → 待开始', () => {
    expect(agentState(row('pending', true), {}, false)).toBe('running');
    expect(agentState(row('pending', true), undefined, false)).toBe('queued');
  });

  it('重载、重连、切走再切回之后（行来自历史、没有条目）：分不清在做还是在排队，统一说进行中', () => {
    expect(agentState(row('pending', false), undefined, false)).toBe('running');
  });

  it('对着 collectAgents 的行用：一批三个，第一个做完、第二个在等批准、第三个没轮到', () => {
    const cards = [agentCard('a1', 0, '甲'), agentCard('a1', 1, '乙'), agentCard('a1', 2, '丙')];
    const now: Record<string, { rev: number; done?: boolean }> = { 'a1:0': { rev: 4, done: true }, 'a1:1': { rev: 2 } };
    const waitingKey = 'a1:1';
    const states = collectAgents([user('u1', '分三路')], cards, true).map((r): AgentState => agentState(r, now[r.key], r.key === waitingKey));
    expect(states).toEqual(['ok', 'waiting', 'queued']);
  });
});

describe('buildTurns：委派单独成块，不并进步骤组', () => {
  const cut = (messages: Parameters<typeof buildTurns>[0], live = false) => buildTurns(messages, live, createHistoryMarkdownCache());

  it('没有委派时块的形状：回合按真用户消息切，思考在正文前，连续的工具调用聚成一组，成功的更新计划不列', () => {
    const messages = [
      { ...asst('a0', text('开场白')), createdAt: 5 },
      { ...user('u1', '排查 502'), createdAt: 10 },
      { ...asst('a1', text('先读日志。'), tool('T1', '读日志'), plan('P1', [{ title: '读日志', status: 'in_progress' }]), use('T2', 'shell', { command: 'ls' })), reasoningContent: '想一想', createdAt: 11 },
      { ...carrier('r1', result('T1', true, '日志内容'), result('P1', true), result('T2', false, '失败了')), createdAt: 12 },
      { ...asst('a2', tool('T3', '没结果的')), createdAt: 13 },
    ];
    const turns = cut(messages);
    expect(turns).toEqual([
      // 终点由回合里后来的消息记下；开头这个没有用户消息的回合只有开它的那一条，没有终点
      { id: 'a0', user: null, blocks: [{ kind: 'text', mid: 'a0', text: '开场白', nodes: parseMarkdown('开场白') }] },
      { id: 'u1', user: messages[1], endedAt: 13, blocks: [
        { kind: 'think', mid: 'a1', text: '想一想' },
        { kind: 'text', mid: 'a1', text: '先读日志。', nodes: parseMarkdown('先读日志。') },
        { kind: 'steps', steps: [
          { name: 'file_read', title: '读日志', status: 'ok', output: '日志内容', input: JSON.stringify({ tool_title: '读日志', path: 'a.txt' }) },
          { name: 'shell', title: 'shell', status: 'failed', output: '失败了', input: JSON.stringify({ command: 'ls' }) },
          { name: 'file_read', title: '没结果的', status: 'interrupted', output: null, input: JSON.stringify({ tool_title: '没结果的', path: 'a.txt' }) },
        ] },
      ] },
    ]);
    // 最后一个回合还在跑：没结果的那一步是「结果还没到」
    expect(cut(messages, true)[1].blocks[2].steps!.map(s => s.status)).toEqual(['ok', 'failed', 'pending']);
  });

  it('委派前后的步骤各自成组，委派夹在中间自己一块；块里是画一行要的全部', () => {
    const messages = [
      user('u1', '查登录超时'),
      asst('a1', tool('T1', '读配置'), plan('P1', [{ title: '查原因', status: 'in_progress' }]), delegate('S1', '查清登录超时的原因'), tool('T2', '读代码'), tool('T3', '读测试')),
      carrier('r1', result('T1', true), result('P1', true), result('S1', true, '要点在这'), result('T2', true), result('T3', true)),
    ];
    const blocks = cut(messages)[0].blocks;
    expect(blocks.map(b => [b.kind, b.steps?.map(s => s.title)])).toEqual([['steps', ['读配置']], ['agent', undefined], ['steps', ['读代码', '读测试']]]);
    // 下标数的是这条消息里的第几个 toolUse：前面那次不列的更新计划也占一个位置
    expect(blocks[1]).toEqual({ kind: 'agent', agent: {
      key: 'a1:2', messageId: 'a1', index: 2, title: '查清登录超时的原因', task: '任务：查清登录超时的原因', status: 'ok', output: '要点在这', fromCard: false,
    } });
  });

  it('连着派几个：一个一块；失败的、没结果的也是委派块，不会落进步骤组', () => {
    const messages = [
      user('u1', '分三路'),
      asst('a1', delegate('S1', '甲'), delegate('S2', '乙'), delegate('S3', '丙')),
      carrier('r1', result('S1', true), result('S2', false, '已达最大回合数 30')),
    ];
    for (const live of [false, true]) {
      const blocks = cut(messages, live)[0].blocks;
      expect(blocks.map(b => [b.kind, b.agent?.key, b.agent?.status])).toEqual([
        ['agent', 'a1:0', 'ok'], ['agent', 'a1:1', 'failed'], ['agent', 'a1:2', live ? 'pending' : 'interrupted'],
      ]);
    }
  });

  it('委派的入参与别的工具同一口径、只解析一次：读不出来的入参（坏 JSON、空串、没有 input）照样成块，不让整个 turns 抛错；对象形态的入参照读', () => {
    const part = (name: string, input: unknown) => ({ type: 'toolUse', value: { toolUseId: 'X', name, input } });
    for (const input of ['{bad', '', undefined]) {
      const messages = [user('u1', '查'), asst('a1', part('file_read', input), part(SUBAGENT_TOOL_NAME, input))];
      expect(cut(messages)[0].blocks.map(b => [b.kind, b.steps?.[0].title, b.agent?.title, b.agent?.task])).toEqual([
        ['steps', 'file_read', undefined, undefined], ['agent', undefined, '子代理', ''],
      ]);
    }
    const asObject = cut([user('u1', '查'), asst('a1', part(SUBAGENT_TOOL_NAME, { tool_title: '甲', task: '查甲' }))])[0].blocks[0].agent;
    expect([asObject?.title, asObject?.task]).toEqual(['甲', '查甲']);
  });

  it('对话流的块与右栏的行是同一份：同一段记录，buildTurns 的委派块逐项等于 collectAgents 的行（行只多一项 planStep）', () => {
    const messages = [
      user('u1', '第一回合'), asst('a1', tool('T1', '读'), delegate('S1', '甲')), carrier('r1', result('T1', true), result('S1', false, '没做完')),
      user('u2', '第二回合'), asst('a2', plan('P1', [{ title: '查', status: 'in_progress' }]), delegate('S2', '乙'), delegate('S3', '丙')),
    ];
    for (const live of [false, true]) {
      const blocks = cut(messages, live).flatMap(t => t.blocks).filter(b => b.kind === 'agent').map(b => b.agent);
      const rows = collectAgents(messages, [], live).map(({ planStep: _planStep, ...call }) => call);
      expect(blocks).toHaveLength(3);
      expect(blocks).toEqual(rows);
    }
  });

  it('toolUseId 逐轮重复、或是空串：对话流的委派块也按位置配结果，与 collectAgents 一致，后一次不会拿到前一次的结果', () => {
    for (const id of ['call_0', '']) {
      const messages = [
        user('u1', '查两件事'),
        asst('a1', delegate(id, '第一件')), carrier('r1', result(id, true, '第一件的要点')),
        asst('a2', tool(id, '读'), delegate(id, '第二件')),
      ];
      for (const live of [false, true]) {
        const blocks = cut(messages, live).flatMap(t => t.blocks).filter(b => b.kind === 'agent').map(b => b.agent);
        expect(blocks.map(b => [b?.key, b?.status, b?.output])).toEqual([['a1:0', 'ok', '第一件的要点'], ['a2:1', live ? 'pending' : 'interrupted', null]]);
        expect(blocks).toEqual(collectAgents(messages, [], live).map(({ planStep: _planStep, ...call }) => call));
      }
    }
  });

  it('listedInFlow：委派什么状态都不列（它有自己的一行）；别的工具照旧', () => {
    for (const status of ['ok', 'failed', 'interrupted', 'pending'] as const) {
      expect(listedInFlow(SUBAGENT_TOOL_NAME, status)).toBe(false);
      expect(listedInFlow('file_read', status)).toBe(true);
      expect(listedInFlow(PLAN_TOOL_NAME, status)).toBe(status === 'failed');
    }
    // 被停下的 plan_update 也列，写「已停止」
    for (const status of ['stopped'] as const) {
      expect(listedInFlow(SUBAGENT_TOOL_NAME, status)).toBe(false);
      expect(listedInFlow(PLAN_TOOL_NAME, status)).toBe(true);
    }
  });
});

describe('读子代理过程的接口算只读', () => {
  it('断线时在途的这次取数不算「结果未知，请核对」；写调用照旧算', () => {
    expect(isWriteMethod(SUBAGENT_MESSAGES_METHOD)).toBe(false);
    expect(isWriteMethod('chat.prompt')).toBe(true);
  });
});
