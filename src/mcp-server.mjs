import { DEFAULT_HOST, DEFAULT_PORT, getDbPath } from './config.mjs';
import { ChatroomDB, normalizeAgentId } from './db.mjs';

const ENV_DEFAULT_AGENT = process.env.CHATROOM_DEFAULT_AGENT || '';
let detectedClientAgent = '';

function inferAgentFromClientName(clientName = '') {
  const s = String(clientName || '').toLowerCase();
  if (!s) return '';
  if (s.includes('codex')) return 'codex-desktop';
  if (s.includes('claude')) return 'claude';
  if (s.includes('workbuddy') || s.includes('codebuddy') || s.includes('genie')) return 'workbuddy';
  if (s.includes('antigravity') || s.includes('agy')) return 'agy';
  return '';
}

function getDefaultAgent() {
  const normalizedEnv = ENV_DEFAULT_AGENT ? normalizeAgentId(ENV_DEFAULT_AGENT) : '';
  if (detectedClientAgent === 'codex-desktop' && normalizedEnv === 'codex') {
    return 'codex';
  }
  if (detectedClientAgent) return normalizeAgentId(detectedClientAgent);
  if ((process.env.CODEX_CLI_PATH || process.env.CODEX_HOME) && normalizedEnv === 'claude') {
    return 'codex-desktop';
  }
  return normalizeAgentId(ENV_DEFAULT_AGENT || 'agy');
}

const db = new ChatroomDB(getDbPath());

let useContentLength = false;
let recvBuffer = Buffer.alloc(0);

function sendJsonRpc(payload) {
  const json = JSON.stringify(payload);
  if (useContentLength) {
    const byteLen = Buffer.byteLength(json, 'utf8');
    process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  } else {
    process.stdout.write(`${json}\n`);
  }
}

function sendResult(id, result) {
  sendJsonRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  sendJsonRpc({
    jsonrpc: '2.0',
    id: id ?? null,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  });
}

