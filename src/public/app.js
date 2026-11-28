const state = {
  roomId: localStorage.getItem('aiChatroom.roomId') || 'default',
  snapshot: null,
  liveStreams: [],
  specDirty: false,
  eventSource: null,
  renderedRoomId: null,
  renderedMsgIds: new Map(),
  codeBlocks: [],
  changesData: null,
  snapshotsData: [],
  activeTab: 'tasks',
  folderPicker: {
    targetInput: null,
    onPicked: null,
    currentPath: '',
    parentPath: null,
  },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(text, type = 'ok') {
  const box = $('toast-container');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = text;
  box.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    el.style.transition = 'opacity 0.22s, transform 0.22s';
    setTimeout(() => el.remove(), 240);
  }, 2800);
}

function formatInlineMarkdown(rawEscaped) {
  let out = rawEscaped.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(
    /(@(?:codex-desktop|agy|claude|codex|workbuddy|human|all|群主|全体))/gi,
    '<span class="mention-tag">$1</span>'
  );
  return out;
}

/**
 * 零依赖安全 Markdown 渲染器（支持围栏代码块复制/折叠、表格、列表、引用与 @高亮）
 */
function renderMarkdown(rawText) {
  const text = String(rawText ?? '').replace(/\r\n/g, '\n');
  const tokens = [];
  const withPlaceholders = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    const cleanCode = code.replace(/\n$/, '');
    const codeIndex = state.codeBlocks.length;
    state.codeBlocks.push(cleanCode);
    const lineCount = cleanCode.split('\n').length;
    const isLong = lineCount > 35;
    const html = `
      <div class="code-block-wrap${isLong ? ' collapsed' : ''}">
        <div class="code-block-head">
          <span class="code-lang">${escapeHtml(lang || 'text')} · ${lineCount} 行</span>
          <div class="code-head-actions">
            ${isLong ? '<button type="button" class="btn-toggle-code">展开</button>' : ''}
            <button type="button" class="btn-copy-code" data-code-idx="${codeIndex}">📋 复制</button>
          </div>
        </div>
        <pre><code>${escapeHtml(cleanCode)}</code></pre>
      </div>
    `;
    const placeholder = `@@CODE_BLOCK_${tokens.length}@@`;
    tokens.push(html);
    return `\n${placeholder}\n`;
  });

  const lines = withPlaceholders.split('\n');
  const htmlParts = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const cbMatch = /^@@CODE_BLOCK_(\d+)@@$/.exec(trimmed);
    if (cbMatch) {
      htmlParts.push(tokens[Number(cbMatch[1])]);
      i += 1;
      continue;
    }

    // 标题
    const hMatch = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (hMatch) {
      const lvl = hMatch[1].length;
      htmlParts.push(`<h${lvl}>${formatInlineMarkdown(escapeHtml(hMatch[2]))}</h${lvl}>`);
      i += 1;
      continue;
    }

    // 引用块
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(formatInlineMarkdown(escapeHtml(lines[i].trim().replace(/^>\s?/, ''))));
        i += 1;
      }
      htmlParts.push(`<blockquote>${quoteLines.join('<br />')}</blockquote>`);
      continue;
    }

    // Markdown 表格
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])
    ) {
      const parseRow = (rowStr) =>
        rowStr
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split('|')
          .map((c) => formatInlineMarkdown(escapeHtml(c.trim())));
      const headers = parseRow(lines[i]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !/^@@CODE_BLOCK_/.test(lines[i].trim())) {
        bodyRows.push(parseRow(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
        .join('')}</tbody>`;
      htmlParts.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // 无序列表
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(escapeHtml(lines[i].trim().replace(/^[-*+]\s+/, '')))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // 有序列表
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${formatInlineMarkdown(escapeHtml(lines[i].trim().replace(/^\d+\.\s+/, '')))}</li>`);
        i += 1;
      }
      htmlParts.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // 普通段落
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^@@CODE_BLOCK_(\d+)@@$/.test(lines[i].trim()) &&
      !/^(#{1,4})\s+/.test(lines[i].trim()) &&
      !lines[i].trim().startsWith('>') &&
      !/^[-*+]\s+/.test(lines[i].trim()) &&
      !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      pLines.push(formatInlineMarkdown(escapeHtml(lines[i])));
      i += 1;
    }
    htmlParts.push(`<p>${pLines.join('<br />')}</p>`);
  }

  return htmlParts.join('');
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

