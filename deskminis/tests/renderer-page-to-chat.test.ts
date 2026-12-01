/** 管理页里「打开一个会话」的入口，点完要回到对话页。
 *
 *  view 是 AppShell 的本地状态，store 换了会话它不会跟着变：页面自己不发 view 事件的话，会话在背后
 *  打开了，人还停在原来那一页，看起来像按钮没反应。搜索页一直是发的；定时任务页「打开最近一次会话」
 *  和助手页「用它开一个会话」以前没发。这里真跑两页的 setup，看它们调了 store 之后有没有把人带回去。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const { _rpcCall, _rpcOn, _handlers, _rpcLost, _rpcConnect } = vi.hoisted(() => {
  const handlers = new Map<string, (params: any) => unknown>();
  return { _rpcCall: vi.fn(), _rpcOn: vi.fn((method: string, handler: (params: any) => unknown) => { handlers.set(method, handler); }), _handlers: handlers, _rpcLost: vi.fn(), _rpcConnect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: _rpcCall, on: _rpcOn, onLost: _rpcLost, connect: _rpcConnect } }));

import fs from 'node:fs';
import path from 'node:path';
import { effectScope } from 'vue';
import { useChat } from '../src/renderer/src/stores/chat';
import { resetStoreRpc, deferred } from './renderer-store-fixture';
import { runSetup } from './sfc-setup';

const ui = (name: string): string => path.join(__dirname, '../src/renderer/src/ui', name);

beforeEach(() => { resetStoreRpc({ call: _rpcCall, on: _rpcOn, handlers: _handlers, lost: _rpcLost, connect: _rpcConnect }); });
afterEach(() => { vi.restoreAllMocks(); });

describe('管理页打开会话后回到对话页', () => {
  it('助手页「用它开一个会话」：会话建好之后才发 view=chat，没建好不先切走', async () => {
    const chat = useChat();
    const gate = deferred<void>();
    const create = vi.spyOn(chat, 'newSessionWithAssistant').mockImplementation(() => gate.promise);
    const emit = vi.fn();
    const scope = effectScope();
    const { bindings } = await runSetup<{ startWith(id: string): Promise<void> }>(ui('StageAssistants.vue'), {}, scope, { emit });
    const done = bindings.startWith('A1');
    expect(create.mock.calls).toEqual([['A1']]);
    expect(emit).not.toHaveBeenCalled();
    gate.resolve();
    await done;
    expect(emit.mock.calls).toEqual([['view', 'chat']]);
    scope.stop();
  });

  it('助手页：会话没建起来就留在原页（错误照旧抛给调用方）', async () => {
    const chat = useChat();
    vi.spyOn(chat, 'newSessionWithAssistant').mockRejectedValue(new Error('建不了'));
    const emit = vi.fn();
    const scope = effectScope();
    const { bindings } = await runSetup<{ startWith(id: string): Promise<void> }>(ui('StageAssistants.vue'), {}, scope, { emit });
    await expect(bindings.startWith('A1')).rejects.toThrow('建不了');
    expect(emit).not.toHaveBeenCalled();
    scope.stop();
  });

  it('定时任务页「打开最近一次会话」：打开那个会话，并发 view=chat', async () => {
    const chat = useChat();
    const open = vi.spyOn(chat, 'open').mockResolvedValue(undefined);
    const emit = vi.fn();
    const scope = effectScope();
    const { bindings } = await runSetup<{ openLast(id: string): void }>(ui('StageCron.vue'), {}, scope, { emit });
    bindings.openLast('S9');
    expect(open.mock.calls).toEqual([['S9']]);
    expect(emit.mock.calls).toEqual([['view', 'chat']]);
    scope.stop();
  });

  it('模板把按钮接到这两个函数上，AppShell 接住两页的 view 事件', () => {
    const read = (name: string): string => fs.readFileSync(ui(name), 'utf8').replace(/\r\n/g, '\n');
    expect(read('StageAssistants.vue')).toMatch(/title="用它开一个会话"[^>]*@click="startWith\(a\.id\)"/);
    expect(read('StageCron.vue')).toMatch(/<button v-if="j\.lastSessionId"[^>]*@click="openLast\(j\.lastSessionId!\)">\s*<UiIcon[^>]*\/>打开最近一次会话/);
    const shell = read('AppShell.vue');
    expect(shell).toMatch(/<StageCron v-else-if="view === 'cron'" @view="v => \(view = v\)" \/>/);
    expect(shell).toMatch(/<StageAssistants v-else-if="view === 'assistants'" @view="v => \(view = v\)" \/>/);
  });
});
