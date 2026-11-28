import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDataDir } from './config.mjs';
import { normalizeRelPath } from './db.mjs';

export const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'target',
  '.venv',
  'venv',
  '__pycache__',
  '.idea',
  '.vscode',
  'data',
  '.runtime',
  '.chatroom-snapshots',
  'coverage',
]);

export const IGNORED_EXTS = new Set(['.db', '.db-wal', '.db-shm', '.log', '.lock']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_SNAPSHOT_FILES = 400;
const MAX_SNAPSHOTS_PER_ROOM = 15;

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? err.code ?? 1 : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        error: err ? err.message : '',
      });
    });
  });
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isBinaryBuffer(buf) {
  const probeLen = Math.min(buf.length, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function shouldIgnoreRelPath(relPath) {
  const clean = relPath.replace(/\\/g, '/');
  const segments = clean.split('/');
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true;
  const lower = clean.toLowerCase();
  for (const ext of IGNORED_EXTS) {
    if (lower.endsWith(ext)) return true;
  }
  return false;
}

/**
 * 收集工作区可跟踪的源码与文本文件（忽略二进制与大文件）
 */
export function collectWorkspaceFiles(workspacePath, maxFiles = MAX_SNAPSHOT_FILES) {
  const root = path.resolve(workspacePath);
  const files = new Map();
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    return files;
  }

  const walk = (dirAbs, relPrefix) => {
    if (files.size >= maxFiles) return;
    let entries = [];
    try {
      entries = fs.readdirSync(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (files.size >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(path.join(dirAbs, entry.name), rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (shouldIgnoreRelPath(rel)) continue;

      const absPath = path.join(dirAbs, entry.name);
      try {
        const stat = fs.statSync(absPath);
        if (stat.size > MAX_FILE_BYTES) continue;
        const buf = fs.readFileSync(absPath);
        if (isBinaryBuffer(buf)) continue;
        files.set(rel, {
          absPath,
          size: stat.size,
          sha256: sha256Buffer(buf),
          buf,
        });
      } catch {
        // 忽略无权限读取的临时文件
      }
    }
  };

  walk(root, '');
  return files;
}

/**
 * 调起 Windows 原生文件夹选择弹窗（失败时返回 fallback=true 交由网页浏览框兜底）
 */
export async function pickFolderDialog(initialPath = '') {
  if (process.platform !== 'win32') {
    return { ok: false, fallback: true, error: '当前系统不支持 WinForms 文件夹弹窗，请使用内置目录浏览器' };
  }

  let validInit = '';
  if (initialPath && typeof initialPath === 'string') {
    try {
      const resolved = path.resolve(initialPath.trim());
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
        validInit = resolved;
      }
    } catch {}
  }

  const psScript = [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$top = New-Object System.Windows.Forms.Form',
    '$top.TopMost = $true',
    "$top.StartPosition = 'CenterScreen'",
    '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
    "$dlg.Description = '请选择项目工作目录'",
    '$dlg.ShowNewFolderButton = $true',
    'if ($env:CHATROOM_INIT_DIR -and (Test-Path -LiteralPath $env:CHATROOM_INIT_DIR)) {',
    '  $dlg.SelectedPath = (Resolve-Path -LiteralPath $env:CHATROOM_INIT_DIR).Path',
    '}',
    '$res = $dlg.ShowDialog($top)',
    '$top.Dispose()',
    'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) {',
    '  @{ ok = $true; cancelled = $false; path = $dlg.SelectedPath } | ConvertTo-Json -Compress',
    '} else {',
    '  @{ ok = $true; cancelled = $true; path = $null } | ConvertTo-Json -Compress',
    '}',
  ].join('\n');

  const res = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-Sta', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      env: { ...process.env, CHATROOM_INIT_DIR: validInit },
      timeout: 120_000,
    }
  );

  if (!res.ok) {
    return {
      ok: false,
      fallback: true,
      error: res.stderr || res.error || '无法打开原生文件夹窗口',
    };
  }

  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed.ok === 'boolean') {
        return parsed;
      }
    } catch {}
  }

  return {
    ok: false,
    fallback: true,
    error: '文件夹选择窗口返回格式异常，已切换为网页目录浏览',
  };
}

/**
 * 列出磁盘盘符与指定目录下的子目录，用于内置文件夹浏览器
 */
