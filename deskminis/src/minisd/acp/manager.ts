/**
 * Antigravity ACP 会话管理器：
 * - 按 Deskminis 会话按需常驻并复用一个 `agy acp` 进程（同一会话后续回合不再重起进程）；
 * - 启动后强制校验 `>= 1.5.31`，执行 `session/resume`（失败按需回退 `session/new` 并回灌 ~16k 历史）；
 * - 每次 `new` / `resume` 必显式调 `session/set_config_option` 对齐 `mode`、`model`、`thought_level`；
 * - 提供 task2 所需只读状态 / 路径设置 / OAuth 登录 / 会话配置 RPC 支撑与关停优雅回收。
 */
import {
  ANTIGRAVITY_ERROR_CODES,
  ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE,
  ANTIGRAVITY_PATH_SETTING_KEY,
  ANTIGRAVITY_RESUMED_WITH_HISTORY_NOTICE,
  type AcpCommandView,
  type AcpConfigOptionView,
  type AntigravityLoginResult,
  type AntigravitySetConfigParams,
  type AntigravitySetConfigResult,
  type AntigravitySetPathResult,
  type AntigravityStatusResult,
} from '../../shared/antigravity';
import type { AgentMessage } from '../../shared/types';
import type { RunRecorder } from '../agent/run-recorder';
import type { CheckpointStore } from '../checkpoints/store';
import type { ProcOpts } from '../proc/win-exec';
import type { ChatStore } from '../store/chat-store';
import type { SettingsStore } from '../store/settings';
import type { PermissionGateway } from '../tools/types';
import { AcpClient } from './client';
import { AgyStatusProber, type AcpTestOverrides } from './env';
import { buildAcpPromptBlocks, buildHistoryPrefix } from './prompt-content';
import { AcpError, AcpRpcError, parseAvailableCommands, parseConfigOptions, presetToAgyMode, translateAcpError } from './protocol';
import type { AcpRequestPermissionOutcome, AcpRequestPermissionParams, AcpSessionUpdatePayload } from './protocol-types';
import type { AntigravitySessionStore } from './store';
import { runAcpTurn, type AcpLoopEvent, type AcpTurnSteerApi } from './turn';

interface ActiveTurnHooks {
  onUpdate: (u: AcpSessionUpdatePayload) => void;
  onPermission: (p: AcpRequestPermissionParams) => Promise<AcpRequestPermissionOutcome>;
  onSteerArrived: () => void;
}

interface LiveSession {
  sessionId: string;
  agySessionId: string;
  cwd: string;
  client: AcpClient;
  configOptions: AcpConfigOptionView[];
  turnHooks?: ActiveTurnHooks;
  usage?: { used: number; size: number };
}

export interface AcpManagerDeps {
  store: AntigravitySessionStore;
  settings: SettingsStore;
  chat: ChatStore;
  checkpointStore?: CheckpointStore;
  gateway: PermissionGateway;
  getPreset: () => string;
  getProcOpts: () => ProcOpts | undefined;
  overrides?: AcpTestOverrides;
  onSessionTitleChanged?: (sessionId: string, title: string) => void;
  warn?: (msg: string, e?: unknown) => void;
}

export interface AcpRunTurnArgs {
  sessionId: string;
  runId: string;
  cwd: string;
  attachmentsDir: string;
  text: string;
  attachments: readonly string[];
  attachmentNames?: Record<string, string>;
  firstAttachmentName?: string;
  historyBeforeUser: readonly AgentMessage[];
  isFirstTurn: boolean;
  recorder: RunRecorder;
  signal: AbortSignal;
  steer: AcpTurnSteerApi;
}

function findConfigOption(options: readonly AcpConfigOptionView[], candidates: readonly string[]): AcpConfigOptionView | undefined {
  for (const id of candidates) {
    const exact = options.find(o => o.id === id || o.category === id);
    if (exact) return exact;
  }
  return undefined;
}

