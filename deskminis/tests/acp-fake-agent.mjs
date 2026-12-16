// 零外部依赖 ACP 测试替身脚本：仅用 Node 内置模块模拟 `agy --version`、`agy login --status` 与 `agy acp` 双向 JSON-RPC。
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const logFile = process.env.FAKE_AGY_LOG || '';
const stateFile = process.env.FAKE_AGY_STATE || '';
const versionStr = process.env.FAKE_AGY_VERSION || '1.5.31';

function readState() {
  if (!stateFile) return { loggedIn: process.env.FAKE_AGY_AUTH !== '0', seq: 0, sessions: {} };
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8'));
  } catch {
    return { loggedIn: process.env.FAKE_AGY_AUTH !== '0', seq: 0, sessions: {} };
  }
}

function writeState(next) {
  if (!stateFile) return;
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
}

function appendLog(entry) {
  if (!logFile) return;
  try {
    mkdirSync(dirname(logFile), { recursive: true });
    appendFileSync(logFile, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, 'utf8');
  } catch { /* 测试日志容错 */ }
}

function capturedEnvSnapshot() {
  const keys = Object.keys(process.env);
  return {
    deskminisKeys: keys.filter(k => k.toUpperCase().startsWith('DESKMINIS_')),
    strippedGoogleKeysPresent: [
      'GEMINI_API_KEY',
      'GOOGLE_API_KEY',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'GOOGLE_GENAI_USE_VERTEXAI',
      'GOOGLE_CLOUD_PROJECT',
      'GOOGLE_CLOUD_LOCATION',
    ].filter(k => Object.prototype.hasOwnProperty.call(process.env, k)),
    disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
  };
}

const cliArgs = process.argv.slice(2);
appendLog({ type: 'spawn', argv: cliArgs, env: capturedEnvSnapshot() });

if (cliArgs[0] === '--version') {
  process.stdout.write(`${versionStr}\n`);
  process.exit(0);
}

if (cliArgs[0] === 'login' && cliArgs[1] === '--status') {
  const st = readState();
  if (st.loggedIn) {
    process.stdout.write('Logged in as veron@example.com\n');
    process.exit(0);
  } else {
    process.stderr.write('Not logged in\n');
    process.exit(1);
  }
}

