import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, getDataDir, getRuntimeDir } from './config.mjs';

const DEFAULT_TIMEOUT_MS = 180_000;

function buildPromptText({ room, agent, triggerMsg, recentMessages, tasks, locks }) {
  const modeText =
    room.mode === 'discuss'
      ? '当前模式：【只读讨论模式 (discuss)】——严禁修改、创建或删除任何项目文件，只输出分析建议或方案。'
      : '当前模式：【协作开发模式 (develop)】——可以修改代码，但动手改文件前务必先确认文件锁（建议通过 MCP 调用 file_lock / task_update / room_post）。';

  const openTasks = tasks
    .filter((t) => t.status !== 'done')
    .slice(0, 12)
    .map((t) => `- #${t.id} [${t.status} ${t.progress}%] ${t.title}（指派: ${t.assignee_id || '未指派'}）`)
    .join('\n');

  const activeLocks = locks
    .slice(0, 15)
    .map((l) => `- ${l.file_path} -> 持有者: ${l.agent_id}${l.reason ? ` (${l.reason})` : ''}`)
    .join('\n');

  const msgHistory = recentMessages
    .slice(-12)
    .map((m) => `[#${m.id} ${m.sender_id} | hop=${m.hop_count}] ${m.content}`)
    .join('\n');

  const roleHint =
    agent.id === 'agy'
      ? '你是本群【群主 (agy)】。请负责方案拍板、任务拆解与协调调度；若通过 MCP 工具更新黑板（spec_publish）、建任务（task_create）或发群消息（room_post），完成后用简明中文总结。'
      : `你是【${agent.display_name} (${agent.id})】。若环境中已挂载 ai-chatroom MCP，请优先通过 MCP 的 room_post / task_update / file_lock 同步状态；若无 MCP 或直接输出文本，你的最终回复也会自动回传到聊天室。`;

  return [
    `# AI 聊天室协同上下文`,
    `- 房间: ${room.name} (${room.id})`,
    `- 项目工作目录: ${room.workspace_path}`,
    `- ${modeText}`,
    `- 当前跳数: ${triggerMsg.hop_count} / 上限 ${room.max_hops}（如需继续点名他人，请合理使用 @claude / @codex / @agy）`,
    '',
    `## 你的角色说明`,
    roleHint,
    '',
    `## 置顶契约黑板 (v${room.spec_version})`,
    room.spec_markdown || '（暂无契约）',
    '',
    `## 当前进行中的任务`,
    openTasks || '（暂无待办或进行中任务）',
    '',
    `## 当前文件互斥锁`,
    activeLocks || '（当前无文件锁）',
    '',
    `## 最近群聊记录`,
    msgHistory || '（暂无记录）',
    '',
    `## 本次点名任务（来自 ${triggerMsg.sender_id}，消息 #${triggerMsg.id}）`,
    triggerMsg.content,
    '',
    '请直接用简体中文输出高质量的协作回复（避免无意义寒暄）。',
    '注意：仅在确实需要点名某成员接手或回复时才写 @成员ID；若只是在汇报中提及成员名，请使用反引号（例如 `agy`、`codex`），避免误触发自动唤醒。',
  ].join('\n');
}

function formatCliErrorHint(agentId, rawError = '') {
  const err = String(rawError || '');
  if (agentId === 'agy' && /auto-denied|permission/i.test(err)) {
    return '提示：Antigravity CLI 在无头模式下拦截了未授权工具，请检查房间模式或改由 Antigravity 桌面端通过 MCP 回复。';
  }
  return '';
}

function shortenToolTarget(input = {}) {
  const candidate = input.file_path || input.path || input.TargetFile || input.AbsolutePath || input.DirectoryPath || input.pattern || input.query || '';
  if (!candidate) return '';
  const clean = String(candidate).replace(/\\/g, '/');
  const parts = clean.split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : clean;
}