function optionHasValue(opt: AcpConfigOptionView, value: string): boolean {
  if (opt.options.length === 0) return true;
  return opt.options.some(o => o.value === value);
}

export class AcpSessionManager {
  private readonly live = new Map<string, LiveSession>();
  private readonly configCache = new Map<string, AcpConfigOptionView[]>();
  private readonly usageCache = new Map<string, { used: number; size: number }>();
  private readonly prober: AgyStatusProber;

  constructor(private readonly deps: AcpManagerDeps) {
    this.prober = new AgyStatusProber({
      getConfiguredPath: () => deps.settings.get(ANTIGRAVITY_PATH_SETTING_KEY),
      overrides: deps.overrides,
    });
  }

  /** 最近一次会话给出的配置项（模型、思考档、模式）与斜杠命令，给设置页和模型按钮用（任务包 2）。 */
  private lastConfigOptions: AcpConfigOptionView[] = [];
  private lastCommands: AcpCommandView[] = [];

  private rememberConfig(sessionId: string, options: AcpConfigOptionView[]): void {
    this.configCache.set(sessionId, options);
    this.lastConfigOptions = options;
  }

  getUsage(sessionId: string): { used: number; size: number } | undefined {
    return this.live.get(sessionId)?.usage ?? this.usageCache.get(sessionId);
  }

  async status(force = false): Promise<AntigravityStatusResult> {
    return { ...await this.prober.probe(force), configOptions: this.lastConfigOptions, commands: this.lastCommands };
  }

  async setPath(cliPath: string): Promise<AntigravitySetPathResult> {
    this.deps.settings.set(ANTIGRAVITY_PATH_SETTING_KEY, cliPath.trim());
    const status = await this.prober.probe(true);
    return { ok: true, status };
  }

  async login(): Promise<AntigravityLoginResult> {
    const client = new AcpClient({
      cwd: process.cwd(),
      configuredPath: this.deps.settings.get(ANTIGRAVITY_PATH_SETTING_KEY),
      procOpts: this.deps.getProcOpts(),
      overrides: this.deps.overrides,
      handlers: { warn: this.deps.warn },
    });
    try {
      await client.start();
      await client.initialize();
      await client.authenticate('oauth-personal');
    } finally {
      await client.close(undefined, { timeoutMs: 2_000 });
    }
    const status = await this.prober.probe(true);
    return { ok: status.loggedIn, loggedIn: status.loggedIn, status };
  }

  async setSessionConfig(params: AntigravitySetConfigParams): Promise<AntigravitySetConfigResult> {
    const sessionId = params.sessionId;
    const configId = params.configId.trim();
    const value = params.value;
    if (!configId) throw new Error('configId 不能为空');

    const patch: { selectedModel?: string; thoughtLevel?: string; lastMode?: string } = {};
    if (configId === 'model') patch.selectedModel = value;
    else if (configId === 'thought_level') patch.thoughtLevel = value;
    else if (configId === 'mode') patch.lastMode = value;

    const liveEntry = this.live.get(sessionId);
    if (liveEntry && liveEntry.client.isAlive) {
      const updated = await liveEntry.client.setConfigOption(liveEntry.agySessionId, configId, value);
      if (updated.length > 0) {
        liveEntry.configOptions = updated;
        this.rememberConfig(sessionId, updated);
      }
      if (Object.keys(patch).length > 0) this.deps.store.upsert(sessionId, patch);
      return { ok: true, configOptions: liveEntry.configOptions };
    }

    if (Object.keys(patch).length > 0) this.deps.store.upsert(sessionId, patch);
    return { ok: true, configOptions: this.configCache.get(sessionId) ?? [] };
  }

