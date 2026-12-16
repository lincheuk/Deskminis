/**
 * Antigravity CLI (`agy`) 路径探测、环境变量隔离与短进程状态检查。
 *
 * 合规与隔离约束：
 * - 状态检查仅按需起短进程（`agy --version` / `agy login --status`），绝不为查状态拉起常驻 `agy acp`；
 * - 子进程复用 childEnv 剥离 DESKMINIS_*，同时剥离外部 Google/Vertex API 凭据变量并设 AGY_CLI_DISABLE_AUTO_UPDATE=true；
 * - 绝不传 --process-per-session、--disable-telemetry、--dangerously-skip-permissions、--ide-mcp-port。
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import {
  ACP_STATUS_CACHE_TTL_MS,
  ANTIGRAVITY_NOT_FOUND_MESSAGE,
  formatAgyVersionTooLowMessage,
  isAgyVersionSupported,
  parseAgyVersion,
  type AntigravityStatusResult,
} from '../../shared/antigravity';
import { childEnv } from '../proc/child-env';

/** 必须从 agy 子进程剥离的外部凭据与 Vertex 变量（避免与 agy 自身 OAuth 冲突或触发错误计费）。 */
export const STRIPPED_GOOGLE_ENV_KEYS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
] as const;

const STRIPPED_GOOGLE_SET = new Set<string>(STRIPPED_GOOGLE_ENV_KEYS);

/** 仅用于测试把 agy 指向零依赖桩脚本及控制超时，生产不传。 */
export interface AcpTestOverrides {
  command?: string;
  argsPrefix?: readonly string[];
  env?: NodeJS.ProcessEnv;
  cancelTimeoutMs?: number;
  closeTimeoutMs?: number;
  platform?: NodeJS.Platform;
}

export interface BinaryResolution {
  found: boolean;
  command?: string;
  argsPrefix: string[];
  source?: 'override' | 'path' | 'localappdata' | 'configured';
  reason?: string;
}

/** 构造传给 agy 子进程的干净环境：先去 DESKMINIS_*，再去 6 个 Google/Vertex 变量，再禁自动更新。 */
export function buildAgyEnv(base: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cleaned = childEnv(base);
  for (const k of Object.keys(cleaned)) {
    if (STRIPPED_GOOGLE_SET.has(k.toUpperCase())) delete cleaned[k];
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete cleaned[k];
      else cleaned[k] = v;
    }
  }
  cleaned.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  return cleaned;
}

function isRunnableFile(p: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (platform !== 'win32') accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findOnPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const pathVal = env.PATH ?? env.Path ?? '';
  if (!pathVal) return undefined;
  const dirs = pathVal.split(delimiter).map(s => s.trim()).filter(Boolean);
  // Windows 下优先试 .exe，最后试 .cmd/.bat，避免无谓拉起 cmd.exe 外壳
  const candidates = platform === 'win32'
    ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy']
    : ['agy'];
  for (const dir of dirs) {
    for (const name of candidates) {
      const full = join(dir, name);
      if (isRunnableFile(full, platform)) return full;
    }
  }
  return undefined;
}

function findInLocalAppData(env: NodeJS.ProcessEnv): string | undefined {
  const localAppData = env.LOCALAPPDATA ?? env.LocalAppData;
  if (!localAppData) return undefined;
  const candidates = [
    join(localAppData, 'agy', 'bin', 'agy.exe'),
    join(localAppData, 'Programs', 'agy', 'bin', 'agy.exe'),
  ];
  for (const p of candidates) {
    if (isRunnableFile(p, 'win32')) return p;
  }
  return undefined;
}

/**
 * 按任务书规定顺序解析 agy 可执行文件：
 * 1. 测试显式覆盖；
 * 2. PATH 中的 agy；
 * 3. Windows `%LOCALAPPDATA%\agy\bin\agy.exe`；
 * 4. 设置中手工指定的路径。
 */
export function resolveAgyBinary(opts: {
  configuredPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  overrides?: AcpTestOverrides;
}): BinaryResolution {
  if (opts.overrides?.command) {
    return {
      found: true,
      command: opts.overrides.command,
      argsPrefix: [...(opts.overrides.argsPrefix ?? [])],
      source: 'override',
    };
  }
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;

  const fromPath = findOnPath(env, platform);
  if (fromPath) {
    return { found: true, command: fromPath, argsPrefix: [], source: 'path' };
  }

  if (platform === 'win32') {
    const fromLocal = findInLocalAppData(env);
    if (fromLocal) {
      return { found: true, command: fromLocal, argsPrefix: [], source: 'localappdata' };
    }
  }

  const manual = opts.configuredPath?.trim();
  if (manual) {
    if (isRunnableFile(manual, platform)) {
      return { found: true, command: manual, argsPrefix: [], source: 'configured' };
    }
    return {
      found: false,
      argsPrefix: [],
      reason: `${ANTIGRAVITY_NOT_FOUND_MESSAGE}：手动指定的路径不存在或不可执行（${manual}）。请安装 Antigravity CLI 后重试，或通过设置重新指定正确的 agy 可执行文件路径。`,
    };
  }

  return {
    found: false,
    argsPrefix: [],
    reason: `${ANTIGRAVITY_NOT_FOUND_MESSAGE}。请先安装 Antigravity CLI（使 agy 位于 PATH 或 %LOCALAPPDATA%\\agy\\bin\\agy.exe），或在设置中手动指定 agy 路径。`,
  };
}