export function listDirectories(dirPath = '') {
  const raw = String(dirPath || '').trim();
  if (!raw) {
    const entries = [];
    const seen = new Set();
    const home = os.homedir();
    const shortcuts = [
      { name: '桌面 (Desktop)', path: path.join(home, 'Desktop'), kind: 'shortcut' },
      { name: '文档 (Documents)', path: path.join(home, 'Documents'), kind: 'shortcut' },
      { name: '用户主目录', path: home, kind: 'shortcut' },
    ];
    for (const sc of shortcuts) {
      if (fs.existsSync(sc.path) && !seen.has(sc.path.toLowerCase())) {
        seen.add(sc.path.toLowerCase());
        entries.push(sc);
      }
    }

    if (process.platform === 'win32') {
      for (let code = 67; code <= 90; code += 1) {
        const drive = `${String.fromCharCode(code)}:\\`;
        try {
          if (fs.existsSync(drive) && !seen.has(drive.toLowerCase())) {
            seen.add(drive.toLowerCase());
            entries.push({ name: `本地磁盘 (${drive.slice(0, 2)})`, path: drive, kind: 'drive' });
          }
        } catch {}
      }
    } else if (!seen.has('/')) {
      entries.push({ name: '根目录 (/)', path: '/', kind: 'drive' });
    }
    return { ok: true, current: '', parent: null, entries };
  }

  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`目录不存在: ${resolved}`);
  }

  let dirEntries = [];
  try {
    dirEntries = fs.readdirSync(resolved, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取目录 ${resolved}: ${err.message}`);
  }

  const subDirs = dirEntries
    .filter((d) => {
      if (!d.isDirectory()) return false;
      const lower = d.name.toLowerCase();
      return lower !== '$recycle.bin' && lower !== 'system volume information';
    })
    .map((d) => ({
      name: d.name,
      path: path.join(resolved, d.name),
      kind: 'folder',
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));

  const parentDir = path.dirname(resolved);
  return {
    ok: true,
    current: resolved,
    parent: parentDir === resolved ? '' : parentDir,
    entries: subDirs,
  };
}

/**
 * 扫描项目目录结构、语言框架与常用脚本，生成结构化置顶契约黑板草稿
 */
export function scanWorkspaceProfile(workspacePath) {
  const resolved = path.resolve(String(workspacePath || '').trim());
  if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { ok: false, error: `工作目录不存在: ${workspacePath}` };
  }

  const hasGit = fs.existsSync(path.join(resolved, '.git'));
  const techStack = [];
  const scripts = {};
  let projectName = path.basename(resolved);

  const pkgPath = path.join(resolved, 'package.json');
  if (fs.existsSync(pkgPath)) {
    techStack.push('Node.js / npm');
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name) projectName = pkg.name;
      if (pkg.type === 'module') techStack.push('ESM');
      Object.assign(scripts, pkg.scripts || {});
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
      const markers = [
        ['typescript', 'TypeScript'],
        ['react', 'React'],
        ['next', 'Next.js'],
        ['vue', 'Vue'],
        ['vite', 'Vite'],
        ['express', 'Express'],
        ['fastify', 'Fastify'],
        ['tailwindcss', 'Tailwind CSS'],
        ['electron', 'Electron'],
      ];
      for (const [dep, label] of markers) {
        if (allDeps[dep]) techStack.push(label);
      }
    } catch {}
  }

  const markerFiles = [
    ['tsconfig.json', 'TypeScript'],
    ['pyproject.toml', 'Python (pyproject)'],
    ['requirements.txt', 'Python (pip)'],
    ['Cargo.toml', 'Rust / Cargo'],
    ['go.mod', 'Go Module'],
    ['pom.xml', 'Java / Maven'],
    ['build.gradle', 'Gradle'],
    ['CMakeLists.txt', 'C/C++ (CMake)'],
    ['Dockerfile', 'Docker'],
  ];
  for (const [file, label] of markerFiles) {
    if (fs.existsSync(path.join(resolved, file)) && !techStack.includes(label)) {
      techStack.push(label);
    }
  }

  // 生成最多 2 层目录树骨架
  const tree = [];
  const MAX_TREE_LINES = 45;
  try {
    const lvl1 = fs
      .readdirSync(resolved, { withFileTypes: true })
      .filter((e) => !IGNORED_DIRS.has(e.name) && e.name !== '.DS_Store')
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));

    for (const entry of lvl1) {
      if (tree.length >= MAX_TREE_LINES) break;
      if (entry.isDirectory()) {
        tree.push(`${entry.name}/`);
        try {
          const lvl2 = fs
            .readdirSync(path.join(resolved, entry.name), { withFileTypes: true })
            .filter((e) => !IGNORED_DIRS.has(e.name))
            .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
          for (const sub of lvl2.slice(0, 12)) {
            if (tree.length >= MAX_TREE_LINES) break;
            tree.push(`  ${entry.name}/${sub.name}${sub.isDirectory() ? '/' : ''}`);
          }
          if (lvl2.length > 12 && tree.length < MAX_TREE_LINES) {
            tree.push(`  ${entry.name}/... (共 ${lvl2.length} 项)`);
          }
        } catch {}
      } else {
        tree.push(entry.name);
      }
    }
  } catch {}

  const scriptLines = Object.entries(scripts).map(([k, v]) => `- \`${k}\`: \`${v}\``);
  const stackLine = techStack.length ? techStack.join(' · ') : '待在讨论阶段确认';

  const markdown = [
    `# 项目置顶契约黑板 · ${projectName}`,
    '',
    '## 1. 项目概览与技术栈',
    `- **工作目录**：\`${resolved}\``,
    `- **版本控制**：${hasGit ? 'Git 仓库已初始化' : '普通文件夹（无 Git，由聊天室自动快照护航）'}`,
    `- **识别技术栈**：${stackLine}`,
    '',
    '## 2. 常用命令参考',
    scriptLines.length ? scriptLines.join('\n') : '- 暂无预设脚本，可在立项讨论后补充启动与测试命令。',
    '',
    '## 3. 目录结构骨架',
    '```text',
    tree.length ? tree.join('\n') : '（当前目录为空）',
    '```',
    '',
    '## 4. 多智能体协作红线',
    '- 涉及修改代码文件前，务必先通过 `file_lock` 申请互斥锁，改完及时 `file_unlock`。',
    '- 严格遵守本契约中的模块边界与接口定义，重大变更由群主 `@agy` 拍板更新。',
  ].join('\n');

  return {
    ok: true,
    workspacePath: resolved,
    projectName,
    hasGit,
    techStack,
    scripts,
    tree,
    markdown,
  };
}

