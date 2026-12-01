/** 右栏「计划」的数据：lib/plan/collect 纯函数。
 *  计划不单独存——模型每次用 plan_update 把整份清单写出来，界面从对话记录里最后一次算数的调用还原（契约 shared/plan）：
 *  成功的算；回合还在跑、结果还没到的，清单读得出来也算（引擎整批工具跑完才回结果）。
 *  历史消息照后端落库的形态造：assistant 消息里是 toolUse，结果在随后那条只装 toolResult 的 user 消息里；
 *  实时回合是 chat store 的 toolCards（toolStart 建卡，toolEnd 才带 success）。 */
import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { collectPlan } from '../src/renderer/src/lib/plan/collect';
import { PLAN_TOOL_NAME, type PlanStep } from '../src/shared/plan';

const user = (text: string) => ({ role: 'user', parts: [{ type: 'text', value: text }] });
const use = (toolUseId: string, name: string, input: unknown) => ({ type: 'toolUse', value: { toolUseId, name, input: JSON.stringify(input) } });
const result = (toolUseId: string, success: boolean, extra: Record<string, unknown> = {}) =>
  ({ type: 'toolResult', value: { toolUseId, output: 'o', success, ...extra } });
const asst = (...parts: unknown[]) => ({ role: 'assistant', parts });
/** 结果载体：只装工具结果的 user 消息。 */
const carrier = (...parts: unknown[]) => ({ role: 'user', parts });
const plan = (toolUseId: string, steps: PlanStep[]) => use(toolUseId, PLAN_TOOL_NAME, { tool_title: '更新计划', steps });
/** 实时卡片：success 不传就是结果还没到。 */
const card = (steps: PlanStep[], success?: boolean) => ({ name: PLAN_TOOL_NAME, input: JSON.stringify({ tool_title: '更新计划', steps }), success });

const FIRST: PlanStep[] = [
  { title: '读日志', status: 'in_progress' },
  { title: '确认上游状态', status: 'pending' },
  { title: '重启上游', status: 'pending' },
];
const SECOND: PlanStep[] = [
  { title: '读日志', status: 'completed' },
  { title: '重启上游', status: 'in_progress' },
];
/** 一份已经落库、成功的计划：FIRST。 */
const HISTORY = [user('查一下 502'), asst(plan('P1', FIRST)), carrier(result('P1', true))];

