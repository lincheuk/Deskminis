import type { ToolExecutor } from './types';
import { SUBAGENT_TOOL_NAME, readSubagentTask } from '../../shared/subagent';

/** 委派工具：把一件界定清楚的调查交给子代理（agent/subagent.ts）。这里只把关入参，过程、结果文案、截断都在 runSubagent。
 *  入参是两个平铺字符串，三类供应商都走和 file_read 相同的路，没有按供应商的分支。 */
export const subagentRunTool: ToolExecutor = {
  definition: {
    name: SUBAGENT_TOOL_NAME,
    description: '把一件界定清楚的调查交给子代理。子代理从全新的上下文开始，看不到这段对话；它只能读文件、列目录、按名字与内容搜索、读 Office 文档、抓网页和联网搜索，不能改动任何东西。'
      + '做完它只交回不超过 2000 字的要点（结论、依据所在的文件与行或网址、没做完的）。适合要大量阅读和检索、而你只需要结论的事。同一次回复里的几个委派按顺序逐个执行。',
    parameters: {
      tool_title: { type: 'string', description: '这次委派的 5-15 字中文名称，界面用它称呼这个子代理' },
      task: { type: 'string', description: '完整的任务说明：目标、已知前提、范围、要它回答什么。写要点和文件位置，不贴大段原文' },
    },
    required: ['tool_title', 'task'],
  },
  // 非并发安全 = barrier：同批的几次委派一个一个做，不用拒掉任何调用。'network' 是七个子工具声明的并集——
  // 崩溃后按「结果未知」交代，而不是「可以重查」（agent/run-recovery.ts）。它自己不问权限，「只读 / 计划」档里照样能用；
  // 子代理里每一步的询问由各自的工具负责
  scheduling: { readOnly: true, concurrencySafe: false, sideEffects: 'network' },
  async execute(input, ctx) {
    const t = readSubagentTask(input);
    // 空文本消息 Anthropic 直接 400：task 为空就不起子代理，退回一句怎么改
    if (!t) return { output: '没有委派：task 为空。请写出完整的任务说明（目标、已知前提、范围、要它回答什么）再调用。', success: false };
    // 经调度器执行时恒有 ctx.call.messageId（循环把刚落库的 assistant 消息 id 传给调度器）
    return ctx.runSubagent!({ messageId: ctx.call!.messageId!, index: ctx.call!.index, title: t.title, task: t.task });
  },
};
