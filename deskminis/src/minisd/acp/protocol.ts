/**
 * ACP 协议解析、错误翻译、配置项兼容与权限请求映射。
 */
import {
  ANTIGRAVITY_ERROR_CODES,
  ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE,
  type AcpCommandView,
  type AcpConfigOptionView,
  type AcpConfigSelectOption,
  type AntigravityErrorCode,
} from '../../shared/antigravity';
import type { PermissionRequest } from '../tools/types';
import type {
  AcpPermissionOption,
  AcpRequestPermissionOutcome,
  AcpRequestPermissionParams,
  AcpToolCallContent,
} from './protocol-types';

export class AcpRpcError extends Error {
  constructor(
    readonly rpcCode: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

export class AcpError extends Error {
  constructor(
    readonly code: AntigravityErrorCode,
    message: string,
    readonly rpcCode?: number,
  ) {
    super(message);
    this.name = 'AcpError';
  }
}

/** 把原始 ACP RPC/传输错误翻译为面向 Deskminis 的稳定中文错误与错误码。 */
export function translateAcpError(err: unknown): AcpError {
  if (err instanceof AcpError) return err;
  if (err instanceof AcpRpcError) {
    if (err.rpcCode === -32000) {
      return new AcpError(
        ANTIGRAVITY_ERROR_CODES.authRequired,
        ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE,
        -32000,
      );
    }
    return new AcpError(
      ANTIGRAVITY_ERROR_CODES.protocolError,
      err.message,
      err.rpcCode,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new AcpError(ANTIGRAVITY_ERROR_CODES.protocolError, msg);
}

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/**
 * 解析 ACP configOptions。ACP v1 的字段名是 `id` / `group`，v2 草案是 `configId` / `groupId`（agy 的回包两种都出现过），都认。
 * 候选项 `options` 可能是扁平的 `[{ value, name }]`，也可能分组 `[{ group, name, options: [...] }]`。
 */
export function parseConfigOptions(raw: unknown): AcpConfigOptionView[] {
  if (!Array.isArray(raw)) return [];
  const result: AcpConfigOptionView[] = [];
  for (const item of raw) {
    const o = asObj(item);
    if (!o) continue;
    const id = typeof o.id === 'string'
      ? o.id
      : typeof o.configId === 'string' ? o.configId : '';
    if (!id) continue;
    const name = typeof o.name === 'string' && o.name.trim() ? o.name : id;
    const currentValue = typeof o.currentValue === 'string' ? o.currentValue : '';
    const category = typeof o.category === 'string' ? o.category : undefined;
    const description = typeof o.description === 'string' ? o.description : undefined;

    const flatOptions: AcpConfigSelectOption[] = [];
    const rawOptions = Array.isArray(o.options) ? o.options : [];
    for (const entry of rawOptions) {
      const e = asObj(entry);
      if (!e) continue;
      if (Array.isArray(e.options)) {
        const groupId = typeof e.group === 'string'
          ? e.group
          : typeof e.groupId === 'string' ? e.groupId : undefined;
        const groupName = typeof e.name === 'string' ? e.name : groupId;
        for (const sub of e.options) {
          const s = asObj(sub);
          if (!s || typeof s.value !== 'string') continue;
          flatOptions.push({
            value: s.value,
            name: typeof s.name === 'string' && s.name ? s.name : s.value,
            ...(typeof s.description === 'string' ? { description: s.description } : {}),
            ...(groupId ? { group: groupId } : {}),
            ...(groupName ? { groupName } : {}),
          });
        }
      } else if (typeof e.value === 'string') {
        flatOptions.push({
          value: e.value,
          name: typeof e.name === 'string' && e.name ? e.name : e.value,
          ...(typeof e.description === 'string' ? { description: e.description } : {}),
        });
      }
    }

    result.push({
      id,
      name,
      ...(category ? { category } : {}),
      ...(description ? { description } : {}),
      currentValue,
      options: flatOptions,
    });
  }
  return result;
}

/** `available_commands_update` 的 availableCommands → 斜杠命令列表（只留名字和说明）。 */
export function parseAvailableCommands(raw: unknown): AcpCommandView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpCommandView[] = [];
  for (const item of raw) {
    const o = asObj(item);
    if (!o || typeof o.name !== 'string' || !o.name) continue;
    out.push({ name: o.name, ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}) });
  }
  return out;
}

/** Deskminis 权限档位 → Antigravity ACP `mode` 配置值。 */
export function presetToAgyMode(preset: string): 'plan' | 'default' {
  return preset === 'plan' ? 'plan' : 'default';
}

export interface ExtractedDiff {
  path: string;
  oldText: string | null | undefined;
  newText: string;
}

/** agy 1.5.31 在 Windows 上报的 diff 路径是 `/C:/Users/...`（真机实测），去掉开头的斜杠才是本机路径；locations 的路径同样过一遍。 */
export function agyPathToLocal(p: string, platform: string = process.platform): string {
  return platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(p) ? p.slice(1) : p;
}

export function extractToolDiffs(content: unknown): ExtractedDiff[] {
  if (!Array.isArray(content)) return [];
  const diffs: ExtractedDiff[] = [];
  for (const item of content) {
    const o = asObj(item);
    if (!o || o.type !== 'diff') continue;
    if (typeof o.path !== 'string' || !o.path) continue;
    if (typeof o.newText !== 'string') continue;
    const oldText = typeof o.oldText === 'string'
      ? o.oldText
      : o.oldText === null || o.oldText === undefined ? null : String(o.oldText);
    diffs.push({ path: agyPathToLocal(o.path), oldText, newText: o.newText });
  }
  return diffs;
}

export function extractToolOutputText(content: unknown, rawOutput?: unknown): string {
  const parts: string[] = [];
  if (Array.isArray(content)) {
    for (const item of content) {
      const o = asObj(item);
      if (!o) continue;
      if (o.type === 'diff' && typeof o.path === 'string') {
        parts.push(`[diff] ${o.path}`);
      } else if (o.type === 'terminal' && typeof o.output === 'string' && o.output.trim()) {
        parts.push(o.output.trim());
      } else if (o.type === 'content') {
        const inner = asObj(o.content);
        if (inner && typeof inner.text === 'string' && inner.text.trim()) {
          parts.push(inner.text.trim());
        } else if (inner) {
          parts.push(JSON.stringify(inner));
        }
      } else if (typeof o.text === 'string' && o.text.trim()) {
        parts.push(o.text.trim());
      }
    }
  }
  if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null) {
    if (typeof rawOutput === 'string') {
      if (rawOutput.trim()) parts.push(rawOutput.trim());
    } else {
      try { parts.push(JSON.stringify(rawOutput)); } catch { /* 忽略不可序列化字段 */ }
    }
  }
  return parts.join('\n');
}

