/**
 * Antigravity（`agy acp`）绑定与 ACP 协议共享契约。
 * 同时供 minisd、渲染层与测试使用，避免两侧字符串和版本号口径漂移。
 */

export const ANTIGRAVITY_BINDING = 'agent:antigravity' as const;
export const AGENT_BINDING_PREFIX = 'agent:' as const;

/** Antigravity CLI 最低要求版本（支持完整 ACP mode/model/thought_level 配置与 session/close）。 */
export const MIN_AGY_VERSION = '1.5.31' as const;

/** 设置表中保存手动指定 agy 可执行文件路径的键名。 */
export const ANTIGRAVITY_PATH_SETTING_KEY = 'antigravity.cliPath' as const;

/** ACP 握手协议版本。 */
export const ACP_PROTOCOL_VERSION = 1 as const;

/** 文件类附件走内嵌 text resource 的大小上限（1 MiB），超出改附路径提示由 agy 自行读取。 */
export const ACP_TEXT_RESOURCE_MAX_BYTES = 1024 * 1024;
/** 本地历史回灌给新 Antigravity 会话时的近似 token 预算。 */
export const ACP_HISTORY_MAX_TOKENS = 16_000;
/** 取消运行后等待 session/prompt 返回 cancelled 的宽限时间（超时强杀当前 agy 进程）。 */
export const ACP_CANCEL_TIMEOUT_MS = 15_000;
/** 优雅退出时发送 session/close 并关 stdin 后等待进程退出的上限。 */
export const ACP_CLOSE_TIMEOUT_MS = 4_000;
/** antigravity.status 按需探测结果的内存缓存有效期。 */
export const ACP_STATUS_CACHE_TTL_MS = 30_000;

/** 面向用户的统一中文错误与提示文案（同时作为测试和 UI 稳定断言口径）。 */
export const ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE = '没有登录 Antigravity' as const;
export const ANTIGRAVITY_NOT_FOUND_MESSAGE = '找不到 Antigravity CLI（agy）' as const;
export const ANTIGRAVITY_RESUMED_WITH_HISTORY_NOTICE =
  '原来的 Antigravity 会话已经不在，已用 Deskminis 的记录接上' as const;

export const ANTIGRAVITY_ERROR_CODES = {
  authRequired: 'ANTIGRAVITY_AUTH_REQUIRED',
  versionTooLow: 'ANTIGRAVITY_VERSION_TOO_LOW',
  notFound: 'ANTIGRAVITY_NOT_FOUND',
  protocolError: 'ANTIGRAVITY_PROTOCOL_ERROR',
} as const;

export type AntigravityErrorCode =
  (typeof ANTIGRAVITY_ERROR_CODES)[keyof typeof ANTIGRAVITY_ERROR_CODES];

export function isAgentBinding(binding: string | null | undefined): boolean {
  return typeof binding === 'string' && binding.startsWith(AGENT_BINDING_PREFIX);
}

export function isAntigravityBinding(binding: string | null | undefined): boolean {
  return binding === ANTIGRAVITY_BINDING;
}

export function formatAgyVersionTooLowMessage(found: string | undefined): string {
  const current = found?.trim() || '未知版本';
  return `Antigravity CLI 版本过低（当前 ${current}，要求 ${MIN_AGY_VERSION} 及以上）`;
}

export type SemverTuple = readonly [number, number, number];

/** 从 `1.5.31`、`v1.5.31`、`agy 1.5.31`、`agy_acp_server_1.5.31` 等文本提取三段版本号。 */
export function parseAgyVersion(raw: string | null | undefined): SemverTuple | null {
  if (!raw) return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function isAgyVersionSupported(raw: string | null | undefined): boolean {
  const parsed = parseAgyVersion(raw);
  const min = parseAgyVersion(MIN_AGY_VERSION);
  if (!parsed || !min) return false;
  return compareSemver(parsed, min) >= 0;
}

export interface AcpConfigSelectOption {
  value: string;
  name: string;
  description?: string;
  group?: string;
  groupName?: string;
}

export interface AcpConfigOptionView {
  id: string;
  name: string;
  category?: string;
  description?: string;
  currentValue: string;
  options: AcpConfigSelectOption[];
}

export interface AcpCommandView {
  name: string;
  description?: string;
}

export interface AntigravitySessionRecord {
  sessionId: string;
  agySessionId: string | null;
  selectedModel: string | null;
  thoughtLevel: string | null;
  lastMode: string | null;
  updatedAt: number;
}

export interface AntigravityStatusResult {
  installed: boolean;
  path?: string;
  version?: string;
  supported: boolean;
  loggedIn: boolean;
  reason?: string;
  checkedAt: number;
  /** 最近一次会话给出的配置项（模型、思考档、模式）；还没开过会话时为空 */
  configOptions?: AcpConfigOptionView[];
  /** 最近一次会话给出的斜杠命令（available_commands_update）；还没开过会话时为空 */
  commands?: AcpCommandView[];
}

export interface AntigravitySetPathResult {
  ok: boolean;
  status: AntigravityStatusResult;
}

export interface AntigravityLoginResult {
  ok: boolean;
  loggedIn: boolean;
  status: AntigravityStatusResult;
}

export interface AntigravitySetConfigParams {
  sessionId: string;
  configId: string;
  value: string;
}

export interface AntigravitySetConfigResult {
  ok: boolean;
  configOptions: AcpConfigOptionView[];
}