function pushStreamAction(stateObj, actionText) {
  if (!actionText) return;
  if (!Array.isArray(stateObj.recentActions)) stateObj.recentActions = [];
  if (stateObj.recentActions[stateObj.recentActions.length - 1] !== actionText) {
    stateObj.recentActions.push(actionText);
    if (stateObj.recentActions.length > 6) {
      stateObj.recentActions.shift();
    }
  }
  stateObj.phase = actionText;
}

/**
 * 解析 claude / codex / agy 的流式 NDJSON 事件行，提取实时动作阶段与增量回复
 */
export function parseStreamEventLine(agentId, rawLine, stateObj) {
  const line = String(rawLine || '').trim();
  if (!line) return false;
  if (!stateObj.rawFallbackLines) stateObj.rawFallbackLines = [];
  if (!stateObj.codexMessages) stateObj.codexMessages = [];
  if (!stateObj.recentActions) stateObj.recentActions = [];

  if (!line.startsWith('{')) {
    stateObj.rawFallbackLines.push(line);
    return false;
  }

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    stateObj.rawFallbackLines.push(line);
    return false;
  }

  if (agentId === 'claude') {
    if (obj.type === 'system') {
      if (obj.subtype === 'init') {
        stateObj.phase = '⚙️ 会话初始化完成';
        return true;
      }
      if (obj.subtype === 'thinking_tokens') {
        stateObj.phase = `🧠 深度思考中 (${obj.estimated_tokens || 0} tok)…`;
        return true;
      }
    }
    if (obj.type === 'assistant' && Array.isArray(obj.message?.content)) {
      let updated = false;
      for (const block of obj.message.content) {
        if (block?.type === 'tool_use') {
          const name = String(block.name || '');
          const target = shortenToolTarget(block.input || {});
          let act = `🔧 调用 ${name}`;
          if (/^(Read|Glob|Grep)$/i.test(name)) act = `📖 查阅 ${target || '项目文件'}`;
          else if (/^(Edit|Write|NotebookEdit)$/i.test(name)) act = `✏️ 修改 ${target || '代码文件'}`;
          else if (/^Bash$/i.test(name)) act = '💻 执行终端命令';
          else if (name.startsWith('mcp__')) act = '🔗 同步聊天室 MCP';
          pushStreamAction(stateObj, act);
          updated = true;
        } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
          stateObj.partialText = block.text;
          stateObj.phase = '✍️ 正在输出方案…';
          updated = true;
        }
      }
      return updated;
    }
    if (obj.type === 'result' && typeof obj.result === 'string') {
      stateObj.finalText = obj.result.trim();
      stateObj.phase = '✅ 生成完成';
      return true;
    }
    return false;
  }

  if (agentId === 'codex') {
    if (obj.type === 'thread.started') {
      stateObj.phase = '⚙️ Codex 会话已就绪';
      return true;
    }
    if (obj.type === 'turn.started') {
      stateObj.phase = '🧠 正在分析代码与上下文…';
      return true;
    }
    if (
      (obj.type === 'item.started' || obj.type === 'item.updated' || obj.type === 'item.completed') &&
      obj.item
    ) {
      const item = obj.item;
      if (item.type === 'command_execution') {
        const cmd = String(item.command || '').trim().slice(0, 40);
        pushStreamAction(stateObj, `💻 执行: ${cmd || '终端命令'}`);
        return true;
      }
      if (item.type === 'file_change') {
        const fp = item.changes?.[0]?.path ? path.basename(item.changes[0].path) : '';
        pushStreamAction(stateObj, `✏️ 修改文件${fp ? `: ${fp}` : ''}`);
        return true;
      }
      if (item.type === 'mcp_tool_call') {
        pushStreamAction(stateObj, `🔗 调用 MCP: ${item.tool || 'ai-chatroom'}`);
        return true;
      }
      if (item.type === 'reasoning') {
        stateObj.phase = '🧠 推演中…';
        return true;
      }
      if (obj.type === 'item.completed' && item.type === 'agent_message' && typeof item.text === 'string') {
        const txt = item.text.trim();
        if (txt) {
          stateObj.codexMessages.push(txt);
          stateObj.partialText = stateObj.codexMessages.join('\n\n');
          stateObj.finalText = stateObj.partialText;
          stateObj.phase = '✍️ 已生成回复';
          return true;
        }
      }
    }
    return false;
  }

  if (agentId === 'agy') {
    if (obj.event === 'init') {
      stateObj.phase = '👑 群主会话已就绪';
      return true;
    }
    if (obj.event === 'step_update' && obj.step_update) {
      const su = obj.step_update;
      if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
        stateObj.partialText = `${stateObj.partialText || ''}${su.text_delta}`;
        stateObj.phase = '✍️ 群主正在流式回复…';
        return true;
      }
      if (su.step_type && su.step_type !== 'user_input') {
        pushStreamAction(stateObj, `🔧 执行步骤: ${su.step_type}`);
        return true;
      }
    }
    if (obj.event === 'result' && typeof obj.result?.response === 'string') {
      stateObj.finalText = obj.result.response.trim();
      stateObj.phase = '✅ 群主答复完成';
      return true;
    }
    return false;
  }

  if (typeof obj?.result === 'string' && obj.result.trim()) {
    stateObj.finalText = obj.result.trim();
    return true;
  }
  return false;
}

