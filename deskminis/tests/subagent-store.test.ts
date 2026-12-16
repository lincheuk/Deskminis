/** 子代理的过程记录在存储层的行为（定稿 3.3、3.10）。真库、真 ChatStore、真同步方法、真协调器、生产的收包入口。
 *
 *  钉住的是：
 *   - 迁移只建一张新表与一个不唯一的索引，旧库升级后既有行不变、幂等；
 *   - createSubagent 先确认父会话没被删；listSubagentMessages 没有记录给 null，交出去的消息 sessionId 是父会话 id；
 *   - 子历史落消息、落压缩记录不发脏信号（协调器因此不会把历史 id 广播出去）；
 *   - 历史 id 没有会话行：会话列表（界面的搜索就是对这份列表按标题过滤，后端没有搜索接口）、同步清单、推、拉都看不到它；
 *   - 父会话物理清除时子代理的消息、压缩记录、映射行一起清：本机删除、对端墓碑、彻底删保留副本三条路；
 *     父落成保留副本时子的行不动；旁边的对照会话不被波及；
 *   - 对端墓碑判断「保留还是清除」只看父会话自己的消息，子代理的过程不算「对方没见过的内容」。 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { MIGRATIONS, openDb, runMigrations } from '../src/minisd/store/db';
import { ChatStore, type LifecycleEvent } from '../src/minisd/store/chat-store';
import { createSyncMethods } from '../src/minisd/sync/rpc';
import { SyncCoordinator } from '../src/minisd/sync/coordinator';
import { receiveRemotePayload } from '../src/minisd/sync/receive';
import type { RpcConnection, RpcServer } from '../src/minisd/rpc/server';
import type { CompactMeta } from '../src/shared/compaction';
import type { RawMessage } from '../src/shared/types';

const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });

interface Node { db: Database.Database; chat: ChatStore; dirty: string[]; events: LifecycleEvent[] }
function node(deviceId: string): Node {
  const db = openDb(':memory:');
  dbs.push(db);
  const chat = new ChatStore(db, deviceId);
  const dirty: string[] = [];
  const events: LifecycleEvent[] = [];
  chat.onDirty = sid => { dirty.push(sid); };
  chat.onLifecycle = e => { events.push(e); };
  return { db, chat, dirty, events };
}

let tick = 0;
function say(chat: ChatStore, sessionId: string, role: RawMessage['role'], text: string): string {
  const id = chat.newId();
  chat.appendMessage({ id, sessionId, role, parts: [{ type: 'text', value: text }], createdAt: ++tick, streamInterruptCount: 0 });
  return id;
}

/** histories[i]、sub[i]：下标 i 的那个子代理的历史 id 与它的消息 id。 */
interface Delegated { sid: string; own: string[]; call: string; histories: string[]; sub: string[][] }
/** 一个会话：一问、一条发起委派的 assistant；这条消息一次派了两个子代理（下标 0、1，一次回复派几个是常态），
 *  每个各有两条消息、带与不带 meta 的压缩记录各一条。 */
function delegated(chat: ChatStore, title: string): Delegated {
  const sid = chat.createSession(title).id;
  const ask = say(chat, sid, 'user', `${title}：问题`);
  const call = say(chat, sid, 'assistant', `${title}：交给子代理`);
  const histories: string[] = [];
  const sub: string[][] = [];
  for (const index of [0, 1]) {
    const history = chat.createSubagent(sid, call, index);
    const task = say(chat, history, 'user', `${title}：子代理 ${index} 的任务说明`);
    const answer = say(chat, history, 'assistant', `${title}：子代理 ${index} 交回的要点`);
    chat.appendCompactMarker(history, `${title}：子代理 ${index} 的摘要一`, task);
    chat.appendCompactMarker(history, `${title}：子代理 ${index} 的摘要二`, answer, { v: 2 } as CompactMeta);
    histories.push(history);
    sub.push([task, answer]);
  }
  return { sid, own: [ask, call], call, histories, sub };
}