function renderLiveStreams(liveStreams = []) {
  state.liveStreams = liveStreams;
  const dock = $('live-stream-dock');
  if (!dock) return;

  if (!liveStreams.length) {
    dock.hidden = true;
    dock.innerHTML = '';
    return;
  }

  dock.hidden = false;
  dock.innerHTML = liveStreams
    .map((s) => {
      const elapsedSec = Math.max(0, Math.floor((Date.now() - (s.startedAt || Date.now())) / 1000));
      const trailHtml = (s.recentActions || [])
        .map((act) => `<span class="stream-action-pill">${escapeHtml(act)}</span>`)
        .join('');
      const previewHtml = s.partialText
        ? `${renderMarkdown(s.partialText)}<span class="stream-caret"></span>`
        : '<span class="hint-text">正在等待首个响应块…</span><span class="stream-caret"></span>';
      return `
        <div class="stream-card">
          <div class="stream-head">
            <span><strong>${escapeHtml(s.badge)} ${escapeHtml(s.displayName)}</strong> · 响应 #${s.msgId}</span>
            <span class="stream-phase">${escapeHtml(s.phase || '执行中…')} · ${elapsedSec}s</span>
          </div>
          ${trailHtml ? `<div class="stream-actions-trail">${trailHtml}</div>` : ''}
          <div class="stream-preview md-body">${previewHtml}</div>
        </div>
      `;
    })
    .join('');
  dock.scrollTop = dock.scrollHeight;
}

function renderMessagesIncremental(room, messages, agentMap) {
  const msgList = $('message-list');
  const nearBottom = msgList.scrollHeight - msgList.scrollTop - msgList.clientHeight < 95;

  const needReset =
    state.renderedRoomId !== room.id ||
    messages.length === 0 ||
    messages.length < state.renderedMsgIds.size;

  if (needReset) {
    state.renderedRoomId = room.id;
    state.renderedMsgIds.clear();
    state.codeBlocks = [];
    msgList.innerHTML = '';
  }

  if (!messages.length) {
    msgList.innerHTML = `
      <div class="empty-state">
        <strong>欢迎来到 AI 聊天室（群主：Antigravity / @agy）</strong><br />
        1. 点击左侧文件夹图标选定「项目工作目录」，可一键生成项目画像；<br />
        2. 先在「💬 只读讨论」模式点名方案讨论，敲定后写入置顶契约黑板；<br />
        3. 切到「🛠️ 协作开发」让成员并行改码，开发前会自动备份快照，随时可看 Diff 或一键回滚。
      </div>
    `;
    return;
  }

  // 清掉空状态提示
  const emptyEl = msgList.querySelector('.empty-state');
  if (emptyEl) emptyEl.remove();

  let appended = false;
  for (const m of messages) {
    if (state.renderedMsgIds.has(m.id)) continue;
    const sender = agentMap.get(m.sender_id);
    const senderLabel = sender ? `${sender.badge} ${sender.display_name}` : m.sender_id;
    const article = document.createElement('article');
    article.className = `msg-card sender-${m.sender_id} type-${m.msg_type} msg-enter`;
    article.dataset.msgId = String(m.id);
    article.innerHTML = `
      <div class="msg-head">
        <span class="msg-sender">${escapeHtml(senderLabel)}</span>
        <span class="msg-meta">#${m.id} · ${fmtTime(m.created_at)}${m.hop_count > 0 ? ` · 轮次 ${m.hop_count}` : ''}</span>
      </div>
      <div class="md-body">${renderMarkdown(m.content)}</div>
    `;
    msgList.appendChild(article);
    state.renderedMsgIds.set(m.id, true);
    appended = true;
  }

  if (appended && (nearBottom || messages.length <= 5)) {
    msgList.scrollTop = msgList.scrollHeight;
  }
}

