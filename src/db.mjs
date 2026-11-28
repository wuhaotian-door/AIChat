import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AGENT_PROFILES, ROOT_DIR, detectAgentCliPaths } from './config.mjs';

export const DEFAULT_SPEC_MARKDOWN =
  '# 项目置顶契约黑板\n\n暂无契约，请群主 @agy 主持立项后更新。';

export const VALID_MODES = new Set(['discuss', 'develop']);
export const VALID_TASK_STATUSES = new Set(['todo', 'in_progress', 'review', 'done']);

/**
 * 规范化成员 ID（兼容 antigravity / codebuddy 等常见别名）
 */
export function normalizeAgentId(rawId) {
  const s = String(rawId || '').trim().toLowerCase();
  if (!s) return 'agy';
  if (s === 'antigravity' || s === 'owner' || s === '群主' || s === 'agy') return 'agy';
  if (s === 'claude-code' || s === 'claude') return 'claude';
  if (s === 'codebuddy' || s === 'genie' || s === 'work-buddy' || s === 'workbuddy') return 'workbuddy';
  if (s === 'codex_desktop' || s === 'codex-app' || s === 'codex-desktop') return 'codex-desktop';
  if (s === 'codex-cli' || s === 'codex') return 'codex';
  if (s === 'me' || s === 'user' || s === '甲方' || s === 'human') return 'human';
  return String(rawId).trim();
}

/**
 * 解析文本中的 @提及 目标（优先匹配长标识 @codex-desktop，避免被 @codex 误吞）
 */
export function extractMentions(content) {
  if (typeof content !== 'string' || !content) return [];
  const text = content.toLowerCase();
  const found = new Set();

  // 按顺序匹配，先消去 @codex-desktop 再匹配 @codex
  let masked = text;
  if (/(?:^|[^\w-])@codex-desktop(?=$|[^\w-])/i.test(masked)) {
    found.add('codex-desktop');
    masked = masked.replace(/(^|[^\w-])@codex-desktop(?=$|[^\w-])/gi, '$1');
  }

  const patterns = [
    [/(?:^|[^\w-])@(?:agy|群主)(?=$|[^\w-\u4e00-\u9fa5])/i, ['agy']],
    [/(?:^|[^\w-])@claude(?=$|[^\w-])/i, ['claude']],
    [/(?:^|[^\w-])@codex(?=$|[^\w-])/i, ['codex']],
    [/(?:^|[^\w-])@workbuddy(?=$|[^\w-])/i, ['workbuddy']],
    [/(?:^|[^\w-])@human(?=$|[^\w-])/i, ['human']],
    [/(?:^|[^\w-])@(?:all|全体)(?=$|[^\w-\u4e00-\u9fa5])/i, ['claude', 'codex']],
  ];

  for (const [re, ids] of patterns) {
    if (re.test(masked)) {
      for (const id of ids) found.add(id);
    }
  }
  return Array.from(found);
}

/**
 * 规范化工作区内的相对路径，防止路径逃逸
 */
export function normalizeRelPath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new Error('文件路径必须为字符串');
  }
  let p = rawPath.trim().replace(/\\/g, '/');
  if (!p) throw new Error('文件路径不能为空');
  if (/^[a-zA-Z]:/.test(p) || p.startsWith('//')) {
    throw new Error(`请使用工作区相对路径，不能使用绝对盘符路径: ${rawPath}`);
  }
  p = p.replace(/^\/+/, '').replace(/^\.\//, '').replace(/\/+/g, '/').replace(/\/$/, '');
  if (!p) throw new Error('文件路径不能为空');
  const segments = p.split('/');
  if (segments.some((s) => s === '..' || s === '.')) {
    throw new Error(`路径不能包含 . 或 .. 段: ${rawPath}`);
  }
  return p;
}

export function pathsOverlap(a, b) {
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/');
}

function nowIso() {
  return new Date().toISOString();
}

