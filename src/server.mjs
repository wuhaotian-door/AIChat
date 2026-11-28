import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_HOST, DEFAULT_PORT, ROOT_DIR, getDbPath } from './config.mjs';
import { ChatroomDB } from './db.mjs';
import { AgentDispatcher } from './dispatcher.mjs';

const PUBLIC_DIR = path.join(ROOT_DIR, 'src', 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

export function createChatroomServer({
  dbPath = getDbPath(),
  port = DEFAULT_PORT,
  host = DEFAULT_HOST,
  enableDispatcher = true,
} = {}) {
  const db = new ChatroomDB(dbPath);
  const sseClients = new Set();

  function broadcastUpdate(roomId = 'default', eventName = 'update') {
    const payload = `event: ${eventName}\ndata: ${JSON.stringify({ roomId, ts: Date.now() })}\n\n`;
    for (const client of sseClients) {
      if (!client.roomId || client.roomId === roomId) {
        try {
          client.res.write(payload);
        } catch {
          sseClients.delete(client);
        }
      }
    }
  }

  const dispatcher = enableDispatcher
    ? new AgentDispatcher(db, {
        onEvent: (ev) => broadcastUpdate(ev.roomId || 'default', 'update'),
      })
    : null;

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.res.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  heartbeat.unref?.();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // ── SSE 实时事件流 ────────────────────────────────────────
      if (method === 'GET' && pathname === '/api/events') {
        const roomId = reqUrl.searchParams.get('room') || '';
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        const entry = { res, roomId };
        sseClients.add(entry);
        req.on('close', () => {
          sseClients.delete(entry);
        });
        return;
      }

      // ── 查询房间全量或增量状态 ────────────────────────────────
      if (method === 'GET' && pathname === '/api/state') {
        const roomId = reqUrl.searchParams.get('room') || 'default';
        const sinceId = Number(reqUrl.searchParams.get('since')) || 0;
        const snap = db.getRoomSnapshot(roomId, sinceId);
        sendJson(res, 200, {
          ...snap,
          runningAgents: dispatcher ? dispatcher.getRunningAgents() : [],
        });
        return;
      }

      // ── 创建或更新房间 ────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const room = db.upsertRoom({
          id: body.id,
          name: body.name,
          workspace_path: body.workspace_path,
          mode: body.mode,
          auto_dispatch: body.auto_dispatch,
          max_hops: body.max_hops,
          spec_markdown: body.spec_markdown,
        });
        broadcastUpdate(room.id);
        sendJson(res, 200, { ok: true, room });
        return;
      }

      if (method === 'PATCH' && pathname.startsWith('/api/rooms/')) {
        const roomId = decodeURIComponent(pathname.slice('/api/rooms/'.length));
        const body = await readJsonBody(req);
        if (body.spec_markdown !== undefined && body.publish_spec) {
          const specRes = db.publishSpec({
            roomId,
            senderId: body.sender_id || 'human',
            specMarkdown: body.spec_markdown,
            summary: body.summary || '',
          });
          if (!specRes.ok) {
            sendJson(res, 403, specRes);
            return;
          }
          broadcastUpdate(roomId);
          sendJson(res, 200, specRes);
          return;
        }
        const room = db.upsertRoom({
          id: roomId,
          name: body.name,
          workspace_path: body.workspace_path,
          mode: body.mode,
          auto_dispatch: body.auto_dispatch,
          max_hops: body.max_hops,
          spec_markdown: body.spec_markdown,
        });
        broadcastUpdate(room.id);
        sendJson(res, 200, { ok: true, room });
        return;
      }

      // ── 发消息并立即唤醒被 @ 的智能体 ─────────────────────────
      if (method === 'POST' && pathname === '/api/messages') {
        const body = await readJsonBody(req);
        const roomId = body.room_id || 'default';
        const message = db.postMessage({
          roomId,
          senderId: body.sender_id || 'human',
          channel: body.channel || 'main',
          content: body.content,
          replyTo: body.reply_to ?? null,
          msgType: body.msg_type || 'chat',
        });
        broadcastUpdate(roomId);
        dispatcher?.poke();
        sendJson(res, 200, { ok: true, message });
        return;
      }

      // ── 共享任务看板 ──────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/tasks') {
        const body = await readJsonBody(req);
        const roomId = body.room_id || 'default';
        const task = db.createTask({
          roomId,
          creatorId: body.creator_id || 'human',
          title: body.title,
          description: body.description || '',
          assigneeId: body.assignee_id || null,
          files: body.files || [],
        });
        broadcastUpdate(roomId);
        sendJson(res, 200, { ok: true, task });
        return;
      }

      if (method === 'PATCH' && pathname.startsWith('/api/tasks/')) {
        const taskId = Number(pathname.slice('/api/tasks/'.length));
        const body = await readJsonBody(req);
        const roomId = body.room_id || 'default';
        const updated = db.updateTask({
          roomId,
          agentId: body.agent_id || 'human',
          taskId,
          status: body.status,
          progress: body.progress,
          summary: body.summary,
          assigneeId: body.assignee_id,
          title: body.title,
        });
        broadcastUpdate(roomId);
        sendJson(res, 200, { ok: true, ...updated });
        return;
      }

      // ── 文件互斥锁 ────────────────────────────────────────────
      if (method === 'POST' && pathname === '/api/locks') {
        const body = await readJsonBody(req);
        const roomId = body.room_id || 'default';
        const lockRes = db.acquireFileLocks({
          roomId,
          agentId: body.agent_id || 'human',
          filePaths: body.file_paths || [],
          taskId: body.task_id ?? null,
          reason: body.reason || '',
          ttlMinutes: body.ttl_minutes ?? 30,
        });
        if (lockRes.ok) broadcastUpdate(roomId);
        sendJson(res, lockRes.ok ? 200 : 409, lockRes);
        return;
      }

      if (method === 'POST' && pathname === '/api/locks/unlock') {
        const body = await readJsonBody(req);
        const roomId = body.room_id || 'default';
        const unlockRes = db.releaseFileLocks({
          roomId,
          agentId: body.agent_id || 'human',
          filePaths: body.file_paths || null,
          force: body.force !== false,
        });
        broadcastUpdate(roomId);
        sendJson(res, 200, unlockRes);
        return;
      }

      // ── 停止正在运行的 CLI 智能体 ──────────────────────────────
      if (method === 'POST' && pathname === '/api/dispatcher/stop') {
        const body = await readJsonBody(req);
        if (!dispatcher) {
          sendJson(res, 200, { ok: true, stopped: 0 });
          return;
        }
        if (body.agent_id) {
          const stopped = dispatcher.stopAgent(body.agent_id) ? 1 : 0;
          broadcastUpdate(body.room_id || 'default');
          sendJson(res, 200, { ok: true, stopped });
        } else {
          const stopped = dispatcher.stopAll();
          broadcastUpdate(body.room_id || 'default');
          sendJson(res, 200, { ok: true, stopped });
        }
        return;
      }

      // ── MCP Server 内部唤醒通知 ───────────────────────────────
      if (method === 'POST' && pathname === '/api/internal/notify') {
        const body = await readJsonBody(req);
        const roomId = body.roomId || 'default';
        broadcastUpdate(roomId);
        dispatcher?.poke();
        sendJson(res, 200, { ok: true });
        return;
      }

      // ── 静态前端资源 ──────────────────────────────────────────
      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, rel);
        if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Not Found');
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(resolved).pipe(res);
        return;
      }

      sendJson(res, 404, { ok: false, error: '接口不存在' });
    } catch (err) {
      sendJson(res, 400, { ok: false, error: err?.message || String(err) });
    }
  });

  if (dispatcher) {
    dispatcher.start();
  }

  return {
    server,
    db,
    dispatcher,
    listen() {
      return new Promise((resolve) => {
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(addr);
        });
      });
    },
    close() {
      clearInterval(heartbeat);
      for (const client of sseClients) {
        try {
          client.res.end();
        } catch {}
      }
      sseClients.clear();
      dispatcher?.dispose();
      return new Promise((resolve) => {
        server.close(() => {
          try {
            db.close();
          } catch {}
          resolve();
        });
      });
    },
  };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const app = createChatroomServer();
  app.listen().then((addr) => {
    const url = `http://${addr.address}:${addr.port}`;
    console.log(`[AI 聊天室] 已启动：${url}`);
    console.log(`[AI 聊天室] 群主：Antigravity (agy) · 数据库：${getDbPath()}`);
  });

  const shutdown = () => {
    app.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
