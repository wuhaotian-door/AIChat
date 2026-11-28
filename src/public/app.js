const state = {
  roomId: localStorage.getItem('aiChatroom.roomId') || 'default',
  snapshot: null,
  specDirty: false,
  eventSource: null,
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatContent(str) {
  const escaped = escapeHtml(str);
  return escaped.replace(
    /(@(?:codex-desktop|agy|claude|codex|workbuddy|human|all|群主|全体))/gi,
    '<span class="mention-tag">$1</span>'
  );
}

function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok && data?.error) {
    throw new Error(data.error);
  }
  return data;
}

function insertAtComposer(text) {
  const box = $('composer-input');
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? box.value.length;
  box.value = box.value.slice(0, start) + text + box.value.slice(end);
  box.focus();
  const nextPos = start + text.length;
  box.setSelectionRange(nextPos, nextPos);
}

function renderSnapshot(snap) {
  state.snapshot = snap;
  const room = snap.room;
  const agentMap = new Map(snap.agents.map((a) => [a.id, a]));
  const runningSet = new Set(snap.runningAgents || []);

  // 房间选择器与基础信息
  const select = $('room-select');
  select.innerHTML = '';
  for (const r of snap.rooms) {
    const opt = document.createElement('option');
    opt.value = r.id;
    opt.textContent = r.name;
    if (r.id === room.id) opt.selected = true;
    select.appendChild(opt);
  }

  $('room-title').textContent = room.name;
  $('spec-ver-badge').textContent = `契约 v${room.spec_version}`;
  if (document.activeElement !== $('workspace-input')) {
    $('workspace-input').value = room.workspace_path || '';
  }

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === room.mode);
  });
  $('chk-auto-dispatch').checked = Boolean(room.auto_dispatch);

  if (!state.specDirty && document.activeElement !== $('spec-editor')) {
    $('spec-editor').value = room.spec_markdown || '';
  }

  // 成员列表
  $('online-summary').textContent = String(snap.agents.length);
  const agentList = $('agent-list');
  agentList.innerHTML = '';
  for (const agent of snap.agents) {
    const isRunning = runningSet.has(agent.id) || agent.status === 'running';
    const card = document.createElement('div');
    card.className = `agent-card${isRunning ? ' running' : ''}`;
    const kindLabel =
      agent.kind === 'human'
        ? '人类指挥'
        : agent.kind === 'desktop-mcp'
          ? 'MCP 协同'
          : agent.cli_available
            ? 'CLI 自动唤醒'
            : '未检测到 CLI';
    const statusLabel = isRunning
      ? agent.status_detail || '执行中…'
      : agent.status === 'error'
        ? '上次执行异常'
        : agent.kind === 'desktop-mcp'
          ? '等待窗口同步'
          : '待命';

    card.innerHTML = `
      <div class="agent-top">
        <span class="agent-name">${escapeHtml(agent.display_name)}</span>
        <span class="agent-badge">${escapeHtml(agent.badge)}</span>
      </div>
      <div class="agent-meta">
        <span><i class="status-dot ${isRunning ? 'running' : escapeHtml(agent.status)}"></i>${escapeHtml(statusLabel)}</span>
        <span>${escapeHtml(kindLabel)}</span>
      </div>
    `;
    card.addEventListener('click', () => {
      if (agent.id !== 'human') {
        insertAtComposer(`@${agent.id} `);
      }
    });
    if (isRunning) {
      const stopBtn = document.createElement('button');
      stopBtn.type = 'button';
      stopBtn.className = 'btn-danger';
      stopBtn.style.marginTop = '4px';
      stopBtn.style.padding = '2px 7px';
      stopBtn.style.fontSize = '11px';
      stopBtn.textContent = '中止该成员';
      stopBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await api('/api/dispatcher/stop', {
          method: 'POST',
          body: JSON.stringify({ room_id: room.id, agent_id: agent.id }),
        });
        await refreshState();
      });
      card.appendChild(stopBtn);
    }
    agentList.appendChild(card);
  }

  // 群聊消息流
  const msgList = $('message-list');
  const nearBottom = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight < 90;
  if (!snap.messages.length) {
    msgList.innerHTML = `
      <div class="empty-state">
        <strong>欢迎来到 AI 聊天室（群主：Antigravity / @agy）</strong><br />
        1. 先在左侧确认「项目工作目录」；<br />
        2. 建议先保持「💬 只读讨论」模式，点击下方「👑 请群主立项拆单 (@agy)」或直接输入需求；<br />
        3. 方案敲定并写入置顶黑板后，切到「🛠️ 协作开发」让成员并行写代码并汇报进度。
      </div>
    `;
  } else {
    msgList.innerHTML = snap.messages
      .map((m) => {
        const sender = agentMap.get(m.sender_id);
        const senderLabel = sender ? `${sender.badge} ${sender.display_name}` : m.sender_id;
        return `
          <article class="msg-card sender-${escapeHtml(m.sender_id)} type-${escapeHtml(m.msg_type)}">
            <div class="msg-head">
              <span class="msg-sender">${escapeHtml(senderLabel)}</span>
              <span class="msg-meta">#${m.id} · ${fmtTime(m.created_at)}${m.hop_count > 0 ? ` · 轮次 ${m.hop_count}` : ''}</span>
            </div>
            <div class="msg-body">${formatContent(m.content)}</div>
          </article>
        `;
      })
      .join('');
    if (nearBottom || snap.messages.length <= 5) {
      msgList.scrollTop = msgList.scrollHeight;
    }
  }

  // 任务看板
  const taskList = $('task-list');
  if (!snap.tasks.length) {
    taskList.innerHTML = '<p class="hint-text">暂无任务，可由你或 @agy 拆单创建。</p>';
  } else {
    taskList.innerHTML = '';
    for (const task of snap.tasks) {
      const card = document.createElement('div');
      card.className = 'task-card';
      const assigneeName = task.assignee_id ? agentMap.get(task.assignee_id)?.display_name || task.assignee_id : '未指派';
      card.innerHTML = `
        <div class="task-head">
          <span>#${task.id} ${escapeHtml(task.title)}</span>
          <span>${task.progress}%</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${task.progress}%"></div></div>
        ${task.last_summary ? `<div class="hint-text">${escapeHtml(task.last_summary)}</div>` : ''}
        <div class="task-controls">
          <span>负责人：${escapeHtml(assigneeName)}</span>
          <select data-task-id="${task.id}">
            <option value="todo"${task.status === 'todo' ? ' selected' : ''}>待办</option>
            <option value="in_progress"${task.status === 'in_progress' ? ' selected' : ''}>进行中</option>
            <option value="review"${task.status === 'review' ? ' selected' : ''}>待审</option>
            <option value="done"${task.status === 'done' ? ' selected' : ''}>已完成</option>
          </select>
        </div>
      `;
      const sel = card.querySelector('select');
      sel.addEventListener('change', async () => {
        await api(`/api/tasks/${task.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            room_id: room.id,
            agent_id: 'human',
            status: sel.value,
            progress: sel.value === 'done' ? 100 : sel.value === 'todo' ? 0 : Math.max(task.progress, 20),
          }),
        });
        await refreshState();
      });
      taskList.appendChild(card);
    }
  }

  // 文件互斥锁
  const lockList = $('lock-list');
  if (!snap.locks.length) {
    lockList.innerHTML = '<p class="hint-text">当前无活动文件锁。</p>';
  } else {
    lockList.innerHTML = '';
    for (const lk of snap.locks) {
      const card = document.createElement('div');
      card.className = 'lock-card';
      const holderName = agentMap.get(lk.agent_id)?.display_name || lk.agent_id;
      card.innerHTML = `
        <div class="task-head">
          <span>${escapeHtml(lk.file_path)}</span>
          <button type="button" class="btn-ghost">释放</button>
        </div>
        <div class="hint-text">持有者：${escapeHtml(holderName)}${lk.reason ? ` · ${escapeHtml(lk.reason)}` : ''}</div>
      `;
      card.querySelector('button').addEventListener('click', async () => {
        await api('/api/locks/unlock', {
          method: 'POST',
          body: JSON.stringify({ room_id: room.id, file_paths: [lk.file_path], force: true }),
        });
        await refreshState();
      });
      lockList.appendChild(card);
    }
  }
}

async function refreshState() {
  const snap = await api(`/api/state?room=${encodeURIComponent(state.roomId)}`);
  state.roomId = snap.room.id;
  localStorage.setItem('aiChatroom.roomId', state.roomId);
  renderSnapshot(snap);
}

function connectEvents() {
  if (state.eventSource) {
    state.eventSource.close();
  }
  const es = new EventSource(`/api/events?room=${encodeURIComponent(state.roomId)}`);
  es.addEventListener('update', () => {
    void refreshState();
  });
  state.eventSource = es;
}

async function sendMessage() {
  const box = $('composer-input');
  const content = box.value.trim();
  if (!content) return;
  box.value = '';
  await api('/api/messages', {
    method: 'POST',
    body: JSON.stringify({ room_id: state.roomId, sender_id: 'human', content }),
  });
  await refreshState();
}

function bindEvents() {
  $('btn-send').addEventListener('click', () => void sendMessage());
  $('composer-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  });

  $('room-select').addEventListener('change', async (e) => {
    state.roomId = e.target.value;
    state.specDirty = false;
    localStorage.setItem('aiChatroom.roomId', state.roomId);
    connectEvents();
    await refreshState();
  });

  $('btn-save-workspace').addEventListener('click', async () => {
    await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ workspace_path: $('workspace-input').value.trim() }),
    });
    await refreshState();
  });

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ mode: btn.dataset.mode }),
      });
      await refreshState();
    });
  });

  $('chk-auto-dispatch').addEventListener('change', async (e) => {
    await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ auto_dispatch: e.target.checked }),
    });
    await refreshState();
  });

  $('btn-stop-all').addEventListener('click', async () => {
    await api('/api/dispatcher/stop', {
      method: 'POST',
      body: JSON.stringify({ room_id: state.roomId }),
    });
    await refreshState();
  });

  document.querySelectorAll('.wf-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('composer-input').value = btn.dataset.template;
      $('composer-input').focus();
    });
  });

  document.querySelectorAll('.mention-chip').forEach((btn) => {
    btn.addEventListener('click', () => insertAtComposer(btn.dataset.mention));
  });

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(`tab-${btn.dataset.tab}`).classList.add('active');
    });
  });

  $('spec-editor').addEventListener('input', () => {
    state.specDirty = true;
  });

  $('btn-publish-spec').addEventListener('click', async () => {
    await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        publish_spec: true,
        sender_id: 'human',
        spec_markdown: $('spec-editor').value,
        summary: $('spec-summary-input').value.trim(),
      }),
    });
    state.specDirty = false;
    $('spec-summary-input').value = '';
    await refreshState();
  });

  $('new-task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('task-title-input').value.trim();
    if (!title) return;
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        room_id: state.roomId,
        creator_id: 'human',
        title,
        assignee_id: $('task-assignee-select').value || null,
      }),
    });
    $('task-title-input').value = '';
    await refreshState();
  });

  const dialog = $('new-room-dialog');
  $('btn-new-room').addEventListener('click', () => dialog.showModal());
  $('btn-cancel-room').addEventListener('click', () => dialog.close());
  $('new-room-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('new-room-name').value.trim();
    const workspace = $('new-room-workspace').value.trim();
    if (!name || !workspace) return;
    const res = await api('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        id: `room-${Date.now().toString(36)}`,
        name,
        workspace_path: workspace,
      }),
    });
    state.roomId = res.room.id;
    state.specDirty = false;
    localStorage.setItem('aiChatroom.roomId', state.roomId);
    dialog.close();
    $('new-room-name').value = '';
    $('new-room-workspace').value = '';
    connectEvents();
    await refreshState();
  });
}

bindEvents();
connectEvents();
void refreshState();
