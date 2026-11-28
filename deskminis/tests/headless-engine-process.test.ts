/** 阶段 1 的出口：不经 Electron、不开界面的引擎，在 Linux（macOS）上跑完一整轮带命令执行的对话，再按信号有序关停。
 *  起一个真的引擎进程（standalone 分支，不预加载假 parentPort，和用 Node 直接起的一样），经 RPC 配一个假模型端点、建会话。
 *  模型调 shell_execute 跑一条 bash 命令（带 $，不在只读白名单里，弹权限卡，这里批准），输出回到模型，模型作答，回合正常收尾。
 *  然后发 SIGTERM：以 0 退出（不是被信号打死），库里这一代记为 shutdown，跑过命令的 bash 和命令放到后台的进程都不留下。
 *  三种信号各自的接线（只在没有 parentPort 时挂、关停只走一次、先停同步再放锁）由 tests/main-shutdown-wiring.test.ts 按行为测。
 *  Windows 上 process.kill 给的是 TerminateProcess，没有可接的 SIGTERM；那里关停走主进程的 shutdown 消息，跳过。 */
import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, type } from 'node:os';
import { join } from 'node:path';
import { autoAllow, cardsOf, eventsOf, mockLlm, readDb, rpcClient, spawnEngine, waitFor, type Engine } from './run-ledger-fixture';

// 放一个 sleep 到后台：关停要连命令起的进程一起收走（bash 的进程组），不能只停 bash
const COMMAND = 'echo "stage1-$((6*7)) pid=$$"; uname -s; sleep 300 >/dev/null 2>&1 & echo "bg=$!"';

/** 进程还在（僵尸不算：引擎发完 SIGKILL 不等收尸就退出，它们归 1 号进程收，容器里的 1 号进程未必收尸）。同 shell-posix.test.ts。 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return true;
  return readFileSync(stat, 'utf8').replace(/^.*\) /s, '').split(' ')[0] !== 'Z';
}

describe.skipIf(process.platform === 'win32')('不开界面的引擎（真进程，没有 parentPort）', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dm-headless-'));
  let engine: Engine | undefined;
  let llm: Awaited<ReturnType<typeof mockLlm>> | undefined;
  afterAll(async () => {
    if (engine && engine.child.exitCode === null && engine.child.signalCode === null) engine.child.kill('SIGKILL');
    await llm?.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('一整轮带命令的对话：批准权限卡、命令输出回到模型、回合正常收尾；SIGTERM 后以 0 退出，这一代记为 shutdown，bash 与命令放到后台的进程都不留', async () => {
    llm = await mockLlm({ S1: [{ tools: [{ name: 'shell_execute', input: { command: COMMAND, tool_title: '跑一条命令' } }] }, { text: '命令跑完了' }] });
    engine = await spawnEngine(dataDir, {}, 60_000, { parentPort: false });
    const c = rpcClient(engine.port, engine.token);
    await c.ready;
    const ok = async (method: string, params: unknown): Promise<any> => {
      const r = await c.call(method, params);
      expect(r.error, method).toBeUndefined();
      return r.result;
    };
    const prov = await ok('provider.instances.create', { name: 'headless-mock', kind: 'ollama', baseUrl: llm.baseUrl, modelId: 'headless-mock' });
    await ok('provider.setDefault', { id: prov.id });
    const s = await ok('chat.sessions.create', {});
    autoAllow(c, new Set([s.id]));
    await ok('chat.prompt', { sessionId: s.id, text: '[[S1]] 跑一条命令' });
    await waitFor('回合收尾', () => eventsOf(c, s.id).some(e => e.kind === 'turnEnd'), 60_000);

    const events = eventsOf(c, s.id);
    expect(cardsOf(c, s.id).map(n => [n.params.req.kind, n.params.req.detail])).toEqual([['shell', COMMAND]]);
    const ran = events.find(e => e.kind === 'toolEnd');
    expect(ran?.success, JSON.stringify(events)).toBe(true);
    const out = /stage1-42 pid=(\d+)\r?\n(\S+)\r?\nbg=(\d+)/.exec(String(ran.output));
    expect(out, String(ran.output)).not.toBeNull();
    expect(out![2], 'uname -s').toBe(type());
    expect(JSON.stringify(llm.hitsOf('S1')[1]?.messages), '命令输出没交回模型').toContain('stage1-42');
    expect(events.filter(e => e.kind === 'textDelta').map(e => e.text).join('')).toContain('命令跑完了');
    expect(events.filter(e => e.kind === 'error')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: 'turnEnd', stopReason: 'endTurn' });
    const bash = Number(out![1]);
    const background = Number(out![3]);
    expect([alive(bash), alive(background)], '会话的 bash 是常驻的，后台的 sleep 还在跑').toEqual([true, true]);

    c.close();
    engine.child.kill('SIGTERM');
    expect(await engine.exited, engine.stderr()).toEqual({ code: 0, signal: null });
    expect(readDb(dataDir, 'SELECT epoch, close_kind FROM engine_instances')).toEqual([{ epoch: 1, close_kind: 'shutdown' }]);
    // 信号发出到进程真没了之间隔着调度，等一会儿再看
    await waitFor('bash 与它放到后台的 sleep 都没了', () => !alive(bash) && !alive(background), 5_000);
  }, 120_000);
});