/**
 * 本地代码安全快照与一键回滚管理器（支持无 Git 文件夹）
 */
export class SnapshotManager {
  constructor(snapshotsRootDir = path.join(getDataDir(), 'snapshots')) {
    this.rootDir = path.resolve(snapshotsRootDir);
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  _roomDir(roomId = 'default') {
    const safeRoom = String(roomId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.rootDir, safeRoom);
  }

  listSnapshots(roomId = 'default', workspacePath = null) {
    const rDir = this._roomDir(roomId);
    if (!fs.existsSync(rDir)) return [];
    const targetWs = workspacePath ? path.resolve(workspacePath).toLowerCase() : null;
    const list = [];

    for (const entry of fs.readdirSync(rDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(rDir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const m = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        if (targetWs && String(m.workspacePath || '').toLowerCase() !== targetWs) continue;
        list.push({
          id: m.id,
          roomId: m.roomId,
          workspacePath: m.workspacePath,
          label: m.label,
          agentId: m.agentId,
          createdAt: m.createdAt,
          fileCount: m.fileCount,
          totalBytes: m.totalBytes,
          treeHash: m.treeHash,
        });
      } catch {}
    }

    list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return list;
  }

  getManifest(roomId = 'default', snapshotId) {
    const safeSnap = String(snapshotId || '').replace(/[^a-zA-Z0-9._-]/g, '');
    if (!safeSnap) return null;
    const manifestPath = path.join(this._roomDir(roomId), safeSnap, 'manifest.json');
    if (!fs.existsSync(manifestPath)) return null;
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }

  readSnapshotFile(roomId = 'default', snapshotId, relPath) {
    const cleanRel = normalizeRelPath(relPath);
    const safeSnap = String(snapshotId || '').replace(/[^a-zA-Z0-9._-]/g, '');
    const filePath = path.join(this._roomDir(roomId), safeSnap, 'files', ...cleanRel.split('/'));
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8');
  }

  createSnapshot({
    roomId = 'default',
    workspacePath,
    label = '手动快照',
    agentId = 'human',
    skipIfUnchanged = false,
  }) {
    const resolvedWs = path.resolve(String(workspacePath || '').trim());
    if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
      throw new Error(`工作目录不存在: ${workspacePath}`);
    }

    const fileMap = collectWorkspaceFiles(resolvedWs);
    const hashBuilder = crypto.createHash('sha256');
    const filesMeta = {};
    let totalBytes = 0;

    for (const rel of Array.from(fileMap.keys()).sort()) {
      const info = fileMap.get(rel);
      totalBytes += info.size;
      filesMeta[rel] = { sha256: info.sha256, size: info.size };
      hashBuilder.update(`${rel}:${info.sha256}\n`);
    }
    const treeHash = hashBuilder.digest('hex');

    if (skipIfUnchanged) {
      const existing = this.listSnapshots(roomId, resolvedWs);
      if (existing.length > 0 && existing[0].treeHash === treeHash) {
        return { ok: true, skipped: true, snapshot: existing[0] };
      }
    }

    const snapId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const snapDir = path.join(this._roomDir(roomId), snapId);
    const filesDir = path.join(snapDir, 'files');
    fs.mkdirSync(filesDir, { recursive: true });

    for (const [rel, info] of fileMap.entries()) {
      const dest = path.join(filesDir, ...rel.split('/'));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, info.buf);
    }

    const manifest = {
      id: snapId,
      roomId,
      workspacePath: resolvedWs,
      label: String(label || '手动快照'),
      agentId: String(agentId || 'human'),
      createdAt: new Date().toISOString(),
      fileCount: fileMap.size,
      totalBytes,
      treeHash,
      files: filesMeta,
    };
    fs.writeFileSync(path.join(snapDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

    this._pruneOldSnapshots(roomId);
    const { files: _omit, ...summary } = manifest;
    return { ok: true, skipped: false, snapshot: summary };
  }

  _pruneOldSnapshots(roomId) {
    const all = this.listSnapshots(roomId);
    if (all.length <= MAX_SNAPSHOTS_PER_ROOM) return;
    const toRemove = all.slice(MAX_SNAPSHOTS_PER_ROOM);
    const rDir = this._roomDir(roomId);
    for (const item of toRemove) {
      try {
        fs.rmSync(path.join(rDir, item.id), { recursive: true, force: true });
      } catch {}
    }
  }

  restoreSnapshot({ roomId = 'default', snapshotId, workspacePath }) {
    const manifest = this.getManifest(roomId, snapshotId);
    if (!manifest) {
      throw new Error(`快照不存在: ${snapshotId}`);
    }
    const resolvedWs = path.resolve(workspacePath || manifest.workspacePath);
    if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
      throw new Error(`工作目录不存在: ${resolvedWs}`);
    }

    // 回滚前先自动备份一次当前状态，避免手滑丢代码
    this.createSnapshot({
      roomId,
      workspacePath: resolvedWs,
      label: '回滚前自动保护备份',
      agentId: 'human',
      skipIfUnchanged: true,
    });

    const rDir = this._roomDir(roomId);
    const snapFilesDir = path.join(rDir, manifest.id, 'files');
    const targetFiles = manifest.files || {};
    let restoredFiles = 0;

    for (const rel of Object.keys(targetFiles)) {
      const cleanRel = normalizeRelPath(rel);
      const src = path.join(snapFilesDir, ...cleanRel.split('/'));
      const dest = path.join(resolvedWs, ...cleanRel.split('/'));
      if (!fs.existsSync(src)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      restoredFiles += 1;
    }

    // 清理目标快照之后新增的非忽略文件
    const currentFiles = collectWorkspaceFiles(resolvedWs);
    let removedAddedFiles = 0;
    for (const rel of currentFiles.keys()) {
      if (!Object.prototype.hasOwnProperty.call(targetFiles, rel)) {
        const abs = path.join(resolvedWs, ...rel.split('/'));
        try {
          fs.unlinkSync(abs);
          removedAddedFiles += 1;
          this._removeEmptyParents(path.dirname(abs), resolvedWs);
        } catch {}
      }
    }

    return {
      ok: true,
      restoredFiles,
      removedAddedFiles,
      snapshot: {
        id: manifest.id,
        label: manifest.label,
        createdAt: manifest.createdAt,
      },
    };
  }

  _removeEmptyParents(dirAbs, rootAbs) {
    let cur = dirAbs;
    while (cur && cur.length > rootAbs.length) {
      const base = path.basename(cur);
      if (IGNORED_DIRS.has(base)) break;
      try {
        const entries = fs.readdirSync(cur);
        if (entries.length > 0) break;
        fs.rmdirSync(cur);
        cur = path.dirname(cur);
      } catch {
        break;
      }
    }
  }
}

function splitDiffLines(text) {
  if (!text) return [];
  const parts = String(text).replace(/\r\n/g, '\n').split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') {
    parts.pop();
  }
  return parts;
}

/**
 * 纯 JS 行级 Unified Diff 计算器
 */
export function computeUnifiedDiff(oldText, newText, relPath = '', contextLines = 3) {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);

  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const ops = [];