export class AgentDispatcher {
  constructor(db, { onEvent = null, pollIntervalMs = 1500, timeoutMs = DEFAULT_TIMEOUT_MS, snapshotManager = null } = {}) {
    this.db = db;
    this.onEvent = onEvent;
    this.pollIntervalMs = pollIntervalMs;
    this.timeoutMs = timeoutMs;
    this.snapshotManager = snapshotManager;
    this.queues = new Map();
    this.active = new Map();
    this.liveStreams = new Map();
    this.timer = null;
    this.running = false;
    this.stopped = false;
  }

  getLiveStreams(roomId = null) {
    const list = [];
    for (const entry of this.liveStreams.values()) {
      if (roomId && entry.roomId !== roomId) continue;
      list.push({
        agentId: entry.agentId,
        displayName: entry.displayName,
        badge: entry.badge,
        roomId: entry.roomId,
        msgId: entry.msgId,
        phase: entry.phase,
        partialText: entry.partialText,
        recentActions: [...entry.recentActions],
        startedAt: entry.startedAt,
      });
    }
    return list;
  }

  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      this.poke();
    }, this.pollIntervalMs);
    this.timer.unref?.();
    this.poke();
  }

  dispose() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stopAll();
  }

  _emit(type, payload = {}) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent({ type, ...payload });
      } catch {
        // 忽略广播回调异常
      }
    }
  }

  _ensureMcpConfigFile() {
    const runtimeDir = getRuntimeDir();
    fs.mkdirSync(runtimeDir, { recursive: true });
    const cfgPath = path.join(runtimeDir, 'mcp-client-config.json');
    const mcpScript = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
    const payload = {
      mcpServers: {
        'ai-chatroom': {
          command: process.execPath,
          args: [mcpScript],
          env: {
            CHATROOM_DATA_DIR: getDataDir(),
          },
        },
      },
    };
    fs.writeFileSync(cfgPath, JSON.stringify(payload, null, 2), 'utf8');
    return cfgPath;
  }

  poke() {
    if (this.stopped) return 0;
    const claimed = this.db.claimUndispatchedMessages();
    if (!claimed.length) return 0;
    let enqueued = 0;

    for (const msg of claimed) {
      const room = this.db.getRoom(msg.room_id);
      if (!room) continue;
      if (!room.auto_dispatch) continue;

      const mentions = Array.isArray(msg.mentions) ? msg.mentions : [];
      if (!mentions.length) continue;

      const desktopTargets = mentions.filter((id) => {
        const agent = this.db.getAgent(id);
        return agent && agent.kind === 'desktop-mcp' && agent.auto_wake === 0;
      });
      if (desktopTargets.includes('codex-desktop') && msg.msg_type !== 'system') {
        this.db.postMessage({
          roomId: room.id,
          senderId: 'agy',
          channel: msg.channel || 'main',
          msgType: 'system',
          content:
            '💡 @codex-desktop 是图形桌面窗口，不支持网页后台自动拉起：如需全自动回复请直接点名同源的 @codex；如需在桌面端内协同，请运行一次 npm run register-mcp 并在桌面端窗口让它调用 room_sync 同步。',
          replyTo: msg.id,
          hopCount: 0,
        });
        this._emit('message', { roomId: room.id });
      }
      if (desktopTargets.includes('workbuddy') && msg.msg_type !== 'system') {
        this.db.postMessage({
          roomId: room.id,
          senderId: 'agy',
          channel: msg.channel || 'main',
          msgType: 'system',
          content:
            '💡 @workbuddy 是图形桌面窗口（内置精简内核不支持命令行独立登录），不支持网页后台自动拉起：请直接在 WorkBuddy 桌面端窗口让它调用 room_sync 同步群消息并回复。',
          replyTo: msg.id,
          hopCount: 0,
        });
        this._emit('message', { roomId: room.id });
      }

      const cliTargets = mentions.filter((id) => {
        const agent = this.db.getAgent(id);
        return agent && agent.auto_wake === 1 && agent.cli_available === 1;
      });
      if (!cliTargets.length) continue;

      if (msg.hop_count > room.max_hops) {
        this.db.postMessage({
          roomId: room.id,
          senderId: 'agy',
          channel: msg.channel || 'main',
          msgType: 'system',
          content: `⚠️ 已触发防死循环熔断：智能体连续互相 @ 已达 ${msg.hop_count} 轮（上限 ${room.max_hops} 轮），已暂停自动唤醒。请群主 @agy 或项目负责人人工确认下一步。`,
          replyTo: msg.id,
          hopCount: 0,
        });
        this._emit('message', { roomId: room.id });
        continue;
      }

      for (const targetId of cliTargets) {
        this._enqueue(targetId, { roomId: room.id, msg });
        enqueued += 1;
      }
    }
    return enqueued;
  }

  _enqueue(agentId, job) {
    if (!this.queues.has(agentId)) {
      this.queues.set(agentId, []);
    }
    this.queues.get(agentId).push(job);
    if (!this.active.has(agentId)) {
      void this._drainAgentQueue(agentId);
    }
  }

  async _drainAgentQueue(agentId) {
    const queue = this.queues.get(agentId);
    if (!queue || queue.length === 0 || this.stopped) return;
    if (this.active.has(agentId)) return;

    const job = queue.shift();
    await this._runJob(agentId, job);

    if (!this.stopped && queue.length > 0) {
      setImmediate(() => {
        void this._drainAgentQueue(agentId);
      });
    }
  }

  _buildCliInvocation({ agent, room, promptText, mcpConfigPath, msg }) {
    const cliPath = agent.cli_path;
    const workdir = room.workspace_path && fs.existsSync(room.workspace_path) ? room.workspace_path : ROOT_DIR;
    const isDiscuss = room.mode === 'discuss';
    let command = cliPath;
    let args = [];
    let extraEnv = {};
    let stdinText = promptText;
    let tempPromptFile = null;

    if (agent.id === 'claude') {
      const permMode = isDiscuss ? 'plan' : 'acceptEdits';
      command = cliPath;
      args = [
        '-p',
        '--verbose',
        '--no-session-persistence',
        '--output-format',
        'stream-json',
        '--mcp-config',
        mcpConfigPath,
        '--permission-mode',
        permMode,
      ];
    } else if (agent.id === 'codex') {
      const sandbox = isDiscuss ? 'read-only' : 'workspace-write';
      const codexArgs = [
        'exec',
        '--json',
        '-c',
        'mcp_servers.ai-chatroom.env.CHATROOM_DEFAULT_AGENT="codex"',
        '--ephemeral',
        '--skip-git-repo-check',
        '-C',
        workdir,
        '-s',
        sandbox,
        '-',
      ];
      if (cliPath.toLowerCase().endsWith('.js')) {
        command = process.execPath;
        args = [cliPath, ...codexArgs];
      } else {
        command = cliPath;
        args = codexArgs;
      }
    } else if (agent.id === 'agy') {
      const agyMode = isDiscuss ? 'plan' : 'accept-edits';
      const agyPrompt =
        promptText.length > 16000 ? `（前文已截断）\n${promptText.slice(-15500)}` : promptText;
      const agySettings = JSON.stringify({
        permissions: {
          allow: ['mcp(ai-chatroom_ai-chatroom:*)', 'mcp(ai-chatroom:*)'],
        },
      });
      command = cliPath;
      args = [
        '-p',
        agyPrompt,
        '--output-format',
        'stream-json',
        '--mode',
        agyMode,
        '--settings',
        agySettings,
      ];
      stdinText = null;
    } else {
      throw new Error(`暂不支持自动拉起该成员 CLI: ${agent.id}`);
    }

    return { workdir, command, args, extraEnv, stdinText, tempPromptFile };
  }

  async _runJob(agentId, { roomId, msg }) {
    const room = this.db.getRoom(roomId);
    const agent = this.db.getAgent(agentId);
    if (!room || !agent || !agent.cli_available || !agent.cli_path) return;

    const mcpConfigPath = this._ensureMcpConfigFile();
    const snap = this.db.getRoomSnapshot(roomId, 0);
    const promptText = buildPromptText({
      room,
      agent,
      triggerMsg: msg,
      recentMessages: snap.messages,
      tasks: snap.tasks,
      locks: snap.locks,
    });

    const maxMsgIdBefore = this.db.getMaxMessageId(roomId);
    const { workdir, command, args, extraEnv, stdinText, tempPromptFile } = this._buildCliInvocation({
      agent,
      room,
      promptText,
      mcpConfigPath,
      msg,
    });

    if (room.mode === 'develop' && this.snapshotManager) {
      try {
        this.snapshotManager.createSnapshot({
          roomId,
          workspacePath: workdir,
          label: `自动备份：@${agentId} 执行 #${msg.id} 前`,
          agentId,
          skipIfUnchanged: true,
        });
      } catch {}
    }

    const streamState = {
      agentId,
      displayName: agent.display_name,
      badge: agent.badge,
      roomId,
      msgId: msg.id,
      phase: `🚀 正在响应 #${msg.id}`,
      partialText: '',
      finalText: '',
      codexMessages: [],
      rawFallbackLines: [],
      recentActions: [],
      startedAt: Date.now(),
    };
    this.liveStreams.set(agentId, streamState);
    this.db.touchAgent(agentId, 'running', streamState.phase);
    this._emit('agent', { roomId, agentId, status: 'running' });
    this._emit('stream', { roomId, agentId });

    const env = {
      ...process.env,
      ...extraEnv,
      CHATROOM_DATA_DIR: getDataDir(),
      CHATROOM_DEFAULT_AGENT: agentId,
    };

    let lineBuf = '';
    let lastEmitAt = 0;
    const maybeEmitStream = (force = false) => {
      const now = Date.now();
      if (!force && now - lastEmitAt < 150) return;
      lastEmitAt = now;
      this.db.touchAgent(agentId, 'running', streamState.phase);
      this._emit('stream', { roomId, agentId });
    };

    const result = await new Promise((resolve) => {
      const child = spawn(command, args, {
        cwd: workdir,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      this.active.set(agentId, {
        child,
        pid: child.pid,
        roomId,
        msgId: msg.id,
        aborted: false,
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (settled) return;
        this._killPidTree(child.pid, child);
      }, this.timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (chunk) => {
        const str = chunk.toString('utf8');
        stdout += str;
        lineBuf += str;
        let nl;
        let changed = false;
        while ((nl = lineBuf.indexOf('\n')) !== -1) {
          const line = lineBuf.slice(0, nl);
          lineBuf = lineBuf.slice(nl + 1);
          if (parseStreamEventLine(agentId, line, streamState)) {
            changed = true;
          }
        }
        if (changed) {
          maybeEmitStream();
        }
      });
      child.stderr?.on('data', (chunk) => {
        stderr += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: err.message, aborted: false });
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const entry = this.active.get(agentId);
        resolve({ code: code ?? 0, stdout, stderr, aborted: Boolean(entry?.aborted) });
      });

      if (stdinText !== null && child.stdin) {
        child.stdin.write(stdinText, 'utf8');
        child.stdin.end();
      } else if (child.stdin) {
        child.stdin.end();
      }
    });

    if (lineBuf.trim()) {
      parseStreamEventLine(agentId, lineBuf, streamState);
    }
    this.active.delete(agentId);
    this.liveStreams.delete(agentId);
    if (tempPromptFile) {
      try {
        fs.unlinkSync(tempPromptFile);
      } catch {}
    }

    const cleaned = (
      streamState.finalText ||
      streamState.partialText ||
      streamState.rawFallbackLines.join('\n')
    ).trim();

    const alreadyPostedViaMcp = this.db.hasMessageBySenderAfter(roomId, agentId, maxMsgIdBefore);
    if (!alreadyPostedViaMcp) {
      if (result.aborted) {
        this.db.postMessage({
          roomId,
          senderId: agentId,
          channel: msg.channel || 'main',
          msgType: 'system',
          content: `🛑 ${agent.display_name} 的本次运行已被手动停止。`,
          replyTo: msg.id,
          hopCount: 0,
        });
      } else {
        const stderrText = String(result.stderr || '').trim();
        if (cleaned) {
          this.db.postMessage({
            roomId,
            senderId: agentId,
            channel: msg.channel || 'main',
            msgType: 'chat',
            content: cleaned,
            replyTo: msg.id,
            hopCount: msg.hop_count + 1,
          });
        } else if (result.code !== 0 || stderrText) {
          const errSnippet = (stderrText || '未知错误')
            .split(/\r?\n/)
            .slice(-4)
            .join(' | ')
            .slice(0, 320);
          const hint = formatCliErrorHint(agentId, stderrText);
          this.db.postMessage({
            roomId,
            senderId: agentId,
            channel: msg.channel || 'main',
            msgType: 'system',
            content: `❌ ${agent.display_name} 调用失败 (exit=${result.code})：${errSnippet}${hint ? `\n💡 ${hint}` : ''}`,
            replyTo: msg.id,
            hopCount: 0,
          });
        } else {
          this.db.postMessage({
            roomId,
            senderId: agentId,
            channel: msg.channel || 'main',
            msgType: 'system',
            content: `⚠️ ${agent.display_name} 本次运行正常退出但未输出任何回复内容。`,
            replyTo: msg.id,
            hopCount: 0,
          });
        }
      }
    }

    const isSuccess =
      alreadyPostedViaMcp ||
      result.aborted ||
      (result.code === 0 && Boolean(cleaned));
    this.db.touchAgent(agentId, isSuccess ? 'idle' : 'error', '');
    this._emit('stream', { roomId, agentId });
    this._emit('update', { roomId, agentId });
  }

  _killPidTree(pid, child) {
    if (!pid) return;
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      try {
        child?.kill('SIGKILL');
      } catch {}
    }
  }

  stopAgent(agentId) {
    if (this.queues.has(agentId)) {
      this.queues.set(agentId, []);
    }
    const entry = this.active.get(agentId);
    if (!entry) return false;
    entry.aborted = true;
    this._killPidTree(entry.pid, entry.child);
    this.db.touchAgent(agentId, 'idle', '已中止');
    this._emit('update', { roomId: entry.roomId, agentId });
    return true;
  }

  stopAll() {
    let count = 0;
    for (const id of Array.from(this.queues.keys())) {
      this.queues.set(id, []);
    }
    for (const id of Array.from(this.active.keys())) {
      if (this.stopAgent(id)) count += 1;
    }
    return count;
  }

  getRunningAgents() {
    return Array.from(this.active.keys());
  }
}
