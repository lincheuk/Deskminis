/** 过程怎么收成一行（纯函数）：步骤组收起时的一句话、回合做完后「已完成 · 用时 X」那一行的措辞，
 *  以及一个回合里哪些块是过程、哪一块是结论。对话流（StageChat、LiveTurn）与子代理面板共用。
 *
 *  措辞不说假话：动词带「了」的只数成功的步骤；一种工具一步都没成功（失败、中断、还在做）时只写它要做的事（「改文件」），
 *  失败与中断另外数出来，写在同一行里，收起时也看得见。 */
import { PLAN_TOOL_NAME } from '@shared/plan';
import type { StepStatus } from './status';

type Kind = 'read' | 'search' | 'shell' | 'write' | 'web' | 'memoryRead' | 'memoryWrite' | 'plan' | 'mcp' | 'other';

/** 引擎内置工具的种类。不在表里的有两种：MCP 工具（mcp__<服务器>__<工具>，做什么由服务器决定，界面不知道是读是写）
 *  和这一版界面还不认识的工具，都只说「调用了几次」，不替它们编一个动作。 */
const KIND_OF: Record<string, Kind> = {
  file_read: 'read', office_read: 'read',
  file_list: 'search', file_glob: 'search', file_grep: 'search',
  shell_execute: 'shell',
  file_write: 'write', file_edit: 'write', office_write: 'write',
  web_fetch: 'web', web_search: 'web',
  memory_get: 'memoryRead', memory_write: 'memoryWrite',
  [PLAN_TOOL_NAME]: 'plan',
};
const kindOf = (name: string): Kind => KIND_OF[name] ?? (name.startsWith('mcp__') ? 'mcp' : 'other');

/** done：有成功的步骤时的说法，n 是成功的个数（改文件按路径去重）；attempt：一步都没成功时只说要做的事。
 *  读、搜、查网页不带数：分段读同一个文件、换着关键词搜是常态，步数说明不了读了几个文件。 */
const PHRASE: Record<Kind, { done?: (n: number) => string; attempt: string }> = {
  read: { done: () => '读了文件', attempt: '读文件' },
  search: { done: () => '搜了文件', attempt: '搜文件' },
  shell: { done: n => `运行了 ${n} 条命令`, attempt: '运行命令' },
  write: { done: n => `改了 ${n} 个文件`, attempt: '改文件' },
  web: { done: () => '查了网页', attempt: '查网页' },
  memoryRead: { done: () => '查了记忆', attempt: '查记忆' },
  memoryWrite: { done: () => '写了记忆', attempt: '写记忆' },
  // 计划只有失败的那步进对话流（listedInFlow），所以只有「要做的事」一种说法
  plan: { attempt: '更新计划' },
  mcp: { done: n => `调用了 ${n} 次 MCP 工具`, attempt: '调用 MCP 工具' },
  other: { done: n => `调用了 ${n} 次其他工具`, attempt: '调用其他工具' },
};

/** 写文件的步骤落到哪个文件：同一个文件连着改几次是常态，按路径数才是「改了几个文件」。
 *  载荷是模型给的 JSON 字符串，读不出路径的那一步自成一份。 */
function pathOf(input: string | undefined, i: number): string {
  try {
    const v: unknown = JSON.parse(input ?? '');
    if (v && typeof v === 'object' && typeof (v as { path?: unknown }).path === 'string') return (v as { path: string }).path;
  } catch { /* 坏载荷照样算一步 */ }
  return `#${i}`;
}

/** 一个步骤组的一句话：各种工具按第一次出现的顺序，用逗号连起来，如「读了文件，运行了 2 条命令」。 */
export function stepsSummary(steps: readonly { name: string; status: StepStatus; input?: string }[]): string {
  const groups = new Map<Kind, { ok: Set<string> }>();
  steps.forEach((s, i) => {
    const kind = kindOf(s.name);
    const g = groups.get(kind) ?? { ok: new Set<string>() };
    groups.set(kind, g);
    if (s.status === 'ok') g.ok.add(kind === 'write' ? pathOf(s.input, i) : `#${i}`);
  });
  return [...groups].map(([kind, g]) => {
    const p = PHRASE[kind];
    return g.ok.size && p.done ? p.done(g.ok.size) : p.attempt;
  }).join('，');
}

/** 失败、停下、中断各几步，各成一段（没有的不写）：「1 步失败」「1 步已停止」「2 步已中断」。
 *  kind 给步骤组区分：只有失败是出了错，停下是用户按的、中断是结果不知道，三者不是一回事。 */
export function countsText(statuses: readonly StepStatus[]): { kind: 'failed' | 'stopped' | 'interrupted'; text: string }[] {
  const out: { kind: 'failed' | 'stopped' | 'interrupted'; text: string }[] = [];
  const failed = statuses.filter(s => s === 'failed').length;
  const stopped = statuses.filter(s => s === 'stopped').length;
  const interrupted = statuses.filter(s => s === 'interrupted').length;
  if (failed) out.push({ kind: 'failed', text: `${failed} 步失败` });
  if (stopped) out.push({ kind: 'stopped', text: `${stopped} 步已停止` });
  if (interrupted) out.push({ kind: 'interrupted', text: `${interrupted} 步已中断` });
  return out;
}

interface Block { kind: 'text' | 'steps' | 'think' | 'agent'; steps?: { status: StepStatus }[]; agent?: { status: StepStatus } }

/** 回合里的过程与结论。结论是最后一次工具调用（步骤组、委派）之后从第一段正文起的全部块：回复被输出上限截断、续写时，
 *  一段结论落成紧挨着的几条消息、几段正文，只取最后一段会把前半截收进过程里藏起来。
 *  最后一次工具调用之后没有正文（停在工具上：停止、出错、中断）就没有结论，整段都是过程。 */
export function splitTurn<B extends Block>(blocks: readonly B[]): { process: B[]; conclusion: B[] } {
  let start = blocks.length;
  for (let i = blocks.length - 1; i >= 0 && blocks[i].kind !== 'steps' && blocks[i].kind !== 'agent'; i--) if (blocks[i].kind === 'text') start = i;
  return { process: blocks.slice(0, start), conclusion: blocks.slice(start) };
}

/** 过程里每一步的状态：步骤组的每一步、每次委派各算一步。 */
export function processStatuses(process: readonly Block[]): StepStatus[] {
  return process.flatMap(b => (b.kind === 'steps' ? b.steps!.map(s => s.status) : b.kind === 'agent' ? [b.agent!.status] : []));
}

/** 做完的回合怎么收的尾，照实写：
 *  有步骤没等到结果引擎就停了 → 已中断；回复流到一半被中止（stopped，见 lib/steps/turns），或有步骤被停下 → 已停止；
 *  没有结论（最后停在工具上：出了错，或在工具上停了；错误本身不落库，说明在对话底部的错误条里）→ 未完成；其余 → 已完成。
 *  中断排在停止前面：中断说的是「结果不知道」，比「停了」更要紧，两样都有时不能让「已停止」把它盖掉。 */
export function turnEndText(process: readonly Block[], conclusion: readonly Block[], stopped: boolean): string {
  const statuses = processStatuses(process);
  if (statuses.includes('interrupted')) return '已中断';
  if (stopped || statuses.includes('stopped')) return '已停止';
  return conclusion.length ? '已完成' : '未完成';
}
