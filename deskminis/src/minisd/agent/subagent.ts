/**
 * 子代理：父运行里一次拉长了的工具调用（subagent_run，tools/subagent.ts）。
 *
 * 直接调 runAgentLoop，不经 chat.prompt：自动命名、降级改绑、无人答复清零、输入队列都不发生，也不建运行账本行。
 * 生死完全套在父的这次调用里——调度器等工具真正返回才落定、放锁，所以父运行收尾时子循环一定已经结束；
 * 停止、崩溃恢复、删除会话都跟着父走，不需要自己的入口。
 *
 * 两个 id 分开：循环的 sessionId 是子代理自己的历史 id（只在引擎里，事件与读接口都用 agentKey），
 * toolContext.sessionId 是父会话——工具以父会话的身份执行（路径解析、权限卡、卸载桶），卡片出现在用户正看着的对话里。
 * 锁组跟历史 id 走（循环传 lockGroup: opts.sessionId），子代理的批次自成一组，不等父那次委派持有的 session 写。
 *
 * 不传给循环的和原因：recorder（不记账：七个子工具都是只读声明，也免得账本行把子历史 id 带出引擎）、onToolEvent（queued 事件的
 * claims 里带 session:<子历史 id>）、inputQueue（补充指示是给主代理的）、onRequestBudget（它写的是父会话的上下文条）、
 * checkpoints（不写文件）、onFileRead（读到技能文件不该算进主会话的技能计数）、runSubagent（不嵌套）。
 * SubagentDeps 的形状本身就排除了它们。
 */
import type { ChatStore } from '../store/chat-store';
import type { MinisPaths } from '../paths';
import type { PermissionGateway, PermissionRequest, SubagentCall, ToolContext, ToolOutcome } from '../tools/types';
import type { RawMessage } from '../../shared/types';
import { SUBAGENT_RESULT_MAX, SUBAGENT_TOOLS, agentKey, type AgentEvent, type AgentFrame, type AgentRef } from '../../shared/subagent';
import { runAgentLoop, type LoopEvent, type ProviderSlot, type RunOptions } from './loop';

/** 每个子代理最多 30 次模型请求：用完循环自己报「已达最大回合数 30」，按没做完交回。 */
const SUBAGENT_MAX_TURNS = 30;

export interface SubagentDeps {
  store: ChatStore;
  /** 父会话 id：子代理以它的身份执行工具，权限卡也挂在它名下。 */
  sessionId: string;
  paths: MinisPaths;
  /** 原始网关（index.ts 的 gateway），不是委派工具收到的 ctx.permissions——那个已被调度器绑到「委派这一次调用」上。 */
  permissions: Required<PermissionGateway>;
  sandboxNoRead?: ToolContext['sandboxNoRead'];
  /** 父运行的取消信号：子循环的请求、等锁、等批准都认它。chat.cancel 先了结父会话 id 下的全部卡（子代理的卡也在这个 id 下）再 abort。 */
  signal: AbortSignal;
  systemPrompt: RunOptions['systemPrompt'];
  /** 原样转交给循环的部分。provider / primaryRuntime / primaryLabel / fallbackChain 取自 childSlots：父链里这次运行没因故障离开过的槽位。 */
  loop: Pick<RunOptions, 'provider' | 'primaryRuntime' | 'primaryLabel' | 'fallbackChain' | 'tools' | 'scheduler' | 'thinkingLevel'
    | 'contextPolicy' | 'compactEngine' | 'offloadEngine'>;
  /** 发一帧给界面（index.ts 经 emitRunEvent 以父运行的身份发）。 */
  emit(frame: AgentFrame): void;
}

type SlotOptions = Pick<RunOptions, 'provider' | 'primaryRuntime' | 'primaryLabel'> & { fallbackChain: ProviderSlot[] };

