/** 消息数组 → 回合 → 块（纯函数）。对话流（StageChat）切主会话的记录，子代理面板切子代理自己的记录，是同一个函数：
 *  两处各写一份的话，哪天一处认了新形态的块、另一处没认，同一段过程在对话里和面板里就长得不一样。
 *
 *  回合按真用户消息切（只装工具结果的那种 user 消息不开新回合）；助手块内把连续的工具调用聚成一个步骤组，
 *  相邻文本不合并，保留段落节奏。委派（subagent_run）不进步骤组，单独成块：它在对话流里是一行可点的入口，
 *  而步骤组整组是一个按钮，里面的行没法再做成入口。 */
import { SUBAGENT_TOOL_NAME } from '@shared/subagent';
import type { MdNode } from '../markdown/parse';
import type { createHistoryMarkdownCache } from '../markdown/history-cache';
import { isReasoningPlaceholder } from '../reasoning';
import { agentCall, type AgentCall } from '../agents/collect';
import { isResultCarrier, lastTurnStart, listedInFlow, stepStatus, toolResultsById, type StepStatus } from './status';

/** 与 chat store 的 UiMessage、引擎的 RawMessage 都对得上的最小契约。 */
interface TurnMessage { id: string; role: string; parts?: unknown; createdAt?: number; reasoningContent?: string }

interface Step { name: string; title: string; status: StepStatus; output?: string | null; input?: string }
/** 块上带 mid（这条块来自哪条消息）：注释锚点按消息 id 定位，没有它锚不住。
 *  四种块各用各的字段：text 用 text 与 nodes，think 用 text，steps 用 steps，agent 用 agent。 */
interface TurnBlock { kind: 'text' | 'steps' | 'think' | 'agent'; mid?: string; text?: string; nodes?: MdNode[]; steps?: Step[]; agent?: AgentCall }
export interface Turn<M> { id: string; user: M | null; endedAt?: number; blocks: TurnBlock[] }

const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object';

/** 工具载荷在库里是 JSON 字符串（`minisd/agent/loop.ts` 落 `input: c.input`，provider 侧也是 `JSON.parse(v.input)`），不是对象。
 *  标题要解析出来取：直接在字符串上读 `.tool_title` 恒为空，历史回放的标题会回落成裸工具名（`file_edit`），
 *  而实时回合走 store 的 `c.title`（后端 extractTitle 出来的）是对的——同一个回合，跑完前后标题不一样。
 *  parsed 是解析出的值（读不出来是 null）：委派的标题与任务从它读，载荷在这里只解析这一次，容错也只有这一处。 */
function toolInput(v: unknown): { raw: string; title: string; parsed: unknown } {
  const raw = typeof v === 'string' ? v : isRec(v) ? JSON.stringify(v) : '';
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return { raw, title: isRec(parsed) && typeof parsed.tool_title === 'string' ? parsed.tool_title : '', parsed };
  } catch { /* 坏载荷不该让整条消息渲染不出来——标题回落，正文照常 */ }
  return { raw, title: '', parsed: null };
}

/** lastTurnLive：messages 里最后一个回合是不是还可能在跑（lib/steps/live 的 useLastTurnLive；面板传这个子代理还在不在做）。
 *  是的话，它里面没有结果的工具只是「结果还没到」（pending），不是中断。
 *  markdown：调用方持有的解析缓存，一份消息数组配一个；每次切分是它的一轮（这一轮没再用到的条目随即丢掉）。 */
export function buildTurns<M extends TurnMessage>(
  messages: readonly M[], lastTurnLive: boolean, markdown: ReturnType<typeof createHistoryMarkdownCache>,
): Turn<M>[] {
  markdown.begin();
  const out: Turn<M>[] = [];
  // 从这一条起是最后一个回合；它不在跑时取 Infinity，所有回合里没结果的步骤都判中断
  const liveFrom = lastTurnLive ? lastTurnStart(messages) : Infinity;
  // 给 toolUse 配库里的 toolResult：与计划、改动清单、子代理收集共用 lib/steps/status 的 toolResultsById
  const results = toolResultsById(messages);
  for (const [i, m] of messages.entries()) {
    if (m.role === 'user' && !isResultCarrier(m)) {
      // 仅承载工具结果的合成 user 消息不产生新回合（后端用它回传 toolResult）。判据在 lib/steps/status，
      // 与上面 lastTurnStart 找「最后一个回合从哪条开始」共用一份，两处切回合的口径不会分叉
      out.push({ id: m.id, user: m, blocks: [] });
      continue;
    }
    if (out.length) out[out.length - 1].endedAt = m.createdAt;
    if (m.role !== 'assistant') continue;
    if (!out.length) out.push({ id: m.id, user: null, blocks: [] });
    const t = out[out.length - 1];
    // 落库的推理内容置于本条正文之前——它是「怎么想的」，读在结论前面才有用
    if (typeof m.reasoningContent === 'string' && m.reasoningContent && !isReasoningPlaceholder(m.reasoningContent)) {
      t.blocks.push({ kind: 'think', mid: m.id, text: m.reasoningContent });
    }
    // 这条消息里已经数过几个 toolUse：委派的身份是「这条消息的第几个工具调用」，不列的步骤也占一个位置
    let uses = 0;
    for (const p of (Array.isArray(m.parts) ? m.parts : []) as ({ type?: unknown; value?: unknown } | null)[]) {
      if (p?.type === 'text' && typeof p.value === 'string' && p.value) {
        t.blocks.push({ kind: 'text', mid: m.id, text: p.value, nodes: markdown.nodes(m.id, p.value) });
      } else if (p?.type === 'toolUse' && isRec(p.value)) {
        const index = uses++;
        const r = typeof p.value.toolUseId === 'string' ? results.get(p.value.toolUseId) : undefined;
        const ti = toolInput(p.value.input);
        if (p.value.name === SUBAGENT_TOOL_NAME) {
          t.blocks.push({ kind: 'agent', agent: agentCall(m.id, index, ti.parsed, r, i >= liveFrom, false) });
          continue;
        }
        // 配不到结果不等于成功：回合不在跑还没有结果，就是被打断了
        const status = stepStatus(r, i >= liveFrom);
        // 不列的一步在建块之前就跳过：只有它的回合不会留下空的步骤组，它前后的步骤照旧并进同一组
        if (!listedInFlow(p.value.name, status)) continue;
        const step: Step = {
          name: String(p.value.name ?? ''),
          title: ti.title || String(p.value.name ?? ''),
          status,
          output: r?.output ?? null,
          // 载荷一并带下去：展开区靠它渲 file_edit 差分与参数区
          input: ti.raw || undefined,
        };
        const last = t.blocks[t.blocks.length - 1];
        if (last && last.kind === 'steps') last.steps!.push(step);
        else t.blocks.push({ kind: 'steps', steps: [step] });
      }
    }
  }
  markdown.end();
  return out;
}