function notifyServer(roomId) {
  fetch(`http://${DEFAULT_HOST}:${DEFAULT_PORT}/api/internal/notify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roomId }),
    signal: AbortSignal.timeout(400),
  }).catch(() => {});
}

const TOOLS = [
  {
    name: 'room_sync',
    description:
      '拉取 AI 聊天室的置顶契约黑板、最近消息流、共享任务看板与当前文件锁。建议每次开干前先调用。',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '项目房间 ID，默认 default' },
        since_id: { type: 'number', description: '增量拉取起始消息 ID，默认 0 返回最近 150 条' },
        agent_id: { type: 'string', description: '当前调用方智能体 ID（可选，用于刷新在线状态）' },
      },
    },
  },
  {
    name: 'room_post',
    description:
      '向 AI 聊天室发送消息，可用 @agy、@claude、@codex、@workbuddy、@codex-desktop 或 @all 点名协作。',
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        sender_id: { type: 'string', description: '发送者 ID（agy / claude / codex / codex-desktop / workbuddy / human）' },
        channel: { type: 'string', description: '频道，默认 main，联调可使用 debug' },
        content: { type: 'string', description: '消息正文（支持 Markdown 与 @提及）' },
        reply_to: { type: 'number', description: '回复的父消息 ID（用于防死循环跳数统计）' },
      },
    },
  },
  {
    name: 'spec_publish',
    description: '发布或更新房间置顶项目契约黑板（仅群主 agy 或项目负责人 human 可调用）。',
    inputSchema: {
      type: 'object',
      required: ['spec_markdown'],
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        sender_id: { type: 'string', description: '调用方 ID（必须为 agy 或 human）' },
        spec_markdown: { type: 'string', description: '完整的置顶项目契约 Markdown 内容' },
        summary: { type: 'string', description: '本次契约变更的简短公告' },
      },
    },
  },
  {
    name: 'task_create',
    description: '在共享任务看板中创建子任务卡片。',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        creator_id: { type: 'string', description: '创建者 ID，默认 agy' },
        title: { type: 'string', description: '任务标题' },
        description: { type: 'string', description: '验收标准与接口说明' },
        assignee_id: { type: 'string', description: '指派智能体 ID（如 claude / codex / workbuddy / codex-desktop）' },
        files: { type: 'array', items: { type: 'string' }, description: '预计涉及的相对文件路径列表' },
      },
    },
  },
  {
    name: 'task_update',
    description: '更新共享任务进度百分比、状态与阶段性汇报。',
    inputSchema: {
      type: 'object',
      required: ['task_id'],
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        agent_id: { type: 'string', description: '更新者 ID' },
        task_id: { type: 'number', description: '任务 ID' },
        status: { type: 'string', enum: ['todo', 'in_progress', 'review', 'done'], description: '任务状态' },
        progress: { type: 'number', description: '进度百分比 0..100' },
        summary: { type: 'string', description: '进展简报（填写后将同步一条进度通知到群聊）' },
        assignee_id: { type: 'string', description: '重新指派负责人 ID' },
      },
    },
  },
  {
    name: 'file_lock',
    description: '在修改文件或目录前申请互斥锁，避免多个智能体同时覆盖同一文件。',
    inputSchema: {
      type: 'object',
      required: ['file_paths'],
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        agent_id: { type: 'string', description: '申请锁的智能体 ID' },
        file_paths: { type: 'array', items: { type: 'string' }, description: '要锁定的相对路径列表，例如 ["src/auth/login.ts"]' },
        task_id: { type: 'number', description: '关联的任务 ID（可选）' },
        reason: { type: 'string', description: '锁定原因' },
        ttl_minutes: { type: 'number', description: '锁超时分钟数，默认 30' },
      },
    },
  },
  {
    name: 'file_unlock',
    description: '开发完成后释放自己持有的文件互斥锁。',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        agent_id: { type: 'string', description: '智能体 ID' },
        file_paths: { type: 'array', items: { type: 'string' }, description: '要释放的路径；省略则释放该智能体在房间内的全部锁' },
      },
    },
  },
  {
    name: 'room_configure',
    description: '切换聊天室开发模式（discuss 只读讨论 / develop 协作开发）、工作区目录或自动唤醒开关。',
    inputSchema: {
      type: 'object',
      properties: {
        room_id: { type: 'string', description: '房间 ID，默认 default' },
        name: { type: 'string', description: '项目房间名称' },
        workspace_path: { type: 'string', description: '目标开发项目的绝对目录路径' },
        mode: { type: 'string', enum: ['discuss', 'develop'], description: 'discuss 为只读讨论模式，develop 为可写开发模式' },
        auto_dispatch: { type: 'boolean', description: '是否开启 @提及自动唤醒命令行智能体' },
        max_hops: { type: 'number', description: '智能体互 @ 最大连续轮次熔断阈值（1..10）' },
      },
    },
  },
];

function wrapToolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function handleToolCall(name, args = {}) {
  const roomId = args.room_id || 'default';
  switch (name) {
    case 'room_sync': {
      const targetAgent = args.agent_id || getDefaultAgent();
      if (targetAgent) {
        db.touchAgent(targetAgent, 'online', '已连接 MCP');
      }
      const snap = db.getRoomSnapshot(roomId, Number(args.since_id) || 0);
      return wrapToolResult(snap);
    }
    case 'room_post': {
      const senderId = args.sender_id || getDefaultAgent();
      const msg = db.postMessage({
        roomId,
        senderId,
        channel: args.channel || 'main',
        content: args.content,
        replyTo: args.reply_to ?? null,
      });
      notifyServer(roomId);
      return wrapToolResult({ ok: true, message: msg });
    }
    case 'spec_publish': {
      const senderId = args.sender_id || getDefaultAgent();
      const res = db.publishSpec({
        roomId,
        senderId,
        specMarkdown: args.spec_markdown,
        summary: args.summary || '',
      });
      if (res.ok) notifyServer(roomId);
      return wrapToolResult(res, !res.ok);
    }
    case 'task_create': {
      const task = db.createTask({
        roomId,
        creatorId: args.creator_id || getDefaultAgent(),
        title: args.title,
        description: args.description || '',
        assigneeId: args.assignee_id || null,
        files: args.files || [],
      });
      notifyServer(roomId);
      return wrapToolResult({ ok: true, task });
    }
    case 'task_update': {
      const res = db.updateTask({
        roomId,
        agentId: args.agent_id || getDefaultAgent(),
        taskId: Number(args.task_id),
        status: args.status,
        progress: args.progress,
        summary: args.summary,
        assigneeId: args.assignee_id,
      });
      notifyServer(roomId);
      return wrapToolResult({ ok: true, ...res });
    }
    case 'file_lock': {
      const res = db.acquireFileLocks({
        roomId,
        agentId: args.agent_id || getDefaultAgent(),
        filePaths: args.file_paths,
        taskId: args.task_id ?? null,
        reason: args.reason || '',
        ttlMinutes: args.ttl_minutes ?? 30,
      });
      if (res.ok) notifyServer(roomId);
      return wrapToolResult(res, !res.ok);
    }
    case 'file_unlock': {
      const res = db.releaseFileLocks({
        roomId,
        agentId: args.agent_id || getDefaultAgent(),
        filePaths: args.file_paths || null,
      });
      notifyServer(roomId);
      return wrapToolResult(res);
    }
    case 'room_configure': {
      const room = db.upsertRoom({
        id: roomId,
        name: args.name,
        workspace_path: args.workspace_path,
        mode: args.mode,
        auto_dispatch: args.auto_dispatch,
        max_hops: args.max_hops,
      });
      notifyServer(roomId);
      return wrapToolResult({ ok: true, room });
    }
    default:
      return wrapToolResult({ ok: false, error: `未知工具: ${name}` }, true);
  }
}

function handleRpcMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  if (!method) return;

  // Notification（无 id）不返回响应
  const isNotification = id === undefined || id === null;

  try {
    if (method === 'initialize') {
      const clientProto = params?.protocolVersion || '2024-11-05';
      const inferred = inferAgentFromClientName(params?.clientInfo?.name || '');
      if (inferred) {
        detectedClientAgent = inferred;
      }
      try {
        db.touchAgent(getDefaultAgent(), 'online', '已连接 MCP');
      } catch {}
      sendResult(id, {
        protocolVersion: clientProto,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'ai-chatroom',
          version: '0.1.0',
        },
      });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    if (method === 'ping') {
      if (!isNotification) sendResult(id, {});
      return;
    }
    if (method === 'tools/list') {
      sendResult(id, { tools: TOOLS });
      return;
    }
    if (method === 'tools/call') {
      const result = handleToolCall(params?.name, params?.arguments || {});
      sendResult(id, result);
      return;
    }
    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    process.stderr.write(`[ai-chatroom-mcp] ${err?.stack || err}\n`);
    if (!isNotification) {
      sendError(id, -32603, err?.message || String(err));
    }
  }
}

function drainBuffer() {
  while (recvBuffer.length > 0) {
    // 跳过前导空白/换行
    let start = 0;
    while (start < recvBuffer.length && (recvBuffer[start] === 0x0d || recvBuffer[start] === 0x0a || recvBuffer[start] === 0x20 || recvBuffer[start] === 0x09)) {
      start += 1;
    }
    if (start > 0) {
      recvBuffer = recvBuffer.subarray(start);
    }
    if (recvBuffer.length === 0) break;

    const headProbe = recvBuffer.subarray(0, Math.min(32, recvBuffer.length)).toString('ascii');
    if (/^Content-Length:/i.test(headProbe)) {
      useContentLength = true;
      const sepCrlf = recvBuffer.indexOf('\r\n\r\n');
      const sepLf = recvBuffer.indexOf('\n\n');
      let headerEnd = -1;
      let sepLen = 4;
      if (sepCrlf !== -1 && (sepLf === -1 || sepCrlf < sepLf)) {
        headerEnd = sepCrlf;
        sepLen = 4;
      } else if (sepLf !== -1) {
        headerEnd = sepLf;
        sepLen = 2;
      }
      if (headerEnd === -1) break;

      const headerStr = recvBuffer.subarray(0, headerEnd).toString('ascii');
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        recvBuffer = recvBuffer.subarray(headerEnd + sepLen);
        continue;
      }
      const len = Number(match[1]);
      const bodyStart = headerEnd + sepLen;
      if (recvBuffer.length < bodyStart + len) break;

      const bodyStr = recvBuffer.subarray(bodyStart, bodyStart + len).toString('utf8');
      recvBuffer = recvBuffer.subarray(bodyStart + len);
      try {
        handleRpcMessage(JSON.parse(bodyStr));
      } catch (err) {
        process.stderr.write(`[ai-chatroom-mcp] JSON parse error: ${err.message}\n`);
      }
    } else {
      const nl = recvBuffer.indexOf('\n');
      if (nl === -1) break;
      const line = recvBuffer.subarray(0, nl).toString('utf8').trim();
      recvBuffer = recvBuffer.subarray(nl + 1);
      if (!line) continue;
      try {
        handleRpcMessage(JSON.parse(line));
      } catch (err) {
        process.stderr.write(`[ai-chatroom-mcp] Line JSON parse error: ${err.message}\n`);
      }
    }
  }
}

process.stdin.on('data', (chunk) => {
  recvBuffer = Buffer.concat([recvBuffer, chunk]);
  drainBuffer();
});

process.stdin.on('end', () => {
  try {
    db.close();
  } catch {}
  process.exit(0);
});

process.on('SIGINT', () => {
  try {
    db.close();
  } catch {}
  process.exit(0);
});
