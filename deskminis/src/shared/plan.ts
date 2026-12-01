/** 计划（右栏「计划」）的数据契约。
 *  计划不单独存：模型每次用 plan_update 工具整份写出，调用本身就在对话记录里——落库、同步、重开会话都跟着消息走。
 *  界面从记录里最近一次算数的调用还原（哪些算数见 lib/plan/collect），引擎用同一个 readPlanSteps 把关，两边认的形状不会走样。 */
export const PLAN_TOOL_NAME = 'plan_update';

export const PLAN_STEP_STATUSES = ['pending', 'in_progress', 'completed'] as const;
export type PlanStepStatus = typeof PLAN_STEP_STATUSES[number];
export interface PlanStep { title: string; status: PlanStepStatus }

/** plan_update 入参里的 steps → 计划；形状不对返回 null。
 *  至多一步 in_progress：右栏只把一步标成「正在做」，多于一步时标哪步都是假话。 */
export function readPlanSteps(raw: unknown): PlanStep[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const steps: PlanStep[] = [];
  for (const s of raw as { title?: unknown; status?: unknown }[]) {
    const title = typeof s?.title === 'string' ? s.title.trim() : '';
    const status = PLAN_STEP_STATUSES.find(v => v === s?.status);
    if (!title || !status) return null;
    steps.push({ title, status });
  }
  return steps.filter(s => s.status === 'in_progress').length > 1 ? null : steps;
}