describe('collectPlan：会话里最后一次算数的 plan_update 就是当前计划', () => {
  it('没有 plan_update 就是空清单：空会话、只有别的工具（哪怕入参里也有 steps）', () => {
    expect(collectPlan([], [], false)).toEqual([]);
    const other = [user('做一下'), asst(use('T1', 'memory_write', { steps: FIRST })), carrier(result('T1', true))];
    expect(collectPlan(other, [{ name: 'memory_write', input: JSON.stringify({ steps: FIRST }), success: true }], true)).toEqual([]);
  });

  it('历史里一次成功的调用：按原顺序、原状态还原；同一条消息里并排的别的工具不碍事', () => {
    const messages = [
      user('查一下 502'),
      asst(use('T1', 'file_read', { path: 'error.log' }), plan('P1', FIRST)),
      carrier(result('T1', true), result('P1', true)),
    ];
    expect(collectPlan(messages, [], false)).toEqual(FIRST);
  });

  it('多次成功：后一次整份替换前一次，不合并（前一次多出来的步骤不留）', () => {
    const messages = [...HISTORY, asst(plan('P2', SECOND)), carrier(result('P2', true))];
    expect(collectPlan(messages, [], false)).toEqual(SECOND);
  });

  it('失败的调用不算（引擎没认这份清单）：停在上一份成功的；只有失败的就是空清单；回合还在跑也一样', () => {
    const failed = [asst(plan('P2', SECOND)), carrier(result('P2', false))];
    expect(collectPlan([...HISTORY, ...failed], [], false)).toEqual(FIRST);
    expect(collectPlan([...HISTORY, ...failed], [], true)).toEqual(FIRST);
    expect(collectPlan([user('查一下 502'), ...failed], [], false)).toEqual([]);
    // 结果按 toolUseId 配，不按位置：同一批里先成功后失败，认的是成功的那次
    const batch = [user('查一下 502'), asst(plan('P1', FIRST), plan('P2', SECOND)), carrier(result('P1', true), result('P2', false))];
    expect(collectPlan(batch, [], false)).toEqual(FIRST);
  });

  it('没有结果、回合已不在跑（中断了）：不算，停在上一份成功的；只有它就是空清单', () => {
    expect(collectPlan([...HISTORY, asst(plan('P2', SECOND))], [], false)).toEqual(FIRST);
    expect(collectPlan([user('查一下 502'), asst(plan('P2', SECOND))], [], false)).toEqual([]);
  });

  it('没有结果、所在回合还在跑（结果还没到）：清单读得出来就算——同一批里别的工具卡在批准上时，右栏不停在上一份', () => {
    // 引擎整批工具跑完才落结果那条消息：plan_update 与 shell 同一次回复发出，shell 等批准的整段时间里两个都没有结果
    const batch = asst(plan('P2', SECOND), use('T2', 'shell', { command: 'pm2 restart orders-api' }));
    expect(collectPlan([...HISTORY, batch], [], true)).toEqual(SECOND);
    // 回合里前一批的结果载体不开新回合：隔着它，后一批没结果的调用仍在最后一个回合里
    const later = [user('查一下 502'), asst(use('T1', 'file_read', { path: 'error.log' })), carrier(result('T1', true)), batch];
    expect(collectPlan(later, [], true)).toEqual(SECOND);
    expect(collectPlan(later, [], false)).toEqual([]);
  });

  it('更早回合里没有结果的调用是中断，最后一个回合还在跑也不算', () => {
    const messages = [user('查一下 502'), asst(plan('P1', FIRST)), user('继续'), asst(use('T1', 'file_read', { path: 'error.log' }))];
    expect(collectPlan(messages, [], true)).toEqual([]);
  });

  it('结果还没到、清单读不出来（引擎也不会认）：不算，停在上一份', () => {
    const twoNow = [{ title: '读日志', status: 'in_progress' }, { title: '重启上游', status: 'in_progress' }];
    expect(collectPlan([...HISTORY, asst(use('P2', PLAN_TOOL_NAME, { tool_title: '更新计划', steps: twoNow }))], [], true)).toEqual(FIRST);
    expect(collectPlan([...HISTORY, asst(use('P2', PLAN_TOOL_NAME, { tool_title: '更新计划' }))], [], true)).toEqual(FIRST);
    expect(collectPlan(HISTORY, [{ name: PLAN_TOOL_NAME, input: JSON.stringify({ tool_title: '更新计划', steps: twoNow }) }], true)).toEqual(FIRST);
  });

  it('结果未知的调用不算：引擎在这一步执行期间停了、重启后补的结果（status 为 unknown）；回合还在跑也一样', () => {
    const unknown = [asst(plan('P2', SECOND)), carrier(result('P2', false, { status: 'unknown' }))];
    expect(collectPlan([...HISTORY, ...unknown], [], false)).toEqual(FIRST);
    expect(collectPlan([...HISTORY, ...unknown], [], true)).toEqual(FIRST);
    // 判的是 status 不是 success：与对话流把这一步画成「已中断 · 结果未知」同一判定
    const unknownOk = [asst(plan('P2', SECOND)), carrier(result('P2', true, { status: 'unknown' }))];
    expect(collectPlan([...HISTORY, ...unknownOk], [], false)).toEqual(FIRST);
  });

  it('实时卡片排在历史之后：正在跑的回合里成功的调用盖过历史里那份；多张成功的认最后一张', () => {
    expect(collectPlan(HISTORY, [card(SECOND, true)], true)).toEqual(SECOND);
    expect(collectPlan(HISTORY, [card(SECOND, true), card(FIRST, true)], true)).toEqual(FIRST);
    expect(collectPlan([], [card(SECOND, true)], true)).toEqual(SECOND);
  });

  it('实时卡片结果还没到（success 还是 undefined）：算，不等 toolEnd；失败的不算，停在上一份', () => {
    expect(collectPlan(HISTORY, [card(SECOND)], true)).toEqual(SECOND);
    expect(collectPlan([], [card(SECOND)], true)).toEqual(SECOND);
    // 卡片只属于正在跑的那个回合，结果没到就是没到，不看 lastTurnLive、绝不判中断（与 collectArtifacts、LiveTurn 同一句）
    expect(collectPlan(HISTORY, [card(SECOND)], false)).toEqual(SECOND);
    // 同一回合里先成功一次、又发出一次还没结果的：认后发的那张
    expect(collectPlan([], [card(FIRST, true), card(SECOND)], true)).toEqual(SECOND);
    expect(collectPlan(HISTORY, [card(SECOND, false)], true)).toEqual(FIRST);
    // 结果到了是失败（缺 tool_title 被预检拒、还没轮到就被取消）：退回上一份
    expect(collectPlan(HISTORY, [card(FIRST, true), card(SECOND, false)], true)).toEqual(FIRST);
  });
});

describe('截图用的假引擎（scripts/ui-shots/engine.mjs）：示例会话里有定稿图那份计划', () => {
  it('排查 nginx 502 的会话 → 两步完成、一步进行中、一步待做；原有的六条消息顺序不变', async () => {
    const { startEngine, SESSION } = await import(pathToFileURL(join(__dirname, '../scripts/ui-shots/engine.mjs')).href);
    const engine = await startEngine({ scene: () => 'approve' });
    try {
      const messages = await new Promise<{ id: string; parts: unknown[] }[]>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${engine.port}`);
        ws.on('error', reject);
        ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'chat.messages.list', params: { sessionId: SESSION } })));
        ws.on('message', raw => resolve(JSON.parse(String(raw)).result));
      });
      expect(collectPlan(messages, [], false)).toEqual([
        { title: '读日志，找到出错的上游', status: 'completed' },
        { title: '确认 orders-api 的状态', status: 'completed' },
        { title: '重启 orders-api', status: 'in_progress' },
        { title: '验证 502 已消失', status: 'pending' },
      ]);
      expect(messages.map(m => m.id).filter(id => /^m\d$/.test(id))).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
    } finally {
      await engine.close();
    }
  });
});
