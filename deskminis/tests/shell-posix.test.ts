/** 非 Windows 上 shell_execute 的常驻驱动（bash，src/minisd/tools/shell.ts 的 DRIVER_BASH）：真起 bash。
 *  对应 tests/shell.test.ts 里只在 Windows 上跑的 PowerShell 那几例：哨兵协议、退出码、cd 与环境变量跨命令持久、stderr 并入、
 *  超时与中断，再加 bash 这边特有的两件：命令读不到驱动的命令通道（stdin 是 /dev/null），
 *  驱动自成进程组，超时、中断、释放时命令里起的后台进程一起结束（proc/win-exec.ts 的 killTree）。 */
import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeShellTool, PersistentShell, ShellManager } from '../src/minisd/tools/shell';

const shells: PersistentShell[] = [];
afterAll(() => { for (const s of shells) void s.dispose(); });
function mk(cwd = tmpdir(), env?: Record<string, string>, sysEnv?: NodeJS.ProcessEnv): PersistentShell {
  const s = new PersistentShell(cwd, env, sysEnv ? { sysEnv } : {});
  shells.push(s);
  return s;
}

/** 进程还在（僵尸不算：父进程没了之后容器里的 1 号进程未必收尸）。 */
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return true;
  return readFileSync(stat, 'utf8').replace(/^.*\) /s, '').split(' ')[0] !== 'Z';
}
async function gone(pid: number, ms = 3000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 20))) if (!alive(pid)) return true;
  return !alive(pid);
}

describe.skipIf(process.platform === 'win32')('PersistentShell（真实 bash）', () => {
  it('输出与退出码 0；中文原样', async () => {
    const r = await mk().run('echo 你好世界');
    expect(r).toMatchObject({ output: '你好世界', exitCode: 0 });
  });

  it('退出码穿透；多行命令照样执行', async () => {
    const s = mk();
    expect((await s.run('(exit 3)')).exitCode).toBe(3);
    expect((await s.run('false')).exitCode).toBe(1);
    expect((await s.run('for i in 1 2; do\n  echo "n$i"\ndone')).output).toBe('n1\nn2');
  });

  it('cd 与环境变量跨命令持久；location() 跟着当前目录走', async () => {
    const target = realpathSync(mkdtempSync(join(tmpdir(), 'dm-cd-')));
    const s = mk();
    expect(await s.location()).toBe(tmpdir());
    await s.run(`cd '${target}' && export DM_POSIX_X=42`);
    expect((await s.run('pwd')).output).toBe(target);
    expect((await s.run('echo "$DM_POSIX_X"')).output).toBe('42');
    expect(await s.location()).toBe(target);
  });

  it('stderr 并入输出；语法错也只是这条命令失败，驱动还在', async () => {
    const s = mk();
    expect((await s.run('echo ERRLINE >&2')).output).toBe('ERRLINE');
    const bad = await s.run('if then');
    expect(bad.exitCode).not.toBe(0);
    expect(bad.output).toMatch(/syntax error/);
    expect((await s.run('echo still-here')).output).toBe('still-here');
  });

  it('读 stdin 的命令拿到的是空输入，不吞后面的命令、不卡住', async () => {
    const s = mk();
    const r = await s.run('cat; read -r x; echo "read=$? x=[$x]"', 5000);
    expect(r).toMatchObject({ output: 'read=1 x=[]', exitCode: 0 });
    expect((await s.run('echo after')).output).toBe('after');
  });

  it('命令里 exit：驱动退出、这条命令以 129 收口，下一条命令在新驱动里跑', async () => {
    const s = mk();
    const r = await s.run('exit 5');
    expect(r.exitCode).toBe(129);
    expect(r.output).toContain('[shell 进程意外退出]');
    expect((await s.run('echo again')).output).toBe('again');
  });

  it('超时：连同命令里起的后台进程一起结束；下一条命令带「已重启」提示', async () => {
    const s = mk();
    const r = await s.run('sleep 30 & echo "bg=$!"; sleep 30', 1500);
    expect(r.exitCode).toBe(124);
    const bg = Number(/bg=(\d+)/.exec(r.output)?.[1]);
    expect(bg).toBeGreaterThan(0);
    expect(await gone(bg)).toBe(true);
    const next = await s.run('echo fresh');
    expect(next.output).toMatch(/^\[提示：shell 已重启[^\n]*\nfresh$/);
  }, 15000);

  it('中断（取消）与释放都结束整个进程组', async () => {
    const s = mk();
    const bg1 = Number((await s.run('sleep 30 >/dev/null & echo $!')).output);
    const pending = s.run('sleep 30');
    await new Promise(r => setTimeout(r, 200));
    s.interrupt();
    expect((await pending).exitCode).not.toBe(0);
    expect(await gone(bg1)).toBe(true);
    const bg2 = Number((await s.run('sleep 30 >/dev/null & echo $!')).output.split('\n').pop());
    expect(alive(bg2)).toBe(true);
    await s.dispose();
    expect(await gone(bg2)).toBe(true);
  }, 15000);

  it('会话级变量注入，DESKMINIS_* 不传给命令', async () => {
    const shells = new ShellManager({ sysEnv: { ...process.env, DESKMINIS_SECRET_HINT: 'x' } });
    try {
      const r = await shells.run('S1', tmpdir(), 'echo "id=$MINIS_CHAT_SESSION_ID hint=[$DESKMINIS_SECRET_HINT]"', 5000, { MINIS_CHAT_SESSION_ID: 'S1' });
      expect(r.output).toBe('id=S1 hint=[]');
    } finally {
      await shells.disposeAll();
    }
  });
});

describe('shell_execute 的说明按平台给', () => {
  it('Windows 上说 PowerShell，别的平台说 bash、没有终端', () => {
    const def = (platform: string) => makeShellTool(new ShellManager({ platform })).definition;
    expect(def('win32').description).toContain('长驻 PowerShell');
    expect((def('win32').parameters.command as { description: string }).description).toBe('PowerShell 命令，可多行');
    for (const p of ['linux', 'darwin']) {
      expect(def(p).description).toBe('在会话的长驻 bash 中执行命令。cwd 初始为会话工作区，cd 与环境变量跨命令持久。stderr 并入输出。没有终端，标准输入为空。');
      expect((def(p).parameters.command as { description: string }).description).toBe('bash 命令，可多行');
    }
  });
});
