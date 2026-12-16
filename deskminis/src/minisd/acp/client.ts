/**
 * 零外部依赖 ACP stdio 双向 JSON-RPC 2.0 客户端。
 * - 使用 spawnCommandOwned 在普通完整性作业对象中运行 `agy acp`（不启用低完整性沙箱）；
 * - 严格按换行分隔（NDJSON），单行上限 16 MiB；
 * - 支持主动发请求（initialize / authenticate / session/new / session/resume / session/set_config_option / session/prompt / session/close）、
 *   发无 id 通知（session/cancel）、接收服务端推送（session/update）并回复服务端请求（session/request_permission）。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import {
  ACP_CLOSE_TIMEOUT_MS,
  ACP_PROTOCOL_VERSION,
  ANTIGRAVITY_ERROR_CODES,
  formatAgyVersionTooLowMessage,
  isAgyVersionSupported,
  type AcpConfigOptionView,
} from '../../shared/antigravity';
import type { ProcStopCause } from '../../shared/proc';
import { directCommand } from '../proc/win-cmdline';
import { killTree, type ProcOpts } from '../proc/win-exec';
import { spawnCommandOwned, type OwnedTree } from '../proc/owned';
import { buildAgyEnv, resolveAgyBinary, type AcpTestOverrides } from './env';
import { AcpError, AcpRpcError, parseConfigOptions } from './protocol';
import type {
  AcpContentBlock,
  AcpRequestPermissionOutcome,
  AcpRequestPermissionParams,
  AcpSessionUpdatePayload,
  AcpStopReason,
} from './protocol-types';

const MAX_LINE_BYTES = 16 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 4096;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;

interface JsonRpcReq {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: unknown;
}

interface JsonRpcNotif {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface JsonRpcRes {
  jsonrpc: '2.0';
  id: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
}

interface PendingOutbound {
  method: string;
  resolve: (result: unknown) => void;
  reject: (err: unknown) => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface PendingInboundPerm {
  rpcId: number | string;
  replied: boolean;
}

export interface AcpClientHandlers {
  onSessionUpdate?: (update: AcpSessionUpdatePayload, agySessionId?: string) => void;
  onRequestPermission?: (params: AcpRequestPermissionParams) => Promise<AcpRequestPermissionOutcome>;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; stderrTail: string }) => void;
  warn?: (msg: string, e?: unknown) => void;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name?: string; title?: string; version?: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: unknown[];
}

export interface AcpSessionStartResult {
  sessionId: string;
  configOptions: AcpConfigOptionView[];
}

export interface AcpPromptResult {
  stopReason: AcpStopReason;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}

export interface AcpClientStartOpts {
  /** 进程账本里按会话归属；登录用的临时进程不属于任何会话 */
  sessionId?: string;
  cwd: string;
  configuredPath?: string | null;
  procOpts?: ProcOpts;
  overrides?: AcpTestOverrides;
  handlers?: AcpClientHandlers;
}

export class AcpClient {
  private child?: ChildProcess;
  private tree?: OwnedTree;
  private nextId = 1;
  private pendingOutbound = new Map<number | string, PendingOutbound>();
  private pendingInboundPerms = new Set<PendingInboundPerm>();
  private lineBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private stderrTail = '';
  private closed = false;
  private closingPromise?: Promise<void>;
  private exited = false;
  private exitResolve?: () => void;
  private readonly exitPromise: Promise<void>;

  private readonly platform: string;
  private readonly spawnImpl: typeof spawn;
  private readonly sysEnv: NodeJS.ProcessEnv;
  private readonly closeTimeoutMs: number;
  private readonly handlers: AcpClientHandlers;

  constructor(private readonly opts: AcpClientStartOpts) {
    this.platform = opts.overrides?.platform ?? opts.procOpts?.platform ?? process.platform;
    this.spawnImpl = opts.procOpts?.spawnImpl ?? spawn;
    this.sysEnv = opts.procOpts?.sysEnv ?? process.env;
    this.closeTimeoutMs = opts.overrides?.closeTimeoutMs ?? ACP_CLOSE_TIMEOUT_MS;
    this.handlers = opts.handlers ?? {};
    this.exitPromise = new Promise(resolve => { this.exitResolve = resolve; });
  }

  get isAlive(): boolean {
    return !this.closed && !this.exited && this.child !== undefined;
  }

