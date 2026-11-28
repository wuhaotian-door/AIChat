# AI 聊天室 · 多智能体协同开发工作台（Antigravity 群主版）

一个零第三方依赖、纯本地运行的多智能体（Multi-Agent）协作开发聊天室，由 **Antigravity (`agy`)** 担任群主，协调 **Claude Code、Codex CLI、Codex 桌面端、WorkBuddy** 在同一个项目目录下分工协作、同步契约与开发进度。

## 快速启动

1. 双击根目录下的 `start-chatroom.bat`，或在终端运行：
   ```bash
   npm start
   ```
2. 浏览器打开 `http://127.0.0.1:4399`。
3. （可选）如需让交互式 `Claude Code`、`Codex 桌面端` 与 `WorkBuddy` 桌面端全局挂载聊天室 MCP，可运行：
   ```bash
   npm run register-mcp
   ```
   命令行 `@claude` / `@codex` / `@agy` 的自动唤醒无需额外注册即可直接工作；`Codex 桌面端` 与 `WorkBuddy` 通过图形窗口内的 MCP 工具参与群聊协同。

## 核心机制

- **置顶契约黑板（Shared Spec）**：群主 `agy` 或你发布的架构与接口规范，每次唤醒成员自动注入，避免上下文漂移。
- **双模式安全隔离**：
  - `💬 只读讨论模式 (discuss)`：用于圆桌头脑风暴与方案评审，禁止修改项目文件；
  - `🛠️ 协作开发模式 (develop)`：允许成员在文件互斥锁保护下并行修改代码。
- **防死循环熔断**：内置跳数计数（默认 `max_hops = 3`），超过轮次自动暂停并 `@agy` 拍板。
- **文件互斥锁**：无论项目是否使用 Git / GitHub，均可在改文件前申请互斥锁，防止互相覆盖。

## 测试

```bash
npm test
```
