/** 桌面版引擎拿不到钥匙文件变量（DESKMINIS_VAULT_KEY_FILE）：它只给无界面运行用，桌面版的钥匙在凭据管理器里。
 *  外层环境里留着它时如果传下去，引擎会去那个文件里找钥匙，数据根里已有的密钥文件解不开就被搁置。
 *  做法同 tests/main-minisd-info.test.ts：用 electron 桩把 src/main/index.ts 真跑到握手完成，看 utilityProcess.fork 收到的 env。
 *  主进程模块每个 worker 只能 import 一次，所以单开一个文件。 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { bootMain, h } from './main-window-guard-harness';

vi.mock('electron', async () => (await import('./main-window-guard-harness')).fakeElectron());
vi.mock('electron-updater', async () => (await import('./main-window-guard-harness')).fakeElectronUpdater());

const saved = process.env.DESKMINIS_VAULT_KEY_FILE;
let restore = (): void => {};
beforeAll(async () => {
  process.env.DESKMINIS_VAULT_KEY_FILE = '/somewhere/headless-vault.key';
  restore = await bootMain({ rendererUrl: undefined });
}, 30_000);
afterAll(() => {
  restore();
  if (saved === undefined) delete process.env.DESKMINIS_VAULT_KEY_FILE; else process.env.DESKMINIS_VAULT_KEY_FILE = saved;
});

describe('fork minisd 时的环境变量', () => {
  it('外层环境里的 DESKMINIS_VAULT_KEY_FILE 不传给引擎，别的变量照样继承', () => {
    expect(h.forks).toHaveLength(1);
    const env = h.forks[0]?.env ?? {};
    expect(Object.keys(env)).not.toContain('DESKMINIS_VAULT_KEY_FILE');
    expect(env.PATH).toBe(process.env.PATH);
    expect(env.DESKMINIS_STANDALONE).toBe('1');
  });
});
