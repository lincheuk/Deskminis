import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  ANTIGRAVITY_ERROR_CODES,
  ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE,
  formatAgyVersionTooLowMessage,
  isAgyVersionSupported,
  parseAgyVersion,
} from '../src/shared/antigravity';
import { runMigrations } from '../src/minisd/store/db';
import { AntigravitySessionStore } from '../src/minisd/acp/store';
import { buildAgyEnv, resolveAgyBinary, STRIPPED_GOOGLE_ENV_KEYS } from '../src/minisd/acp/env';
import {
  AcpRpcError,
  agyPathToLocal,
  mapAcpPermissionRequest,
  parseConfigOptions,
  pickAcpPermissionOutcome,
  presetToAgyMode,
  translateAcpError,
} from '../src/minisd/acp/protocol';
import { buildAcpPromptBlocks, buildHistoryPrefix, toFileUri } from '../src/minisd/acp/prompt-content';
import { AcpClient } from '../src/minisd/acp/client';

const FAKE_AGENT = join(__dirname, 'acp-fake-agent.mjs');
const tempDirs: string[] = [];

function mkTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dm-agy-unit-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows 句柄释放兜底 */ }
  }
});

describe('Antigravity 版本解析与环境隔离', () => {
  it('正确解析多种格式的 agy 版本号并执行 >= 1.5.31 门禁', () => {
    expect(parseAgyVersion('1.5.31')).toEqual([1, 5, 31]);
    expect(parseAgyVersion('v1.5.32')).toEqual([1, 5, 32]);
    expect(parseAgyVersion('agy_acp_server_1.6.0')).toEqual([1, 6, 0]);
    expect(isAgyVersionSupported('1.5.31')).toBe(true);
    expect(isAgyVersionSupported('agy 1.5.32-beta.1')).toBe(true);
    expect(isAgyVersionSupported('1.5.30')).toBe(false);
    expect(isAgyVersionSupported('v1.5.7')).toBe(false);
    expect(isAgyVersionSupported('')).toBe(false);
    expect(formatAgyVersionTooLowMessage('1.5.30')).toContain('1.5.31');
  });

  it('buildAgyEnv 剥离全部 DESKMINIS_*、6 个 Google/Vertex 变量与 Electron 的两个变量并禁用自动更新', () => {
    const env = buildAgyEnv({
      PATH: '/usr/bin',
      DESKMINIS_AUTH_TOKEN: 'secret-token',
      deskminis_custom: '1',
      GEMINI_API_KEY: 'gk-1',
      GOOGLE_API_KEY: 'gk-2',
      GOOGLE_APPLICATION_CREDENTIALS: '/tmp/sa.json',
      GOOGLE_GENAI_USE_VERTEXAI: 'true',
      GOOGLE_CLOUD_PROJECT: 'proj',
      GOOGLE_CLOUD_LOCATION: 'us-central1',
      ELECTRON_RUN_AS_NODE: '1',
      CHROME_CRASHPAD_PIPE_NAME: '\\\\.\\pipe\\crashpad_1',
    });
    expect(Object.keys(env).some(k => k.toUpperCase().startsWith('DESKMINIS_'))).toBe(false);
    // 不然 agy 拉起的 Antigravity 桌面应用会以 Node 模式启动、登录窗口出不来
    expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(env.CHROME_CRASHPAD_PIPE_NAME).toBeUndefined();
    for (const k of STRIPPED_GOOGLE_ENV_KEYS) {
      expect(env[k]).toBeUndefined();
    }
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(env.PATH).toBe('/usr/bin');
  });

  it('resolveAgyBinary 按 PATH -> LOCALAPPDATA -> 手工配置路径顺序查找', () => {
    const root = mkTmp();
    const pathDir = join(root, 'path-bin');
    const localApp = join(root, 'localapp');
    const manualFile = join(root, 'manual', 'agy.exe');
    mkdirSync(pathDir, { recursive: true });
    mkdirSync(join(localApp, 'agy', 'bin'), { recursive: true });
    mkdirSync(join(root, 'manual'), { recursive: true });
    writeFileSync(manualFile, 'fake');
    if (process.platform !== 'win32') chmodSync(manualFile, 0o755);

    // 1. 全未命中 → 回落到手工配置路径
    const hitManual = resolveAgyBinary({
      configuredPath: manualFile,
      env: { PATH: pathDir, LOCALAPPDATA: localApp },
      platform: process.platform,
    });
    expect(hitManual).toEqual({
      found: true,
      command: manualFile,
      argsPrefix: [],
      source: 'configured',
    });

    // 2. Windows LOCALAPPDATA 命中优先于手工配置
    const localExe = join(localApp, 'agy', 'bin', 'agy.exe');
    writeFileSync(localExe, 'fake');
    const hitLocal = resolveAgyBinary({
      configuredPath: manualFile,
      env: { PATH: pathDir, LOCALAPPDATA: localApp },
      platform: 'win32',
    });
    expect(hitLocal).toEqual({
      found: true,
      command: localExe,
      argsPrefix: [],
      source: 'localappdata',
    });

    // 3. PATH 命中优先于 LOCALAPPDATA 与手工配置
    const pathExe = join(pathDir, process.platform === 'win32' ? 'agy.exe' : 'agy');
    writeFileSync(pathExe, 'fake');
    if (process.platform !== 'win32') chmodSync(pathExe, 0o755);
    const hitPath = resolveAgyBinary({
      configuredPath: manualFile,
      env: { PATH: pathDir, LOCALAPPDATA: localApp },
      platform: process.platform,
    });
    expect(hitPath).toEqual({
      found: true,
      command: pathExe,
      argsPrefix: [],
      source: 'path',
    });

    // 4. 三处都找不到给出明确指引
    const miss = resolveAgyBinary({
      configuredPath: join(root, 'missing-agy'),
      env: { PATH: join(root, 'empty-dir'), LOCALAPPDATA: join(root, 'empty-local') },
      platform: process.platform,
    });
    expect(miss.found).toBe(false);
    expect(miss.reason).toContain('找不到 Antigravity CLI');
  });
});

