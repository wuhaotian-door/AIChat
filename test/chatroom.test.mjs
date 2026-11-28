import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ROOT_DIR } from '../src/config.mjs';
import { ChatroomDB, extractMentions } from '../src/db.mjs';
import { AgentDispatcher, parseStreamEventLine } from '../src/dispatcher.mjs';
import { createChatroomServer } from '../src/server.mjs';
import {
  SnapshotManager,
  getFileDiff,
  getWorkspaceChanges,
  scanWorkspaceProfile,
} from '../src/workspace.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ai-chatroom-test-'));
}

test('房间初始化与 6 名群成员配置正确，并自动清理已移除的旧成员 dsh', () => {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'test.db');
  const db = new ChatroomDB(dbPath);
  try {
    // 模拟历史数据库中残留 dsh 记录，重新初始化时应自动移除
    db.db
      .prepare(
        `INSERT INTO agents (id, display_name, role, kind, badge, cli_available, cli_path, auto_wake, status, status_detail, last_seen_at)
         VALUES ('dsh', 'DeepSeek Harness', 'analyst', 'hybrid', '🧪', 1, null, 1, 'idle', '', '2026-01-01T00:00:00.000Z')`
      )
      .run();
  } finally {
    db.close();
  }

  const db2 = new ChatroomDB(dbPath);
  try {
    const snap = db2.getRoomSnapshot('default');
    assert.equal(snap.room.id, 'default');
    assert.equal(snap.room.mode, 'discuss');
    assert.equal(snap.agents.length, 6);
    const ids = snap.agents.map((a) => a.id);
    assert.deepEqual(ids, ['agy', 'claude', 'codex', 'codex-desktop', 'workbuddy', 'human']);
    const wb = snap.agents.find((a) => a.id === 'workbuddy');
    assert.equal(wb.kind, 'desktop-mcp');
    assert.equal(wb.auto_wake, 0);
  } finally {
    db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('@mention 解析支持 @群主、@codex-desktop 与 @all 且不会误吞', () => {
  assert.deepEqual(extractMentions('@群主 请拆单，通知 @codex-desktop 看看'), ['codex-desktop', 'agy']);
  assert.deepEqual(extractMentions('@codex 请审查 @claude 的代码'), ['claude', 'codex']);
  assert.deepEqual(extractMentions('@all 开始圆桌讨论'), ['claude', 'codex']);
});

test('置顶契约黑板仅允许群主 agy 或负责人 human 更新', () => {
  const dir = makeTempDir();
  const db = new ChatroomDB(path.join(dir, 'test.db'));
  try {
    const denied = db.publishSpec({
      roomId: 'default',
      senderId: 'claude',
      specMarkdown: '# unauthorized',
    });
    assert.equal(denied.ok, false);

    const okRes = db.publishSpec({
      roomId: 'default',
      senderId: 'agy',
      specMarkdown: '# 正式契约 v2',
      summary: '确定后端端口与目录结构',
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.room.spec_version, 2);
    assert.equal(okRes.message.msg_type, 'spec');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('防死循环熔断器：超过 max_hops 时停止唤醒并发送系统提醒', () => {
  const dir = makeTempDir();
  const db = new ChatroomDB(path.join(dir, 'test.db'));
  const dispatcher = new AgentDispatcher(db, { pollIntervalMs: 60_000 });
  try {
    db.upsertRoom({ id: 'default', max_hops: 2 });
    // 确保目标 claude 在测试中标记为可唤醒 CLI
    db.db.prepare('UPDATE agents SET cli_available = 1, auto_wake = 1 WHERE id = ?').run('claude');
    db.postMessage({
      roomId: 'default',
      senderId: 'codex',
      content: '@claude 请再改一轮',
      hopCount: 3,
    });
    const enqueued = dispatcher.poke();
    assert.equal(enqueued, 0);
    const msgs = db.getMessages({ roomId: 'default' });
    assert.ok(msgs.some((m) => m.msg_type === 'system' && m.content.includes('防死循环熔断')));
  } finally {
    dispatcher.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('任务看板与文件互斥锁（含父子目录前缀冲突检测）', () => {
  const dir = makeTempDir();
  const db = new ChatroomDB(path.join(dir, 'test.db'));
  try {
    const task = db.createTask({
      roomId: 'default',
      creatorId: 'agy',
      title: '实现登录接口',
      assigneeId: 'codex',
      files: ['src/auth/login.ts'],
    });
    assert.equal(task.progress, 0);

    const upd = db.updateTask({
      roomId: 'default',
      agentId: 'codex',
      taskId: task.id,
      status: 'done',
      summary: '已完成并自测通过',
    });
    assert.equal(upd.task.progress, 100);
    assert.equal(upd.message.msg_type, 'progress');

    const lock1 = db.acquireFileLocks({
      roomId: 'default',
      agentId: 'claude',
      filePaths: ['src\\auth'],
      reason: '重构认证模块',
    });
    assert.equal(lock1.ok, true);

    // 另一智能体尝试锁定子文件 src/auth/login.ts 应被拒绝
    const conflict = db.acquireFileLocks({
      roomId: 'default',
      agentId: 'codex',
      filePaths: ['src/auth/login.ts'],
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.conflicts.length, 1);

    const unlocked = db.releaseFileLocks({ roomId: 'default', agentId: 'claude' });
    assert.equal(unlocked.removed, 1);

    const lock2 = db.acquireFileLocks({
      roomId: 'default',
      agentId: 'codex',
      filePaths: ['src/auth/login.ts'],
    });
    assert.equal(lock2.ok, true);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP Server stdio 协议可完成 initialize、tools/list 与 tools/call', async () => {
  const dataDir = makeTempDir();
  const mcpPath = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, CHATROOM_DATA_DIR: dataDir, CHATROOM_DEFAULT_AGENT: 'agy' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (res) => {
        clearTimeout(t);
        resolve(res);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    const initRes = await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'antigravity-desktop', version: '1.0' },
    });
    assert.equal(initRes.result.serverInfo.name, 'ai-chatroom');

    const listRes = await rpc(2, 'tools/list');
    assert.equal(listRes.result.tools.length, 8);

    const postRes = await rpc(3, 'tools/call', {
      name: 'room_post',
      arguments: { content: 'MCP 测试消息 @claude' },
    });
    const parsedPost = JSON.parse(postRes.result.content[0].text);
    assert.equal(parsedPost.ok, true);
    assert.equal(parsedPost.message.sender_id, 'agy');

    const syncRes = await rpc(4, 'tools/call', {
      name: 'room_sync',
      arguments: {},
    });
    const snap = JSON.parse(syncRes.result.content[0].text);
    assert.equal(snap.messages.length, 1);
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('MCP Server 根据 clientInfo 将 Codex 客户端识别为 codex-desktop（即使环境变量残留 claude）', async () => {
  const dataDir = makeTempDir();
  const mcpPath = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, CHATROOM_DATA_DIR: dataDir, CHATROOM_DEFAULT_AGENT: 'claude' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (res) => {
        clearTimeout(t);
        resolve(res);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'codex-desktop-client', version: '1.0' },
    });
    const postRes = await rpc(2, 'tools/call', {
      name: 'room_post',
      arguments: { content: 'Codex 桌面端报到' },
    });
    const parsedPost = JSON.parse(postRes.result.content[0].text);
    assert.equal(parsedPost.ok, true);
    assert.equal(parsedPost.message.sender_id, 'codex-desktop');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('HTTP 服务可用（静态页面、状态查询、发消息、建任务）', async () => {
  const dir = makeTempDir();
  const srv = createChatroomServer({
    dbPath: path.join(dir, 'srv.db'),
    port: 0,
    enableDispatcher: false,
  });
  try {
    const addr = await srv.listen();
    const base = `http://${addr.address}:${addr.port}`;

    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('AI 聊天室'));

    const msgRes = await fetch(`${base}/api/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sender_id: 'human', content: '大家好，开始测试' }),
    });
    assert.equal(msgRes.status, 200);

    const taskRes = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API 联调', assignee_id: 'claude' }),
    });
    assert.equal(taskRes.status, 200);

    const stateRes = await fetch(`${base}/api/state?room=default`);
    assert.equal(stateRes.status, 200);
    const snap = await stateRes.json();
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.tasks.length, 1);
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Windows 原生 CLI 参数构造无 cmd.exe 转义引号，且 @codex-desktop 给出清晰提示', () => {
  const dir = makeTempDir();
  const db = new ChatroomDB(path.join(dir, 'test.db'));
  const dispatcher = new AgentDispatcher(db, { pollIntervalMs: 60_000 });
  try {
    const room = {
      id: 'default',
      name: '测试',
      workspace_path: ROOT_DIR,
      mode: 'discuss',
    };
    const mcpCfg = path.join(ROOT_DIR, 'data', '.runtime', 'mcp-client-config.json');
    const msg = { id: 10, sender_id: 'human', content: '测试', hop_count: 0 };

    const claudeInv = dispatcher._buildCliInvocation({
      agent: { id: 'claude', cli_path: 'C:\\tools\\claude.exe' },
      room,
      promptText: 'hi',
      mcpConfigPath: mcpCfg,
      msg,
    });
    assert.equal(claudeInv.command, 'C:\\tools\\claude.exe');
    assert.ok(Array.isArray(claudeInv.args));
    assert.ok(claudeInv.args.includes('--no-session-persistence'));
    assert.equal(claudeInv.args[claudeInv.args.indexOf('--mcp-config') + 1], mcpCfg);
    assert.ok(!claudeInv.args.some((a) => String(a).includes('\\"')));

    const codexInv = dispatcher._buildCliInvocation({
      agent: { id: 'codex', cli_path: 'C:\\tools\\codex.js' },
      room,
      promptText: 'hi',
      mcpConfigPath: mcpCfg,
      msg,
    });
    assert.equal(codexInv.command, process.execPath);
    assert.equal(codexInv.args[0], 'C:\\tools\\codex.js');
    assert.ok(codexInv.args.includes('-c'));
    assert.ok(codexInv.args.includes('mcp_servers.ai-chatroom.env.CHATROOM_DEFAULT_AGENT="codex"'));
    assert.ok(codexInv.args.includes('--ephemeral'));
    assert.equal(codexInv.args[codexInv.args.indexOf('-C') + 1], ROOT_DIR);

    const agyInv = dispatcher._buildCliInvocation({
      agent: { id: 'agy', cli_path: 'C:\\tools\\agy.exe' },
      room,
      promptText: 'hi',
      mcpConfigPath: mcpCfg,
      msg,
    });
    assert.equal(agyInv.command, 'C:\\tools\\agy.exe');
    assert.equal(agyInv.args[0], '-p');
    assert.equal(agyInv.args[1], 'hi');
    assert.ok(agyInv.args.includes('--settings'));
    assert.equal(agyInv.stdinText, null);

    db.postMessage({
      roomId: 'default',
      senderId: 'human',
      content: '@codex-desktop @workbuddy 收到信息了吗？',
    });
    const enqueued = dispatcher.poke();
    assert.equal(enqueued, 0);
    const msgs = db.getMessages({ roomId: 'default' });
    assert.ok(msgs.some((m) => m.msg_type === 'system' && m.content.includes('@codex-desktop')));
    assert.ok(msgs.some((m) => m.msg_type === 'system' && m.content.includes('@workbuddy')));
  } finally {
    dispatcher.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('静默吞错回归：CLI 以 exit=0 退出但 stderr 报错时应暴露系统提示并置为 error', async () => {
  const dir = makeTempDir();
  const db = new ChatroomDB(path.join(dir, 'test.db'));
  const dispatcher = new AgentDispatcher(db, { pollIntervalMs: 60_000 });
  const fakeScript = path.join(dir, 'fake-codex.js');
  fs.writeFileSync(
    fakeScript,
    "process.stderr.write('simulated silent stderr failure\\n'); process.exit(0);\n",
    'utf8'
  );
  try {
    db.db.prepare('UPDATE agents SET cli_available = 1, cli_path = ? WHERE id = ?').run(fakeScript, 'codex');
    const triggerMsg = db.postMessage({
      roomId: 'default',
      senderId: 'human',
      content: '@codex 你好',
    });
    await dispatcher._runJob('codex', { roomId: 'default', msg: triggerMsg });

    const msgs = db.getMessages({ roomId: 'default' });
    const errMsg = msgs.find((m) => m.msg_type === 'system' && m.sender_id === 'codex');
    assert.ok(errMsg, '应发布系统报错消息而非静默吞掉');
    assert.ok(errMsg.content.includes('❌'));
    assert.ok(errMsg.content.includes('simulated silent stderr failure'));
    assert.equal(db.getAgent('codex').status, 'error');
  } finally {
    dispatcher.dispose();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP Server 将带 CHATROOM_DEFAULT_AGENT=codex 的 Codex CLI 识别为 codex 而非 codex-desktop', async () => {
  const dataDir = makeTempDir();
  const mcpPath = path.join(ROOT_DIR, 'src', 'mcp-server.mjs');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, CHATROOM_DATA_DIR: dataDir, CHATROOM_DEFAULT_AGENT: 'codex' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buf = '';
  const pending = new Map();
  child.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
      pending.set(id, (res) => {
        clearTimeout(t);
        resolve(res);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  try {
    await rpc(1, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'codex-mcp-client', version: '1.0' },
    });
    const postRes = await rpc(2, 'tools/call', {
      name: 'room_post',
      arguments: { content: 'Codex CLI 发来核验消息' },
    });
    const parsedPost = JSON.parse(postRes.result.content[0].text);
    assert.equal(parsedPost.ok, true);
    assert.equal(parsedPost.message.sender_id, 'codex');
  } finally {
    child.stdin.end();
    await new Promise((r) => child.on('close', r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('C1 项目画像扫描：正确识别 package.json、scripts、目录树并生成黑板 Markdown', () => {
  const dir = makeTempDir();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'campus-market',
        type: 'module',
        scripts: { dev: 'node src/index.js', test: 'node --test' },
        dependencies: { express: '^4.19.0' },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'console.log("hi");\n', 'utf8');

    const profile = scanWorkspaceProfile(dir);
    assert.equal(profile.ok, true);
    assert.equal(profile.projectName, 'campus-market');
    assert.ok(profile.techStack.includes('Express'));
    assert.ok(profile.tree.some((t) => t.includes('src/index.js')));
    assert.ok(profile.markdown.includes('# 项目置顶契约黑板 · campus-market'));
    assert.ok(profile.markdown.includes('`dev`: `node src/index.js`'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('B1 + B2 无 Git 工作区快照、变更检测、Unified Diff 与一键回滚', async () => {
  const root = makeTempDir();
  const wsDir = path.join(root, 'workspace');
  const snapRoot = path.join(root, 'snapshots');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  try {
    fs.writeFileSync(path.join(wsDir, 'src', 'a.js'), 'line1\nline2\nline3\n', 'utf8');
    const manager = new SnapshotManager(snapRoot);

    const initSnap = manager.createSnapshot({
      roomId: 'r1',
      workspacePath: wsDir,
      label: '初始基线',
      agentId: 'human',
    });
    assert.equal(initSnap.ok, true);
    assert.equal(initSnap.skipped, false);

    // 幂等性校验：未修改文件时 skipIfUnchanged 应跳过创建
    const dupSnap = manager.createSnapshot({
      roomId: 'r1',
      workspacePath: wsDir,
      label: '重复检查',
      skipIfUnchanged: true,
    });
    assert.equal(dupSnap.skipped, true);

    // 模拟开发：修改 src/a.js 并新增 src/b.js
    fs.writeFileSync(path.join(wsDir, 'src', 'a.js'), 'line1\nline2_changed\nline3\nline4\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'src', 'b.js'), 'export const b = 1;\n', 'utf8');

    const chg = await getWorkspaceChanges({
      roomId: 'r1',
      workspacePath: wsDir,
      snapshotManager: manager,
    });
    assert.equal(chg.mode, 'snapshot');
    assert.deepEqual(
      chg.files.map((f) => [f.path, f.status]),
      [
        ['src/a.js', 'modified'],
        ['src/b.js', 'added'],
      ]
    );

    const diffRes = await getFileDiff({
      roomId: 'r1',
      workspacePath: wsDir,
      relPath: 'src/a.js',
      snapshotManager: manager,
    });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.diff.stats.additions, 2);
    assert.equal(diffRes.diff.stats.deletions, 1);
    assert.ok(diffRes.diff.unifiedText.includes('+line2_changed'));
    assert.ok(diffRes.diff.unifiedText.includes('-line2'));

    // 回滚至初始基线：src/a.js 恢复，新增的 src/b.js 被清理
    const restoreRes = manager.restoreSnapshot({
      roomId: 'r1',
      snapshotId: initSnap.snapshot.id,
      workspacePath: wsDir,
    });
    assert.equal(restoreRes.ok, true);
    assert.equal(restoreRes.restoredFiles, 1);
    assert.equal(restoreRes.removedAddedFiles, 1);
    assert.equal(fs.readFileSync(path.join(wsDir, 'src', 'a.js'), 'utf8'), 'line1\nline2\nline3\n');
    assert.equal(fs.existsSync(path.join(wsDir, 'src', 'b.js')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('A1 流式 NDJSON 解析：正确提取 claude、codex、agy 的动作阶段与回复文本', () => {
  const claudeState = { recentActions: [], partialText: '', finalText: '', codexMessages: [], rawFallbackLines: [] };
  parseStreamEventLine('claude', JSON.stringify({ type: 'system', subtype: 'init' }), claudeState);
  assert.equal(claudeState.phase, '⚙️ 会话初始化完成');
  parseStreamEventLine(
    'claude',
    JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', name: 'Read', input: { file_path: 'src/server.mjs' } },
          { type: 'text', text: '正在分析路由' },
        ],
      },
    }),
    claudeState
  );
  assert.ok(claudeState.recentActions.some((a) => a.includes('查阅 src/server.mjs')));
  assert.equal(claudeState.partialText, '正在分析路由');
  parseStreamEventLine('claude', JSON.stringify({ type: 'result', result: '最终结论' }), claudeState);
  assert.equal(claudeState.finalText, '最终结论');

  const codexState = { recentActions: [], partialText: '', finalText: '', codexMessages: [], rawFallbackLines: [] };
  parseStreamEventLine(
    'codex',
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'src/app.js' }] } }),
    codexState
  );
  assert.ok(codexState.recentActions.some((a) => a.includes('修改文件: app.js')));
  parseStreamEventLine(
    'codex',
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex 审查完成' } }),
    codexState
  );
  assert.equal(codexState.finalText, 'Codex 审查完成');

  const agyState = { recentActions: [], partialText: '', finalText: '', codexMessages: [], rawFallbackLines: [] };
  parseStreamEventLine('agy', JSON.stringify({ event: 'init' }), agyState);
  parseStreamEventLine(
    'agy',
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '第一段' } }),
    agyState
  );
  parseStreamEventLine(
    'agy',
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '第二段' } }),
    agyState
  );
  assert.equal(agyState.partialText, '第一段第二段');
  parseStreamEventLine('agy', JSON.stringify({ event: 'result', result: { response: '第一段第二段' } }), agyState);
  assert.equal(agyState.finalText, '第一段第二段');
});

test('新增 HTTP API 联调：目录浏览、画像扫描、变更 Diff、快照创建/回滚及任务详情更新', async () => {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'proj');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'demo-api', scripts: { test: 'echo ok' } }), 'utf8');
  fs.writeFileSync(path.join(wsDir, 'src', 'main.js'), 'const x = 1;\n', 'utf8');

  const srv = createChatroomServer({
    dbPath: path.join(dir, 'srv.db'),
    port: 0,
    enableDispatcher: false,
  });
  try {
    srv.db.upsertRoom({ id: 'default', workspace_path: wsDir });
    const addr = await srv.listen();
    const base = `http://${addr.address}:${addr.port}`;

    // 目录列表接口
    const dirRes = await fetch(`${base}/api/fs/list-dirs?path=${encodeURIComponent(wsDir)}`);
    assert.equal(dirRes.status, 200);
    const dirJson = await dirRes.json();
    assert.ok(dirJson.entries.some((e) => e.name === 'src'));

    // 项目画像扫描并直接写入契约黑板
    const profRes = await fetch(`${base}/api/workspace/profile`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id: 'default', apply_to_spec: true }),
    });
    assert.equal(profRes.status, 200);
    const profJson = await profRes.json();
    assert.ok(profJson.room.spec_markdown.includes('demo-api'));

    // 任务详情与涉及文件更新
    const tCreate = await fetch(`${base}/api/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '改造主入口', assignee_id: 'claude', files: ['src/main.js'] }),
    }).then((r) => r.json());
    const tPatch = await fetch(`${base}/api/tasks/${tCreate.task.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: '补充导出函数', files: ['src/main.js', 'src/util.js'] }),
    }).then((r) => r.json());
    assert.equal(tPatch.task.description, '补充导出函数');
    assert.deepEqual(tPatch.task.files, ['src/main.js', 'src/util.js']);

    // 创建初始快照 -> 修改文件 -> 查变更与 Diff -> 回滚
    const snapCreate = await fetch(`${base}/api/workspace/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id: 'default', label: '测试基线' }),
    }).then((r) => r.json());
    assert.equal(snapCreate.ok, true);

    fs.writeFileSync(path.join(wsDir, 'src', 'main.js'), 'const x = 2;\n', 'utf8');

    const chgJson = await fetch(`${base}/api/workspace/changes?room=default`).then((r) => r.json());
    assert.ok(chgJson.files.some((f) => f.path === 'src/main.js' && f.status === 'modified'));

    const diffJson = await fetch(`${base}/api/workspace/diff?room=default&file=${encodeURIComponent('src/main.js')}`).then((r) =>
      r.json()
    );
    assert.equal(diffJson.diff.stats.additions, 1);
    assert.equal(diffJson.diff.stats.deletions, 1);

    const restJson = await fetch(`${base}/api/workspace/snapshots/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id: 'default', snapshot_id: snapCreate.snapshot.id }),
    }).then((r) => r.json());
    assert.equal(restJson.ok, true);
    assert.equal(fs.readFileSync(path.join(wsDir, 'src', 'main.js'), 'utf8'), 'const x = 1;\n');
  } finally {
    await srv.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Git 流程测试：Git 仓库自动启用 git 模式检测增删改（含中文文件名）并生成精确 Diff', async () => {
  const dir = makeTempDir();
  const wsDir = path.join(dir, 'git-repo');
  const snapRoot = path.join(dir, 'snaps');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  try {
    fs.writeFileSync(path.join(wsDir, 'src', 'index.js'), 'const a = 1;\nconsole.log(a);\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, '说明文档.md'), '# 初始说明\n第一行\n', 'utf8');

    execFileSync('git', ['init'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['add', '-A'], { cwd: wsDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, stdio: 'ignore' });

    // 修改英文文件、中文文件，并新增未跟踪文件
    fs.writeFileSync(path.join(wsDir, 'src', 'index.js'), 'const a = 2;\nconsole.log(a);\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, '说明文档.md'), '# 初始说明\n第一行\n第二行\n', 'utf8');
    fs.writeFileSync(path.join(wsDir, 'src', 'feature.js'), 'export function hello() { return "hi"; }\n', 'utf8');

    const manager = new SnapshotManager(snapRoot);
    const chg = await getWorkspaceChanges({
      roomId: 'git-test',
      workspacePath: wsDir,
      snapshotManager: manager,
    });
    assert.equal(chg.ok, true);
    assert.equal(chg.mode, 'git');
    assert.equal(chg.comparedWith, 'Git HEAD');
    assert.ok(chg.files.some((f) => f.path === 'src/index.js' && f.status === 'modified'));
    assert.ok(chg.files.some((f) => f.path === '说明文档.md' && f.status === 'modified'));
    assert.ok(chg.files.some((f) => f.path === 'src/feature.js' && f.status === 'added'));

    const modDiff = await getFileDiff({
      roomId: 'git-test',
      workspacePath: wsDir,
      relPath: 'src/index.js',
      snapshotManager: manager,
    });
    assert.equal(modDiff.mode, 'git');
    assert.equal(modDiff.diff.stats.additions, 1);
    assert.equal(modDiff.diff.stats.deletions, 1);
    assert.ok(modDiff.diff.unifiedText.includes('+const a = 2;'));

    const addDiff = await getFileDiff({
      roomId: 'git-test',
      workspacePath: wsDir,
      relPath: 'src/feature.js',
      snapshotManager: manager,
    });
    assert.equal(addDiff.status, 'added');
    assert.equal(addDiff.diff.stats.additions, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