  async start(): Promise<void> {
    const resolved = resolveAgyBinary({
      configuredPath: this.opts.configuredPath,
      env: this.sysEnv,
      platform: this.platform as NodeJS.Platform,
      overrides: this.opts.overrides,
    });
    if (!resolved.found || !resolved.command) {
      throw new AcpError(
        ANTIGRAVITY_ERROR_CODES.notFound,
        resolved.reason ?? '找不到 Antigravity CLI（agy）',
      );
    }

    const command = resolved.command;
    // 合规红线：不传 --process-per-session、--disable-telemetry、--dangerously-skip-permissions、--ide-mcp-port
    const args = [...resolved.argsPrefix, 'acp'];
    const env = buildAgyEnv(this.sysEnv, this.opts.overrides?.env);

    const direct = (): Promise<ChildProcess> => new Promise((resolve, reject) => {
      const cmdline = directCommand(command, args, this.platform, this.sysEnv);
      const child = this.spawnImpl(cmdline.file, cmdline.args, {
        shell: false,
        cwd: this.opts.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: this.platform !== 'win32',
      });
      const onError = (err: Error): void => { reject(err); };
      child.once('error', onError);
      child.once('spawn', () => {
        child.removeListener('error', onError);
        resolve(child);
      });
    });

    const supervisor = this.opts.procOpts?.supervisor;
    let spawned: { child: ChildProcess; tree?: OwnedTree };
    if (supervisor) {
      spawned = await spawnCommandOwned({
        meta: { kind: 'acp', ...(this.opts.sessionId ? { sessionId: this.opts.sessionId } : {}), ownerRef: 'antigravity' },
        command,
        args,
        cwd: this.opts.cwd,
        env,
        direct,
        deadlineMs: 15_000,
      }, {
        platform: this.platform,
        spawnImpl: this.spawnImpl,
        sysEnv: this.sysEnv,
        supervisor,
      });
    } else {
      spawned = await direct().then(child => ({ child }));
    }

    this.child = spawned.child;
    this.tree = spawned.tree;

    spawned.child.stdin?.on('error', () => { /* 进程退出途中的 EPIPE 由 exit 统一收口 */ });
    spawned.child.stdout?.on('data', (chunk: Buffer) => this.feedStdout(chunk));
    if (spawned.tree) {
      spawned.tree.onStderr((s: string) => {
        this.stderrTail = (this.stderrTail + s).slice(-STDERR_TAIL_LIMIT);
      });
    } else {
      spawned.child.stderr?.setEncoding('utf8');
      spawned.child.stderr?.on('data', (s: string) => {
        this.stderrTail = (this.stderrTail + s).slice(-STDERR_TAIL_LIMIT);
      });
    }

    const onProcessGone = (code: number | null, signal: NodeJS.Signals | null, errMsg?: string): void => {
      if (this.exited) return;
      this.exited = true;
      const tail = this.stderrTail.trim();
      const reason = errMsg
        ?? `Antigravity ACP 进程意外退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}${tail ? `，stderr=${tail}` : ''}）`;
      this.rejectAllPending(new Error(reason));
      this.exitResolve?.();
      this.handlers.onExit?.({ code, signal, stderrTail: tail });
    };

    spawned.child.once('error', err => onProcessGone(null, null, err.message));
    spawned.child.once('close', (code, signal) => onProcessGone(code, signal));
  }

