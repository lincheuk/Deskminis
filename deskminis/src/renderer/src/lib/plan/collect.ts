/** 计划收集（右栏「计划」）：会话里最后一次算数的 plan_update 就是当前计划。
 *  计划不单独存（契约见 shared/plan）：模型每次把整份清单写出来，调用本身就在对话记录里，
 *  所以从历史 messages 的 toolUse 与实时 toolCards 还原，后一次整份替换前一次，不合并。
 *
 *  一次调用算不算数，与对话流（StageChat）、改动清单（lib/artifacts/collect）用同一套判据：
 *  配结果 toolResultsById、定状态 stepStatus、最后一个回合从哪条算起 lastTurnStart（lib/steps/status），
 *  「最后一个回合还在不在跑」由调用方经 lib/steps/live 的 useLastTurnLive 传进来。
 *  - 成功（ok）：引擎认了，算；
 *  - 失败（failed）：引擎没认这份清单，不算，右栏停在上一份；
 *  - 已中断 · 结果未知（interrupted：没有结果、所在回合已不在跑）：引擎认没认不知道，不算；
 *  - 结果还没到（pending：所在回合还在跑）：清单读得出来（readPlanSteps）就算。引擎要等一批工具全部跑完才逐个发 toolEnd、
 *    才落结果那条消息（minisd/agent/loop），而模型常把 plan_update 和下一步要用的工具放在同一次回复里：等结果的话，
 *    那个工具卡在批准上、或还在跑的整段时间里，右栏一直是上一份计划，「进行中」要到那一步做完才翻过来。
 *    引擎把关用的是同一个 readPlanSteps、同一段入参，这里读得出来它就会认；它另有两种情况不认——入参缺 tool_title、
 *    还没轮到就被取消——那时结果一到就按失败退回上一份，对话流里也会多出一行失败的「更新计划」。 */
import { PLAN_TOOL_NAME, readPlanSteps, type PlanStep } from '@shared/plan';
import { lastTurnStart, stepStatus, toolResultsById, type StepStatus } from '../steps/status';

/** 与 chat store UiMessage 对齐的最小契约：parts[].value = { toolUseId, name, input }（toolUse part）/ { toolUseId, success }（toolResult part）；
 *  role 用来切回合（结果载体不开新回合，见 lastTurnStart）。 */
interface MsgLike { role?: unknown; parts?: unknown }
/** 与 chat store toolCards 对齐的最小契约：input 在 toolStart 建卡时就有（store 的类型把它标成可选）；success 在 toolEnd 时才有，没到是 undefined。 */
interface ToolCardLike { name: string; input?: string; success?: boolean }

/** 算数的步骤状态：引擎认了的（ok）与结果还没到的（pending）。写成白名单：以后状态多出一种，默认不算。 */
const COUNTED: ReadonlySet<StepStatus> = new Set<StepStatus>(['ok', 'pending']);

/** 一次 plan_update 调用算数就给出它的清单，不算数（状态不在白名单里、清单读不出来）给 null。
 *  子代理收集（lib/agents/collect）沿途要知道「委派发出时的计划」，与这里用同一句判据，两处认的计划不会分叉。
 *  入参是合法 JSON 对象由引擎保证（落库和发 toolStart 之前都过 safeToolInput）；steps 的形状只在 readPlanSteps 一处把关。 */
export function countedPlan(status: StepStatus, input: string): PlanStep[] | null {
  if (!COUNTED.has(status)) return null;
  return readPlanSteps((JSON.parse(input) as { steps?: unknown }).steps);
}

/** lastTurnLive：messages 里最后一个回合是不是还在跑——调用方用 useLastTurnLive 取，与 StageChat、collectArtifacts 同一份判定。 */
export function collectPlan(messages: MsgLike[], toolCards: ToolCardLike[], lastTurnLive: boolean): PlanStep[] {
  let plan: PlanStep[] = [];
  const take = (status: StepStatus, input: string): void => { plan = countedPlan(status, input) ?? plan; };
  const results = toolResultsById(messages);
  // 与 StageChat 的 turns 同一句：从这一条起是最后一个回合；它不在跑时取 Infinity，所有回合里没结果的调用都判中断
  const liveFrom = lastTurnLive ? lastTurnStart(messages) : Infinity;
  for (const [i, m] of messages.entries()) {
    for (const p of m.parts as { type?: unknown; value?: { toolUseId: string; name?: unknown; input: string } }[]) {
      if (p.type === 'toolUse' && p.value?.name === PLAN_TOOL_NAME) take(stepStatus(results.get(p.value.toolUseId), i >= liveFrom), p.value.input);
    }
  }
  // 实时卡片是正在跑的那个回合的，排在全部历史之后（open() 重取历史时一并清空卡片）；toolEnd 才带 success，还是 undefined 就是结果没到，绝不判中断
  for (const c of toolCards) {
    if (c.name === PLAN_TOOL_NAME) take(stepStatus(c.success === undefined ? undefined : c, true), c.input as string);
  }
  return plan;
}
