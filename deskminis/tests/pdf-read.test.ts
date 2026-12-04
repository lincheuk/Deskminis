/**
 * file_read 读到 PDF：模型能读就把原件交给它，读不了就照实说。
 *
 * 钉住的事：
 *   ① file_read 按文件头认 PDF（不看扩展名），结果只记路径与大小，原件不进结果文本；超过 20MB 照实说放不下；
 *      扩展名是 .pdf 的文本文件仍按文本读；
 *   ② 请求构建：只有读它的这一轮把原件读成 base64 放进结果，更早轮次换成「已省略」，文件不在了照实说；
 *   ③ 按槽位：能读 PDF 的槽位带原件，不能读的、这次不带工具的不带，结果里写一句谁读不了；
 *   ④ 请求体：Anthropic 的 tool_result 里跟 document 块；OpenAI 兼容在 tool 消息后面跟一条带 file 块的 user 消息；
 *      Gemini 在同一条内容的函数结果后面跟 inlineData；
 *   ⑤ 哪些槽位算能读：确认支持（含手动标为支持），或目录说支持而端点未确认；手动标为不支持、没有资料的不算；Ollama 一律不算；
 *   ⑥ 用量估算：原件的 base64 不进文本估算，按页数另算（Gemini 每页 258，别家 3,000）；预算说明里写几份 PDF。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentMessage } from '../src/shared/types';
import { ToolRegistry } from '../src/minisd/tools/registry';
import { PDF_MAX_BYTES, fileReadTool } from '../src/minisd/tools/files';
import type { PermissionDecision, PermissionRequest, ToolContext } from '../src/minisd/tools/types';
import { MinisPaths } from '../src/minisd/paths';
import { buildPreviewMessages, buildRequestMessages, shapeMessagesForSlot } from '../src/minisd/agent/loop';
import { buildAnthropicBody } from '../src/minisd/providers/anthropic';
import { buildOpenAIBody } from '../src/minisd/providers/openai';
import { buildGeminiBody } from '../src/minisd/providers/gemini';
import { estimatePdfTokens, measureRequest } from '../src/minisd/providers/request-measure';
import { ModelCatalog } from '../src/minisd/providers/model-catalog';
import { planSlot, resolveRuntimeModel } from '../src/minisd/providers/runtime-model';
import { buildRequestBudget } from '../src/shared/request-budget';
import { breakdownOf } from '../src/renderer/src/lib/budget/format';
import { estimateTextTokens } from '../src/shared/token-estimate';
import { catalogFixture, jsonResponse } from './runtime-model-fixture';
import { makePdf } from './att-util';

class AllowAll { asked: PermissionRequest[] = []; async check(r: PermissionRequest): Promise<PermissionDecision> { this.asked.push(r); return 'allow'; } hasBridgeGrant(): boolean { return false; } }

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'dm-pdf-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const user = (value: string): AgentMessage => ({ role: 'user', parts: [{ type: 'text', value }] });
const call = (id: string): AgentMessage => ({ role: 'assistant', parts: [{ type: 'toolUse', value: { toolUseId: id, name: 'file_read', input: '{}' } }] });
const result = (id: string, pdf: string): AgentMessage =>
  ({ role: 'user', parts: [{ type: 'toolResult', value: { toolUseId: id, output: `PDF 文件 ${pdf}`, success: true, status: 'success', pdf } }] });
type Tr = { output: string; pdf?: string; pdfData?: string };
const results = (ms: AgentMessage[]): Tr[] => ms.flatMap(m => m.parts).filter(p => p.type === 'toolResult').map(p => p.value as Tr);
const build = (h: AgentMessage[]): AgentMessage[] => buildRequestMessages(h, new Map(), rel => join(dir, rel));

describe('file_read 认出 PDF', () => {
  let reg: ToolRegistry; let ctx: ToolContext;
  beforeEach(() => {
    const paths = new MinisPaths(dir);
    paths.ensureSessionDirs('S1');
    ctx = { sessionId: 'S1', paths, permissions: new AllowAll() };
    reg = new ToolRegistry();
    reg.register(fileReadTool);
  });
  const read = (path: string, extra: Record<string, unknown> = {}) => reg.execute('file_read', JSON.stringify({ path, tool_title: '读', ...extra }), ctx);

  it('按文件头认：改了扩展名的也认得出；结果只有路径与大小，原件不进结果文本；offset/limit 不分段', async () => {
    const { buf, marker } = makePdf(1);
    const abs = join(dir, 'sessions', 'S1', 'workspace', 'report.bin');
    writeFileSync(abs, buf);
    for (const extra of [{}, { offset: 3, limit: 10 }]) {
      const r = await read('report.bin', extra);
      expect(r.success).toBe(true);
      expect(r.pdf).toBe(abs);
      expect(r.output).toBe(`PDF 文件 ${abs}（${(buf.length / 1024).toFixed(1)} KB）`);
      expect(r.output).not.toContain(marker);
    }
  });

  it('超过 20MB 照实说放不下，不带路径；扩展名是 .pdf 的文本文件照常按文本读', async () => {
    const big = join(dir, 'sessions', 'S1', 'workspace', 'big.pdf');
    writeFileSync(big, Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(PDF_MAX_BYTES, 0x20)]));
    const r = await read('big.pdf');
    expect(r).toEqual({ output: `PDF 超过 20MB，不能整份交给模型: ${big}`, success: false });
    writeFileSync(join(dir, 'sessions', 'S1', 'workspace', 'notes.pdf'), '其实是文本');
    expect(await read('notes.pdf')).toEqual({ output: '其实是文本', success: true });
  });
});

describe('请求构建：原件只随读它的那一轮', () => {
  it('这一轮读的带 base64 原件；上一轮读的换成「已省略」；落库那份不变', () => {
    const { buf } = makePdf(2);
    const a = join(dir, 'a.pdf'); const b = join(dir, 'b.pdf');
    writeFileSync(a, buf); writeFileSync(b, buf);
    const h = [user('读 a'), call('t1'), result('t1', a), { role: 'assistant' as const, parts: [{ type: 'text' as const, value: '读完了' }] }, user('再读 b'), call('t2'), result('t2', b)];
    const [old, cur] = results(build(h));
    expect(old.pdfData).toBeUndefined();
    expect(old.pdf).toBeUndefined();
    expect(old.output).toBe(`PDF 文件 ${a}\n[PDF 原件只随读它的那一轮发送，这里已省略；需要时再读一次]`);
    expect(cur.pdfData).toBe(buf.toString('base64'));
    expect(cur.pdf).toBe(b);
    expect(cur.output).toBe(`PDF 文件 ${b}`);
    expect(results(h).map(v => v.pdfData)).toEqual([undefined, undefined]);
  });

  it('文件已不在原处：照实说，不带原件', () => {
    const gone = join(dir, 'gone.pdf');
    const [v] = results(build([user('读'), call('t1'), result('t1', gone)]));
    expect(v.pdfData).toBeUndefined();
    expect(v.output).toBe(`PDF 文件 ${gone}\n[PDF 文件已不在原处，内容没有发送]`);
  });

  it('空闲时推算下一次请求：已读过的 PDF 都算上一轮，不读原件', () => {
    const a = join(dir, 'a.pdf');
    writeFileSync(a, makePdf(3).buf);
    const { messages } = buildPreviewMessages([user('读'), call('t1'), result('t1', a), user('')], new Map(), rel => join(dir, rel));
    const [v] = results(messages);
    expect(v.pdfData).toBeUndefined();
    expect(v.output).toContain('已省略');
  });
});

describe('按槽位：能读的带原件，读不了的说一句', () => {
  const pdfPath = () => { const p = join(dir, 'a.pdf'); writeFileSync(p, makePdf(4).buf); return p; };

  it('能读 PDF 的槽位带原件；不能读的去掉原件并写明谁读不了；不带工具的转成文字，也没有原件', () => {
    const p = pdfPath();
    const built = build([user('读'), call('t1'), result('t1', p)]);
    const data = results(built)[0].pdfData!;
    expect(results(shapeMessagesForSlot(built, { imagePlaceholder: false, sendTools: true, pdfNative: true }, '主模型'))[0].pdfData).toBe(data);
    const [no] = results(shapeMessagesForSlot(built, { imagePlaceholder: false, sendTools: true, pdfNative: false }, '备用模型'));
    expect(no.pdfData).toBeUndefined();
    expect(no.output).toContain(`PDF 文件 ${p}\n[备用模型 不能直接读 PDF，这份文件的内容没有发给它]`);
    const flat = shapeMessagesForSlot(built, { imagePlaceholder: false, sendTools: false, pdfNative: true }, '主模型');
    expect(JSON.stringify(flat)).not.toContain(data);
    expect(JSON.stringify(flat)).toContain('主模型 不能直接读 PDF');
  });

  it('请求体：Anthropic 在 tool_result 里跟 document 块；OpenAI 兼容在 tool 消息后跟 file 块；Gemini 在函数结果后跟 inlineData', () => {
    const p = pdfPath();
    const messages = build([user('读'), call('t1'), result('t1', p)]);
    const data = results(messages)[0].pdfData!;
    const req = { messages, tools: [], maxTokens: 100, thinkingLevel: 'off' as const };
    const anthropic = buildAnthropicBody(req, 'claude') as { messages: { content: { type: string; content?: unknown }[] }[] };
    const tr = anthropic.messages.flatMap(m => m.content).find(b => b.type === 'tool_result')!;
    expect(tr.content).toEqual([
      { type: 'text', text: `PDF 文件 ${p}` },
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } },
    ]);
    const openai = buildOpenAIBody(req, 'gpt') as { messages: { role: string; content: unknown }[] };
    expect(openai.messages.slice(-2)).toEqual([
      { role: 'tool', tool_call_id: 't1', content: `PDF 文件 ${p}` },
      { role: 'user', content: [{ type: 'file', file: { filename: 'a.pdf', file_data: `data:application/pdf;base64,${data}` } }] },
    ]);
    const gemini = buildGeminiBody(req, 'gem') as { contents: { role: string; parts: unknown[] }[] };
    expect(gemini.contents.at(-1)!.parts.map(x => Object.keys(x as object)[0])).toEqual([expect.stringMatching(/^(functionResponse|text)$/), 'inlineData']);
    expect(gemini.contents.at(-1)!.parts.at(-1)).toEqual({ inlineData: { mimeType: 'application/pdf', data } });
  });

  it('同一条消息读了两份、还带着文字：OpenAI 兼容先发全部 tool 消息，再一条 user 消息放文字和两个 file 块；Gemini 的 inlineData 都排在函数结果之后', () => {
    const a = join(dir, 'a.pdf'); const b = join(dir, 'b.pdf');
    writeFileSync(a, makePdf(8).buf); writeFileSync(b, makePdf(9).buf);
    const two: AgentMessage = { role: 'user', parts: [...result('t1', a).parts, ...result('t2', b).parts, { type: 'text', value: '顺便一提' }] };
    const messages = build([user('读两份'), { role: 'assistant', parts: [...call('t1').parts, ...call('t2').parts] }, two]);
    const req = { messages, tools: [], maxTokens: 100, thinkingLevel: 'off' as const };
    const openai = buildOpenAIBody(req, 'gpt') as { messages: { role: string; content: any }[] };
    expect(openai.messages.slice(-3).map(m => m.role)).toEqual(['tool', 'tool', 'user']);
    expect(openai.messages.at(-1)!.content.map((c: any) => c.type === 'file' ? c.file.filename : c.text)).toEqual(['顺便一提', 'a.pdf', 'b.pdf']);
    const gemini = buildGeminiBody(req, 'gem') as { contents: { parts: object[] }[] };
    expect(gemini.contents.at(-1)!.parts.map(x => Object.keys(x)[0]).slice(-2)).toEqual(['inlineData', 'inlineData']);
    expect(gemini.contents.at(-1)!.parts.map(x => Object.keys(x)[0]).indexOf('inlineData')).toBe(3);
  });

  it('不能读的槽位：三家请求体里都没有原件，只有「读不了」那句话', () => {
    const p = pdfPath();
    const built = build([user('读'), call('t1'), result('t1', p)]);
    const data = results(built)[0].pdfData!;
    const req = { messages: shapeMessagesForSlot(built, { imagePlaceholder: false, sendTools: true, pdfNative: false }, 'L'), tools: [], maxTokens: 100, thinkingLevel: 'off' as const };
    for (const body of [buildAnthropicBody(req, 'claude'), buildOpenAIBody(req, 'gpt'), buildGeminiBody(req, 'gem')]) {
      const json = JSON.stringify(body);
      expect(json).toContain('L 不能直接读 PDF');
      expect(json).not.toContain(data);
      expect(json).not.toMatch(/"document"|"file_data"|application\/pdf/);
    }
  });
});

describe('哪些槽位算能读 PDF', () => {
  let catalog: ModelCatalog;
  beforeEach(async () => {
    catalog = new ModelCatalog(join(dir, 'catalog.json'), async () => jsonResponse(catalogFixture()));
    expect(await catalog.refresh(true)).toBe(true);
  });
  const native = (input: Parameters<typeof resolveRuntimeModel>[0]) => planSlot(resolveRuntimeModel(input, catalog), 'off', { currentImages: 0, historyImages: 0 }, 'L').pdfNative;

  it('三家协议：确认支持、经中转但目录说支持，都能读；目录没有记录的型号不算', () => {
    expect(resolveRuntimeModel({ kind: 'anthropic', modelId: 'claude-x' }, catalog).input.pdf.state).toBe('supported');
    expect(resolveRuntimeModel({ kind: 'gemini', modelId: 'gem-v' }, catalog).input.pdf.state).toBe('supported');
    expect(native({ kind: 'anthropic', modelId: 'claude-x' })).toBe(true);
    expect(native({ kind: 'gemini', modelId: 'gem-v' })).toBe(true);
    expect(native({ kind: 'anthropic', baseUrl: 'https://proxy.example', modelId: 'claude-x' })).toBe(true);
    expect(native({ kind: 'openai-compat', baseUrl: 'https://relay.example/v1', modelId: 'claude-x' })).toBe(true);
    expect(native({ kind: 'openai-compat', baseUrl: 'https://relay.example/v1', modelId: 'mystery-9' })).toBe(false);
    // 目录里只列文字和图片的型号
    expect(native({ kind: 'openai-compat', baseUrl: 'https://relay.example/v1', modelId: 'vision-model' })).toBe(false);
  });

  it('手动修正：中转收不了可标为不支持，没资料但能用可标为支持；Ollama 不收 PDF，手动也打不开', () => {
    expect(native({ kind: 'openai-compat', baseUrl: 'https://relay.example/v1', modelId: 'claude-x', capabilityOverrides: { pdfInput: false } })).toBe(false);
    expect(native({ kind: 'openai-compat', baseUrl: 'https://relay.example/v1', modelId: 'mystery-9', capabilityOverrides: { pdfInput: true } })).toBe(true);
    const ollama = resolveRuntimeModel({ kind: 'ollama', modelId: 'gem-v', capabilityOverrides: { pdfInput: true } }, catalog);
    expect(ollama.input.pdf).toMatchObject({ state: 'unavailable', transport: 'protocol-missing' });
    expect(ollama.input.pdf.reason).toBe('模型支持PDF 输入，但Ollama 的 OpenAI 兼容端点不收 PDF 原件');
    expect(native({ kind: 'ollama', modelId: 'gem-v', capabilityOverrides: { pdfInput: true } })).toBe(false);
  });
});

describe('用量估算：PDF 按页另算', () => {
  it('数页对象（不含 /Pages）；数不到时按体积折算', () => {
    expect(estimatePdfTokens('anthropic', makePdf(5).buf.toString('base64'))).toEqual({ kind: 'pdf', tokens: 3000, basis: 'default' });
    expect(estimatePdfTokens('openai-chat', makePdf(5).buf.toString('base64')).tokens).toBe(3000);
    expect(estimatePdfTokens('gemini', makePdf(5).buf.toString('base64')).tokens).toBe(258);
    const three = Buffer.from('%PDF-1.4\n<< /Type /Pages /Count 3 >>\n<</Type/Page>> <</Type /Page /X 1>> << /Type  /Page>>');
    expect(estimatePdfTokens('anthropic', three.toString('base64')).tokens).toBe(9000);
    const packed = Buffer.concat([Buffer.from('%PDF-1.5\n'), Buffer.alloc(200 * 1024, 7)]);
    expect(estimatePdfTokens('anthropic', packed.toString('base64')).tokens).toBe(4 * 3000);
  });

  it('measureRequest：base64 不进对话的文本估算，PDF 进 media；预算说明写几份 PDF', () => {
    const p = join(dir, 'a.pdf');
    writeFileSync(p, Buffer.concat([makePdf(6).buf, Buffer.alloc(300 * 1024, 0x41)]));
    const messages = build([user('读'), call('t1'), result('t1', p)]);
    const without = shapeMessagesForSlot(messages, { imagePlaceholder: false, sendTools: true, pdfNative: false }, 'L');
    const rt = { protocol: 'anthropic' as const, modelId: 'claude-x', kind: 'anthropic' as const };
    const m = measureRequest(rt, { messages, systemPrompt: '', tools: [] });
    expect(m.media).toEqual([{ kind: 'pdf', tokens: 3000, basis: 'default' }]);
    expect(m.history).toBeLessThan(estimateTextTokens(results(messages)[0].pdfData!) / 10);
    expect(measureRequest(rt, { messages: without, systemPrompt: '', tools: [] }).media).toEqual([]);
    // 三家都只把 PDF 记进 media、不当图片；Gemini 的 inlineData 不被误数成图片
    for (const protocol of ['openai-chat', 'gemini'] as const) {
      const other = measureRequest({ protocol, modelId: 'x', kind: protocol === 'gemini' ? 'gemini' : 'openai-compat' }, { messages, systemPrompt: '', tools: [] });
      expect(other.media).toEqual([{ kind: 'pdf', tokens: protocol === 'gemini' ? 258 : 3000, basis: 'default' }]);
      expect(other.history).toBeLessThan(estimateTextTokens(results(messages)[0].pdfData!) / 10);
    }
    const budget = buildRequestBudget({
      slot: { label: 'L', modelId: 'm', key: 'k' },
      limits: { kind: 'shared', inputLimit: 200_000, sharedWindow: 200_000, outputCap: 64_000, windowKnown: true, authority: 'endpoint', basis: 'window', note: '' },
      measure: { ...m, media: [...m.media, { kind: 'image', tokens: 1_000, basis: 'formula' }] },
      calibration: { ratio: 1, calibrated: false },
      preference: { tokens: 64_000, source: 'default' },
    });
    expect(budget.input).toMatchObject({ imageCount: 1, pdfCount: 1 });
    expect(breakdownOf(budget).find(r => r.key === 'media')!.text).toBe('图片与 PDF（1 张图片、1 份 PDF，保守估算） 4,000');
  });
});