  async onPermissionPresetChanged(preset: string): Promise<void> {
    const targetMode = presetToAgyMode(preset);
    const tasks: Promise<void>[] = [];
    for (const entry of this.live.values()) {
      if (!entry.client.isAlive) continue;
      tasks.push(
        entry.client.setConfigOption(entry.agySessionId, 'mode', targetMode).then(
          updated => {
            if (updated.length > 0) {
              entry.configOptions = updated;
              this.rememberConfig(entry.sessionId, updated);
            }
            this.deps.store.upsert(entry.sessionId, { lastMode: targetMode });
          },
          e => {
            this.deps.warn?.(`切换 Antigravity 会话 ${entry.sessionId} 权限模式失败:`, e);
          },
        ),
      );
    }
    await Promise.allSettled(tasks);
  }

  notifySteer(sessionId: string): void {
    this.live.get(sessionId)?.turnHooks?.onSteerArrived();
  }

  /**
   * 这个会话接下来不经 AGY（换绑到普通模型、或这一条显式指定了别的模型）：关掉进程并丢掉 AGY 会话 id。
   * 不丢的话再换回来会接上旧的 AGY 会话，中间普通模型那几轮它看不到；丢了就开新会话、带上 Deskminis 的记录。
   */
  async detach(sessionId: string): Promise<void> {
    this.deps.store.clearAgySessionId(sessionId);
    await this.closeSession(sessionId);
  }

  async closeSession(sessionId: string, opts?: { force?: boolean; timeoutMs?: number }): Promise<void> {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    this.live.delete(sessionId);
    await entry.client.close(entry.agySessionId, opts);
  }

  /** 会话被删：关掉它的 agy 进程、清内存缓存。映射行由 chat-store 删会话时在同一个事务里删掉，这里不碰库
   *  （调用方不等这一步，等它关完进程时库可能已经关了）。 */
  async deleteSession(sessionId: string): Promise<void> {
    this.configCache.delete(sessionId);
    this.usageCache.delete(sessionId);
    await this.closeSession(sessionId);
  }

  async disposeAll(timeoutMs?: number): Promise<void> {
    const entries = [...this.live.values()];
    this.live.clear();
    await Promise.allSettled(
      entries.map(e => e.client.close(e.agySessionId, timeoutMs !== undefined ? { timeoutMs } : undefined)),
    );
  }

  private async applyInitialConfigOptions(
    client: AcpClient,
    agySessionId: string,
    sessionId: string,
    initialOptions: AcpConfigOptionView[],
  ): Promise<AcpConfigOptionView[]> {
    let options = initialOptions;
    const saved = this.deps.store.get(sessionId);
    const targetMode = presetToAgyMode(this.deps.getPreset());

    // 1. 强制对齐 mode，彻底覆盖 1.5.7+ 新建默认可能为 'auto' 的情况
    const modeOpt = findConfigOption(options, ['mode']);
    const modeConfigId = modeOpt?.id ?? 'mode';
    const updatedMode = await client.setConfigOption(agySessionId, modeConfigId, targetMode);
    if (updatedMode.length > 0) options = updatedMode;

    // 2. 显式锁定 model（优先用户上次在本会话选过的 model，其次服务端缺省项）
    const modelOpt = findConfigOption(options, ['model']);
    const desiredModel = saved?.selectedModel && modelOpt && optionHasValue(modelOpt, saved.selectedModel)
      ? saved.selectedModel
      : (modelOpt?.currentValue || modelOpt?.options[0]?.value);
    if (desiredModel) {
      const modelConfigId = modelOpt?.id ?? 'model';
      const updatedModel = await client.setConfigOption(agySessionId, modelConfigId, desiredModel);
      if (updatedModel.length > 0) options = updatedModel;
    }

    // 3. 显式锁定 thought_level
    const thoughtOpt = findConfigOption(options, ['thought_level']);
    const desiredThought = saved?.thoughtLevel && thoughtOpt && optionHasValue(thoughtOpt, saved.thoughtLevel)
      ? saved.thoughtLevel
      : (thoughtOpt?.currentValue || thoughtOpt?.options[0]?.value);
    if (desiredThought) {
      const thoughtConfigId = thoughtOpt?.id ?? 'thought_level';
      const updatedThought = await client.setConfigOption(agySessionId, thoughtConfigId, desiredThought);
      if (updatedThought.length > 0) options = updatedThought;
    }

    this.deps.store.upsert(sessionId, {
      agySessionId,
      lastMode: targetMode,
      ...(desiredModel ? { selectedModel: desiredModel } : {}),
      ...(desiredThought ? { thoughtLevel: desiredThought } : {}),
    });
    return options;
  }

