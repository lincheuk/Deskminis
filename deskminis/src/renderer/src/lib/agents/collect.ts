/** 子代理收集（对话流里的那一行、右栏「子代理」分组、面板头部）：一次委派就是父会话记录里的一次 subagent_run 调用。
 *  行不单独存（契约见 shared/subagent）：标题与任务在那次调用的入参里，交回的要点（或没做完的原因）在它的结果里，
 *  所以从历史 messages 的 toolUse 与实时 toolCards 还原——重开会话、重载、同步到别的设备，行都自然还在。
 *
 *  定状态与对话流（lib/steps/turns）、计划（lib/plan/collect）、改动清单（lib/artifacts/collect）用同一套判据：
 *  stepStatus、lastTurnStart（lib/steps/status），「最后一个回合还在不在跑」由调用方经 useLastTurnLive 传进来；
 *  历史里委派的结果按位置配（见 collectAgents）。
 *
 *  身份是「哪条 assistant 消息的第几个工具调用」（agentKey），不是 toolUseId：OpenAI 兼容端点的 id 逐轮重复或为空串是常态。
 *  历史里消息 id 就在手上，下标数它是那条消息的第几个 toolUse；实时回合里父那条 assistant 还不在 messages 里，
 *  位置由 toolStart 带来、store 建卡时存下。两条路算出的是同一个 key：引擎发事件、盖批准卡、读记录用的都是它。 */
import { PLAN_TOOL_NAME, type PlanStep } from '@shared/plan';
import { agentKey, readSubagentTask, SUBAGENT_TOOL_NAME } from '@shared/subagent';
import { countedPlan } from '../plan/collect';
import { isResultCarrier, lastTurnStart, stepStatus, toolResultsById, type StepResult, type StepStatus } from '../steps/status';

/** 一次委派画成一行所需的全部。 */
export interface AgentCall {
  /** agentKey(messageId, index)。子代理的事件、批准卡上的 agent.key、store 的 agentNow 都按它对。 */
  key: string;
  /** 读它的过程（SUBAGENT_MESSAGES_METHOD）要的两个入参。 */
  messageId: string;
  index: number;
  title: string;
  /** 主代理交给它的任务，原文。入参里没有任务（引擎当场退回的调用）时是空串。 */
  task: string;
  /** 父会话记录里这次调用的状态。pending 只说「结果还没到」，排队、在做、等批准要再经 agentState 分。 */
  status: StepStatus;
  /** 这次调用的结果文字：做完了是它交回的要点，没做完是原因。结果还没到是 null。 */
  output: string | null;
  /** 这一行来自实时步骤卡：本窗口看着这次委派发出去，它开没开始以 store 的 agentNow 为准。 */
  fromCard: boolean;
}

/** 右栏的一行：多记一项它归在计划的哪一步名下。 */
export interface AgentRow extends AgentCall {
  /** 委派发出时计划里「进行中」那一步的标题；那时还没有计划、或没有进行中的步骤，就没有这一项。 */
  planStep?: string;
}

/** input：这次调用的入参，已经解析好的（把库里那段 JSON 字符串解析出来是调用方的事，各自只解析一次）；
 *  标题与任务的读法只在 readSubagentTask 一处。
 *  任务为空的调用引擎不起跑、直接退回一句怎么改，它照样是一行（点开看到的就是那句话），标题用没起名时的同一个称呼。
 *  result：这次调用配到的结果（库里的 toolResult，或实时卡 toolEnd 带回来的）；turnLive：它所在的回合还在不在跑。 */
export function agentCall(
  messageId: string, index: number, input: unknown,
  result: { success?: unknown; status?: unknown; output?: string } | undefined, turnLive: boolean, fromCard: boolean,
): AgentCall {
  const { title, task } = readSubagentTask(input) ?? { title: '子代理', task: '' };
  return { key: agentKey(messageId, index), messageId, index, title, task, status: stepStatus(result, turnLive), output: result?.output ?? null, fromCard };
}

/** 与 chat store UiMessage 对齐的最小契约：parts[].value = { toolUseId, name, input }（toolUse part）/ { toolUseId, success, output }（toolResult part）。 */
interface MsgLike { id: string; role?: unknown; parts?: unknown }
/** 与 chat store toolCards 对齐的最小契约。input、messageId、index 在 toolStart 建卡时就有（store 的类型把它们标成可选）；
 *  success 与 output 在 toolEnd 时才有。 */
interface ToolCardLike { name: string; input?: string; success?: boolean; status?: string; output?: string; messageId?: string; index?: number }

/** 按出现顺序给出这个会话里的每一次委派。lastTurnLive：messages 里最后一个回合是不是还在跑（useLastTurnLive）。
 *
 *  沿途记着「此刻的计划」，给每一行标上它发出时计划里进行中的那一步（planStep）：计划的一步和子代理之间没有别的关联，
 *  模型不为此多填参数。哪次 plan_update 算数与右栏「计划」同一句判据（countedPlan），所以同一条回复里先更新计划再委派，
 *  归的是新计划里的那一步——那次更新的结果要等整批跑完才到，这段时间它按「结果还没到」算数。
 *
 *  入参是合法 JSON 对象由引擎保证（落库和发 toolStart 之前都过 safeToolInput），这里与 collectPlan 一样直接解析。
 *
 *  委派的结果按位置配（resultsAfter），不用全会话按 id 建的那张表：toolUseId 逐轮重复的端点上，那张表认最早那条，
 *  后一次委派的行会配到前一次的结果。计划仍用那张表，与右栏「计划」同一句判据。 */