interface ShortRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runShortCli(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  timeoutMs = 8_000,
): Promise<ShortRunResult> {
  return new Promise(resolve => {
    const needsCmdShell = platform === 'win32' && /\.(cmd|bat)$/i.test(command);
    let settled = false;
    const finish = (res: ShortRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const child = spawn(command, [...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...(needsCmdShell ? { shell: true } : {}),
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    const MAX_CAPTURE = 64 * 1024;

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outLen < MAX_CAPTURE) {
        outChunks.push(chunk);
        outLen += chunk.length;
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < MAX_CAPTURE) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });
    child.once('error', error => {
      finish({
        code: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error,
      });
    });
    child.once('close', code => {
      finish({
        code,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    });

    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略超时结束异常 */ }
      finish({
        code: null,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        error: new Error(`CLI 执行超时（${timeoutMs}ms）`),
      });
    }, timeoutMs);
  });
}

function parseLoginStatusOutput(res: ShortRunResult): { loggedIn: boolean; account?: string; reason?: string } {
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  if (res.error) {
    return { loggedIn: false, reason: `检查登录状态失败：${res.error.message}` };
  }
  // 先试结构化 JSON 输出（测试桩或新版 CLI 可能给出）
  if (res.stdout.trim().startsWith('{')) {
    try {
      const obj = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
      const loggedIn = Boolean(obj.loggedIn ?? obj.authenticated);
      const account = typeof obj.account === 'string'
        ? obj.account
        : typeof obj.email === 'string' ? obj.email : undefined;
      return { loggedIn, ...(account ? { account } : {}) };
    } catch { /* 回退文本解析 */ }
  }

  const unauthRe = /\bnot\s+logged\s+in\b|\bunauthenticated\b|\blogged\s+out\b|\bno\s+active\s+account\b|未登录/i;
  if (res.code !== 0 || unauthRe.test(combined)) {
    return {
      loggedIn: false,
      ...(combined ? { reason: combined.split(/\r?\n/)[0] } : {}),
    };
  }
  const emailMatch = /[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/.exec(combined);
  return {
    loggedIn: true,
    ...(emailMatch ? { account: emailMatch[0] } : {}),
  };
}

export class AgyStatusProber {
  private cached?: AntigravityStatusResult;
  private inflight?: Promise<AntigravityStatusResult>;

  constructor(private readonly deps: {
    getConfiguredPath: () => string | undefined;
    overrides?: AcpTestOverrides;
    now?: () => number;
  }) {}

  invalidate(): void {
    this.cached = undefined;
  }

  async probe(force = false): Promise<AntigravityStatusResult> {
    const nowMs = this.deps.now ?? Date.now;
    if (!force && this.cached && nowMs() - this.cached.checkedAt < ACP_STATUS_CACHE_TTL_MS) {
      return this.cached;
    }
    if (this.inflight && !force) return this.inflight;

    const run = (async (): Promise<AntigravityStatusResult> => {
      const platform = this.deps.overrides?.platform ?? process.platform;
      const resolved = resolveAgyBinary({
        configuredPath: this.deps.getConfiguredPath(),
        platform,
        overrides: this.deps.overrides,
      });
      if (!resolved.found || !resolved.command) {
        const res: AntigravityStatusResult = {
          installed: false,
          supported: false,
          loggedIn: false,
          reason: resolved.reason ?? ANTIGRAVITY_NOT_FOUND_MESSAGE,
          checkedAt: nowMs(),
        };
        this.cached = res;
        return res;
      }

      const env = buildAgyEnv(process.env, this.deps.overrides?.env);
      const [verRes, loginRes] = await Promise.all([
        runShortCli(resolved.command, [...resolved.argsPrefix, '--version'], env, platform),
        runShortCli(resolved.command, [...resolved.argsPrefix, 'login', '--status'], env, platform),
      ]);

      const rawVer = `${verRes.stdout} ${verRes.stderr}`.trim();
      const parsedVer = parseAgyVersion(rawVer);
      const version = parsedVer ? `${parsedVer[0]}.${parsedVer[1]}.${parsedVer[2]}` : (rawVer.split(/\r?\n/)[0] || undefined);
      const supported = verRes.error === undefined && isAgyVersionSupported(rawVer);
      const auth = parseLoginStatusOutput(loginRes);

      let reason: string | undefined;
      if (verRes.error) {
        reason = `无法运行 ${resolved.command} --version：${verRes.error.message}`;
      } else if (!supported) {
        reason = formatAgyVersionTooLowMessage(version);
      } else if (!auth.loggedIn) {
        reason = auth.reason ?? '没有登录 Antigravity，请先执行登录授权';
      }

      const res: AntigravityStatusResult = {
        installed: verRes.error === undefined,
        path: resolved.command,
        ...(version ? { version } : {}),
        supported,
        loggedIn: auth.loggedIn,
        ...(auth.account ? { account: auth.account } : {}),
        ...(reason ? { reason } : {}),
        checkedAt: nowMs(),
      };
      this.cached = res;
      return res;
    })();

    this.inflight = run;
    try {
      return await run;
    } finally {
      if (this.inflight === run) this.inflight = undefined;
    }
  }
}