  private async acquireSession(sessionId: string, cwd: string): Promise<{
    liveSession: LiveSession;
    needHistoryPrefix: boolean;
    resumedFromMissingNotice: boolean;
  }> {
    const existing = this.live.get(sessionId);
    // 会话换了工作区：关掉旧进程，下面用新目录 resume（agy 的 cwd 只在起进程和 session/new、resume 时给）
    if (existing && existing.client.isAlive && existing.cwd !== cwd) await this.closeSession(sessionId);
    else if (existing && existing.client.isAlive) {
      const targetMode = presetToAgyMode(this.deps.getPreset());
      const saved = this.deps.store.get(sessionId);
      if (saved?.lastMode !== targetMode) {
        const updated = await existing.client.setConfigOption(existing.agySessionId, 'mode', targetMode);
        if (updated.length > 0) {
          existing.configOptions = updated;
          this.rememberConfig(sessionId, updated);
        }
        this.deps.store.upsert(sessionId, { lastMode: targetMode });
      }
      return {
        liveSession: existing,
        needHistoryPrefix: false,
        resumedFromMissingNotice: false,
      };
    }
    this.live.delete(sessionId);

    let liveEntry: LiveSession | undefined;
    const client = new AcpClient({
      sessionId,
      cwd,
      configuredPath: this.deps.settings.get(ANTIGRAVITY_PATH_SETTING_KEY),
      procOpts: this.deps.getProcOpts(),
      overrides: this.deps.overrides,
      handlers: {
        warn: this.deps.warn,
        onSessionUpdate: u => {
          if (u.sessionUpdate === 'config_option_update' && liveEntry) {
            const parsed = parseConfigOptions((u as { configOptions?: unknown[] }).configOptions);
            if (parsed.length > 0) {
              liveEntry.configOptions = parsed;
              this.rememberConfig(sessionId, parsed);
            }
          }
          if (u.sessionUpdate === 'available_commands_update') {
            this.lastCommands = parseAvailableCommands((u as { availableCommands?: unknown }).availableCommands);
          }
          if (u.sessionUpdate === 'usage_update') {
            const us = u as { used?: unknown; size?: unknown };
            if (typeof us.used === 'number' && typeof us.size === 'number' && us.size > 0) {
              const val = { used: us.used, size: us.size };
              this.usageCache.set(sessionId, val);
              if (liveEntry) liveEntry.usage = val;
            }
          }
          liveEntry?.turnHooks?.onUpdate(u);
        },
        onRequestPermission: async p => {
          if (!liveEntry?.turnHooks) return { outcome: 'cancelled' };
          return liveEntry.turnHooks.onPermission(p);
        },
        onExit: () => {
          if (this.live.get(sessionId) === liveEntry) {
            this.live.delete(sessionId);
          }
        },
      },
    });

    try {
      await client.start();
      await client.initialize();

      const saved = this.deps.store.get(sessionId);
      let agySessionId = '';
      let configOptions: AcpConfigOptionView[] = [];
      let needHistoryPrefix = false;
      let resumedFromMissingNotice = false;

      if (saved?.agySessionId) {
        try {
          const resumed = await client.resumeSession(saved.agySessionId, cwd);
          agySessionId = resumed.sessionId;
          configOptions = resumed.configOptions;
        } catch (e) {
          // 关键约束：-32000（未登录）绝不清掉原来的 agy_session_id，登录后还能继续恢复原会话
          if (e instanceof AcpRpcError && e.rpcCode === -32000) {
            throw new AcpError(ANTIGRAVITY_ERROR_CODES.authRequired, ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE, -32000);
          }
          // 实测不存在会话多报 -32603，其余非未登录失败一律降级走 session/new 并从本地记录接续
          this.deps.store.clearAgySessionId(sessionId);
          const fresh = await client.newSession(cwd);
          agySessionId = fresh.sessionId;
          configOptions = fresh.configOptions;
          needHistoryPrefix = true;
          resumedFromMissingNotice = true;
        }
      } else {
        const fresh = await client.newSession(cwd);
        agySessionId = fresh.sessionId;
        configOptions = fresh.configOptions;
        // 首次切进 Antigravity 且 Deskminis 本地已有对话时，同样把最近 16k 历史喂过去接上上下文
        needHistoryPrefix = true;
      }

      configOptions = await this.applyInitialConfigOptions(client, agySessionId, sessionId, configOptions);
      this.rememberConfig(sessionId, configOptions);

      liveEntry = {
        sessionId,
        agySessionId,
        cwd,
        client,
        configOptions,
      };
      this.live.set(sessionId, liveEntry);

      return {
        liveSession: liveEntry,
        needHistoryPrefix,
        resumedFromMissingNotice,
      };
    } catch (e) {
      await client.close(undefined, { force: true });
      throw translateAcpError(e);
    }
  }