function renderSnapshot(snap) {
  state.snapshot = snap;
  const room = snap.room;
  const agentMap = new Map(snap.agents.map((a) => [a.id, a]));
  const runningSet = new Set(snap.runningAgents || []);
  const streamByAgent = new Map((snap.liveStreams || []).map((s) => [s.agentId, s]));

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
    const live = streamByAgent.get(agent.id);
    const isRunning = runningSet.has(agent.id) || agent.status === 'running' || Boolean(live);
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
      ? live?.phase || agent.status_detail || '执行中…'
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
        <span class="agent-status-text"><i class="status-dot ${isRunning ? 'running' : escapeHtml(agent.status)}"></i>${escapeHtml(statusLabel)}</span>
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

  // 群聊消息流（无闪烁增量渲染）+ 实时流式停靠栏
  renderMessagesIncremental(room, snap.messages, agentMap);
  renderLiveStreams(snap.liveStreams || []);

  // 任务看板（B3：支持细节展示 + 一键派发 + 一键互审）
  const taskList = $('task-list');
  if (!snap.tasks.length) {
    taskList.innerHTML = '<p class="hint-text">暂无任务，可由你或 @agy 拆单创建。</p>';
  } else {
    taskList.innerHTML = '';
    for (const task of snap.tasks) {
      const card = document.createElement('div');
      card.className = 'task-card';
      const assigneeName = task.assignee_id ? agentMap.get(task.assignee_id)?.display_name || task.assignee_id : '未指派';
      const filesHtml =
        Array.isArray(task.files) && task.files.length
          ? `<div class="task-files-row">${task.files.map((f) => `<span class="file-chip">${escapeHtml(f)}</span>`).join('')}</div>`
          : '';
      card.innerHTML = `
        <div class="task-head">
          <span>#${task.id} ${escapeHtml(task.title)}</span>
          <span>${task.progress}%</span>
        </div>
        <div class="progress-track"><div class="progress-fill" style="width:${task.progress}%"></div></div>
        ${task.description ? `<div class="hint-text">${escapeHtml(task.description)}</div>` : ''}
        ${filesHtml}
        ${task.last_summary ? `<div class="hint-text">📌 ${escapeHtml(task.last_summary)}</div>` : ''}
        <div class="task-controls">
          <span>负责人：${escapeHtml(assigneeName)}</span>
          <select data-task-id="${task.id}">
            <option value="todo"${task.status === 'todo' ? ' selected' : ''}>待办</option>
            <option value="in_progress"${task.status === 'in_progress' ? ' selected' : ''}>进行中</option>
            <option value="review"${task.status === 'review' ? ' selected' : ''}>待审</option>
            <option value="done"${task.status === 'done' ? ' selected' : ''}>已完成</option>
          </select>
        </div>
        <div class="task-actions">
          <button type="button" class="btn-mini btn-dispatch-task">▶ 派发开干</button>
          <button type="button" class="btn-mini btn-review-task">🔍 交叉审查</button>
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

      card.querySelector('.btn-dispatch-task').addEventListener('click', async () => {
        const target = task.assignee_id || 'claude';
        const filesPart = task.files?.length ? `，涉及文件：${task.files.join(', ')}` : '';
        const descPart = task.description ? `。验收要求：${task.description}` : '';
        const text = `@${target} 请开始处理任务 #${task.id}「${task.title}」${descPart}${filesPart}。动手修改前请先申请 file_lock，完成后用 task_update 更新进度。`;
        await api('/api/messages', {
          method: 'POST',
          body: JSON.stringify({ room_id: room.id, sender_id: 'human', content: text }),
        });
        showToast(`已派发任务 #${task.id} 给 @${target}`, 'ok');
        await refreshState();
      });

      card.querySelector('.btn-review-task').addEventListener('click', async () => {
        const reviewer = task.assignee_id === 'codex' ? 'claude' : 'codex';
        const filesPart = task.files?.length ? `（重点核对 ${task.files.join(', ')}）` : '';
        const text = `@${reviewer} 请对任务 #${task.id}「${task.title}」的代码改动进行交叉审查${filesPart}，检查 Bug、边界条件与契约一致性并汇报给 \`agy\`。`;
        await api('/api/messages', {
          method: 'POST',
          body: JSON.stringify({ room_id: room.id, sender_id: 'human', content: text }),
        });
        showToast(`已请 @${reviewer} 审查任务 #${task.id}`, 'ok');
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
        showToast(`已释放锁 ${lk.file_path}`, 'ok');
        await refreshState();
      });
      lockList.appendChild(card);
    }
  }
}