export function collectAgents(messages: MsgLike[], toolCards: ToolCardLike[], lastTurnLive: boolean): AgentRow[] {
  const rows: AgentRow[] = [];
  let plan: PlanStep[] = [];
  const add = (call: AgentCall): void => {
    const doing = plan.find(s => s.status === 'in_progress');
    rows.push(doing ? { ...call, planStep: doing.title } : call);
  };
  const results = toolResultsById(messages);
  // 与对话流、计划同一句：从这一条起是最后一个回合；它不在跑时取 Infinity，所有回合里没结果的调用都判中断
  const liveFrom = lastTurnLive ? lastTurnStart(messages) : Infinity;
  for (const [i, m] of messages.entries()) {
    let index = 0;
    const take = resultsAfter(messages[i + 1]);
    for (const p of m.parts as { type?: unknown; value: { toolUseId: string; name?: unknown; input: string } }[]) {
      if (p.type !== 'toolUse') continue;
      const at = index++;
      // 每个调用都按先后取走自己那条，不只委派：同一条消息里别的调用与委派同 id 时，位置才对得上
      const own = take(p.value.toolUseId);
      if (p.value.name === PLAN_TOOL_NAME) plan = countedPlan(stepStatus(results.get(p.value.toolUseId), i >= liveFrom), p.value.input) ?? plan;
      else if (p.value.name === SUBAGENT_TOOL_NAME) add(agentCall(m.id, at, JSON.parse(p.value.input), own, i >= liveFrom, false));
    }
  }
  // 实时卡片是正在跑的那个回合的，排在全部历史之后（open() 重取历史时一并清空卡片）；toolEnd 才带 success，还是 undefined 就是结果没到
  for (const c of toolCards) {
    const result = c.success === undefined ? undefined : c;
    if (c.name === PLAN_TOOL_NAME) plan = countedPlan(stepStatus(result, true), c.input as string) ?? plan;
    else if (c.name === SUBAGENT_TOOL_NAME) add(agentCall(c.messageId as string, c.index as number, JSON.parse(c.input as string), result, true, true));
  }
  return rows;
}

/** 一条 assistant 消息里各个调用的结果：引擎一批跑完，把整批结果按调用顺序落成紧跟着的那一条只装结果的消息，
 *  所以只在那一条里找，按位置定身份。返回的取法每调一次取走一条：同一个 id 在这条消息里出现几次，就按先后对上那条里同 id 的第几条。
 *  next 不是结果消息（引擎在这一批执行中停了、还没落结果，或回合还在跑）就什么也取不到。 */
export function resultsAfter(next: MsgLike | undefined): (toolUseId: string) => StepResult | undefined {
  const pool = next?.role === 'user' && isResultCarrier(next)
    ? (next.parts as { value: { toolUseId?: unknown; success?: unknown; output?: unknown; status?: unknown } }[]).map(p => p.value)
    : [];
  const used = new Set<number>();
  return (toolUseId) => {
    const at = pool.findIndex((v, j) => !used.has(j) && v.toolUseId === toolUseId);
    if (at < 0) return undefined;
    used.add(at);
    const v = pool[at];
    // 与 toolResultsById 同一种形态：output 只认字符串，status 只在库里有这个字段时带出来
    const r: StepResult = { success: v.success, output: typeof v.output === 'string' ? v.output : undefined };
    if (v.status !== undefined) r.status = v.status;
    return r;
  };
}

/** 计划步骤的标题 → 做这一步的子代理的 key。同一步名下派过几个，取最近的那个（点计划的一步打开的是它）。
 *  按标题对是因为计划每次整份重写、步骤没有 id：后来把这一步的标题改写了，就对不上了——
 *  那些子代理不丢，仍在 collectAgents 的列表里，只是不再挂在计划的哪一步名下。 */
export function agentByPlanStep(rows: readonly AgentRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) if (r.planStep !== undefined) out.set(r.planStep, r.key);
  return out;
}

/** 行尾的状态。 */
export type AgentState = 'queued' | 'running' | 'waiting' | 'ok' | 'failed' | 'stopped' | 'interrupted';
export const AGENT_STATE_TEXT: Record<AgentState, string> = {
  queued: '待开始', running: '进行中', waiting: '等你批准', ok: '完成', failed: '失败', stopped: '已停止', interrupted: '已中断 · 结果未知',
};

/** 一行此刻的状态。
 *  call：collectAgents / buildTurns 给的那一行；now：store 的 agentNow[call.key]（这次委派开始过、结束过没有）；
 *  waiting：当前会话的待批卡里有没有这个子代理要的（agent.key 相同）——由读得到待批卡的宿主算好传进来，这里不碰 store。
 *
 *  结果已经在父会话记录里的，按结果说话。结果还没到、回合还在跑的再细分：有卡在等就是等你批准；
 *  它已经报了结束（同一批里先做完的不用等整批的 toolEnd）按它报的；开始过就是进行中；
 *  没开始过而这一行来自实时卡，是同一批里排在后面、还没轮到的。
 *  最后一种是没开始过、这一行又来自历史：重载、重连、切走再切回之后的样子，那之前的事件本窗口没看到，
 *  分不清它在做还是在排队，统一说进行中。 */
export function agentState(call: Pick<AgentCall, 'status' | 'fromCard'>, now: { done?: boolean } | undefined, waiting: boolean): AgentState {
  if (call.status !== 'pending') return call.status;
  if (waiting) return 'waiting';
  if (now?.done !== undefined) return now.done ? 'ok' : 'failed';
  if (now) return 'running';
  return call.fromCard ? 'queued' : 'running';
}