  for (let i = 0; i < prefix; i += 1) {
    ops.push({ type: 'context', oldLine: i + 1, newLine: i + 1, content: oldLines[i] });
  }

  const m = midOld.length;
  const n = midNew.length;
  if (m === 0 && n === 0) {
    // 无修改
  } else if (m * n <= 250_000) {
    const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midOld[i] === midNew[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'context', oldLine: prefix + i + 1, newLine: prefix + j + 1, content: midOld[i] });
        i += 1;
        j += 1;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, content: midOld[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, content: midNew[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, content: midOld[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, content: midNew[j] });
      j += 1;
    }
  } else {
    for (let i = 0; i < m; i += 1) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, content: midOld[i] });
    }
    for (let j = 0; j < n; j += 1) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, content: midNew[j] });
    }
  }

  for (let k = 0; k < suffix; k += 1) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    ops.push({ type: 'context', oldLine: oi + 1, newLine: ni + 1, content: oldLines[oi] });
  }

  let additions = 0;
  let deletions = 0;
  const changedIndices = [];
  ops.forEach((op, idx) => {
    if (op.type === 'add') {
      additions += 1;
      changedIndices.push(idx);
    } else if (op.type === 'del') {
      deletions += 1;
      changedIndices.push(idx);
    }
  });

  if (changedIndices.length === 0) {
    return { hunks: [], stats: { additions: 0, deletions: 0 }, unifiedText: '' };
  }

  const ranges = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    if (ranges.length && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  const hunks = ranges.map((r) => {
    const lines = ops.slice(r.start, r.end + 1);
    const firstOld = lines.find((l) => l.oldLine !== null)?.oldLine ?? 1;
    const firstNew = lines.find((l) => l.newLine !== null)?.newLine ?? 1;
    const oldCount = lines.filter((l) => l.type !== 'add').length;
    const newCount = lines.filter((l) => l.type !== 'del').length;
    const header = `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`;
    return { oldStart: firstOld, oldLines: oldCount, newStart: firstNew, newLines: newCount, header, lines };
  });

  const textLines = [`--- a/${relPath}`, `+++ b/${relPath}`];
  for (const h of hunks) {
    textLines.push(h.header);
    for (const l of h.lines) {
      const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
      textLines.push(`${sign}${l.content}`);
    }
  }

  return {
    hunks,
    stats: { additions, deletions },
    unifiedText: textLines.join('\n'),
  };
}