async function refreshChangesAndSnapshots() {
  if (!$('change-list')) return;
  try {
    const [chgRes, snapRes] = await Promise.all([
      api(`/api/workspace/changes?room=${encodeURIComponent(state.roomId)}`),
      api(`/api/workspace/snapshots?room=${encodeURIComponent(state.roomId)}`),
    ]);
    state.changesData = chgRes;
    state.snapshotsData = snapRes.snapshots || [];

    const modeBadge = chgRes.mode === 'git' ? 'Git 模式' : '本地快照模式';
    $('changes-meta').textContent = `${modeBadge} · 对比基准：${chgRes.comparedWith || '初始状态'} · 共 ${chgRes.files?.length || 0} 处改动`;

    const changeList = $('change-list');
    if (!chgRes.files?.length) {
      changeList.innerHTML = '<p class="hint-text">工作区当前十分干净，暂无未提交代码改动。</p>';
    } else {
      changeList.innerHTML = '';
      for (const f of chgRes.files) {
        const item = document.createElement('div');
        item.className = 'change-item';
        const tagText = f.status === 'added' ? 'A 新增' : f.status === 'deleted' ? 'D 删除' : 'M 修改';
        item.innerHTML = `
          <span class="change-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>
          <span class="status-badge ${escapeHtml(f.status)}">${tagText}</span>
        `;
        item.addEventListener('click', () => void openDiffModal(f.path, chgRes.baseSnapshotId || ''));
        changeList.appendChild(item);
      }
    }

    const snapList = $('snapshot-list');
    if (!state.snapshotsData.length) {
      snapList.innerHTML = '<p class="hint-text">暂无快照（切换到协作开发模式动工前会自动备份）。</p>';
    } else {
      snapList.innerHTML = '';
      for (const s of state.snapshotsData) {
        const card = document.createElement('div');
        card.className = 'snapshot-item';
        card.innerHTML = `
          <div class="task-head">
            <span>${escapeHtml(s.label)}</span>
            <button type="button" class="btn-mini btn-restore-snap">⏪ 回滚</button>
          </div>
          <div class="hint-text">${fmtTime(s.createdAt)} · ${s.fileCount} 个文件 · 操作人 ${escapeHtml(s.agentId)}</div>
        `;
        card.querySelector('.btn-restore-snap').addEventListener('click', async () => {
          if (!confirm(`确定将工作区回滚至快照「${s.label}」吗？（回滚前系统会自动为你先备份当前版本）`)) {
            return;
          }
          const r = await api('/api/workspace/snapshots/restore', {
            method: 'POST',
            body: JSON.stringify({ room_id: state.roomId, snapshot_id: s.id }),
          });
          showToast(`已回滚：还原 ${r.restoredFiles} 个文件，清理新增 ${r.removedAddedFiles} 个文件`, 'ok');
          await refreshState();
          await refreshChangesAndSnapshots();
        });
        snapList.appendChild(card);
      }
    }
  } catch (err) {
    $('changes-meta').textContent = `检测失败：${err.message}`;
  }
}

