/**
 * 真引擎（index.ts + SQLite + 本机 HTTP 端点 + WebSocket）走一遍「放进来一份 PDF，模型自己去读」：
 * 用户经「添加文件或照片」带上 PDF，模型照那句指路的文字调 file_read。目录说这个型号收 PDF 时，第二次请求里带着原件、字节原样：
 *   - Anthropic：tool_result 里跟 document 块；
 *   - OpenAI 兼容：tool 消息后面跟一条 user 消息，里面是 file 块；
 *   - Gemini：同一条内容里函数结果后面跟 inlineData；
 * 手动标为不支持 PDF 的接入：第二次请求里只有「不能直接读 PDF」那句话，没有原件。
 * 都不弹权限卡（附件目录是当前会话的免审位置），落库的工具结果只有路径，没有原件。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelCatalog } from '../src/minisd/providers/model-catalog';
import { startCapturedEngine, probeConnection, type CapturedEngine } from './engine-assembly';
import { wireClient, waitFor, runEventsOf, type WireClient } from './state-sync-fixture';
import { catalogFixture, jsonResponse } from './runtime-model-fixture';
import { readDb } from './run-ledger-fixture';
import { makePdf } from './att-util';

let engine: CapturedEngine | undefined, c: WireClient | undefined, http: Server | undefined;
afterEach(async () => {
  c?.close(); await engine?.close();
  if (http) await new Promise<void>(ok => http!.close(() => ok()));
  c = undefined; engine = undefined; http = undefined;
});

/** 第一次请求回一个 file_read 调用，之后回一句话结束。 */
function scriptedEndpoint(kind: Kind, readPath: () => string, hits: any[]): Server {
  return createServer((req, res) => {
    let raw = '';
    req.on('data', b => { raw += b; });
    req.on('end', () => {
      hits.push(JSON.parse(raw));
      const first = hits.length === 1;
      const args = JSON.stringify({ path: readPath(), tool_title: '读 PDF' });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const frames = kind === 'gemini' ? [{ candidates: [{ content: { parts: first
        ? [{ functionCall: { name: 'file_read', args: JSON.parse(args) }, thoughtSignature: 'c2ln' }]
        : [{ text: '读完了' }] }, finishReason: 'STOP' }] }]
        : kind === 'anthropic' ? [
        { type: 'message_start', message: { usage: { input_tokens: 1 } } },
        ...(first ? [
          { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_pdf', name: 'file_read', input: {} } },
          { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: args } },
          { type: 'content_block_stop', index: 0 },
        ] : [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '读完了' } }]),
        { type: 'message_delta', delta: { stop_reason: first ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ] : first ? [
        { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_pdf', type: 'function', function: { name: 'file_read', arguments: args } }] } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ] : [
        { choices: [{ index: 0, delta: { content: '读完了' } }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ];
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      res.end(kind === 'openai-compat' ? 'data: [DONE]\n\n' : '');
    });
  });
}
type Kind = 'anthropic' | 'openai-compat' | 'gemini';

const CASES: { kind: Kind; native: boolean }[] = [
  { kind: 'anthropic', native: true }, { kind: 'openai-compat', native: true }, { kind: 'gemini', native: true }, { kind: 'openai-compat', native: false },
];

describe('真引擎：模型读用户放进来的 PDF', () => {
  for (const { kind, native } of CASES) {
    it(`${kind}${native ? '' : '（手动标为不支持 PDF）'}`, async () => {
      const hits: any[] = [];
      let abs = '';
      http = scriptedEndpoint(kind, () => abs, hits);
      await new Promise<void>(ok => http!.listen(0, '127.0.0.1', () => ok()));
      const api = `http://127.0.0.1:${(http.address() as { port: number }).port}/v1`;
      const dir = mkdtempSync(join(tmpdir(), 'dm-pdf-engine-'));
      const data = { ...catalogFixture(), lab: { api, models: {
        'doc-model': { limit: { context: 200_000, output: 8_000 }, tool_call: true, modalities: { input: ['text', 'image', 'pdf'], output: ['text'] } },
      } } };
      const cat = new ModelCatalog(join(dir, 'models-dev-cache.json'), async () => jsonResponse(data));
      expect(await cat.refresh(true)).toBe(true);
      engine = await startCapturedEngine({ dataDir: dir });
      c = wireClient(engine.handle.port, engine.handle.authToken); await c.ready;
      const call = (m: string, p: any) => engine!.methods[m](p, probeConnection('local'));
      const provider = await call('provider.instances.create', { name: '读 PDF', kind, baseUrl: api, modelId: 'doc-model', catalogProviderId: 'lab', apiKey: 'synthetic',
        ...(native ? {} : { capabilityOverrides: { pdfInput: false } }) }) as { id: string };
      const s = await call('chat.sessions.create', { title: 'PDF' }) as { id: string };

      const { buf } = makePdf(7);
      const bucket = join(dir, 'sessions', s.id, 'attachments');
      abs = join(bucket, 'paste-1-0a1b2c3d.pdf');
      mkdirSync(bucket, { recursive: true });
      writeFileSync(abs, buf);
      const reply = await c.call('chat.prompt', { sessionId: s.id, providerId: provider.id, text: '总结这份报告',
        attachments: ['attachments/paste-1-0a1b2c3d.pdf'], attachmentNames: { 'attachments/paste-1-0a1b2c3d.pdf': '季度报告.pdf' } });
      expect(reply.error).toBeUndefined();
      await waitFor('回合结束', () => runEventsOf(c!, s.id).some(e => e.kind === 'turnEnd' || e.kind === 'error'), 20000);
      expect(runEventsOf(c, s.id).filter(e => e.kind === 'error')).toEqual([]);
      expect(hits).toHaveLength(2);

      const base64 = buf.toString('base64');
      // 第一次请求：只有指路的文字，没有原件
      expect(JSON.stringify(hits[0])).toContain('季度报告.pdf');
      expect(JSON.stringify(hits[0])).not.toContain(base64);
      const second = JSON.stringify(hits[1]);
      expect(second).toContain(`PDF 文件 ${JSON.stringify(abs).slice(1, -1)}`);
      if (!native) {
        expect(second).toContain('不能直接读 PDF，这份文件的内容没有发给它');
        expect(second).not.toContain(base64);
      } else if (kind === 'anthropic') {
        const tr = hits[1].messages.flatMap((m: any) => Array.isArray(m.content) ? m.content : []).find((b: any) => b.type === 'tool_result');
        expect(tr.is_error).toBe(false);
        expect(tr.content[1]).toEqual({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: base64 } });
      } else if (kind === 'openai-compat') {
        const i = hits[1].messages.findIndex((m: any) => m.role === 'tool');
        expect(hits[1].messages[i + 1]).toEqual({ role: 'user', content: [{ type: 'file', file: { filename: 'paste-1-0a1b2c3d.pdf', file_data: `data:application/pdf;base64,${base64}` } }] });
      } else {
        const last = hits[1].contents.at(-1);
        expect(last.role).toBe('user');
        expect(Object.keys(last.parts[0])).toEqual(['functionResponse']);
        expect(last.parts[1]).toEqual({ inlineData: { mimeType: 'application/pdf', data: base64 } });
      }
      if (native) expect(second).not.toContain('不能直接读 PDF');
      expect(c.notifications.filter(n => n.method === 'permission.request')).toEqual([]);
      // 落库的工具结果：路径在，原件不在
      const parts = readDb<any>(dir, 'SELECT parts_json FROM messages WHERE session_id=?', s.id).flatMap(r => JSON.parse(r.parts_json));
      const stored = parts.find((p: any) => p.type === 'toolResult').value;
      expect(stored.pdf).toBe(abs);
      expect(stored.pdfData).toBeUndefined();
      expect(JSON.stringify(parts)).not.toContain(base64);
    }, 40000);
  }
});
