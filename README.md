# Codex Sidekick (Antigravity Plugin)

[中文](./README.md) | [English](./README.en.md)

将本机 **OpenAI Codex** 智能体直接嵌入 **Google Antigravity** 的侧边栏工作台与 MCP 工具链插件，无需重复配置 API Key，直接复用本机 `~/.codex` 登录态与历史线程。

---

## 核心特性

### 1. 复刻官方 Codex 扩展交互体验
- **聊天首页与历史线程下拉**：首页直接展示最近 3 条本地线程与「查看全部」入口；右上角历史菜单支持「搜索最近聊天」、悬停原地切换「归档」（调用 `thread/archive`）以及一键恢复历史线程（`thread/resume`）。
- **推理强度滑块与模型切换器**：提供与 VS Code Codex 扩展一致的离散滑轨（支持拖拽/点按与 `Ctrl+Shift+M` 快捷键循环），支持 ⚡ Fast 快速模式（`serviceTierForTurn`）、一键恢复默认以及全部可用模型列表切换。
- **三档权限预设 + 实时审批条**：
  - `请求批准`（`workspace-write` + `on-request`）
  - `帮我批准`（`workspace-write` + `approvalsReviewer: auto_review`）
  - `完全访问权限`（`danger-full-access` + `never`）
  - 遇到命令行执行、文件改动或 `requestUserInput` 提问时，在输入框上方弹出实时审批/输入卡片。
- **开发工作流集成**：支持推理摘要与命令执行过程折叠（「用时 Xm Ys >」）、多文件编辑 `+X -Y` Diff 汇总卡片、运行中引导（`turn/steer`）、中断生成（`turn/interrupt`）、`@` 引用工作区文件、`/review` 未提交改动审查与 `/compact` 上下文压缩。
- **订阅与额度状态**：右上角「设置」卡片自动读取 ChatGPT 账号套餐、本机订阅剩余天数与到期日期（解析 `~/.codex/auth.json` 中 `id_token` 的非敏感周期声明）、5h / 7d 额度占用进度条、可用 Full Reset 次数及工作目录 `cwd`。

### 2. 多来源运行时自动发现（无需强制安装 npm CLI）
[lib/codex-rpc.mjs](./lib/codex-rpc.mjs) 中的 `resolveCodexLaunch()` 按以下优先级自动寻找本机 Codex 运行时（`codex app-server --stdio`）：
1. 环境变量 `CODEX_CLI_BIN` / `CODEX_CLI_JS`
2. 全局 npm CLI（`@openai/codex/bin/codex.js`）
3. 已安装的 **Codex / ChatGPT 桌面客户端** 内置引擎（Windows `%LOCALAPPDATA%\OpenAI\Codex\bin\`，macOS `/Applications/Codex.app/Contents/Resources/codex`）
4. 已安装的 **VS Code / Antigravity / Cursor** 官方 Codex 扩展内置二进制（`openai.chatgpt-*`）

### 3. Antigravity Agent 工具桥接
通过 MCP Server（`codex-sidekick_sidekick`）向 Antigravity 对话暴露两个公开工具与配套 Skill：
- `open_codex_panel`：在 Antigravity 右侧辅助栏打开或聚焦 Codex Sidekick 工作台（支持传入 `prefillPrompt`）。
- `ask_codex`：将编码、审查或排查任务委派给本地 `codex app-server` 执行并等待返回文本结果、命令记录、文件变更和 `threadId`。

---

## 前置条件

- **Node.js >= 18**（用于运行 MCP Server 与前端打包）
- **本机已安装并登录任一 Codex 运行时**（满足其一即可）：
  - 全局安装 `@openai/codex` 并已执行 `codex login`，或
  - 已安装并登录过新版 OpenAI Codex / ChatGPT 桌面客户端或 VS Code `openai.chatgpt` 扩展（本机 `~/.codex` 中已有有效 `auth.json`）

---

## 安装方式

将本仓库克隆到 Antigravity 全局插件目录（默认路径 `~/.gemini/config/plugins/codex-sidekick`）：

### Windows (PowerShell)
```powershell
git clone https://github.com/kami-sakura171/Codex-SideKick-In-Antigravity.git "$env:USERPROFILE\.gemini\config\plugins\codex-sidekick"
cd "$env:USERPROFILE\.gemini\config\plugins\codex-sidekick"
npm install --omit=dev
```

### macOS / Linux
```bash
git clone https://github.com/kami-sakura171/Codex-SideKick-In-Antigravity.git ~/.gemini/config/plugins/codex-sidekick
cd ~/.gemini/config/plugins/codex-sidekick
npm install --omit=dev
```

> 仓库已包含预构建好的单文件 UI [dist/app.html](./dist/app.html)。如需修改前端源码 [src/app.js](./src/app.js) 或 [src/styles.css](./src/styles.css)，请安装完整依赖后重新构建：
> ```bash
> npm install
> npm run build
> ```

安装完成后，刷新或重启 Antigravity 窗口，即可从：
- 右侧辅助栏 `+` 菜单选择 **Codex Sidekick**
- 左侧栏 **插件 -> Codex Sidekick**
- 或直接在对话中让 Antigravity「打开 Codex 面板」/「让 Codex 帮我排查这个问题」

---

## 项目结构

```text
codex-sidekick/
├── plugin.json                      # Antigravity 插件清单与图标定义
├── mcp_config.json                  # MCP Server 启动配置
├── server.mjs                       # MCP Server、MCP App 资源与工具注册
├── build.mjs                        # esbuild 单文件 UI 打包脚本 -> dist/app.html
├── assets/logo.svg                  # 插件图标
├── lib/codex-rpc.mjs                # codex app-server JSON-RPC 2.0 管理与状态聚合
├── src/
│   ├── app.js                       # 侧边栏工作台前端交互逻辑
│   └── styles.css                   # 工作台深色主题与滑块/浮层样式
├── dist/app.html                    # 预构建单文件 UI Bundle
└── skills/codex-sidekick/SKILL.md   # Antigravity 技能引导文件
```

## 隐私与安全说明

- 所有对话历史、模型缓存和登录凭证均保留在你本机的 `~/.codex` 目录，插件不会上传或外发任何凭证。
- 设置面板中显示的 Plus 剩余天数仅在本地解析 `~/.codex/auth.json` 内 `id_token` 的周期时间字段，Token 本身不会传递至前端或日志。