/**
 * 子代理从哪些槽位起跑：父链里这次运行没因故障离开过的那些，按原顺序。父因故障降级过（限流、5xx、空响应），
 * 子代理不再先在坏掉的槽位上走完重试梯；父只是这一轮用不了而换走的（能力、固定开销、输出额度、上下文满，fallback 事件带 cause）
 * 不算故障——子代理的上下文小、不带父的图，照样先给那个槽位。
 * fallback：父循环每发一次 fallback 事件调一次；current：起一个子代理时取。父正在用的槽位没有失败，所以 current 至少剩一个。
 */
export function childSlots(parent: SlotOptions): { fallback(e: Extract<LoopEvent, { kind: 'fallback' }>): void; current(): SlotOptions } {
  const slots: ProviderSlot[] = [{ provider: parent.provider, runtime: parent.primaryRuntime, label: parent.primaryLabel ?? '' }, ...parent.fallbackChain];
  const failed = new Set<number>();
  let on = 0;
  return {
    fallback(e) {
      // 降级只往后走：从父正在用的槽位之后找
      const at = slots.findIndex((s, i) => i > on && s.label === e.to);
      if (at < 0) return;
      if (e.cause === undefined) failed.add(on);
      on = at;
    },
    current() {
      const [first, ...rest] = slots.filter((_, i) => !failed.has(i));
      return { provider: first.provider, primaryRuntime: first.runtime, primaryLabel: first === slots[0] ? parent.primaryLabel : first.label, fallbackChain: rest };
    },
  };
}

/**
 * 跑一个子代理，交回给模型的结果（整条不超过 SUBAGENT_RESULT_MAX）：
 *  - 做完：「子代理「标题」做完了。它交回的要点：」加它最后一条回复的正文；
 *  - 没做完（回合用完、模型请求失败）：success: false，写原因，加它停下前的最后一段输出（没有就写「没有」）；
 *  - 被取消：「[已取消]」（与调度器的取消文案一致）。
 * 事件只转发两种（AgentFrame）：messagePersisted（任务说明落库时发第一条，之后子循环每落一条转发一条，都在落库之后）
 * 与 end（算出结果之后、返回之前；被取消时不发）。逐字增量、子循环的 toolStart / retry / turnEnd / error 不转发：裸的 turnEnd / error 会被当成父运行的终态。
 */
export async function runSubagent(deps: SubagentDeps, call: SubagentCall): Promise<ToolOutcome> {
  const agent: AgentRef = { key: agentKey(call.messageId, call.index), title: call.title };
  const emit = (event: AgentEvent): void => deps.emit({ kind: 'agent', agent: agent.key, event });
  const { store, signal } = deps;
  // 真正起跑时才开记录：任务为空被退回的、还没轮到就被取消的委派走不到这里，读接口对它们答「没有记录」，而不是一份空记录
  const history = store.createSubagent(deps.sessionId, call.messageId, call.index);
  const task = store.appendMessage({
    id: store.newId(), sessionId: history, role: 'user', parts: [{ type: 'text', value: call.task }], createdAt: store.nowEpoch(), streamInterruptCount: 0,
  });
  emit({ kind: 'messagePersisted', messageId: task.id });
  let failure: string | undefined;
  for await (const e of runAgentLoop(store, {
    ...deps.loop, sessionId: history, signal, systemPrompt: deps.systemPrompt, maxTurns: SUBAGENT_MAX_TURNS,
    // 新建，不展开委派工具收到的 ctx：那里带着这次委派调用的 call 与已绑定到它的 permissions
    toolContext: { sessionId: deps.sessionId, paths: deps.paths, signal, permissions: tagPermissions(deps.permissions, agent), sandboxNoRead: deps.sandboxNoRead },
    // 每轮现判的白名单：列表侧与执行侧都拦，运行中才注册的 MCP 工具也进不来；白名单里没有 subagent_run，不嵌套是结构上的
    excludedToolNames: { has: name => !SUBAGENT_TOOLS.has(name) },
  })) {
    if (e.kind === 'messagePersisted') emit(e);
    else if (e.kind === 'error') failure = e.message;
  }
  // 被取消时不发 end：end 只说做没做完，说不出「停下」；整批随即以 toolEnd（status: cancelled）收尾，界面按它写「已停止」
  if (signal.aborted) return { output: '[已取消]', success: false };
  const outcome = resultOf(call.title, lastText(store.listMessages(history)), failure);
  emit({ kind: 'end', success: outcome.success });
  return outcome;
}

