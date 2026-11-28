/** 阶段 1 第 2 步：没有 Electron 的 parentPort 时（纯 Node，或 ELECTRON_RUN_AS_NODE 起的引擎），SIGTERM 走有序关停。
 *  起一个真的引擎进程（不预加载假 parentPort），握手后发 SIGTERM：以 0 退出（不是被信号打死），库里这一代记为 shutdown，
 *  说明关停一路走到了封账。三种信号各自的接线（只在没有 parentPort 时挂、关停只走一次、先停同步再放锁）由
 *  tests/main-shutdown-wiring.test.ts 按行为测，这里只证明真进程里信号确实接上了。
 *  Windows 上 process.kill 给的是 TerminateProcess，没有可接的 SIGTERM；那里关停走主进程的 shutdown 消息，跳过。 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDb, spawnEngine, type Engine } from './run-ledger-fixture';

describe.skipIf(process.platform === 'win32')('没有 parentPort 的引擎收到 SIGTERM（真进程）', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dm-sigterm-'));
  let engine: Engine | undefined;
  afterAll(() => {
    if (engine && engine.child.exitCode === null && engine.child.signalCode === null) engine.child.kill('SIGKILL');
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('有序关停：以 0 退出，这一代记为 shutdown', async () => {
    engine = await spawnEngine(dataDir, {}, 60_000, { parentPort: false });
    engine.child.kill('SIGTERM');
    expect(await engine.exited, engine.stderr()).toEqual({ code: 0, signal: null });
    expect(readDb(dataDir, 'SELECT epoch, close_kind FROM engine_instances')).toEqual([{ epoch: 1, close_kind: 'shutdown' }]);
  }, 90_000);
});
