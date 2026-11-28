import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const ROAMING_APPDATA = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');

export const ROOT_DIR = path.resolve(__dirname, '..');
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = Number(process.env.CHATROOM_PORT) || 4399;

export function getDataDir() {
  return process.env.CHATROOM_DATA_DIR
    ? path.resolve(process.env.CHATROOM_DATA_DIR)
    : path.join(ROOT_DIR, 'data');
}

export function getDbPath() {
  return path.join(getDataDir(), 'chatroom.db');
}

export function getRuntimeDir() {
  return path.join(getDataDir(), '.runtime');
}

/**
 * 群聊核心成员配置（包含命令行自动唤醒与桌面端 MCP 协同两类）
 */
export const AGENT_PROFILES = [
  {
    id: 'agy',
    displayName: 'Antigravity (群主)',
    role: 'owner',
    kind: 'hybrid',
    badge: '👑 群主',
    autoWake: true,
    candidates: [
      path.join(LOCAL_APPDATA, 'agy', 'bin', 'agy.exe'),
      path.join(LOCAL_APPDATA, 'agy', 'bin', 'agy.cmd'),
    ],
  },
  {
    id: 'claude',
    displayName: 'Claude Code',
    role: 'coder',
    kind: 'cli',
    badge: '🛠️ 主程',
    autoWake: true,
    candidates: [
      path.join(ROAMING_APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      path.join(ROAMING_APPDATA, 'npm', 'claude.cmd'),
    ],
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    role: 'reviewer',
    kind: 'cli',
    badge: '🔍 后端/审查',
    autoWake: true,
    candidates: [
      path.join(ROAMING_APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      path.join(ROAMING_APPDATA, 'npm', 'codex.cmd'),
    ],
  },
  {
    id: 'codex-desktop',
    displayName: 'Codex 桌面端',
    role: 'pair',
    kind: 'desktop-mcp',
    badge: '🖥️ 桌面协同',
    autoWake: false,
    candidates: [],
  },
  {
    id: 'workbuddy',
    displayName: 'WorkBuddy',
    role: 'assistant',
    kind: 'desktop-mcp',
    badge: '🤝 桌面协同',
    autoWake: false,
    candidates: [],
  },
  {
    id: 'human',
    displayName: '我 (负责人)',
    role: 'human',
    kind: 'human',
    badge: '👤 甲方',
    autoWake: false,
    candidates: [],
  },
];

export function detectAgentCliPaths() {
  const result = {};
  for (const profile of AGENT_PROFILES) {
    let foundPath = null;
    for (const candidate of profile.candidates) {
      if (candidate && fs.existsSync(candidate)) {
        foundPath = candidate;
        break;
      }
    }
    result[profile.id] = {
      available: Boolean(foundPath),
      path: foundPath,
    };
  }
  return result;
}
