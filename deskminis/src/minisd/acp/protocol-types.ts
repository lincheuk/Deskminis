/**
 * ACP v1（Agent Client Protocol）JSON-RPC 线格式类型定义。
 */

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string; uri?: string }
  | {
      type: 'resource';
      resource: {
        uri: string;
        mimeType?: string;
        text?: string;
        blob?: string;
      };
    };

export type AcpToolCallContent =
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: 'content'; content: Record<string, unknown> }
  | { type: 'terminal'; terminalId?: string; output?: string }
  | Record<string, unknown>;

export interface AcpToolCallLocation {
  path: string;
  line?: number;
}

export interface AcpToolCallEvent {
  sessionUpdate: 'tool_call' | 'tool_call_update';
  toolCallId: string;
  title?: string;
  name?: string;
  kind?: string;
  status?: 'pending' | 'in_progress' | 'completed' | 'failed';
  content?: AcpToolCallContent[];
  locations?: AcpToolCallLocation[];
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: Record<string, unknown>;
}

export interface AcpPlanEntry {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
  priority?: string;
}

export interface AcpUsageUpdate {
  sessionUpdate: 'usage_update';
  used: number;
  size: number;
  cost?: { amount?: number; currency?: string };
}

export interface AcpSessionInfoUpdate {
  sessionUpdate: 'session_info_update';
  title?: string | null;
  updatedAt?: string | null;
}

export interface AcpConfigOptionUpdate {
  sessionUpdate: 'config_option_update';
  configOptions?: unknown[];
}

export interface AcpTextChunkUpdate {
  sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk';
  content?: { type?: string; text?: string } | string;
}

export interface AcpPlanUpdate {
  sessionUpdate: 'plan';
  entries?: AcpPlanEntry[];
}

export type AcpSessionUpdatePayload =
  | AcpTextChunkUpdate
  | AcpToolCallEvent
  | AcpPlanUpdate
  | AcpConfigOptionUpdate
  | AcpSessionInfoUpdate
  | AcpUsageUpdate
  | { sessionUpdate: string; [k: string]: unknown };

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface AcpRequestPermissionParams {
  sessionId?: string;
  toolCall?: {
    toolCallId?: string;
    name?: string;
    title?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: AcpToolCallLocation[];
    content?: AcpToolCallContent[];
    _meta?: Record<string, unknown>;
  };
  options?: AcpPermissionOption[];
}

export type AcpRequestPermissionOutcome =
  | { outcome: 'selected'; optionId: string }
  | { outcome: 'cancelled' };

export type AcpStopReason =
  | 'end_turn'
  | 'max_tokens'
  | 'max_turn_requests'
  | 'refusal'
  | 'cancelled'
  | string;
