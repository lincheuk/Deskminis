/** 子代理（委派）的数据契约，引擎与界面共用。
 *  主代理用 subagent_run 把一件界定清楚的调查交给子代理：子代理是全新上下文，只有只读工具，做完只交回限长的要点。
 *  引擎上它不是一次「运行」，而是父运行里一次拉长了的工具调用——停止、崩溃恢复、删除都跟着父的这次调用走。
 *  界面上的一行（标题、任务、状态、要点）全部从父会话记录里那次调用的入参与结果还原，不另存；
 *  另存的只有子代理自己的过程（它的思考、每一步工具调用与结果），落在引擎内部的一个历史 id 名下，这个 id 不出引擎。 */
export const SUBAGENT_TOOL_NAME = 'subagent_run';

/** 交回给主代理的结果整条（含首行与截断说明）的字符上限。
 *  取 2000：主代理上下文的修剪只动超过 2000 字符的工具结果（agent/prune.ts），不超过它，要点就一直原样留在主上下文里。 */
export const SUBAGENT_RESULT_MAX = 2000;

/** 子代理能用的工具：读文件、列目录、按名字与内容搜索、读 Office、抓网页、联网搜索。全部是只读声明。
 *  没有写文件、跑命令、MCP、记忆、计划，也没有 subagent_run 自己（不嵌套是结构上的）。 */
export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'file_read', 'file_list', 'file_glob', 'file_grep', 'office_read', 'web_fetch', 'web_search',
]);

/** 子代理的身份：父会话里「哪条 assistant 消息的第几个工具调用」。
 *  不用 toolUseId：OpenAI 兼容端点的 id 逐轮重复（每轮都是 call_0）或为空串是常态。
 *  消息 id 是引擎自己生成的；index 是那条消息里 toolUse 的次序（从 0 起），也就是调度批内的下标。 */
export function agentKey(messageId: string, index: number): string { return `${messageId}:${index}`; }

/** 批准请求上的子代理标识：这张卡是哪个子代理要的。只用于显示与审计，不参与授权键。 */
export interface AgentRef { key: string; title: string }

export interface SubagentTask { title: string; task: string }
/** subagent_run 的入参 → 标题与任务说明；task 为空（或不是字符串）返回 null。 */
export function readSubagentTask(input: unknown): SubagentTask | null {
  const o = (input ?? {}) as { tool_title?: unknown; task?: unknown };
  const task = typeof o.task === 'string' ? o.task.trim() : '';
  if (!task) return null;
  const title = typeof o.tool_title === 'string' ? o.tool_title.trim() : '';
  return { title: title || '子代理', task };
}

/** 子代理发给界面的事件，包在父运行的 chat.event 里：{ kind: 'agent', agent: <agentKey>, event }。
 *  包一层是因为现有消费方只看最外层的 kind：子代理的结束不会被当成父运行的结束，也不会清父的流式尾巴。
 *  messagePersisted：子代理的记录里落了一条消息（任务说明落库时发第一条，等于「开始了」），界面据此重取；
 *  end：这个子代理做完了或没做完（同一批里先做完的不用等整批的 toolEnd）；被用户停下的不发，由 toolEnd 的 status 说。 */
export type AgentEvent =
  | { kind: 'messagePersisted'; messageId: string }
  | { kind: 'end'; success: boolean };
export interface AgentFrame { kind: 'agent'; agent: string; event: AgentEvent }

/** 读子代理过程的接口。返回的每条消息的 sessionId 是父会话 id（子历史 id 不出引擎）。
 *  messages 为 null = 这台设备上没有这条记录（过程只保存在发起它的设备上；没起跑的委派也没有）。 */
export const SUBAGENT_MESSAGES_METHOD = 'chat.subagent.messages';
export interface SubagentMessagesParams { sessionId: string; messageId: string; index: number }
