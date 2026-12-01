import type { ToolExecutor } from './types';
import { PLAN_STEP_STATUSES, PLAN_TOOL_NAME, readPlanSteps } from '../../shared/plan';

const TOOL_TITLE = { type: 'string' as const, description: '这次调用的 5-10 字中文摘要，用于 UI 卡片' };

/** 右栏「计划」的写入口。计划不单独存（shared/plan.ts）：这次调用留在对话记录里就是全部，
 *  所以这里只把关形状、回一句确认——不读写任何东西、不问权限，「只读 / 计划」档里照样能用。 */
export const planUpdateTool: ToolExecutor = {
  definition: {
    name: PLAN_TOOL_NAME,
    description: '写下或更新当前任务的计划清单，用户在界面右栏看到的就是它。每次调用都写出完整清单（整份替换上一次的），至多一步是 in_progress。',
    // 平铺的 parameters 只表达得了 string / integer / boolean，steps 是数组：入参的形状走 rawInputSchema（与 MCP 工具同一条路，
    // 三个 provider 都直接用它）。平铺层按那条路的约定只留 tool_title；steps 的把关全在 readPlanSteps 一处
    parameters: { tool_title: TOOL_TITLE },
    required: ['tool_title'],
    rawInputSchema: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: '完整的步骤清单，按执行顺序排列',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: '这一步做什么，一句话' },
              status: { type: 'string', enum: PLAN_STEP_STATUSES, description: 'pending 待做、in_progress 进行中、completed 已完成' },
            },
            required: ['title', 'status'],
          },
        },
        tool_title: TOOL_TITLE,
      },
      required: ['steps', 'tool_title'],
    },
  },
  scheduling: { readOnly: true, concurrencySafe: true, sideEffects: 'none' },
  async execute(input) {
    const steps = readPlanSteps(input.steps);
    if (!steps) {
      return {
        output: '计划没有更新：steps 要是非空数组，每项形如 {"title": "这一步做什么", "status": "pending" | "in_progress" | "completed"}，title 不能为空，至多一步是 in_progress。请按这个形状写出完整清单再调用。',
        success: false,
      };
    }
    const done = steps.filter(s => s.status === 'completed').length;
    const current = steps.findIndex(s => s.status === 'in_progress');
    return {
      output: `计划已更新：共 ${steps.length} 步，已完成 ${done} 步，${current < 0 ? '没有进行中的步骤' : `进行中的是第 ${current + 1} 步「${steps[current].title}」`}。`,
      success: true,
    };
  },
};