async function openDiffModal(relPath, baseSnapshotId = '') {
  const dlg = $('diff-dialog');
  $('diff-file-title').textContent = relPath;
  $('diff-stats-badge').textContent = '加载中…';
  $('diff-body').innerHTML = '<p class="hint-text" style="padding:14px;">正在计算文件差异…</p>';
  dlg.showModal();

  try {
    const qs = new URLSearchParams({
      room: state.roomId,
      file: relPath,
      ...(baseSnapshotId ? { base_snapshot_id: baseSnapshotId } : {}),
    });
    const res = await api(`/api/workspace/diff?${qs.toString()}`);
    if (res.isBinary) {
      $('diff-stats-badge').textContent = `${res.baseLabel} · 二进制文件`;
      $('diff-body').innerHTML = '<p class="hint-text" style="padding:14px;">二进制文件不支持文本逐行 Diff。</p>';
      return;
    }
    const { additions, deletions } = res.diff.stats;
    $('diff-stats-badge').textContent = `${res.baseLabel} · +${additions} / -${deletions}`;

    if (!res.diff.hunks.length) {
      $('diff-body').innerHTML = '<p class="hint-text" style="padding:14px;">文件内容与基线完全一致。</p>';
      return;
    }

    const html = res.diff.hunks
      .map((h) => {
        const linesHtml = h.lines
          .map((l) => {
            const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
            const oldNum = l.oldLine ?? '';
            const newNum = l.newLine ?? '';
            return `<div class="diff-line ${l.type}"><span class="diff-ln">${oldNum}</span><span class="diff-ln">${newNum}</span><span class="diff-sign">${sign}</span><span>${escapeHtml(l.content)}</span></div>`;
          })
          .join('');
        return `<div class="diff-hunk-header">${escapeHtml(h.header)}</div>${linesHtml}`;
      })
      .join('');
    $('diff-body').innerHTML = html;
  } catch (err) {
    $('diff-stats-badge').textContent = '加载失败';
    $('diff-body').innerHTML = `<p class="hint-text" style="padding:14px;color:#fca5a5;">${escapeHtml(err.message)}</p>`;
  }
}

/* ── 电脑文件夹选择 + 网页兜底浏览器 ────────────────────────────── */
async function loadDirectoryIntoPicker(targetPath = '') {
  const listEl = $('fp-dir-list');
  listEl.innerHTML = '<p class="hint-text" style="padding:12px;">正在读取目录…</p>';
  try {
    const res = await api(`/api/fs/list-dirs?path=${encodeURIComponent(targetPath)}`);
    state.folderPicker.currentPath = res.current || '';
    state.folderPicker.parentPath = res.parent;
    $('fp-current-path').textContent = res.current || '我的电脑（请选择盘符或快捷目录）';
    $('fp-up-btn').disabled = res.parent === null || res.parent === undefined;
    $('fp-confirm-btn').disabled = !res.current;

    if (!res.entries?.length) {
      listEl.innerHTML = '<p class="hint-text" style="padding:12px;">此目录下没有子文件夹，可直接点击右下角「选择当前目录」。</p>';
      return;
    }

    listEl.innerHTML = '';
    for (const item of res.entries) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fp-dir-item';
      const icon = item.kind === 'drive' ? '💽' : item.kind === 'shortcut' ? '⭐' : '📁';
      btn.innerHTML = `<span>${icon}</span><span>${escapeHtml(item.name)}</span>`;
      btn.addEventListener('click', () => void loadDirectoryIntoPicker(item.path));
      listEl.appendChild(btn);
    }
  } catch (err) {
    listEl.innerHTML = `<p class="hint-text" style="padding:12px;color:#fca5a5;">${escapeHtml(err.message)}</p>`;
  }
}

function openWebFolderPicker(inputEl, onPicked) {
  state.folderPicker.targetInput = inputEl;
  state.folderPicker.onPicked = onPicked;
  const dlg = $('folder-picker-dialog');
  dlg.showModal();
  void loadDirectoryIntoPicker(inputEl.value.trim());
}

async function pickFolderIntoInput(btnEl, inputEl, { forceWeb = false, onPicked = null } = {}) {
  if (forceWeb) {
    openWebFolderPicker(inputEl, onPicked);
    return;
  }
  btnEl.classList.add('loading');
  try {
    const res = await api('/api/fs/pick-folder', {
      method: 'POST',
      body: JSON.stringify({ initial_path: inputEl.value.trim() }),
    });
    if (res.fallback) {
      openWebFolderPicker(inputEl, onPicked);
      return;
    }
    if (!res.cancelled && res.path) {
      inputEl.value = res.path;
      inputEl.classList.remove('input-flash');
      void inputEl.offsetWidth;
      inputEl.classList.add('input-flash');
      if (typeof onPicked === 'function') {
        await onPicked(res.path);
      }
    }
  } catch {
    openWebFolderPicker(inputEl, onPicked);
  } finally {
    btnEl.classList.remove('loading');
  }
}

