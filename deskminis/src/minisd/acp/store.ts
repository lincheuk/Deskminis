/**
 * Antigravity ACP 会话映射存储（`antigravity_sessions` 表）。
 * 记录 Deskminis `session_id` 对应的 `agy_session_id` 及本会话锁定的 model / thought_level / mode。
 */
import type Database from 'better-sqlite3';
import type { AntigravitySessionRecord } from '../../shared/antigravity';

interface DbRow {
  session_id: string;
  agy_session_id: string | null;
  selected_model: string | null;
  thought_level: string | null;
  last_mode: string | null;
  updated_at: number;
}

function toRecord(r: DbRow): AntigravitySessionRecord {
  return {
    sessionId: r.session_id,
    agySessionId: r.agy_session_id,
    selectedModel: r.selected_model,
    thoughtLevel: r.thought_level,
    lastMode: r.last_mode,
    updatedAt: r.updated_at,
  };
}

export interface AntigravitySessionPatch {
  agySessionId?: string | null;
  selectedModel?: string | null;
  thoughtLevel?: string | null;
  lastMode?: string | null;
}

export class AntigravitySessionStore {
  constructor(
    private readonly db: Database.Database,
    private readonly now: () => number = () => Date.now() / 1000,
  ) {}

  get(sessionId: string): AntigravitySessionRecord | undefined {
    const row = this.db
      .prepare('SELECT session_id, agy_session_id, selected_model, thought_level, last_mode, updated_at FROM antigravity_sessions WHERE session_id=?')
      .get(sessionId) as DbRow | undefined;
    return row ? toRecord(row) : undefined;
  }

  upsert(sessionId: string, patch: AntigravitySessionPatch): AntigravitySessionRecord {
    const existing = this.get(sessionId);
    const agySessionId = 'agySessionId' in patch ? (patch.agySessionId ?? null) : (existing?.agySessionId ?? null);
    const selectedModel = 'selectedModel' in patch ? (patch.selectedModel ?? null) : (existing?.selectedModel ?? null);
    const thoughtLevel = 'thoughtLevel' in patch ? (patch.thoughtLevel ?? null) : (existing?.thoughtLevel ?? null);
    const lastMode = 'lastMode' in patch ? (patch.lastMode ?? null) : (existing?.lastMode ?? null);
    const updatedAt = this.now();

    this.db.prepare(`
      INSERT INTO antigravity_sessions (session_id, agy_session_id, selected_model, thought_level, last_mode, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        agy_session_id = excluded.agy_session_id,
        selected_model = excluded.selected_model,
        thought_level = excluded.thought_level,
        last_mode = excluded.last_mode,
        updated_at = excluded.updated_at
    `).run(sessionId, agySessionId, selectedModel, thoughtLevel, lastMode, updatedAt);

    return {
      sessionId,
      agySessionId,
      selectedModel,
      thoughtLevel,
      lastMode,
      updatedAt,
    };
  }

  /** 仅清空远端 agy_session_id（resume 因不存在/内部错误失效时使用），保留用户已选 model 与 thought_level。 */
  clearAgySessionId(sessionId: string): void {
    const existing = this.get(sessionId);
    if (!existing) return;
    this.db.prepare('UPDATE antigravity_sessions SET agy_session_id = NULL, updated_at = ? WHERE session_id = ?')
      .run(this.now(), sessionId);
  }

  delete(sessionId: string): void {
    this.db.prepare('DELETE FROM antigravity_sessions WHERE session_id = ?').run(sessionId);
  }
}