export async function hasGitHead(workspacePath) {
  const resolved = path.resolve(String(workspacePath || '').trim());
  if (!fs.existsSync(path.join(resolved, '.git'))) return false;
  const res = await execFileAsync('git', ['-C', resolved, 'rev-parse', '--verify', 'HEAD']);
  return res.ok;
}

function resolveSnapshotBase(roomId, workspacePath, snapshotManager, baseSnapshotId = null) {
  if (!snapshotManager) return null;
  if (baseSnapshotId) {
    const manifest = snapshotManager.getManifest(roomId, baseSnapshotId);
    if (manifest) return manifest;
  }
  const list = snapshotManager.listSnapshots(roomId, workspacePath);
  if (list.length > 0) {
    // 取最早的一份基准快照，完整反映本房间开干以来的净改动
    return snapshotManager.getManifest(roomId, list[list.length - 1].id);
  }
  // 尚无快照时静默建立一份初始基线快照
  const created = snapshotManager.createSnapshot({
    roomId,
    workspacePath,
    label: '初始工作区基线',
    agentId: 'human',
    skipIfUnchanged: true,
  });
  return snapshotManager.getManifest(roomId, created.snapshot.id);
}

/**
 * 获取工作区变更文件清单（自动兼容 Git 仓库与无 Git 文件夹）
 */