const HISTORY_TABLES = ['messages', 'compact_markers', 'compact_marker_meta'] as const;
type Rows = Record<string, unknown[]>;
/** 这个会话名下全部子代理的行：三张内容表里每个历史 id 名下的行，加父会话名下的映射行。 */
function subagentRows(db: Database.Database, d: Delegated): Rows {
  const out: Rows = {};
  for (const t of HISTORY_TABLES) out[t] = d.histories.flatMap(h => db.prepare(`SELECT * FROM ${t} WHERE session_id=? ORDER BY rowid`).all(h));
  out.subagents = db.prepare('SELECT * FROM subagents WHERE session_id=?').all(d.sid);
  return out;
}
const NO_ROWS: Rows = { messages: [], compact_markers: [], compact_marker_meta: [], subagents: [] };
/** 两个子代理各自的行都在（按历史 id 分开数：只种了、只留了其中一个都会红）。 */
function expectSeeded(db: Database.Database, d: Delegated): void {
  expect(d.histories).toHaveLength(2);
  for (const h of d.histories) {
    const n = (t: string): unknown => db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE session_id=?`).get(h);
    expect([n('messages'), n('compact_markers'), n('compact_marker_meta')]).toEqual([{ n: 2 }, { n: 2 }, { n: 1 }]);
  }
  expect(db.prepare('SELECT id FROM subagents WHERE session_id=? ORDER BY call_index').all(d.sid)).toEqual(d.histories.map(id => ({ id })));
}

/** 把 receiver 上的会话推给一台新设备，在那台设备上删除，再把它的真实墓碑经生产的收包入口送回 receiver。
 *  beforeDelete 在对方拿到内容之后、删除之前跑：在这里往 receiver 落的消息就是「对方没见过的」。 */
async function deleteOnPeer(receiver: Node, sid: string, beforeDelete?: () => void): Promise<void> {
  const sender = node('devSender');
  for (const batch of receiver.chat.buildPushBatches(sid)) await receiveRemotePayload(sender.chat, undefined, sid, batch, 'devReceiver');
  expect(sender.chat.listMessages(sid).map(m => m.id)).toEqual(receiver.chat.listMessages(sid).map(m => m.id));
  beforeDelete?.();
  expect(sender.chat.deleteSession(sid).kind).toBe('deleted');
  const result = await receiveRemotePayload(receiver.chat, undefined, sid, { messages: [], markers: [], lifecycle: sender.chat.wireLifecycle(sid) }, 'devSender');
  expect(result.tombstone).toBe('applied');
}

describe('迁移：subagents', () => {
  const idx = MIGRATIONS.findIndex(m => m.includes('CREATE TABLE subagents'));

  it('迁移存在，且只建一张新表与一个索引（不动任何已有表、不建外键）', () => {
    expect(idx).toBeGreaterThanOrEqual(19);
    const sql = MIGRATIONS[idx];
    expect(sql).not.toMatch(/ALTER\s+TABLE|DROP\s|UPDATE\s|DELETE\s|REFERENCES/i);
    expect(sql.match(/CREATE\s+TABLE/gi)).toHaveLength(1);
    expect(MIGRATIONS.filter(m => m.includes('subagents'))).toHaveLength(1);
  });

  it('带旧数据的库（停在这条迁移之前）升级：新表与索引就位，旧行不变，同一位置可以有两条映射，再跑一次不出错', () => {
    const db = new Database(':memory:');
    dbs.push(db);
    runMigrations(db, MIGRATIONS.slice(0, idx));
    expect(db.pragma('user_version', { simple: true })).toBe(idx);
    expect(db.prepare(`SELECT name FROM sqlite_master WHERE name='subagents'`).get()).toBeUndefined();
    db.prepare('INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run('OLD-S', '旧会话', 1, 2);
    db.prepare('INSERT INTO messages (id, session_id, role, parts_json, created_at, updated_at, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('OLD-M', 'OLD-S', 'user', JSON.stringify([{ type: 'text', value: '升级前的提问' }]), 3, 3, 0);
    db.prepare('INSERT INTO compact_markers (id, session_id, summary, last_compacted_message_id, created_at) VALUES (?,?,?,?,?)').run('OLD-K', 'OLD-S', '旧摘要', 'OLD-M', 4);
    const dump = (): unknown => ({
      schema: db.prepare(`SELECT name, sql FROM sqlite_master WHERE name NOT LIKE '%subagents%' ORDER BY name`).all(),
      sessions: db.prepare('SELECT * FROM sessions').all(),
      messages: db.prepare('SELECT * FROM messages').all(),
      markers: db.prepare('SELECT * FROM compact_markers').all(),
    });
    const before = dump();

    // 只推进到 [19]（subagents）单步验收旧表结构不被改动，避免后续 [20+] 追加迁移建表混入对比
    runMigrations(db, MIGRATIONS.slice(0, idx + 1));
    expect(db.pragma('user_version', { simple: true })).toBe(idx + 1);
    expect(dump()).toEqual(before);

    const cols = db.prepare(`PRAGMA table_info('subagents')`).all() as Array<{ name: string; type: string; notnull: number; pk: number }>;
    expect(cols.map(c => [c.name, c.type, c.notnull, c.pk])).toEqual([
      ['id', 'TEXT', 0, 1], ['session_id', 'TEXT', 1, 0], ['message_id', 'TEXT', 1, 0], ['call_index', 'INTEGER', 1, 0],
    ]);
    const indexes = db.prepare(`PRAGMA index_list('subagents')`).all() as Array<{ name: string; unique: number; origin: string }>;
    const call = indexes.filter(i => i.origin === 'c');
    expect(call.map(i => [i.name, i.unique])).toEqual([['idx_subagents_call', 0]]);
    expect((db.prepare(`PRAGMA index_info('idx_subagents_call')`).all() as Array<{ name: string }>).map(c => c.name)).toEqual(['session_id', 'message_id', 'call_index']);
    // 新表是空的：旧会话没有子代理，不回填
    expect(db.prepare('SELECT COUNT(*) AS n FROM subagents').get()).toEqual({ n: 0 });

    // 旧会话照常能用，并且能派子代理；位置上没有唯一约束
    const chat = new ChatStore(db, 'devA');
    expect(chat.listSessions().map(s => s.id)).toEqual(['OLD-S']);
    const a = chat.createSubagent('OLD-S', 'OLD-M', 0);
    const b = chat.createSubagent('OLD-S', 'OLD-M', 0);
    expect(a).not.toBe(b);
    expect(db.prepare('SELECT COUNT(*) AS n FROM subagents').get()).toEqual({ n: 2 });

    runMigrations(db);
    expect(db.pragma('user_version', { simple: true })).toBe(MIGRATIONS.length);
  });
});

describe('createSubagent / listSubagentMessages', () => {
  it('返回新生成的历史 id（形状与会话 id 相同），映射行记下父会话、消息、下标；每次都是新的 id', () => {
    const { db, chat } = node('devA');
    const sid = chat.createSession('父').id;
    const call = say(chat, sid, 'assistant', '派两个');
    const first = chat.createSubagent(sid, call, 0);
    const second = chat.createSubagent(sid, call, 1);
    const shape = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
    expect(sid).toMatch(shape);
    expect(first).toMatch(shape);
    expect(second).toMatch(shape);
    expect(new Set([sid, call, first, second]).size).toBe(4);
    expect(db.prepare('SELECT * FROM subagents ORDER BY call_index').all()).toEqual([
      { id: first, session_id: sid, message_id: call, call_index: 0 },
      { id: second, session_id: sid, message_id: call, call_index: 1 },
    ]);
  });

  it('父会话已删除（已清除的、保留副本）时不开记录', async () => {
    const n = node('devA');
    const purged = delegated(n.chat, '已清除');
    expect(n.chat.deleteSession(purged.sid).kind).toBe('deleted');
    expect(() => n.chat.createSubagent(purged.sid, purged.call, 2)).toThrow('会话已删除');

    const retained = delegated(n.chat, '保留副本');
    await deleteOnPeer(n, retained.sid, () => { say(n.chat, retained.sid, 'user', '对方没见过'); });
    expect(n.chat.listRetainedSessions().map(s => s.id)).toEqual([retained.sid]);
    expect(() => n.chat.createSubagent(retained.sid, retained.call, 2)).toThrow('会话已删除');

    expect(n.db.prepare('SELECT session_id, call_index FROM subagents ORDER BY call_index').all())
      .toEqual([{ session_id: retained.sid, call_index: 0 }, { session_id: retained.sid, call_index: 1 }]);
  });

  it('没有记录给 null；有记录给它自己的全部消息，顺序与落库一致，sessionId 改写成父会话 id（库里仍在历史 id 名下）', () => {
    const { db, chat } = node('devA');
    const a = delegated(chat, '甲');
    const other = delegated(chat, '乙');
    const third = chat.createSubagent(a.sid, a.call, 2);
    const only = say(chat, third, 'user', '第三个子代理的任务');
    const empty = chat.createSubagent(a.sid, a.call, 3);

    const got = chat.listSubagentMessages(a.sid, a.call, 0)!;
    expect(got.map(m => m.id)).toEqual(a.sub[0]);
    expect(got.map(m => m.sessionId)).toEqual([a.sid, a.sid]);
    expect(got.map(m => [m.role, m.parts])).toEqual([
      ['user', [{ type: 'text', value: '甲：子代理 0 的任务说明' }]],
      ['assistant', [{ type: 'text', value: '甲：子代理 0 交回的要点' }]],
    ]);
    expect(JSON.stringify(got)).not.toContain(a.histories[0]);
    // 同一条消息的另一个下标是另一份记录
    expect(chat.listSubagentMessages(a.sid, a.call, 1)!.map(m => [m.id, m.sessionId])).toEqual(a.sub[1].map(id => [id, a.sid]));
    expect(chat.listSubagentMessages(a.sid, a.call, 2)!.map(m => [m.id, m.sessionId])).toEqual([[only, a.sid]]);
    // 开了记录、还没落消息：有记录，只是空的
    expect(chat.listSubagentMessages(a.sid, a.call, 3)).toEqual([]);
    expect(empty).not.toBe(third);

    // 没有这条记录：下标不对、消息不对、会话不对（别的会话的位置不能拿来读）
    expect(chat.listSubagentMessages(a.sid, a.call, 4)).toBeNull();
    expect(chat.listSubagentMessages(a.sid, a.own[0], 0)).toBeNull();
    expect(chat.listSubagentMessages(other.sid, a.call, 0)).toBeNull();
    expect(chat.listSubagentMessages(a.histories[0], a.call, 0)).toBeNull();

    // 改写只发生在交出去的那份上：库里的行仍在历史 id 名下，父会话自己的消息列表里没有它们
    expect((db.prepare('SELECT DISTINCT session_id FROM messages WHERE id IN (?, ?)').all(...a.sub[0]))).toEqual([{ session_id: a.histories[0] }]);
    expect(chat.listMessages(a.sid).map(m => m.id)).toEqual(a.own);
  });
});

describe('子历史不发脏信号', () => {
  it('落消息、落压缩记录（带与不带 meta）都不调 onDirty，也不动父会话的会话行；父会话自己落消息照常发', () => {
    const { db, chat, dirty } = node('devA');
    const sid = chat.createSession('父').id;
    const call = say(chat, sid, 'assistant', '派一个');
    const history = chat.createSubagent(sid, call, 0);
    const parentBefore = chat.getSession(sid);
    const sessionRows = db.prepare('SELECT COUNT(*) AS n FROM sessions').get();
    dirty.length = 0;

    const task = say(chat, history, 'user', '任务');
    say(chat, history, 'assistant', '要点');
    chat.appendCompactMarker(history, '摘要一', task);
    chat.appendCompactMarker(history, '摘要二', task, { v: 2 } as CompactMeta);
    expect(dirty).toEqual([]);
    // 没有会话行的 id 落消息没有别的副作用：那句刷新 updated_at 的 UPDATE 改不到行，不会凭空多出会话行
    expect(chat.getSession(sid)).toEqual(parentBefore);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual(sessionRows);
    expect(chat.getLatestCompactMarker(history)?.summary).toBe('摘要二');
    expect(chat.getLatestCompactMarker(sid)).toBeUndefined();

    const reply = say(chat, sid, 'user', '接着问');
    chat.appendCompactMarker(sid, '父的摘要', reply);
    expect(dirty).toEqual([sid, sid]);
  });

  it('接上真协调器：子历史的写入不引出任何 sync.dirty，广播里从不出现历史 id', async () => {
    const { chat } = node('devA');
    const broadcast = vi.fn();
    const coord = new SyncCoordinator(chat, { broadcast } as unknown as RpcServer, { debounceMs: 10 });
    try {
      const sid = chat.createSession('父').id;
      const call = say(chat, sid, 'assistant', '派一个');
      chat.onDirty = id => coord.onDirty(id);
      const history = chat.createSubagent(sid, call, 0);
      const task = say(chat, history, 'user', '任务');
      chat.appendCompactMarker(history, '摘要', task);
      await new Promise(r => setTimeout(r, 60));
      expect(broadcast).not.toHaveBeenCalled();

      say(chat, sid, 'user', '接着问');
      await new Promise(r => setTimeout(r, 60));
      expect(broadcast.mock.calls.map(c => [c[0], (c[1] as { sessionId: string }).sessionId])).toEqual([['sync.dirty', sid]]);
      expect(JSON.stringify(broadcast.mock.calls)).not.toContain(history);
    } finally { coord.stop(); }
  });
});

describe('历史 id 没有会话行：列表、清单、推、拉都看不到它', () => {
  const local = (): RpcConnection => ({ authMode: 'local', notify: () => {} });

  it('会话列表、sync.list、sync.cursor、推、拉', async () => {
    const { chat } = node('devA');
    const a = delegated(chat, '甲');
    const plain = chat.createSession('没有子代理的会话').id;
    say(chat, plain, 'user', '你好');
    const sync = createSyncMethods(chat);
    /** 子代理留下的一切：历史 id、它的消息 id、它的正文与摘要 */
    const leaks = [...a.histories, ...a.sub.flat(), '的任务说明', '交回的要点', '的摘要'];
    const expectClean = (what: string, v: unknown): void => {
      const s = JSON.stringify(v);
      for (const leak of leaks) expect(s, `${what} 里出现了 ${leak}`).not.toContain(leak);
    };

    // 会话列表（界面的搜索是对这份列表按标题过滤）
    expect(chat.listSessions().map(s => s.id).sort()).toEqual([a.sid, plain].sort());
    for (const h of a.histories) expect(chat.getSession(h)).toBeUndefined();
    expectClean('listSessions', chat.listSessions());

    // 清单
    expect(chat.listSyncedSessions().map(s => s.id).sort()).toEqual([a.sid, plain].sort());
    const listed = await sync['sync.list']({}, local()) as { sessions: Array<{ id: string }>; tombstones: unknown[] };
    expect(listed.sessions.map(s => s.id).sort()).toEqual([a.sid, plain].sort());
    expect(listed.tombstones).toEqual([]);
    expectClean('sync.list', listed);
    expectClean('sync.cursor', await sync['sync.cursor']({}, local()));

    // 推：历史 id 推不出东西；父会话的批次里只有父自己的两条消息
    for (const h of a.histories) expect(chat.buildPushBatches(h)).toEqual([]);
    const batches = chat.buildPushBatches(a.sid);
    expect(batches.flatMap(b => b.messages.map(m => m.id))).toEqual(a.own);
    expect(batches.flatMap(b => b.markers)).toEqual([]);
    expectClean('buildPushBatches', batches);

    // 拉：历史 id 与从未存在过的会话逐字相同；父会话拉到的只有父自己的内容
    for (const h of a.histories) await expect(sync['sync.pull']({ sessionId: h }, local())).rejects.toThrow(`sync.pull 会话不存在: ${h}`);
    const pulled = await sync['sync.pull']({ sessionId: a.sid }, local()) as { messages: Array<{ id: string }>; markers: unknown[] };
    expect(pulled.messages.map(m => m.id)).toEqual(a.own);
    expect(pulled.markers).toEqual([]);
    expectClean('sync.pull', pulled);
  });
});

describe('删除：子代理的行随父会话物理清除，对照会话不被波及', () => {
  it('本机删除：消息、压缩记录、映射行全清；墓碑里的 seen 只有父自己的消息', () => {
    const n = node('devA');
    const target = delegated(n.chat, '目标');
    const control = delegated(n.chat, '对照');
    expectSeeded(n.db, target);
    expectSeeded(n.db, control);
    const controlRows = subagentRows(n.db, control);
    const controlMessages = n.chat.listMessages(control.sid);

    const r = n.chat.deleteSession(target.sid);
    expect(r).toMatchObject({ kind: 'deleted', messageCount: 2 });
    if (r.kind !== 'deleted') throw new Error('unreachable');
    expect(r.lifecycle.seen?.count).toBe(2);
    expect([...(r.lifecycle.seen?.ids ?? [])].sort()).toEqual([...target.own].sort());

    expect(subagentRows(n.db, target)).toEqual(NO_ROWS);
    for (const index of [0, 1]) expect(n.chat.listSubagentMessages(target.sid, target.call, index)).toBeNull();
    expect(n.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id IN (?, ?, ?)').get(target.sid, ...target.histories)).toEqual({ n: 0 });

    expect(subagentRows(n.db, control)).toEqual(controlRows);
    expect(n.chat.listMessages(control.sid)).toEqual(controlMessages);
    for (const index of [0, 1]) expect(n.chat.listSubagentMessages(control.sid, control.call, index)!.map(m => m.id)).toEqual(control.sub[index]);
  });

  it('对端墓碑：对方见过父的全部消息就清除——子代理的过程不算「对方没见过的内容」，并随父一起清', async () => {
    const n = node('devReceiver');
    const target = delegated(n.chat, '目标');
    const control = delegated(n.chat, '对照');
    expectSeeded(n.db, target);
    const controlRows = subagentRows(n.db, control);
    const controlMessages = n.chat.listMessages(control.sid);

    await deleteOnPeer(n, target.sid);
    const applied = n.events.filter(e => e.kind === 'tombstone-applied');
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ sessionId: target.sid, hadLocalCopy: true, retained: false, unseenCount: 0 });
    expect(n.chat.listRetainedSessions()).toEqual([]);
    expect(n.db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id=?').get(target.sid)).toEqual({ n: 0 });

    expect(subagentRows(n.db, target)).toEqual(NO_ROWS);
    for (const index of [0, 1]) expect(n.chat.listSubagentMessages(target.sid, target.call, index)).toBeNull();

    expect(subagentRows(n.db, control)).toEqual(controlRows);
    expect(n.chat.listMessages(control.sid)).toEqual(controlMessages);
  });

  it('父落成保留副本：子代理的行一行不动，「对方没见过」只数父自己的那一条；恢复之后过程还在', async () => {
    const n = node('devReceiver');
    const target = delegated(n.chat, '目标');
    expectSeeded(n.db, target);
    const before = subagentRows(n.db, target);

    await deleteOnPeer(n, target.sid, () => { say(n.chat, target.sid, 'user', '对方没见过的一条'); });
    expect(n.events.filter(e => e.kind === 'tombstone-applied')[0]).toMatchObject({ retained: true, unseenCount: 1 });
    expect(n.chat.getSession(target.sid)).toBeUndefined();
    expect(n.chat.listRetainedSessions().map(s => [s.id, s.messageCount, s.unseenCount])).toEqual([[target.sid, 3, 1]]);
    expect(subagentRows(n.db, target)).toEqual(before);

    n.chat.restoreSession(target.sid);
    expect(n.chat.getSession(target.sid)?.id).toBe(target.sid);
    expect(subagentRows(n.db, target)).toEqual(before);
    for (const index of [0, 1]) expect(n.chat.listSubagentMessages(target.sid, target.call, index)!.map(m => m.id)).toEqual(target.sub[index]);
  });

  it('彻底删除保留副本：子代理的行随父清掉，对照会话不动', async () => {
    const n = node('devReceiver');
    const target = delegated(n.chat, '目标');
    const control = delegated(n.chat, '对照');
    const controlRows = subagentRows(n.db, control);
    const controlMessages = n.chat.listMessages(control.sid);

    await deleteOnPeer(n, target.sid, () => { say(n.chat, target.sid, 'user', '对方没见过的一条'); });
    expectSeeded(n.db, target);
    n.chat.purgeRetained(target.sid);

    expect(subagentRows(n.db, target)).toEqual(NO_ROWS);
    for (const index of [0, 1]) expect(n.chat.listSubagentMessages(target.sid, target.call, index)).toBeNull();
    expect(n.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE session_id IN (?, ?, ?)').get(target.sid, ...target.histories)).toEqual({ n: 0 });

    expect(subagentRows(n.db, control)).toEqual(controlRows);
    expect(n.chat.listMessages(control.sid)).toEqual(controlMessages);
  });
});