if (cliArgs[0] !== 'acp') {
  process.stderr.write(`Unknown subcommand: ${cliArgs.join(' ')}\n`);
  process.exit(2);
}

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeConfigOptions(sessionCfg) {
  const grouped = process.env.FAKE_AGY_MODEL_SHAPE === 'grouped';
  const modelOptions = grouped
    ? [
        {
          group: 'gemini',
          name: 'Gemini 系列',
          options: [
            { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
        {
          groupId: 'claude',
          name: 'Claude 系列',
          options: [
            { value: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
          ],
        },
      ]
    : [
        { value: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        { value: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      ];

  return [
    {
      id: 'mode',
      name: '权限模式',
      category: 'mode',
      currentValue: sessionCfg.mode,
      options: [
        { value: 'auto', name: '自动' },
        { value: 'default', name: '默认询问' },
        { value: 'plan', name: '只读规划' },
      ],
    },
    {
      configId: 'model',
      name: '模型',
      category: 'model',
      currentValue: sessionCfg.model,
      options: modelOptions,
    },
    {
      id: 'thought_level',
      name: '思考深度',
      category: 'thought_level',
      currentValue: sessionCfg.thoughtLevel,
      options: [
        { value: 'low', name: '低' },
        { value: 'medium', name: '中' },
        { value: 'high', name: '高' },
      ],
    },
  ];
}

let lineBuf = Buffer.alloc(0);
let nextServerReqId = 1;
const pendingServerReqs = new Map();
const liveSessions = new Map();
let activePromptCancel = null;
/** 正在等插话的回合（按会话）：回合进行中再来一条 session/prompt 就交给它（照 agy：把前一条以 end_turn 答掉，在新的那条下继续这一轮） */
const steerableTurns = new Map();

function waitForSteer(sessionId, ms) {
  return new Promise(resolve => {
    const t = setTimeout(() => { steerableTurns.delete(sessionId); resolve(null); }, ms);
    steerableTurns.set(sessionId, (rpcId, text) => {
      clearTimeout(t);
      steerableTurns.delete(sessionId);
      appendLog({ type: 'steer-accepted', text });
      resolve({ rpcId, text });
    });
  });
}

function askClientPermission(sessionId, toolCall, options) {
  const id = `srv-perm-${nextServerReqId++}`;
  return new Promise(resolve => {
    pendingServerReqs.set(id, resolve);
    send({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId, toolCall, options },
    });
  });
}

function sendUpdate(sessionId, update) {
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId, update },
  });
}

function delay(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function handlePrompt(rpcId, params) {
  const sessionId = params.sessionId;
  const blocks = Array.isArray(params.prompt) ? params.prompt : [];
  const joinedText = blocks.filter(b => b && b.type === 'text').map(b => String(b.text || '')).join('\n');
  const st = readState();
  const sess = liveSessions.get(sessionId) || { mode: 'auto', model: 'gemini-2.5-pro', thoughtLevel: 'medium' };

  if (!st.loggedIn) {
    send({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: 'Authentication required' } });
    return;
  }

  const steerable = steerableTurns.get(sessionId);
  if (steerable) {
    steerable(rpcId, joinedText);
    return;
  }

  let cancelled = false;
  let forceHang = process.env.FAKE_AGY_WAIT_CANCEL === 'hang' || joinedText.includes('[HANG_CANCEL]');
  let cancelResolve;
  const cancelPromise = new Promise(r => { cancelResolve = r; });

  activePromptCancel = () => {
    if (forceHang) return;
    cancelled = true;
    cancelResolve?.();
  };

  try {
    if (joinedText.includes('[STREAM_THINK]')) {
      sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '先思考一下，' } });
      sendUpdate(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '准备作答。' } });
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好，' } });
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这是流式正文。' } });
      sendUpdate(sessionId, { sessionUpdate: 'usage_update', used: 1234, size: 100000 });
      sendUpdate(sessionId, { sessionUpdate: 'session_info_update', title: '流式测试会话标题' });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    if (joinedText.includes('[TOOL_AND_PLAN]')) {
      sendUpdate(sessionId, {
        sessionUpdate: 'plan',
        entries: [
          { content: '分析需求', status: 'completed' },
          { content: '修改代码', status: 'in_progress' },
          { content: '运行第二项并行（应被折回 pending）', status: 'in_progress' },
        ],
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-1',
        name: 'read_file',
        title: '读取 README',
        kind: 'read',
        status: 'in_progress',
        rawInput: { path: 'README.md' },
      });
      await delay(15);
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '文件共 10 行' } }],
      });
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '工具与计划已执行完毕。' } });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    if (joinedText.includes('[PERM_SHELL]') || joinedText.includes('[PERM_MCP]') || joinedText.includes('[PERM_EDIT]')) {
      const isMcp = joinedText.includes('[PERM_MCP]');
      const isEdit = joinedText.includes('[PERM_EDIT]');
      const toolCall = isMcp
        ? {
            toolCallId: 'tc-perm-mcp',
            name: 'mcp_weather_forecast',
            title: '查询天气 MCP',
            kind: 'other',
            rawInput: { city: 'Shanghai' },
            _meta: { is_mcp_tool_call: true, serverName: 'weather' },
          }
        : isEdit
        ? {
            toolCallId: 'tc-perm-edit',
            name: 'edit_file',
            title: '写入配置',
            kind: 'edit',
            locations: [{ path: '/tmp/perm-target.txt' }],
            rawInput: { path: '/tmp/perm-target.txt' },
          }
        : {
            toolCallId: 'tc-perm-shell',
            name: 'run_command',
            title: '执行测试命令',
            kind: 'execute',
            rawInput: { command: 'echo hello-acp' },
          };

      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: toolCall.toolCallId,
        name: toolCall.name,
        title: toolCall.title,
        kind: toolCall.kind,
        status: 'pending',
        rawInput: toolCall.rawInput,
      });

      const outcome = await askClientPermission(sessionId, toolCall, [
        { optionId: 'allow_always', name: '总是允许', kind: 'allow_always' },
        { optionId: 'allow_once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
      ]);
      appendLog({ type: 'perm-outcome', toolCallId: toolCall.toolCallId, outcome });

      const allowedOk = outcome && outcome.outcome === 'selected' && outcome.optionId === 'allow_once';
      if (outcome && outcome.outcome === 'cancelled') {
        send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'cancelled' } });
        return;
      }
      sendUpdate(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: toolCall.toolCallId,
        status: allowedOk ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: allowedOk ? 'PERMISSION_GRANTED' : 'PERMISSION_DENIED' } }],
      });
      sendUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: allowedOk ? '已获得授权并完成。' : '未获授权，跳过执行。' },
      });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    if (joinedText.includes('[CHECKPOINT_DIFF]')) {
      const targetMatch = /target=([^\s\n]+)/.exec(joinedText);
      const newMatch = /created=([^\s\n]+)/.exec(joinedText);
      const outsideMatch = /outside=([^\s\n]+)/.exec(joinedText);
      // 真 agy 在 Windows 上报的路径是 /C:/Users/... 这种写法
      const agyPath = (p) => (process.platform === 'win32' ? `/${p.replace(/\\/g, '/')}` : p);
      if (targetMatch && newMatch) {
        const modPath = targetMatch[1];
        const newPath = newMatch[1];
        const oldDisk = readFileSync(modPath, 'utf8');
        const nextDisk = `${oldDisk}edited-by-agy\r\n`;
        writeFileSync(modPath, nextDisk, 'utf8');
        writeFileSync(newPath, 'brand-new-file\n', 'utf8');

        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-diff-1',
          name: 'replace_file',
          title: '编辑既有文件',
          kind: 'edit',
          status: 'in_progress',
          locations: [{ path: agyPath(modPath) }],
          rawInput: { path: modPath },
        });
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-diff-1',
          status: 'completed',
          // 刻意传 LF diff 来测试对磁盘 CRLF 原文的对齐能力
          content: [{
            type: 'diff',
            path: agyPath(modPath),
            oldText: oldDisk.replace(/\r\n/g, '\n'),
            newText: nextDisk.replace(/\r\n/g, '\n'),
          }],
        });

        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-diff-2',
          name: 'write_file',
          title: '新建文件',
          kind: 'edit',
          status: 'in_progress',
          locations: [{ path: agyPath(newPath) }],
          rawInput: { path: newPath },
        });
        sendUpdate(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-diff-2',
          status: 'completed',
          content: [{
            type: 'diff',
            path: agyPath(newPath),
            oldText: null,
            newText: 'brand-new-file\n',
          }],
        });
        if (outsideMatch) {
          // 工作区外的写入（agy 自己的计划文件之类）
          writeFileSync(outsideMatch[1], 'agy-own-plan\n', 'utf8');
          sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-diff-3', name: 'write_file', title: '写计划', kind: 'edit', status: 'in_progress' });
          sendUpdate(sessionId, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc-diff-3',
            status: 'completed',
            content: [{ type: 'diff', path: agyPath(outsideMatch[1]), oldText: null, newText: 'agy-own-plan\n' }],
          });
        }
      }
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '文件修改完成。' } });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    if (joinedText.includes('[WAIT_CANCEL]')) {
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '取消前的部分正文' } });
      if (joinedText.includes('[WITH_PERM]')) {
        void askClientPermission(sessionId, {
          toolCallId: 'tc-cancel-perm',
          name: 'run_command',
          title: '等待取消的权限',
          kind: 'execute',
          rawInput: { command: 'sleep 10' },
        }, [
          { optionId: 'allow_once', name: '允许', kind: 'allow_once' },
          { optionId: 'reject_once', name: '拒绝', kind: 'reject_once' },
        ]).then(outcome => {
          appendLog({ type: 'cancel-perm-outcome', outcome });
        });
      }
      await Promise.race([cancelPromise, delay(60_000)]);
      if (cancelled) {
        send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'cancelled' } });
      }
      return;
    }

    if (joinedText.includes('[TOOL_UNREPORTED]')) {
      // 工具开始后 agy 没再回报它的结果，回合就结束了
      sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-lost', title: '后台任务', kind: 'execute', status: 'in_progress', rawInput: { command: 'serve' } });
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台任务已启动。' } });
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    if (joinedText.includes('[STEER_SLOW]') || joinedText.includes('[STEER_TOOL]')) {
      if (joinedText.includes('[STEER_TOOL]')) {
        // 工具在跑的这段时间里插话到达：客户端不能把补充插在 toolUse 与 toolResult 之间
        sendUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tc-steer', title: '跑一会儿的命令', kind: 'execute', status: 'in_progress', rawInput: { command: 'sleep 1' } });
        const early = waitForSteer(sessionId, 400);
        const steerDuringTool = await early;
        if (steerDuringTool) appendLog({ type: 'steer-during-tool' });
        sendUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-steer', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '命令跑完了' } }] });
        if (steerDuringTool) {
          send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
          send({ jsonrpc: '2.0', id: steerDuringTool.rpcId, result: { stopReason: 'end_turn' } });
          return;
        }
      }
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一段未带补充的回答。' } });
      sendUpdate(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 100000 });
      const steer = await waitForSteer(sessionId, 3000);
      if (!steer) {
        send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
        return;
      }
      send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
      sendUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `已按补充调整：${steer.text}` } });
      sendUpdate(sessionId, { sessionUpdate: 'usage_update', used: 20, size: 100000 });
      send({ jsonrpc: '2.0', id: steer.rpcId, result: { stopReason: 'end_turn' } });
      return;
    }

    // 默认回复：回显当前配置与收到的文本摘要，不推 session_info_update（供标题兜底与历史验证）
    sendUpdate(sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `mode=${sess.mode};model=${sess.model};thought=${sess.thoughtLevel};echo=${joinedText}` },
    });
    send({ jsonrpc: '2.0', id: rpcId, result: { stopReason: 'end_turn' } });
  } finally {
    activePromptCancel = null;
  }
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const hasId = 'id' in msg && msg.id !== undefined && msg.id !== null;
  const hasMethod = typeof msg.method === 'string';

  if (hasMethod) {
    appendLog({
      type: 'rpc',
      hasId,
      method: msg.method,
      params: msg.params,
    });
  }

  // 客户端对我们 permission 请求的回包
  if (hasId && !hasMethod) {
    const res = pendingServerReqs.get(msg.id);
    if (res) {
      pendingServerReqs.delete(msg.id);
      res(msg.result ? msg.result.outcome : { outcome: 'cancelled' });
    }
    return;
  }

  // 客户端通知（无 id）
  if (hasMethod && !hasId) {
    if (msg.method === 'session/cancel') {
      activePromptCancel?.();
    }
    return;
  }

  // 客户端请求（有 id 也有 method）
  const rpcId = msg.id;
  const method = msg.method;
  const params = msg.params || {};

  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy', title: 'Antigravity CLI', version: versionStr },
        agentCapabilities: {},
        authMethods: [{ id: 'oauth-personal', name: 'Google OAuth' }],
      },
    });
    return;
  }

  if (method === 'authenticate') {
    const st = readState();
    st.loggedIn = true;
    writeState(st);
    send({ jsonrpc: '2.0', id: rpcId, result: {} });
    return;
  }

  if (method === 'session/new') {
    const st = readState();
    if (!st.loggedIn) {
      send({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    st.seq = (st.seq || 0) + 1;
    const sessionId = `agy-sess-${st.seq}`;
    const cfg = { mode: 'auto', model: 'gemini-2.5-pro', thoughtLevel: 'medium' };
    st.sessions = st.sessions || {};
    st.sessions[sessionId] = { cwd: params.cwd, ...cfg };
    writeState(st);
    liveSessions.set(sessionId, cfg);
    send({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        sessionId,
        configOptions: makeConfigOptions(cfg),
      },
    });
    sendUpdate(sessionId, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description: '查看用量' }] });
    return;
  }

  if (method === 'session/resume') {
    const st = readState();
    if (!st.loggedIn) {
      send({ jsonrpc: '2.0', id: rpcId, error: { code: -32000, message: 'Authentication required' } });
      return;
    }
    const targetId = params.sessionId;
    if (process.env.FAKE_AGY_RESUME_FAIL === '1' || !st.sessions || !st.sessions[targetId]) {
      // 模拟真机探针结果：session/resume 找不到会话时返回 -32603
      send({ jsonrpc: '2.0', id: rpcId, error: { code: -32603, message: `Session ${targetId} not found` } });
      return;
    }
    const cfg = { ...st.sessions[targetId] };
    liveSessions.set(targetId, cfg);
    send({
      jsonrpc: '2.0',
      id: rpcId,
      result: {
        sessionId: targetId,
        configOptions: makeConfigOptions(cfg),
      },
    });
    return;
  }

  if (method === 'session/set_config_option') {
    const sessionId = params.sessionId;
    const cfg = liveSessions.get(sessionId) || { mode: 'auto', model: 'gemini-2.5-pro', thoughtLevel: 'medium' };
    if (params.configId === 'mode') cfg.mode = params.value;
    else if (params.configId === 'model') cfg.model = params.value;
    else if (params.configId === 'thought_level') cfg.thoughtLevel = params.value;
    liveSessions.set(sessionId, cfg);
    const st = readState();
    if (st.sessions && st.sessions[sessionId]) {
      st.sessions[sessionId] = { ...st.sessions[sessionId], ...cfg };
      writeState(st);
    }
    send({
      jsonrpc: '2.0',
      id: rpcId,
      result: { configOptions: makeConfigOptions(cfg) },
    });
    return;
  }

  if (method === 'session/prompt') {
    void handlePrompt(rpcId, params);
    return;
  }

  if (method === 'session/close') {
    liveSessions.delete(params.sessionId);
    send({ jsonrpc: '2.0', id: rpcId, result: {} });
    return;
  }

  send({ jsonrpc: '2.0', id: rpcId, error: { code: -32601, message: `Method not found: ${method}` } });
}

process.stdin.on('data', chunk => {
  lineBuf = Buffer.concat([lineBuf, chunk]);
  while (true) {
    const nl = lineBuf.indexOf(0x0a);
    if (nl === -1) break;
    const line = lineBuf.subarray(0, nl).toString('utf8').replace(/\r$/, '').trim();
    lineBuf = lineBuf.subarray(nl + 1);
    if (!line) continue;
    try {
      handleMessage(JSON.parse(line));
    } catch { /* 忽略畸形输入 */ }
  }
});

process.stdin.on('end', () => {
  appendLog({ type: 'stdin-eof' });
  setTimeout(() => process.exit(0), 10);
});