function parseJsonSafe(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export class ChatroomDB {
  constructor(dbPath) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;
    `);
    this._initSchema();
    this._seedDefaults();
  }

  close() {
    this.db.close();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'discuss',
        auto_dispatch INTEGER NOT NULL DEFAULT 1,
        max_hops INTEGER NOT NULL DEFAULT 3,
        spec_markdown TEXT NOT NULL DEFAULT '',
        spec_version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        badge TEXT NOT NULL,
        cli_available INTEGER NOT NULL DEFAULT 0,
        cli_path TEXT,
        auto_wake INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'idle',
        status_detail TEXT NOT NULL DEFAULT '',
        last_seen_at TEXT
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        channel TEXT NOT NULL DEFAULT 'main',
        msg_type TEXT NOT NULL DEFAULT 'chat',
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        reply_to INTEGER,
        hop_count INTEGER NOT NULL DEFAULT 0,
        dispatched INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_room_id ON messages(room_id, id);
      CREATE INDEX IF NOT EXISTS idx_messages_dispatched ON messages(dispatched, id);

      CREATE TABLE IF NOT EXISTS tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'todo',
        progress INTEGER NOT NULL DEFAULT 0,
        assignee_id TEXT,
        creator_id TEXT NOT NULL,
        files_json TEXT NOT NULL DEFAULT '[]',
        last_summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS file_locks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id TEXT NOT NULL,
        file_path TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        task_id INTEGER,
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        UNIQUE(room_id, file_path),
        FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE
      );
    `);
  }

  _seedDefaults() {
    const ts = nowIso();
    const existingRoom = this.db.prepare('SELECT id FROM rooms WHERE id = ?').get('default');
    if (!existingRoom) {
      this.db
        .prepare(
          `INSERT INTO rooms (id, name, workspace_path, mode, auto_dispatch, max_hops, spec_markdown, spec_version, created_at, updated_at)
           VALUES (?, ?, ?, 'discuss', 1, 3, ?, 1, ?, ?)`
        )
        .run('default', '默认协作项目', ROOT_DIR, DEFAULT_SPEC_MARKDOWN, ts, ts);
    }

    const detected = detectAgentCliPaths();
    const upsertAgent = this.db.prepare(`
      INSERT INTO agents (id, display_name, role, kind, badge, cli_available, cli_path, auto_wake, status, status_detail, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle', '', ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        role = excluded.role,
        kind = excluded.kind,
        badge = excluded.badge,
        cli_available = excluded.cli_available,
        cli_path = excluded.cli_path,
        auto_wake = excluded.auto_wake,
        status = 'idle',
        status_detail = ''
    `);
    for (const p of AGENT_PROFILES) {
      const info = detected[p.id] || { available: false, path: null };
      upsertAgent.run(
        p.id,
        p.displayName,
        p.role,
        p.kind,
        p.badge,
        info.available ? 1 : 0,
        info.path,
        p.autoWake ? 1 : 0,
        ts
      );
    }

    const validIds = AGENT_PROFILES.map((p) => p.id);
    const placeholders = validIds.map(() => '?').join(', ');
    this.db.prepare(`DELETE FROM agents WHERE id NOT IN (${placeholders})`).run(...validIds);
  }

  _runInTransaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // 忽略回滚失败
      }
      throw err;
    }
  }

  listRooms() {
    return this.db.prepare('SELECT * FROM rooms ORDER BY created_at ASC').all();
  }

  getRoom(roomId = 'default') {
    return this.db.prepare('SELECT * FROM rooms WHERE id = ?').get(roomId) || null;
  }

  upsertRoom({ id, name, workspace_path, mode, auto_dispatch, max_hops, spec_markdown }) {
    const cleanId = String(id || '').trim() || `room-${Date.now()}`;
    const existing = this.getRoom(cleanId);
    const ts = nowIso();
    if (!existing) {
      const nextMode = VALID_MODES.has(mode) ? mode : 'discuss';
      const nextHops = Number.isFinite(Number(max_hops))
        ? Math.max(1, Math.min(10, Math.round(Number(max_hops))))
        : 3;
      const nextAuto = auto_dispatch === undefined ? 1 : auto_dispatch ? 1 : 0;
      const nextName = String(name || cleanId).trim();
      const nextWs = String(workspace_path || ROOT_DIR).trim();
      const nextSpec = typeof spec_markdown === 'string' && spec_markdown ? spec_markdown : DEFAULT_SPEC_MARKDOWN;
      this.db
        .prepare(
          `INSERT INTO rooms (id, name, workspace_path, mode, auto_dispatch, max_hops, spec_markdown, spec_version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(cleanId, nextName, nextWs, nextMode, nextAuto, nextHops, nextSpec, ts, ts);
      return this.getRoom(cleanId);
    }

    const nextName = name !== undefined ? String(name).trim() || existing.name : existing.name;
    const nextWs =
      workspace_path !== undefined ? String(workspace_path).trim() || existing.workspace_path : existing.workspace_path;
    const nextMode = mode !== undefined && VALID_MODES.has(mode) ? mode : existing.mode;
    const nextAuto = auto_dispatch !== undefined ? (auto_dispatch ? 1 : 0) : existing.auto_dispatch;
    const nextHops =
      max_hops !== undefined && Number.isFinite(Number(max_hops))
        ? Math.max(1, Math.min(10, Math.round(Number(max_hops))))
        : existing.max_hops;
    const specChanged = typeof spec_markdown === 'string' && spec_markdown !== existing.spec_markdown;
    const nextSpec = specChanged ? spec_markdown : existing.spec_markdown;
    const nextVer = specChanged ? existing.spec_version + 1 : existing.spec_version;

    this.db
      .prepare(
        `UPDATE rooms
         SET name = ?, workspace_path = ?, mode = ?, auto_dispatch = ?, max_hops = ?, spec_markdown = ?, spec_version = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextName, nextWs, nextMode, nextAuto, nextHops, nextSpec, nextVer, ts, cleanId);
    return this.getRoom(cleanId);
  }

  publishSpec({ roomId = 'default', senderId, specMarkdown, summary = '' }) {
    const cleanSenderId = normalizeAgentId(senderId);
    if (cleanSenderId !== 'agy' && cleanSenderId !== 'human') {
      return { ok: false, error: '仅群主 (agy) 或项目负责人可更新置顶契约黑板' };
    }
    const room = this.getRoom(roomId);
    if (!room) return { ok: false, error: `房间不存在: ${roomId}` };
    const ts = nowIso();
    const nextVer = room.spec_version + 1;
    const nextSpec = String(specMarkdown || '');
    return this._runInTransaction(() => {
      this.db
        .prepare('UPDATE rooms SET spec_markdown = ?, spec_version = ?, updated_at = ? WHERE id = ?')
        .run(nextSpec, nextVer, ts, roomId);
      const msgText = summary
        ? `📌 置顶契约黑板已更新至 v${nextVer}：${summary}`
        : `📌 置顶契约黑板已更新至 v${nextVer}`;
      const message = this._insertMessageRow({
        roomId,
        senderId: cleanSenderId,
        channel: 'main',
        msgType: 'spec',
        content: msgText,
        mentions: extractMentions(summary || ''),
        replyTo: null,
        hopCount: 0,
      });
      return { ok: true, room: this.getRoom(roomId), message };
    });
  }

  listAgents() {
    return this.db.prepare('SELECT * FROM agents ORDER BY rowid ASC').all();
  }

  getAgent(agentId) {
    const cleanId = normalizeAgentId(agentId);
    return this.db.prepare('SELECT * FROM agents WHERE id = ?').get(cleanId) || null;
  }

  touchAgent(agentId, status = 'idle', statusDetail = '') {
    const cleanId = normalizeAgentId(agentId);
    const ts = nowIso();
    this.db
      .prepare('UPDATE agents SET status = ?, status_detail = ?, last_seen_at = ? WHERE id = ?')
      .run(String(status), String(statusDetail || ''), ts, cleanId);
    return this.getAgent(cleanId);
  }

  _formatMessageRow(row) {
    if (!row) return null;
    return {
      ...row,
      mentions: parseJsonSafe(row.mentions_json, []),
    };
  }

  _insertMessageRow({ roomId, senderId, channel, msgType, content, mentions, replyTo, hopCount }) {
    const ts = nowIso();
    const hasMentions = Array.isArray(mentions) && mentions.length > 0;
    const info = this.db
      .prepare(
        `INSERT INTO messages (room_id, sender_id, channel, msg_type, content, mentions_json, reply_to, hop_count, dispatched, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        roomId,
        senderId,
        channel,
        msgType,
        content,
        JSON.stringify(mentions || []),
        replyTo ?? null,
        hopCount,
        hasMentions ? 0 : 1,
        ts
      );
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(info.lastInsertRowid);
    return this._formatMessageRow(row);
  }

  postMessage({
    roomId = 'default',
    senderId,
    channel = 'main',
    content,
    replyTo = null,
    msgType = 'chat',
    hopCount = null,
  }) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`房间不存在: ${roomId}`);
    const cleanContent = String(content || '').trim();
    if (!cleanContent) throw new Error('消息内容不能为空');
    const cleanSenderId = normalizeAgentId(senderId);

    let resolvedHop = 0;
    if (cleanSenderId === 'human') {
      resolvedHop = 0;
    } else if (hopCount !== null && Number.isFinite(Number(hopCount))) {
      resolvedHop = Math.max(0, Math.round(Number(hopCount)));
    } else if (replyTo !== null && replyTo !== undefined) {
      const parent = this.db.prepare('SELECT hop_count FROM messages WHERE id = ?').get(replyTo);
      resolvedHop = parent ? parent.hop_count + 1 : 1;
    } else {
      resolvedHop = 1;
    }

    const mentions = msgType === 'system' ? [] : extractMentions(cleanContent).filter((id) => id !== cleanSenderId);
    this.touchAgent(cleanSenderId, 'idle', '');
    return this._insertMessageRow({
      roomId,
      senderId: cleanSenderId,
      channel: channel || 'main',
      msgType: msgType || 'chat',
      content: cleanContent,
      mentions,
      replyTo,
      hopCount: resolvedHop,
    });
  }

  getMessages({ roomId = 'default', sinceId = 0, limit = 100, channel = null } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const safeSince = Math.max(0, Number(sinceId) || 0);
    let rows;
    if (safeSince > 0) {
      rows = channel
        ? this.db
            .prepare(
              'SELECT * FROM messages WHERE room_id = ? AND id > ? AND channel = ? ORDER BY id ASC LIMIT ?'
            )
            .all(roomId, safeSince, channel, safeLimit)
        : this.db
            .prepare('SELECT * FROM messages WHERE room_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
            .all(roomId, safeSince, safeLimit);
    } else {
      rows = channel
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM messages WHERE room_id = ? AND channel = ? ORDER BY id DESC LIMIT ?
               ) ORDER BY id ASC`
            )
            .all(roomId, channel, safeLimit)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?
               ) ORDER BY id ASC`
            )
            .all(roomId, safeLimit);
    }
    return rows.map((r) => this._formatMessageRow(r));
  }

  getMaxMessageId(roomId = 'default') {
    const row = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS max_id FROM messages WHERE room_id = ?').get(roomId);
    return row ? Number(row.max_id) : 0;
  }

  hasMessageBySenderAfter(roomId, senderId, afterId) {
    const row = this.db
      .prepare('SELECT id FROM messages WHERE room_id = ? AND sender_id = ? AND id > ? LIMIT 1')
      .get(roomId, senderId, afterId);
    return Boolean(row);
  }

  claimUndispatchedMessages(roomId = null) {
    return this._runInTransaction(() => {
      const rows = roomId
        ? this.db
            .prepare(
              `SELECT * FROM messages
               WHERE dispatched = 0 AND room_id = ? AND mentions_json != '[]'
               ORDER BY id ASC`
            )
            .all(roomId)
        : this.db
            .prepare(
              `SELECT * FROM messages
               WHERE dispatched = 0 AND mentions_json != '[]'
               ORDER BY id ASC`
            )
            .all();
      if (!rows.length) return [];
      const mark = this.db.prepare('UPDATE messages SET dispatched = 1 WHERE id = ?');
      for (const r of rows) {
        mark.run(r.id);
      }
      return rows.map((r) => this._formatMessageRow(r));
    });
  }

  _formatTaskRow(row) {
    if (!row) return null;
    return {
      ...row,
      files: parseJsonSafe(row.files_json, []),
    };
  }

  createTask({ roomId = 'default', creatorId = 'agy', title, description = '', assigneeId = null, files = [] }) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`房间不存在: ${roomId}`);
    const cleanTitle = String(title || '').trim();
    if (!cleanTitle) throw new Error('任务标题不能为空');
    const cleanCreator = normalizeAgentId(creatorId);
    const cleanAssignee = assigneeId ? normalizeAgentId(assigneeId) : null;
    const ts = nowIso();
    const cleanFiles = Array.isArray(files) ? files.map((f) => String(f).trim()).filter(Boolean) : [];
    const info = this.db
      .prepare(
        `INSERT INTO tasks (room_id, title, description, status, progress, assignee_id, creator_id, files_json, last_summary, created_at, updated_at)
         VALUES (?, ?, ?, 'todo', 0, ?, ?, ?, '', ?, ?)`
      )
      .run(roomId, cleanTitle, String(description || ''), cleanAssignee, cleanCreator, JSON.stringify(cleanFiles), ts, ts);
    const task = this._formatTaskRow(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(info.lastInsertRowid));
    return task;
  }

  updateTask({ roomId = 'default', agentId = 'human', taskId, status, progress, summary, assigneeId, title, description, files }) {
    const existing = this.db.prepare('SELECT * FROM tasks WHERE id = ? AND room_id = ?').get(taskId, roomId);
    if (!existing) throw new Error(`任务不存在: #${taskId}`);
    const cleanAgentId = normalizeAgentId(agentId);
    const ts = nowIso();
    const nextStatus = status !== undefined && VALID_TASK_STATUSES.has(status) ? status : existing.status;
    let nextProgress =
      progress !== undefined && Number.isFinite(Number(progress))
        ? Math.max(0, Math.min(100, Math.round(Number(progress))))
        : existing.progress;
    if (nextStatus === 'done' && progress === undefined) {
      nextProgress = 100;
    }
    const nextSummary = summary !== undefined ? String(summary) : existing.last_summary;
    const nextAssignee = assigneeId !== undefined ? (assigneeId ? normalizeAgentId(assigneeId) : null) : existing.assignee_id;
    const nextTitle = title !== undefined ? String(title).trim() || existing.title : existing.title;
    const nextDescription = description !== undefined ? String(description || '') : existing.description;
    const nextFilesJson =
      files !== undefined
        ? JSON.stringify(Array.isArray(files) ? files.map((f) => String(f).trim()).filter(Boolean) : [])
        : existing.files_json;

    this.db
      .prepare(
        `UPDATE tasks
         SET title = ?, description = ?, files_json = ?, status = ?, progress = ?, assignee_id = ?, last_summary = ?, updated_at = ?
         WHERE id = ? AND room_id = ?`
      )
      .run(nextTitle, nextDescription, nextFilesJson, nextStatus, nextProgress, nextAssignee, nextSummary, ts, taskId, roomId);

    const updated = this._formatTaskRow(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId));
    let message = null;
    if ((summary && String(summary).trim()) || (status === 'done' && existing.status !== 'done')) {
      const statusLabel = { todo: '待办', in_progress: '进行中', review: '待审', done: '已完成' }[updated.status] || updated.status;
      const text = `📊 任务 #${updated.id}「${updated.title}」[${statusLabel} · ${updated.progress}%]${
        updated.last_summary ? `：${updated.last_summary}` : ''
      }`;
      message = this._insertMessageRow({
        roomId,
        senderId: cleanAgentId,
        channel: 'main',
        msgType: 'progress',
        content: text,
        mentions: [],
        replyTo: null,
        hopCount: 0,
      });
    }
    return { task: updated, message };
  }

  listTasks(roomId = 'default') {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE room_id = ? ORDER BY id DESC')
      .all(roomId);
    return rows.map((r) => this._formatTaskRow(r));
  }

  purgeExpiredLocks(roomId = null) {
    const now = nowIso();
    if (roomId) {
      this.db.prepare('DELETE FROM file_locks WHERE room_id = ? AND expires_at <= ?').run(roomId, now);
    } else {
      this.db.prepare('DELETE FROM file_locks WHERE expires_at <= ?').run(now);
    }
  }

  acquireFileLocks({ roomId = 'default', agentId, filePaths, taskId = null, reason = '', ttlMinutes = 30 }) {
    const room = this.getRoom(roomId);
    if (!room) throw new Error(`房间不存在: ${roomId}`);
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      return { ok: false, error: '请至少指定一个要锁定的路径', conflicts: [] };
    }
    const cleanAgentId = normalizeAgentId(agentId);
    const normalized = Array.from(new Set(filePaths.map((p) => normalizeRelPath(p))));
    const ttlMs = Math.max(1, Math.min(240, Number(ttlMinutes) || 30)) * 60 * 1000;
    const ts = nowIso();
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();

    return this._runInTransaction(() => {
      this.purgeExpiredLocks(roomId);
      const active = this.db
        .prepare('SELECT * FROM file_locks WHERE room_id = ?')
        .all(roomId);
      const conflicts = [];
      for (const reqPath of normalized) {
        for (const lock of active) {
          if (lock.agent_id !== cleanAgentId && pathsOverlap(reqPath, lock.file_path)) {
            conflicts.push({
              requested: reqPath,
              heldPath: lock.file_path,
              holder: lock.agent_id,
              reason: lock.reason,
              expiresAt: lock.expires_at,
            });
          }
        }
      }
      if (conflicts.length > 0) {
        return { ok: false, conflicts };
      }

      const upsert = this.db.prepare(`
        INSERT INTO file_locks (room_id, file_path, agent_id, task_id, reason, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(room_id, file_path) DO UPDATE SET
          agent_id = excluded.agent_id,
          task_id = excluded.task_id,
          reason = excluded.reason,
          created_at = excluded.created_at,
          expires_at = excluded.expires_at
      `);
      for (const reqPath of normalized) {
        upsert.run(roomId, reqPath, cleanAgentId, taskId ?? null, String(reason || ''), ts, expiresAt);
      }
      return {
        ok: true,
        locks: this.listFileLocks(roomId).filter((l) => normalized.includes(l.file_path)),
      };
    });
  }

  releaseFileLocks({ roomId = 'default', agentId, filePaths = null, force = false }) {
    const cleanAgentId = normalizeAgentId(agentId);
    return this._runInTransaction(() => {
      this.purgeExpiredLocks(roomId);
      if (Array.isArray(filePaths) && filePaths.length > 0) {
        const normalized = Array.from(new Set(filePaths.map((p) => normalizeRelPath(p))));
        let removed = 0;
        for (const p of normalized) {
          const info = force
            ? this.db.prepare('DELETE FROM file_locks WHERE room_id = ? AND file_path = ?').run(roomId, p)
            : this.db
                .prepare('DELETE FROM file_locks WHERE room_id = ? AND file_path = ? AND agent_id = ?')
                .run(roomId, p, cleanAgentId);
          removed += Number(info.changes || 0);
        }
        return { ok: true, removed };
      }
      const info = force
        ? this.db.prepare('DELETE FROM file_locks WHERE room_id = ?').run(roomId)
        : this.db.prepare('DELETE FROM file_locks WHERE room_id = ? AND agent_id = ?').run(roomId, cleanAgentId);
      return { ok: true, removed: Number(info.changes || 0) };
    });
  }

  listFileLocks(roomId = 'default') {
    this.purgeExpiredLocks(roomId);
    return this.db
      .prepare('SELECT * FROM file_locks WHERE room_id = ? ORDER BY created_at DESC')
      .all(roomId);
  }

  getRoomSnapshot(roomId = 'default', sinceId = 0) {
    const room = this.getRoom(roomId) || this.getRoom('default');
    const resolvedId = room ? room.id : 'default';
    return {
      room,
      rooms: this.listRooms(),
      agents: this.listAgents(),
      messages: this.getMessages({ roomId: resolvedId, sinceId, limit: 150 }),
      tasks: this.listTasks(resolvedId),
      locks: this.listFileLocks(resolvedId),
    };
  }
}