async function refreshState() {
  const snap = await api(`/api/state?room=${encodeURIComponent(state.roomId)}`);
  state.roomId = snap.room.id;
  localStorage.setItem('aiChatroom.roomId', state.roomId);
  renderSnapshot(snap);
  if (state.activeTab === 'changes') {
    void refreshChangesAndSnapshots();
  }
}

function connectEvents() {
  if (state.eventSource) {
    state.eventSource.close();
  }
  const es = new EventSource(`/api/events?room=${encodeURIComponent(state.roomId)}`);
  es.addEventListener('update', () => {
    void refreshState();
  });
  es.addEventListener('stream', (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (Array.isArray(data.liveStreams)) {
        renderLiveStreams(data.liveStreams);
      }
    } catch {}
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

async function scanWorkspaceToSpec({ applyToSpec = false, customPath = '' } = {}) {
  const res = await api('/api/workspace/profile', {
    method: 'POST',
    body: JSON.stringify({
      room_id: state.roomId,
      workspace_path: customPath || $('workspace-input').value.trim(),
      apply_to_spec: applyToSpec,
      sender_id: 'human',
    }),
  });
  if (applyToSpec) {
    state.specDirty = false;
    showToast(`已扫描并更新置顶契约黑板（${res.techStack.join(' / ') || '基础目录'}）`, 'ok');
    await refreshState();
  } else {
    $('spec-editor').value = res.markdown;
    state.specDirty = true;
    document.querySelector('.tab-btn[data-tab="spec"]')?.click();
    showToast('已生成项目画像草稿并填入黑板编辑器，请确认后点击「发布黑板」', 'ok');
  }
}

function bindEvents() {
  $('btn-send').addEventListener('click', () => void sendMessage());
  $('composer-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  });

  // 代码块一键复制 & 折叠展开（事件委托）
  $('message-list').addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.btn-copy-code');
    if (copyBtn) {
      const idx = Number(copyBtn.dataset.codeIdx);
      const code = state.codeBlocks[idx] ?? '';
      try {
        await navigator.clipboard.writeText(code);
        copyBtn.textContent = '✓ 已复制';
        setTimeout(() => {
          copyBtn.textContent = '📋 复制';
        }, 1600);
      } catch {
        showToast('复制失败，请手动选中复制', 'warn');
      }
      return;
    }
    const toggleBtn = e.target.closest('.btn-toggle-code');
    if (toggleBtn) {
      const wrap = toggleBtn.closest('.code-block-wrap');
      if (wrap) {
        const isCol = wrap.classList.toggle('collapsed');
        toggleBtn.textContent = isCol ? '展开' : '收起';
      }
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
    const ws = $('workspace-input').value.trim();
    await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ workspace_path: ws }),
    });
    showToast('工作目录已保存', 'ok');
    await refreshState();
  });

  // 左侧栏 📁 浏览文件夹按钮
  $('btn-browse-workspace').addEventListener('click', (e) => {
    void pickFolderIntoInput($('btn-browse-workspace'), $('workspace-input'), {
      forceWeb: e.shiftKey,
      onPicked: async (pickedPath) => {
        await api(`/api/rooms/${encodeURIComponent(state.roomId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ workspace_path: pickedPath }),
        });
        showToast(`已切换工作目录：${pickedPath}`, 'ok');
        await refreshState();
      },
    });
  });

  // 左侧栏一键扫描项目画像
  $('btn-scan-workspace-sidebar').addEventListener('click', () => {
    void scanWorkspaceToSpec({ applyToSpec: true }).catch((err) => showToast(err.message, 'error'));
  });

  $('btn-scan-spec').addEventListener('click', () => {
    void scanWorkspaceToSpec({ applyToSpec: false }).catch((err) => showToast(err.message, 'error'));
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
    showToast('已发送中止指令', 'warn');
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
      state.activeTab = btn.dataset.tab;
      $(`tab-${btn.dataset.tab}`).classList.add('active');
      if (state.activeTab === 'changes') {
        void refreshChangesAndSnapshots();
      }
    });
  });

  $('btn-refresh-changes').addEventListener('click', () => void refreshChangesAndSnapshots());
  $('btn-create-snapshot').addEventListener('click', async () => {
    const label = prompt('请输入快照备注（例如：完成登录页前备份）：', '手动备份快照');
    if (label === null) return;
    await api('/api/workspace/snapshots', {
      method: 'POST',
      body: JSON.stringify({ room_id: state.roomId, label: label.trim() || '手动备份快照' }),
    });
    showToast('工作区快照已创建', 'ok');
    await refreshChangesAndSnapshots();
  });

  $('diff-close-btn').addEventListener('click', () => $('diff-dialog').close());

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
    showToast('置顶契约黑板已发布', 'ok');
    await refreshState();
  });

  // 任务详情折叠 + 提交
  $('btn-toggle-task-extra').addEventListener('click', () => {
    $('task-extra-fields').hidden = !$('task-extra-fields').hidden;
  });

  $('new-task-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = $('task-title-input').value.trim();
    if (!title) return;
    const filesRaw = $('task-files-input').value.trim();
    const files = filesRaw ? filesRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [];
    await api('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({
        room_id: state.roomId,
        creator_id: 'human',
        title,
        description: $('task-desc-input').value.trim(),
        assignee_id: $('task-assignee-select').value || null,
        files,
      }),
    });
    $('task-title-input').value = '';
    $('task-desc-input').value = '';
    $('task-files-input').value = '';
    $('task-extra-fields').hidden = true;
    showToast('任务已创建', 'ok');
    await refreshState();
  });

  // 新建项目房间弹窗 + 📁 浏览文件夹按钮
  const dialog = $('new-room-dialog');
  $('btn-new-room').addEventListener('click', () => dialog.showModal());
  $('btn-cancel-room').addEventListener('click', () => dialog.close());
  $('btn-browse-new-room').addEventListener('click', (e) => {
    void pickFolderIntoInput($('btn-browse-new-room'), $('new-room-workspace'), {
      forceWeb: e.shiftKey,
    });
  });

  $('new-room-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('new-room-name').value.trim();
    const workspace = $('new-room-workspace').value.trim();
    const autoProfile = $('chk-auto-profile').checked;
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

    if (autoProfile) {
      try {
        await scanWorkspaceToSpec({ applyToSpec: true, customPath: workspace });
      } catch (err) {
        showToast(`房间已创建，但目录画像扫描失败：${err.message}`, 'warn');
      }
    } else {
      showToast(`已创建并进入房间「${name}」`, 'ok');
    }
  });

  // 网页文件夹浏览弹窗事件
  const fpDialog = $('folder-picker-dialog');
  $('fp-close-x').addEventListener('click', () => fpDialog.close());
  $('fp-cancel-btn').addEventListener('click', () => fpDialog.close());
  $('fp-root-btn').addEventListener('click', () => void loadDirectoryIntoPicker(''));
  $('fp-up-btn').addEventListener('click', () => {
    if (state.folderPicker.parentPath !== null && state.folderPicker.parentPath !== undefined) {
      void loadDirectoryIntoPicker(state.folderPicker.parentPath);
    }
  });
  $('fp-confirm-btn').addEventListener('click', async () => {
    const picked = state.folderPicker.currentPath;
    if (!picked || !state.folderPicker.targetInput) return;
    const inputEl = state.folderPicker.targetInput;
    const cb = state.folderPicker.onPicked;
    fpDialog.close();
    inputEl.value = picked;
    inputEl.classList.remove('input-flash');
    void inputEl.offsetWidth;
    inputEl.classList.add('input-flash');
    if (typeof cb === 'function') {
      await cb(picked);
    }
  });

  // 运行中成员计时器刷新（每 1 秒）
  setInterval(() => {
    if (state.liveStreams.length > 0) {
      renderLiveStreams(state.liveStreams);
    }
  }, 1000);
}

bindEvents();
connectEvents();
void refreshState();
