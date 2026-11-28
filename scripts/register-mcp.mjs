import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR, getDataDir } from '../src/config.mjs';

const HOME = os.homedir();
const MCP_ENTRY = path.join(ROOT_DIR, 'src', 'mcp-server.mjs').replace(/\\/g, '/');
const DATA_DIR = getDataDir().replace(/\\/g, '/');

const TARGETS = {
  antigravityPlugin: path.join(HOME, '.gemini', 'config', 'plugins', 'ai-chatroom', 'mcp_config.json'),
  claudeJson: path.join(HOME, '.claude.json'),
  codexToml: path.join(HOME, '.codex', 'config.toml'),
  workbuddyDir: path.join(HOME, '.workbuddy'),
};

function backupFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bakPath = `${filePath}.${stamp}.bak`;
  fs.copyFileSync(filePath, bakPath);
  return bakPath;
}

function checkStatus() {
  const status = {
    antigravityPlugin: false,
    claudeCode: false,
    codex: false,
    workbuddyDirExists: fs.existsSync(TARGETS.workbuddyDir),
  };

  if (fs.existsSync(TARGETS.antigravityPlugin)) {
    try {
      const json = JSON.parse(fs.readFileSync(TARGETS.antigravityPlugin, 'utf8'));
      status.antigravityPlugin = Boolean(json?.mcpServers?.['ai-chatroom']);
    } catch {}
  }

  if (fs.existsSync(TARGETS.claudeJson)) {
    try {
      const json = JSON.parse(fs.readFileSync(TARGETS.claudeJson, 'utf8'));
      status.claudeCode = Boolean(json?.mcpServers?.['ai-chatroom']);
    } catch {}
  }

  if (fs.existsSync(TARGETS.codexToml)) {
    try {
      const raw = fs.readFileSync(TARGETS.codexToml, 'utf8');
      status.codex = /\[mcp_servers\.(?:ai_chatroom|ai-chatroom|"ai-chatroom")\]/.test(raw);
    } catch {}
  }

  return status;
}

function applyClaudeJson() {
  let obj = {};
  let backup = null;
  if (fs.existsSync(TARGETS.claudeJson)) {
    backup = backupFile(TARGETS.claudeJson);
    const raw = fs.readFileSync(TARGETS.claudeJson, 'utf8').trim();
    obj = raw ? JSON.parse(raw) : {};
  }
  if (!obj.mcpServers || typeof obj.mcpServers !== 'object') {
    obj.mcpServers = {};
  }
  // 不写死 CHATROOM_DEFAULT_AGENT=claude，避免 Codex 桌面端自动同步时误认身份，改由 MCP clientInfo 自动识别
  obj.mcpServers['ai-chatroom'] = {
    command: 'node',
    args: [MCP_ENTRY],
    env: {
      CHATROOM_DATA_DIR: DATA_DIR,
    },
  };
  fs.writeFileSync(TARGETS.claudeJson, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  return { file: TARGETS.claudeJson, backup };
}

function stripCodexChatroomSections(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^\[/.test(trimmed)) {
      if (/^\[mcp_servers\.(?:ai_chatroom|ai-chatroom|"ai-chatroom")(?:\.env)?\]/.test(trimmed)) {
        skipping = true;
        continue;
      }
      skipping = false;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

function applyCodexToml() {
  fs.mkdirSync(path.dirname(TARGETS.codexToml), { recursive: true });
  let raw = '';
  let backup = null;
  if (fs.existsSync(TARGETS.codexToml)) {
    backup = backupFile(TARGETS.codexToml);
    raw = fs.readFileSync(TARGETS.codexToml, 'utf8');
  }
  const cleaned = stripCodexChatroomSections(raw);
  const block = [
    '',
    '[mcp_servers.ai-chatroom]',
    'command = "node"',
    `args = ["${MCP_ENTRY}"]`,
    '',
    '[mcp_servers.ai-chatroom.env]',
    `CHATROOM_DATA_DIR = "${DATA_DIR}"`,
    'CHATROOM_DEFAULT_AGENT = "codex-desktop"',
    '',
  ].join('\n');
  fs.writeFileSync(TARGETS.codexToml, cleaned.replace(/\s*$/, '\n') + block, 'utf8');
  return { file: TARGETS.codexToml, backup };
}

function printWorkbuddySnippet() {
  const snippet = {
    mcpServers: {
      'ai-chatroom': {
        command: 'node',
        args: [MCP_ENTRY],
        env: {
          CHATROOM_DATA_DIR: DATA_DIR,
          CHATROOM_DEFAULT_AGENT: 'workbuddy',
        },
      },
    },
  };
  console.log('\n[WorkBuddy Connectors 可直接粘贴的 MCP 配置]');
  console.log(JSON.stringify(snippet, null, 2));
}

const args = new Set(process.argv.slice(2));
if (args.has('--apply')) {
  const claudeRes = applyClaudeJson();
  const codexRes = applyCodexToml();
  console.log('已注册全局 MCP：', JSON.stringify({ claudeRes, codexRes }, null, 2));
  printWorkbuddySnippet();
} else {
  const status = checkStatus();
  console.log(JSON.stringify({ status, mcpEntry: MCP_ENTRY, dataDir: DATA_DIR }, null, 2));
  printWorkbuddySnippet();
}