  async *runTurn(args: AcpRunTurnArgs): AsyncGenerator<AcpLoopEvent> {
    let acquired: Awaited<ReturnType<AcpSessionManager['acquireSession']>>;
    try {
      acquired = await this.acquireSession(args.sessionId, args.cwd);
    } catch (e) {
      const translated = translateAcpError(e);
      yield {
        kind: 'error',
        code: translated.code,
        message: translated.message,
      };
      return;
    }

    const { liveSession, needHistoryPrefix, resumedFromMissingNotice } = acquired;
    const historyPrefix = needHistoryPrefix
      ? buildHistoryPrefix(args.historyBeforeUser)
      : undefined;

    const promptBlocks = buildAcpPromptBlocks({
      text: args.text,
      historyPrefix,
      attachmentsDir: args.attachmentsDir,
      attachments: args.attachments,
      attachmentNames: args.attachmentNames,
    });

    const initialNotices = resumedFromMissingNotice ? [ANTIGRAVITY_RESUMED_WITH_HISTORY_NOTICE] : undefined;

    for await (const event of runAcpTurn({
      sessionId: args.sessionId,
      runId: args.runId,
      agySessionId: liveSession.agySessionId,
      client: liveSession.client,
      promptBlocks,
      userText: args.text,
      firstAttachmentName: args.firstAttachmentName,
      isFirstTurn: args.isFirstTurn,
      initialNotices,
      chat: this.deps.chat,
      recorder: args.recorder,
      gateway: this.deps.gateway,
      checkpointStore: this.deps.checkpointStore,
      cwd: liveSession.cwd,
      signal: args.signal,
      cancelTimeoutMs: this.deps.overrides?.cancelTimeoutMs,
      forceCloseClient: () => this.closeSession(args.sessionId, { force: true }),
      onUsage: u => {
        liveSession.usage = u;
        this.usageCache.set(args.sessionId, u);
      },
      onConfigOptions: raw => {
        const parsed = parseConfigOptions(raw);
        if (parsed.length > 0) {
          liveSession.configOptions = parsed;
          this.rememberConfig(args.sessionId, parsed);
        }
      },
      onSessionTitleChanged: title => this.deps.onSessionTitleChanged?.(args.sessionId, title),
      onWarn: this.deps.warn,
      steer: args.steer,
      registerTurnHooks: hooks => {
        liveSession.turnHooks = hooks;
        return () => {
          if (liveSession.turnHooks === hooks) liveSession.turnHooks = undefined;
        };
      },
    })) {
      yield event;
    }
  }
}
