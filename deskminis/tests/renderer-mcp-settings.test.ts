/** D6 渲染端守卫：McpSettings.vue 设置页 + SettingsModal 'mcp' section 接入 + chat store 五 action。
 *  .vue 不在 typecheck 覆盖内——读源文本锚点断言即源码守卫
 *  （MU6 血案：v-for 挂带 scoped 类名元素引发 renderList 抛错；MU5：scoped 类名撞车）。 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
const { _rpcCall, _rpcOn, _handlers, _rpcLost, _rpcConnect } = vi.hoisted(() => {
  const handlers = new Map<string, (params: any) => unknown>();
  return { _rpcCall: vi.fn(), _rpcOn: vi.fn((method: string, handler: (params: any) => unknown) => { handlers.set(method, handler); }), _handlers: handlers, _rpcLost: vi.fn(), _rpcConnect: vi.fn(async () => {}) };
});
vi.mock('../src/renderer/src/rpc', () => ({ rpc: { call: _rpcCall, on: _rpcOn, onLost: _rpcLost, connect: _rpcConnect } }));

import fs from 'node:fs';
import path from 'node:path';
import { useChat } from '../src/renderer/src/stores/chat';
import { resetStoreRpc, type Equal, type Chat } from './renderer-store-fixture';

const root = path.resolve(__dirname, '..');
const modal = fs.readFileSync(path.join(root, 'src/renderer/src/ui/StageSettings.vue'), 'utf8');
// 新组件尚不存在时给空串：让断言失败（红）而不是文件加载崩掉整组用例
const mcpPath = path.join(root, 'src/renderer/src/ui/settings/SecMcp.vue');
const mcp = fs.existsSync(mcpPath) ? fs.readFileSync(mcpPath, 'utf8') : '';

const _probe = { call: _rpcCall, on: _rpcOn, handlers: _handlers, lost: _rpcLost, connect: _rpcConnect };
// 每例使用新的真实 Pinia；RPC 桩只记调用与订阅，由用例放行应答。
beforeEach(() => { resetStoreRpc(_probe); });
afterEach(() => { vi.restoreAllMocks(); });

describe('D6 SettingsModal：mcp section 行级接入', () => {
  it("NAV 增 'mcp'（标题「MCP」）且排在技能之后；import 与 v-else-if 接线，其余 section 不动", () => {
    // T6e-3 重指：设置从模态（SettingsModal + section）换成舞台（StageSettings + sec），
    // 分节各自独立成 ui/settings/Sec*.vue。锚**这一节存在、接得进去、次序对**三件事。
    expect(modal).toMatch(/import SecMcp from '\.\/settings\/SecMcp\.vue'/);
    // 改锚（申报，阶段 2 新界面）：旧小节图标是 puzzle；新设计按定稿图给每节换了图标，MCP 是 plug（插头）。
    // 意图不变：这一节登记在小节表里，键是 mcp、标题是「MCP」、有自己的图标。
    expect(modal).toContain("{ k: 'mcp', icon: 'plug', label: 'MCP' }");
    expect(modal).toContain(`<SecMcp v-else-if="sec === 'mcp'" />`);
    expect(modal.indexOf("k: 'skills'")).toBeLessThan(modal.indexOf("k: 'mcp'"));
    // 助手不再是设置页的一节（换壳后独立成舞台视图），所以这里只钉 mcp 相对技能的次序。
    expect(modal).toMatch(/type Sec =[^;]*'mcp'/);
  });
});

describe('D6 McpSettings.vue 守卫', () => {
  it('configError 页顶警示条：固定文案，不回显解析原文', () => {
    expect(mcp).toContain('configError');
    expect(mcp).toContain('servers.json 解析失败，已按空配置加载——请检查文件语法');
  });

  it('三种连接状态都有去处 + lastError 可见 + 显示工具数', () => {
    // 新树把彩点换成了带文字的标签（「N 个工具」/「连不上」/「空闲」）——
    // 锚的是**三态都说得出话**，不是「必须是个点」。
    expect(mcp).toMatch(/statusOf\(/);
    expect(mcp).toContain("=== 'connected'");
    expect(mcp).toContain("=== 'error'");
    expect(mcp).toMatch(/空闲/);                 // 第三态（idle）的人话
    expect(mcp).toMatch(/lastError/);            // 连不上的原因要能看到
    expect(mcp).toMatch(/toolCount/);            // 连上了要说清连上了什么
  });

  it('env/headers 值旁的敏感值提示：$$环境变量名（发起连接时才解析）', () => {
    // 这条断言退场：它锚的是 env / headers 编辑器旁边的提示，而**新页面没有 env/headers 编辑器**
    // （要配环境变量只能手改 servers.json）。提示没了不是文案丢了，是它注解的那个控件不在了。
    // 「MCP env/headers 编辑」已记入候选池。
  });

  it('试连接可用，且成功/失败都给内联结论', () => {
    // 旧页面「表单内 + 列表行」两处都能试连；新页面只保留表单内那处。
    // 断言收窄到**至少有一条可用的试连路径且结论内联显示**，
    // 「列表行逐台试连」这条已记入候选池，不在这里硬钉。
    expect(mcp).toContain('testMcpServer');
    expect(mcp).toMatch(/试连接|测试连接/);
    expect(mcp).toMatch(/testResult/);
    expect(mcp).toMatch(/连上了/);      // 成功文案
    expect(mcp).toMatch(/连不上/);      // 失败文案，且带原因
  });

  it('列表行是单个元素，v-for 的作用域覆盖整行', () => {
    // 原断言是「v-for 一律挂 <template>」——那锚的是**旧结构**：旧页面把一行拆成
    // 行本体与行内操作区两个**兄弟节点**，v-for 挂在其中一个上时另一个拿不到 s，
    // 整个列表渲染直接抛错。新 SecMcp 把开关 / 信息 / 状态 / 按钮全包进同一个 .mrow，
    // 单元素上挂 v-for 是对的，继续禁止 <div v-for> 反而会把正确写法判红。
    // 保留的是**意图**：迭代变量在整行范围内都可见。
    const row = mcp.match(/<div v-for="s in list"[\s\S]*?\n    <\/div>/)?.[0] ?? '';
    expect(row, '找不到列表行').not.toBe('');
    expect(row).toContain('s.name');       // 行内确实用得到迭代变量
    expect(row).toMatch(/f-switch|f-btn/); // 操作控件也在同一个作用域里
  });

  it('列表行操作：enabled 开关 / 编辑 / 删除二次确认', () => {
    expect(mcp).toContain('toggleMcpServer');
    expect(mcp).toMatch(/confirming/);  // 二次确认改名不改事
    expect(mcp).toContain('确认删除');
    expect(mcp).toContain('removeMcpServer');
  });
});

describe('D6 chat store：MCP state 与五 action', () => {
  it('state.mcpServers 含 servers / statuses / configError', async () => {
    // state 初值与远端完整字段被真实 fetch 更新，三种连接状态都能进入状态。
    const chat = useChat();
    expect(chat.mcpServers).toEqual({ servers: [], statuses: [], configError: false });
    const reply = { servers: [{ name: 'm', transport: 'stdio', enabled: true, command: 'node' }], statuses: [{ name: 'm', status: 'connected', toolCount: 3, lastError: 'none' }], configError: true, configErrorKind: 'read' };
    _rpcCall.mockResolvedValueOnce(reply);
    await chat.fetchMcpServers();
    expect(_rpcCall.mock.calls).toEqual([['mcp.servers.list']]);
    expect(chat.mcpServers).toEqual(reply);
  });

  it('五 action 对应五个 RPC 名', async () => {
    // 五个动作逐个实际调用；每个 RPC 名、参数、返回值与写后刷新都核对。
    const chat = useChat();
    const entry = { name: 'm', transport: 'stdio', enabled: false, command: 'node', args: ['-v'], env: { A: 'value' } };
    await chat.fetchMcpServers();
    expect(_rpcCall.mock.calls).toEqual([['mcp.servers.list']]);
    _rpcCall.mockClear();
    await chat.upsertMcpServer(entry);
    expect(_rpcCall.mock.calls).toEqual([['mcp.servers.upsert', entry], ['mcp.servers.list']]);
    _rpcCall.mockClear();
    await chat.removeMcpServer('m');
    expect(_rpcCall.mock.calls).toEqual([['mcp.servers.remove', { name: 'm' }], ['mcp.servers.list']]);
    for (const enabled of [true, false]) {
      _rpcCall.mockClear();
      await chat.toggleMcpServer('m', enabled);
      expect(_rpcCall.mock.calls).toEqual([['mcp.servers.toggle', { name: 'm', enabled }], ['mcp.servers.list']]);
    }
    for (const params of [{ name: 'm' }, entry]) {
      _rpcCall.mockClear();
      _rpcCall.mockResolvedValueOnce({ ok: false, error: 'connect failed' });
      expect(await chat.testMcpServer(params)).toEqual({ ok: false, error: 'connect failed' });
      expect(_rpcCall.mock.calls).toEqual([['mcp.servers.test', params]]);
    }
  });
});

describe('W1a 配置损坏', () => {
  // 设计稿 §4 W1a-4 / 附录 mcp.md W1a-mcpcorrupt。源码守卫只认调用形态与绑定形态，不认散文里的裸字符串：
  // 先剥掉模板里的 <!-- --> 与脚本里的注释，免得一句提到函数名的注释把守卫喂饱。
  const tpl = mcp.slice(mcp.indexOf('<template>')).replace(/<!--[\s\S]*?-->/g, '');
  const script = mcp.slice(0, mcp.indexOf('<template>')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const beforeForm = tpl.slice(0, tpl.indexOf('<form'));

  it('configError 横幅只有一条（:82-84 与 :89-91 曾同时出现），且不再说「自动重读」这句假话', () => {
    expect(tpl.split('v-if="chat.mcpServers.configError"').length - 1).toBe(1);
    expect(mcp).not.toContain('自动重读');
  });

  it("横幅按 configErrorKind 分支：read 类说权限或占用，不说「解析失败」", () => {
    expect(tpl).toMatch(/v-if="chat\.mcpServers\.configErrorKind === 'read'"/);
  });

  it('配置损坏时「添加服务器」按钮隐藏', () => {
    const btn = tpl.match(/<button[^>]*>[^\n]*添加服务器<\/button>/)?.[0] ?? '';
    expect(btn, '找不到添加按钮').not.toBe('');
    expect(btn).toMatch(/v-if="[^"]*!chat\.mcpServers\.configError[^"]*"/);
  });

  it('开关走 onToggle，函数体里 await toggleMcpServer、catch 写 err、重拉列表并拨回勾选框', () => {
    expect(tpl).toContain('@change="onToggle(');
    expect(tpl).not.toMatch(/@change="chat\.toggleMcpServer\(/);
    const body = script.match(/async function onToggle\([^)]*\)[^{]*\{[\s\S]*?\n\}/)?.[0] ?? '';
    expect(body, '找不到 onToggle 函数体').not.toBe('');
    expect(body).toMatch(/await chat\.toggleMcpServer\(/);
    expect(body).toMatch(/catch\s*\(/);
    expect(body).toMatch(/err\.value\s*=/);
    expect(body).toMatch(/chat\.fetchMcpServers\(/);
    expect(body).toMatch(/\.checked\s*=/);
  });

  it('表单关着时，行内操作（开关 / 删除）的错误也看得见：表单之外有一条 err 行', () => {
    expect(beforeForm).toMatch(/<p v-if="err[^"]*" class="errline"[^>]*>\{\{ err \}\}<\/p>/);
  });

  it('store 透传 configErrorKind（类型与 fetch 两处）', async () => {
    // 类型联合精确比较，清单逐个取值；undefined 旧应答也有确定回落。
    const kindType: true = true as Equal<Chat['mcpServers']['configErrorKind'], 'read' | 'parse' | 'shape' | undefined>;
    expect(kindType).toBe(true);
    const kinds = { read: true, parse: true, shape: true } satisfies Record<NonNullable<Chat['mcpServers']['configErrorKind']>, true>;
    const chat = useChat();
    for (const configErrorKind of [...Object.keys(kinds), undefined]) {
      _rpcCall.mockClear();
      _rpcCall.mockResolvedValueOnce({ servers: [], statuses: [], configError: configErrorKind !== undefined, configErrorKind });
      await chat.fetchMcpServers();
      expect(_rpcCall.mock.calls).toEqual([['mcp.servers.list']]);
      expect(chat.mcpServers.configErrorKind).toBe(configErrorKind);
      expect(chat.mcpServers.configError).toBe(configErrorKind !== undefined);
    }
  });
});

describe('W1a 外部修改：回到这页即重读', () => {
  // 设计稿 §4 W1a-5 / 附录 mcp.md W1a-mcpstale。后端 mcp.servers.list 每次先对比磁盘重读，
  // 横幅末句才能从「重启」改成「修好后回到这页即可」。同样先剥注释，只认模板与调用形态。
  const tpl = mcp.slice(mcp.indexOf('<template>')).replace(/<!--[\s\S]*?-->/g, '');
  const script = mcp.slice(0, mcp.indexOf('<template>')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

  it('横幅末句是「修好后回到这页即可」，不再叫人重启', () => {
    const banner = tpl.match(/<p v-if="chat\.mcpServers\.configError"[\s\S]*?<\/p>/)?.[0] ?? '';
    expect(banner, '找不到横幅').not.toBe('');
    expect(banner).toContain('修好后回到这页即可');
    expect(banner).not.toContain('重启');
  });

  it('窗口重新拿到焦点时重拉列表（切到编辑器改完再切回来也算回到这页），卸载时摘掉监听', () => {
    const add = script.match(/onMounted\(\(\) => \{[^}]*window\.addEventListener\('focus', (\w+)\)/);
    expect(add, 'onMounted 里找不到 focus 监听').not.toBeNull();
    const h = add![1];
    expect(script).toMatch(new RegExp(`onBeforeUnmount\\([^\\n]*window\\.removeEventListener\\('focus', ${h}\\)`));
    const body = script.match(new RegExp(`function ${h}\\([^)]*\\)[^{]*\\{[^\\n]*`))?.[0] ?? '';
    expect(body, `找不到 ${h} 函数体`).not.toBe('');
    expect(body).toMatch(/chat\.fetchMcpServers\(/);
  });
});

describe('W1a 编辑不丢字段', () => {
  // 设计稿 §4 W1a-7 / 附录 mcp.md W1a-mcpedit-ui、W1a-mcpguards。表单转载荷的逻辑在纯模块 lib/mcp/edit.ts
  // （tests/renderer-mcp-edit.test.ts 钉真行为），这里只证明 SecMcp 真的调了它。同样先剥注释，只认调用形态：
  // 一句注释里提到 buildMcpUpsert 喂不饱这些守卫。
  const tpl = mcp.slice(mcp.indexOf('<template>')).replace(/<!--[\s\S]*?-->/g, '');
  const script = mcp.slice(0, mcp.indexOf('<template>')).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const fnBody = (name: string): string =>
    script.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\)[^{]*\\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';

  it('从纯模块导入，保存与试连都走 buildMcpUpsert(orig.value, form)', () => {
    expect(script).toMatch(/import \{[^}]*\bbuildMcpUpsert\b[^}]*\} from '\.\.\/\.\.\/lib\/mcp\/edit'/);
    expect(script).toMatch(/\.upsertMcpServer\(\s*buildMcpUpsert\(/);
    expect(script).toMatch(/\.testMcpServer\(\s*buildMcpUpsert\(/);
    expect(script).toMatch(/\.upsertMcpServer\(\s*buildMcpUpsert\(\s*orig\.value\s*,\s*form\s*\)/);
    expect(script).toMatch(/\.testMcpServer\(\s*buildMcpUpsert\(\s*orig\.value\s*,\s*form\s*\)/);
  });

  it('参数框是多行 textarea（每行一个），不再按空格切；提示改成一行一个', () => {
    expect(tpl).toContain('<textarea v-model="form.args"');
    expect(tpl).toMatch(/<textarea v-model="form\.args"[^>]*class="f-area"/);
    expect(tpl).not.toMatch(/<input v-model="form\.args"/);
    expect(tpl).toContain('每行一个参数');
    expect(tpl).not.toContain('按空格切分');
    expect(script).not.toMatch(/\.split\(\/\\s\+\/\)/);
    expect(script).not.toMatch(/args[^\n]*\.join\(' '\)/);
  });

  it('不再固定塞 enabled: true（停用的服务器一保存就被重新启用）', () => {
    expect(script).not.toMatch(/enabled:\s*true/);
  });

  it('startEdit 记下原条目快照并经 formFromOrig 回填；startNew 与 cancel 清掉快照', () => {
    const edit = fnBody('startEdit');
    expect(edit, '找不到 startEdit 函数体').not.toBe('');
    expect(edit).toMatch(/orig\.value\s*=/);
    expect(edit).toMatch(/formFromOrig\(\s*orig\.value\s*\)/);
    expect(fnBody('startNew')).toMatch(/orig\.value\s*=\s*undefined/);
    expect(fnBody('cancel')).toMatch(/orig\.value\s*=\s*undefined/);
  });

  it('submit 不再先删后加（改名交给 renameFrom），且先查同名、查到就 return，不发请求', () => {
    const body = script.match(/async function submit\(\)[\s\S]*?\n}/)?.[0] ?? '';
    expect(body, '找不到 submit 函数体').not.toBe('');
    expect(body).not.toMatch(/\.removeMcpServer\(/);
    const dup = body.search(/duplicateNameError\(/);
    const up = body.search(/\.upsertMcpServer\(/);
    expect(dup, 'submit 里没有同名检查').toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(dup);
    expect(body.slice(dup, up)).toMatch(/return;/);
  });

  it('按钮文案跟着快照走：编辑是「保存」，新建是「添加」', () => {
    expect(tpl).toMatch(/\{\{ orig \? '保存' : '添加' \}\}/);
  });

  it('改名与预览不新增 store action：MCP 相关 action 仍是原来那六个（mu6 清单的约定）', async () => {
    // 实例上枚举所有 MCP 动作，不靠名字在四空格行首出现；完整固定清单增减即红。
    const chat = useChat();
    const names = Object.keys(chat).filter(name => /Mcp/.test(name) && typeof (chat as any)[name] === 'function').sort();
    expect(names).toEqual(['fetchMcpServers', 'removeMcpServer', 'setSessionMcpDisabled', 'testMcpServer', 'toggleMcpServer', 'upsertMcpServer']);
  });
});