  async initialize(): Promise<AcpInitializeResult> {
    const res = await this.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      // 按任务包 1 边界，不声明 fs / terminal / elicitation 能力
      clientCapabilities: {},
      // 如实报 Deskminis 的名字和版本：版本由主进程经 DESKMINIS_APP_VERSION 传下来（同 providers/session-headers.ts）
      clientInfo: { name: 'deskminis', title: 'Deskminis', version: process.env.DESKMINIS_APP_VERSION?.trim() || 'dev' },
    }, DEFAULT_CALL_TIMEOUT_MS) as AcpInitializeResult;

    const ver = res?.agentInfo?.version;
    if (!isAgyVersionSupported(ver)) {
      await this.close(undefined, { force: true });
      throw new AcpError(
        ANTIGRAVITY_ERROR_CODES.versionTooLow,
        formatAgyVersionTooLowMessage(ver),
      );
    }
    return res;
  }

  /** 等用户在浏览器里登录完；超时后进程被关，agy 本地的登录回调也跟着没了，所以给足 5 分钟（真机一次约 50 秒）。 */
  async authenticate(methodId = 'oauth-personal'): Promise<void> {
    await this.request('authenticate', { methodId }, 300_000);
  }

  async newSession(cwd: string): Promise<AcpSessionStartResult> {
    const res = await this.request('session/new', {
      cwd,
      mcpServers: [],
    }, DEFAULT_CALL_TIMEOUT_MS) as { sessionId?: string; configOptions?: unknown[] };
    if (!res?.sessionId) {
      throw new Error('ACP session/new 未返回有效的 sessionId');
    }
    return {
      sessionId: res.sessionId,
      configOptions: parseConfigOptions(res.configOptions),
    };
  }

  async resumeSession(agySessionId: string, cwd: string): Promise<AcpSessionStartResult> {
    const res = await this.request('session/resume', {
      sessionId: agySessionId,
      cwd,
      mcpServers: [],
    }, DEFAULT_CALL_TIMEOUT_MS) as { sessionId?: string; configOptions?: unknown[] };
    return {
      sessionId: res?.sessionId || agySessionId,
      configOptions: parseConfigOptions(res?.configOptions),
    };
  }

  async setConfigOption(agySessionId: string, configId: string, value: string): Promise<AcpConfigOptionView[]> {
    const res = await this.request('session/set_config_option', {
      sessionId: agySessionId,
      configId,
      value,
    }, DEFAULT_CALL_TIMEOUT_MS) as { configOptions?: unknown[] };
    return parseConfigOptions(res?.configOptions);
  }

  /**
   * 发起单次 session/prompt 请求。
   * 推理与工具执行时长不可预期，故不设短超时，靠 session/cancel 与取消强杀兜底控制。
   */
  async prompt(agySessionId: string, promptBlocks: readonly AcpContentBlock[]): Promise<AcpPromptResult> {
    const res = await this.request('session/prompt', {
      sessionId: agySessionId,
      prompt: promptBlocks,
    }, undefined) as AcpPromptResult;
    return res ?? { stopReason: 'end_turn' };
  }

  /**
   * 取消执行：先让所有还在等响应的权限请求回 cancelled，再发无 id 的 `session/cancel` 通知。
   */
  cancelSession(agySessionId: string): void {
    this.cancelPendingPermissions();
    if (!this.isAlive) return;
    this.notify('session/cancel', { sessionId: agySessionId });
  }

  cancelPendingPermissions(): void {
    for (const perm of this.pendingInboundPerms) {
      if (perm.replied) continue;
      perm.replied = true;
      this.sendResponse(perm.rpcId, { outcome: { outcome: 'cancelled' } });
    }
    this.pendingInboundPerms.clear();
  }

  /**
   * 优雅关闭：`session/close`（若有 agySessionId 且非强制）→ 关 stdin → 等进程自行退出（上限 closeTimeoutMs）→ 超时才杀树。
   */
  async close(agySessionId?: string, opts?: { force?: boolean; timeoutMs?: number }): Promise<void> {
    if (this.closingPromise && !opts?.force) return this.closingPromise;
    const run = async (): Promise<void> => {
      this.closed = true;
      this.cancelPendingPermissions();

      if (!this.child || this.exited) return;

      if (!opts?.force) {
        if (agySessionId) {
          try {
            await this.request('session/close', { sessionId: agySessionId }, 1_500);
          } catch { /* session/close 若不被对端实现或已退出则直接继续关 stdin */ }
        }
        try {
          this.child.stdin?.end();
        } catch { /* 忽略已关闭 */ }

        const waitMs = opts?.timeoutMs ?? this.closeTimeoutMs;
        await Promise.race([
          this.exitPromise,
          new Promise<void>(resolve => setTimeout(resolve, waitMs)),
        ]);
      }

      if (!this.exited && this.child) {
        await this.forceKill('disposed');
      }
    };

    if (!this.closingPromise || opts?.force) {
      this.closingPromise = run();
    }
    return this.closingPromise;
  }

  async forceKill(cause: ProcStopCause = 'disposed'): Promise<void> {
    this.closed = true;
    this.cancelPendingPermissions();
    if (!this.child || this.exited) return;
    try {
      if (this.tree) {
        await this.tree.stop(cause);
      } else {
        await killTree(this.child, this.platform, this.spawnImpl, this.sysEnv);
      }
    } catch (e) {
      this.handlers.warn?.('强制结束 Antigravity ACP 进程树失败:', e);
    }
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    if (!this.child || this.exited || !this.child.stdin || this.child.stdin.destroyed) {
      return Promise.reject(new Error(`Antigravity ACP 连接已断开，无法调用 ${method}`));
    }
    const id = this.nextId++;
    const payload: JsonRpcReq = { jsonrpc: '2.0', id, method, params };
    return new Promise((resolve, reject) => {
      const entry: PendingOutbound = { method, resolve, reject };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pendingOutbound.delete(id)) return;
          reject(new Error(`Antigravity ACP 调用 ${method} 超时（${timeoutMs}ms）`));
        }, timeoutMs);
      }
      this.pendingOutbound.set(id, entry);
      this.writeLine(payload);
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.child || this.exited || !this.child.stdin || this.child.stdin.destroyed) return;
    const payload: JsonRpcNotif = { jsonrpc: '2.0', method, params };
    this.writeLine(payload);
  }

  private sendResponse(id: number | string, result: unknown): void {
    if (!this.child || this.exited || !this.child.stdin || this.child.stdin.destroyed) return;
    const payload: JsonRpcRes = { jsonrpc: '2.0', id, result };
    this.writeLine(payload);
  }

  private sendErrorResponse(id: number | string, code: number, message: string): void {
    if (!this.child || this.exited || !this.child.stdin || this.child.stdin.destroyed) return;
    const payload: JsonRpcRes = { jsonrpc: '2.0', id, error: { code, message } };
    this.writeLine(payload);
  }

  private writeLine(obj: unknown): void {
    try {
      this.child?.stdin?.write(`${JSON.stringify(obj)}\n`, 'utf8');
    } catch { /* 忽略写关闭的管道；退出事件负责拒绝挂起调用 */ }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pendingOutbound) {
      this.pendingOutbound.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pendingInboundPerms.clear();
  }

  private feedStdout(chunk: Buffer): void {
    this.lineBuf = Buffer.concat([this.lineBuf, chunk]);
    while (true) {
      const nl = this.lineBuf.indexOf(0x0a);
      if (nl === -1) {
        if (this.lineBuf.length > MAX_LINE_BYTES) {
          this.handlers.warn?.('Antigravity ACP stdout 单行超出 16 MiB 上限，断开源进程');
          void this.forceKill('disposed');
        }
        return;
      }
      let lineBytes = this.lineBuf.subarray(0, nl);
      if (lineBytes.length > 0 && lineBytes[lineBytes.length - 1] === 0x0d) {
        lineBytes = lineBytes.subarray(0, lineBytes.length - 1);
      }
      this.lineBuf = this.lineBuf.subarray(nl + 1);
      if (lineBytes.length > MAX_LINE_BYTES) {
        this.handlers.warn?.('Antigravity ACP stdout 单行超出 16 MiB 上限，断开源进程');
        void this.forceKill('disposed');
        return;
      }
      const text = lineBytes.toString('utf8').trim();
      if (!text) continue;
      this.handleLine(text);
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      // 个别 CLI 可能误向 stdout 打非 JSON 日志行，容错跳过而不把整条流崩掉
      return;
    }

    const hasId = 'id' in msg && (typeof msg.id === 'number' || typeof msg.id === 'string');
    const hasMethod = typeof msg.method === 'string';

    // 1. 响应（对我们发出的 request 的回包）
    if (hasId && !hasMethod) {
      const id = msg.id as number | string;
      const entry = this.pendingOutbound.get(id);
      if (!entry) return;
      this.pendingOutbound.delete(id);
      if (entry.timer) clearTimeout(entry.timer);

      if (msg.error && typeof msg.error === 'object') {
        const e = msg.error as { code?: unknown; message?: unknown; data?: unknown };
        const rpcCode = typeof e.code === 'number' ? e.code : -32603;
        const message = typeof e.message === 'string' && e.message ? e.message : `ACP RPC 错误 (${rpcCode})`;
        entry.reject(new AcpRpcError(rpcCode, message, e.data));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. 服务端发来的通知（无 id）
    if (hasMethod && !hasId) {
      if (msg.method === 'session/update') {
        const p = msg.params as { sessionId?: string; update?: AcpSessionUpdatePayload } | undefined;
        if (p?.update) {
          this.handlers.onSessionUpdate?.(p.update, p.sessionId);
        }
      }
      return;
    }

    // 3. 服务端发来的双向请求（有 id 也有 method）
    if (hasMethod && hasId) {
      const rpcId = msg.id as number | string;
      if (msg.method === 'session/request_permission') {
        const params = (msg.params ?? {}) as AcpRequestPermissionParams;
        const tracker: PendingInboundPerm = { rpcId, replied: false };
        this.pendingInboundPerms.add(tracker);
        const handler = this.handlers.onRequestPermission;
        if (!handler) {
          tracker.replied = true;
          this.pendingInboundPerms.delete(tracker);
          this.sendResponse(rpcId, { outcome: { outcome: 'cancelled' } });
          return;
        }
        void handler(params).then(
          outcome => {
            if (tracker.replied) return;
            tracker.replied = true;
            this.pendingInboundPerms.delete(tracker);
            this.sendResponse(rpcId, { outcome });
          },
          () => {
            if (tracker.replied) return;
            tracker.replied = true;
            this.pendingInboundPerms.delete(tracker);
            this.sendResponse(rpcId, { outcome: { outcome: 'cancelled' } });
          },
        );
        return;
      }
      // 未声明 fs / terminal / elicitation 等能力时遇到未知请求：严格回 -32601 Method not found
      this.sendErrorResponse(rpcId, -32601, `Method not found: ${msg.method}`);
    }
  }
}