export async function getWorkspaceChanges({
  roomId = 'default',
  workspacePath,
  snapshotManager,
  baseSnapshotId = null,
}) {
  const resolvedWs = path.resolve(String(workspacePath || '').trim());
  if (!fs.existsSync(resolvedWs) || !fs.statSync(resolvedWs).isDirectory()) {
    return { ok: false, error: `工作目录不存在: ${workspacePath}`, mode: 'none', files: [] };
  }

  const useGit = !baseSnapshotId && (await hasGitHead(resolvedWs));
  if (useGit) {
    const statusRes = await execFileAsync('git', [
      '-c',
      'core.quotepath=false',
      '-C',
      resolvedWs,
      'status',
      '--porcelain',
      '-uall',
    ]);
    if (statusRes.ok) {
      const files = [];
      const rawLines = statusRes.stdout.split(/\r?\n/).filter(Boolean);
      for (const line of rawLines) {
        if (line.length < 4) continue;
        const xy = line.slice(0, 2);
        let rel = line.slice(3).trim();
        if (rel.includes(' -> ')) {
          rel = rel.split(' -> ').pop().trim();
        }
        rel = rel.replace(/^"|"$/g, '').replace(/\\/g, '/');
        if (!rel || shouldIgnoreRelPath(rel)) continue;

        let status = 'modified';
        if (xy.includes('?') || xy.includes('A')) status = 'added';
        else if (xy.includes('D')) status = 'deleted';

        files.push({ path: rel, status, additions: null, deletions: null });
      }
      return {
        ok: true,
        mode: 'git',
        comparedWith: 'Git HEAD',
        files,
      };
    }
  }

  const baseManifest = resolveSnapshotBase(roomId, resolvedWs, snapshotManager, baseSnapshotId);
  if (!baseManifest) {
    return { ok: true, mode: 'snapshot', comparedWith: '无基线', files: [] };
  }

  const currentFiles = collectWorkspaceFiles(resolvedWs);
  const baseFiles = baseManifest.files || {};
  const changed = [];

  for (const [rel, curInfo] of currentFiles.entries()) {
    const prev = baseFiles[rel];
    if (!prev) {
      changed.push({ path: rel, status: 'added', additions: null, deletions: null });
    } else if (prev.sha256 !== curInfo.sha256) {
      changed.push({ path: rel, status: 'modified', additions: null, deletions: null });
    }
  }
  for (const rel of Object.keys(baseFiles)) {
    if (!currentFiles.has(rel)) {
      changed.push({ path: rel, status: 'deleted', additions: null, deletions: null });
    }
  }
  changed.sort((a, b) => a.path.localeCompare(b.path));

  return {
    ok: true,
    mode: 'snapshot',
    baseSnapshotId: baseManifest.id,
    comparedWith: baseManifest.label,
    files: changed,
  };
}

/**
 * 获取单个变更文件的结构化 Unified Diff
 */
export async function getFileDiff({
  roomId = 'default',
  workspacePath,
  relPath,
  snapshotManager,
  baseSnapshotId = null,
}) {
  const resolvedWs = path.resolve(String(workspacePath || '').trim());
  const cleanRel = normalizeRelPath(relPath);
  const absTarget = path.join(resolvedWs, ...cleanRel.split('/'));

  let newText = '';
  let existsNow = false;
  let isBinary = false;
  if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
    existsNow = true;
    const buf = fs.readFileSync(absTarget);
    if (isBinaryBuffer(buf)) {
      isBinary = true;
    } else {
      newText = buf.toString('utf8');
    }
  }

  let oldText = '';
  let existedBefore = false;
  let mode = 'snapshot';
  let baseLabel = '基线';

  const useGit = !baseSnapshotId && (await hasGitHead(resolvedWs));
  if (useGit) {
    mode = 'git';
    baseLabel = 'Git HEAD';
    const gitShow = await execFileAsync('git', ['-C', resolvedWs, 'show', `HEAD:${cleanRel}`]);
    if (gitShow.ok) {
      existedBefore = true;
      oldText = gitShow.stdout;
    }
  } else {
    const baseManifest = resolveSnapshotBase(roomId, resolvedWs, snapshotManager, baseSnapshotId);
    if (baseManifest) {
      baseLabel = baseManifest.label;
      const snapTxt = snapshotManager.readSnapshotFile(roomId, baseManifest.id, cleanRel);
      if (snapTxt !== null) {
        existedBefore = true;
        oldText = snapTxt;
      }
    }
  }

  if (isBinary) {
    return {
      ok: true,
      path: cleanRel,
      mode,
      baseLabel,
      status: existedBefore ? 'modified' : 'added',
      isBinary: true,
      diff: { hunks: [], stats: { additions: 0, deletions: 0 }, unifiedText: '' },
    };
  }

  const status = !existedBefore && existsNow ? 'added' : existedBefore && !existsNow ? 'deleted' : 'modified';
  const diff = computeUnifiedDiff(oldText, newText, cleanRel);

  return {
    ok: true,
    path: cleanRel,
    mode,
    baseLabel,
    status,
    isBinary: false,
    diff,
  };
}