function firstStringFromInput(rawInput: unknown, keys: readonly string[]): string | undefined {
  const o = asObj(rawInput);
  if (!o) return undefined;
  for (const k of keys) {
    if (typeof o[k] === 'string' && o[k].trim()) return o[k].trim();
  }
  return undefined;
}

/**
 * 把 ACP `session/request_permission` 载荷映射为 Deskminis 既有的 `PermissionRequest`。
 * 支持识别 `mcp_*` / `call_mcp_tool` / `_meta.is_mcp_tool_call` 为 `kind: 'mcp'`，
 * 并避免非 shell 工具落入 PowerShell 语法解析。
 */
export function mapAcpPermissionRequest(
  params: AcpRequestPermissionParams,
  sessionId: string,
): PermissionRequest {
  const tc = params.toolCall ?? {};
  const meta = asObj(tc._meta);
  const rawName = typeof tc.name === 'string' ? tc.name.trim() : '';
  const acpKind = typeof tc.kind === 'string' ? tc.kind.trim().toLowerCase() : 'other';
  const title = typeof tc.title === 'string' && tc.title.trim() ? tc.title.trim() : (rawName || acpKind);
  const firstLocation = Array.isArray(tc.locations) && typeof tc.locations[0]?.path === 'string'
    ? agyPathToLocal(tc.locations[0].path)
    : undefined;
  const diffs = extractToolDiffs(tc.content);
  const firstDiff = diffs[0];
  const preview = firstDiff && firstDiff.oldText !== null && firstDiff.oldText !== undefined
    ? { oldText: firstDiff.oldText, newText: firstDiff.newText }
    : undefined;

  const isMcp = rawName.startsWith('mcp_')
    || rawName === 'call_mcp_tool'
    || meta?.is_mcp_tool_call === true;

  if (isMcp) {
    const serverName = (typeof meta?.serverName === 'string' && meta.serverName.trim())
      || (typeof meta?.mcpServerName === 'string' && meta.mcpServerName.trim())
      || rawName
      || title;
    return {
      kind: 'mcp',
      sessionId,
      toolTitle: title || serverName,
      detail: serverName,
    };
  }

  if (acpKind === 'execute') {
    const cmd = firstStringFromInput(tc.rawInput, ['command', 'CommandLine', 'cmd', 'script'])
      || title
      || 'execute';
    return {
      kind: 'shell',
      sessionId,
      toolTitle: title || '执行命令',
      detail: cmd,
    };
  }

  if (acpKind === 'edit' || acpKind === 'write' || acpKind === 'delete' || acpKind === 'move') {
    const target = firstLocation
      || firstDiff?.path
      || firstStringFromInput(tc.rawInput, ['path', 'file_path', 'TargetFile', 'targetPath', 'file'])
      || title;
    return {
      kind: 'file-write',
      sessionId,
      toolTitle: title || '修改文件',
      detail: target,
      ...(preview ? { preview } : {}),
    };
  }

  if (acpKind === 'read' || acpKind === 'search') {
    const target = firstLocation
      || firstStringFromInput(tc.rawInput, ['path', 'file_path', 'AbsolutePath', 'query', 'pattern'])
      || title;
    return {
      kind: 'file-read',
      sessionId,
      toolTitle: title || '读取内容',
      detail: target,
    };
  }

  if (acpKind === 'fetch') {
    const url = firstStringFromInput(tc.rawInput, ['url', 'uri', 'href']) || title;
    return {
      kind: 'web-fetch',
      sessionId,
      toolTitle: title || '访问网页',
      detail: url,
    };
  }

  // 其它带路径 diff 的归入 file-write，否则归入通用 mcp 审批槽（避免喂进 PowerShell 分类器）
  if (firstLocation || firstDiff) {
    return {
      kind: 'file-write',
      sessionId,
      toolTitle: title || '文件操作',
      detail: firstLocation || firstDiff!.path,
      ...(preview ? { preview } : {}),
    };
  }

  return {
    kind: 'mcp',
    sessionId,
    toolTitle: title || 'Antigravity 工具调用',
    detail: rawName || title || acpKind,
  };
}

/**
 * 无论用户在 Deskminis 点「允许一次」还是「本会话允许」，回传给 AGY 的一律只用 `allow_once`
 * （「本会话允许」由 Deskminis 自己的会话授权记住；不选 `allow_always`，免得写进用户的 agy 配置）。拒绝、超时回 `reject_once`。
 * 卡上没有对应的选项（agy 1.5.31 实测总是给 allow_once 与 reject_once 两项）就回 cancelled：工具不执行。
 */
export function pickAcpPermissionOutcome(
  options: readonly AcpPermissionOption[] | undefined,
  decision: 'allow' | 'deny' | 'cancel',
): AcpRequestPermissionOutcome {
  if (decision === 'cancel') return { outcome: 'cancelled' };
  const kind = decision === 'allow' ? 'allow_once' : 'reject_once';
  const matched = options?.find(o => o.kind === kind);
  return matched?.optionId ? { outcome: 'selected', optionId: matched.optionId } : { outcome: 'cancelled' };
}