/** 子代理的权限网关：原始网关外面套一层，只给每个请求盖上 agent 标识，其余原样转交。档位、沙箱外必问、危险命令拒绝、计划档、
 *  连续无人答复后不再弹卡都在同一个网关里，子代理一条不少；标识不进授权键（tools/permissions.ts 只取会话、类别、细节）。
 *  返回类型取 Required：PermissionGateway 以后加了方法而这里没转，类型检查就不过。 */
function tagPermissions(inner: Required<PermissionGateway>, agent: AgentRef): Required<PermissionGateway> {
  const tag = (req: PermissionRequest): PermissionRequest => ({ ...req, agent });
  return {
    // 照网关自己的做法由 decide 得出：引擎里调 .check( 的只许询问入口的旧网关兼容分支一处（tests/permission-callers.test.ts C7）
    check: async req => (await inner.decide(tag(req))).decision,
    decide: (req, opts) => inner.decide(tag(req), opts),
    noteDenied: (req, denied, opts) => inner.noteDenied(tag(req), denied, opts),
    revokeGrant: (req, allowed) => inner.revokeGrant(tag(req), allowed),
    hasBridgeGrant: sessionId => inner.hasBridgeGrant(sessionId),
    isPlanMode: () => inner.isPlanMode(),
  };
}

/** 子代理最后一段输出：最后一条带正文的 assistant 消息的正文。做完时就是它最后那条回复（循环只在有正文时以 turnEnd 收尾）。
 *  回复被输出上限截断、循环续写时，一段回复落成紧挨着的几条 assistant 消息（续写提示只进请求、不落库），按原样接起来，
 *  不然交回的只剩后半截、开头的结论丢了。 */
function lastText(messages: RawMessage[]): string {
  const textOf = (m: RawMessage): string => m.parts.filter(p => p.type === 'text').map(p => String(p.value)).join('\n');
  let end = messages.length - 1;
  while (end >= 0 && !(messages[end].role === 'assistant' && textOf(messages[end]).trim())) end--;
  let start = end;
  while (start > 0 && messages[start - 1].role === 'assistant') start--;
  return messages.slice(start, end + 1).map(textOf).join('').trim();
}

function resultOf(title: string, last: string, failure: string | undefined): ToolOutcome {
  if (failure === undefined) return { output: capped(`子代理「${title}」做完了。它交回的要点：\n${last}`), success: true };
  return { output: capped(`子代理「${title}」没有做完，原因：${failure}\n它停下前的最后一段输出：\n${last || '没有'}`), success: false };
}

/** 整条封顶到 SUBAGENT_RESULT_MAX（按 UTF-16 码元，与修剪的门槛同一个量法）。不超过它，主代理上下文的三级修剪都碰不到（agent/prune.ts），
 *  要点一直原样留在主上下文里。截断时写明截掉了多少、怎么办。 */
function capped(full: string): string {
  if (full.length <= SUBAGENT_RESULT_MAX) return full;
  const note = (n: number): string => `\n……后面还有 ${n} 字没有交回；需要就把问题收窄后再委派，或按上面的出处自己读。`;
  // 说明的长度随字数的位数变：按全文长度的位数留位置，实际截掉的只会更少、说明只会更短，整条一定不超过上限
  let keep = SUBAGENT_RESULT_MAX - note(full.length).length;
  // 不把代理对切成半个
  const c = full.charCodeAt(keep - 1);
  if (c >= 0xd800 && c <= 0xdbff) keep -= 1;
  return full.slice(0, keep) + note(full.length - keep);
}