describe('ACP 协议映射、配置项兼容与权限桥', () => {
  it('parseConfigOptions 同时兼容扁平与分组选项，以及 id/configId 两种字段名', () => {
    const parsed = parseConfigOptions([
      {
        id: 'mode',
        name: '模式',
        currentValue: 'auto',
        options: [{ value: 'auto', name: '自动' }, { value: 'default', name: '默认' }],
      },
      {
        configId: 'model',
        name: '模型',
        currentValue: 'gemini-2.5-pro',
        options: [
          { group: 'g1', name: 'Gemini', options: [{ value: 'gemini-2.5-pro', name: '2.5 Pro' }] },
          { groupId: 'g2', name: 'Claude', options: [{ value: 'claude-sonnet-4', name: 'Sonnet 4' }] },
        ],
      },
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe('mode');
    expect(parsed[0].options.map(o => o.value)).toEqual(['auto', 'default']);
    expect(parsed[1].id).toBe('model');
    expect(parsed[1].options).toEqual([
      { value: 'gemini-2.5-pro', name: '2.5 Pro', group: 'g1', groupName: 'Gemini' },
      { value: 'claude-sonnet-4', name: 'Sonnet 4', group: 'g2', groupName: 'Claude' },
    ]);
  });

  it('translateAcpError 将 -32000 译为稳定未登录文案与错误码', () => {
    const err = translateAcpError(new AcpRpcError(-32000, 'Authentication required'));
    expect(err.code).toBe(ANTIGRAVITY_ERROR_CODES.authRequired);
    expect(err.message).toBe(ANTIGRAVITY_NOT_LOGGED_IN_MESSAGE);
  });

  it('agyPathToLocal 只在 Windows 上去掉 agy 报的 /C:/ 开头的斜杠', () => {
    expect(agyPathToLocal('/C:/Users/a/b.txt', 'win32')).toBe('C:/Users/a/b.txt');
    expect(agyPathToLocal('/d:\\x\\y.txt', 'win32')).toBe('d:\\x\\y.txt');
    expect(agyPathToLocal('C:\\Users\\a.txt', 'win32')).toBe('C:\\Users\\a.txt');
    expect(agyPathToLocal('/C:/Users/a/b.txt', 'linux')).toBe('/C:/Users/a/b.txt');
    expect(agyPathToLocal('/home/a/b.txt', 'linux')).toBe('/home/a/b.txt');
  });

  it('presetToAgyMode 仅在 plan 档传 plan，其余传 default', () => {
    expect(presetToAgyMode('plan')).toBe('plan');
    expect(presetToAgyMode('ask')).toBe('default');
    expect(presetToAgyMode('session')).toBe('default');
    expect(presetToAgyMode('full')).toBe('default');
  });

  it('mapAcpPermissionRequest 识别 MCP 工具且 pickAcpPermissionOutcome 绝不回 allow_always', () => {
    const mcpByPrefix = mapAcpPermissionRequest({
      toolCall: { name: 'mcp_weather_forecast', title: '查天气', kind: 'other', _meta: { serverName: 'weather' } },
    }, 's1');
    expect(mcpByPrefix.kind).toBe('mcp');
    expect(mcpByPrefix.detail).toBe('weather');

    const mcpByMeta = mapAcpPermissionRequest({
      toolCall: { name: 'call_mcp_tool', title: '外部工具', kind: 'other', _meta: { is_mcp_tool_call: true } },
    }, 's1');
    expect(mcpByMeta.kind).toBe('mcp');

    const shellReq = mapAcpPermissionRequest({
      toolCall: { name: 'run', title: '列目录', kind: 'execute', rawInput: { command: 'ls -la' } },
    }, 's1');
    expect(shellReq.kind).toBe('shell');
    expect(shellReq.detail).toBe('ls -la');

    const opts = [
      { optionId: 'always-1', kind: 'allow_always' },
      { optionId: 'once-1', kind: 'allow_once' },
      { optionId: 'deny-1', kind: 'reject_once' },
    ];
    expect(pickAcpPermissionOutcome(opts, 'allow')).toEqual({ outcome: 'selected', optionId: 'once-1' });
    expect(pickAcpPermissionOutcome(opts, 'deny')).toEqual({ outcome: 'selected', optionId: 'deny-1' });
    expect(pickAcpPermissionOutcome(opts, 'cancel')).toEqual({ outcome: 'cancelled' });
  });
});

describe('附件映射、file:// URI 与 16k 历史拼接', () => {
  it('正确将图片、PDF、<=1MiB UTF-8 文本与超大/二进制文件转换为对应 ACP 内容块', () => {
    const dir = mkTmp();
    writeFileSync(join(dir, 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    writeFileSync(join(dir, 'doc.pdf'), Buffer.from('%PDF-1.4\n', 'utf8'));
    writeFileSync(join(dir, 'notes.md'), '# hello 中文\n', 'utf8');
    writeFileSync(join(dir, 'huge.txt'), 'a'.repeat(1024 * 1024 + 16), 'utf8');
    writeFileSync(join(dir, 'bin.dat'), Buffer.from([0x00, 0x01, 0xff, 0xfe]));

    expect(toFileUri(join(dir, 'notes.md'))).toMatch(/^file:\/\/\//);

    const blocks = buildAcpPromptBlocks({
      text: '请分析附件',
      historyPrefix: '历史摘要前缀',
      attachmentsDir: dir,
      attachments: ['attachments/pic.png', 'attachments/doc.pdf', 'attachments/notes.md', 'attachments/huge.txt', 'attachments/bin.dat'],
      attachmentNames: { 'attachments/pic.png': '截图.png' },
    });

    expect(blocks[0]).toEqual({ type: 'text', text: '历史摘要前缀' });
    expect(blocks[1]).toEqual({ type: 'text', text: '请分析附件' });
    expect(blocks[2]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(blocks[3]).toMatchObject({ type: 'resource', resource: { mimeType: 'application/pdf' } });
    expect((blocks[3] as any).resource.blob).toBe(Buffer.from('%PDF-1.4\n', 'utf8').toString('base64'));
    expect(blocks[4]).toMatchObject({ type: 'resource', resource: { mimeType: 'text/plain', text: '# hello 中文\n' } });
    expect(blocks[5]).toMatchObject({ type: 'text' });
    expect((blocks[5] as any).text).toContain('huge.txt');
    expect(blocks[6]).toMatchObject({ type: 'text' });
    expect((blocks[6] as any).text).toContain('bin.dat');
  });

  it('buildHistoryPrefix 在 token 超限时从最新往旧截断，不超过 16k 预算', () => {
    const hugeChunk = '这是历史消息内容，用于估算 token 预算控制。'.repeat(25);
    const msgs = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? ('user' as const) : ('assistant' as const),
      parts: [{ type: 'text' as const, value: `MSG-${i}:${hugeChunk}` }],
    }));
    const prefix = buildHistoryPrefix(msgs, 1500);
    expect(prefix).toBeDefined();
    expect(prefix!).toContain('MSG-29:');
    expect(prefix!).not.toContain('MSG-0:');
  });
});

describe('AntigravitySessionStore 与 AcpClient 低层行为', () => {
  it('AntigravitySessionStore upsert / clearAgySessionId 行为一致', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const store = new AntigravitySessionStore(db, () => 100);
    store.upsert('s1', { agySessionId: 'agy-1', selectedModel: 'gemini-2.5-pro', thoughtLevel: 'high', lastMode: 'default' });
    expect(store.get('s1')?.agySessionId).toBe('agy-1');

    store.clearAgySessionId('s1');
    const cleared = store.get('s1');
    expect(cleared?.agySessionId).toBeNull();
    expect(cleared?.selectedModel).toBe('gemini-2.5-pro');
    expect(cleared?.thoughtLevel).toBe('high');

    db.close();
  });

  it('AcpClient 在服务端版本 < 1.5.31 时拒绝握手并关闭进程', async () => {
    const dir = mkTmp();
    const client = new AcpClient({
      sessionId: 's-ver',
      cwd: dir,
      overrides: {
        command: process.execPath,
        argsPrefix: [FAKE_AGENT],
        env: { ELECTRON_RUN_AS_NODE: '1', FAKE_AGY_VERSION: '1.5.30' },
      },
    });
    await client.start();
    await expect(client.initialize()).rejects.toThrow('1.5.31');
    expect(client.isAlive).toBe(false);
  });

  it('AcpClient 优雅关闭按顺序发 session/close 再关 stdin 并干净退出', async () => {
    const dir = mkTmp();
    const logFile = join(dir, 'agent.ndjson');
    const stateFile = join(dir, 'state.json');
    const client = new AcpClient({
      sessionId: 's-close',
      cwd: dir,
      overrides: {
        command: process.execPath,
        argsPrefix: [FAKE_AGENT],
        env: { ELECTRON_RUN_AS_NODE: '1', FAKE_AGY_LOG: logFile, FAKE_AGY_STATE: stateFile },
      },
    });
    await client.start();
    await client.initialize();
    const started = await client.newSession(dir);
    await client.close(started.sessionId);
    expect(client.isAlive).toBe(false);

    const entries = (await import('node:fs')).readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const closeIdx = entries.findIndex(e => e.type === 'rpc' && e.method === 'session/close');
    const eofIdx = entries.findIndex(e => e.type === 'stdin-eof');
    expect(closeIdx).toBeGreaterThanOrEqual(0);
    expect(eofIdx).toBeGreaterThan(closeIdx);
  });
});
