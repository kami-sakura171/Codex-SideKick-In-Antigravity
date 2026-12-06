# Codex Sidekick

[中文](./README.md) | [English](./README.en.md)

Antigravity 插件：把本机的 `codex app-server` 接到 Antigravity 侧边栏工作台和 MCP 工具链里，直接复用 `~/.codex` 下的登录态、配置和历史线程，不用另外填 API Key。

## 它能做什么

**1. 侧边栏工作台**
- 支持新建、搜索、恢复（`thread/resume`）和归档（`thread/archive`）本地 Codex 会话。
- 顶部和输入框控制栏支持切换模型、调整思考强度（支持 `Ctrl+Shift+M` 切换）、开启 Fast 模式，以及三档权限预设（`请求批准` / `帮我批准` / `完全访问权限`）。
- 支持行内命令审批、文件改动 `+X -Y` 卡片、推理过程折叠、图片附件、`@` 引用工作区文件、`/review`、`/compact`，以及自适应宿主浅色/深色主题。
- 设置菜单会拉取 `account/read` 与 `account/rateLimits/read`，显示套餐类型、5h / 7d 用量与重置时间、Reset 次数及当前工作目录；如果本地 `id_token` 里带了订阅时间字段，也会标注它只是本地凭据缓存而非实时账单状态。

**2. Antigravity 委托与代码审查**
- **分派前选型**：默认启用 `confirmDispatch: true`。调用 `ask_codex` 或 `review_with_codex` 时，聊天里会先弹出内联选择卡片，实时拉取本机 Codex 可用模型和对应的思考强度档位（默认选中 `gpt-6.1-sol` + `medium`），确认后再启动执行；如需跳过确认可直接传 `confirmDispatch: false`。
- **有界执行与审计**：后台任务默认配置与侧边栏偏好解耦，`maxFixRounds` 默认为 `0`。支持通过 `allowedPaths`、`allowNewFiles`、`testPolicy`、`allowDependencies`、`maxChangedFiles` 等约束改动范围，并在每轮执行与宿主机验证后对比工作区快照。
- **增量轮询**：`codex_job_status` 默认返回紧凑摘要，支持 `sinceRevision`、`waitMs`（最长 30 秒）和 `detail: "result" | "full"`。

**3. 暴露的 MCP 工具（`codex-sidekick_sidekick`）**
- `open_codex_panel`：打开或聚焦右侧 Codex Sidekick 面板，可预填草稿。
- `ask_codex`：分派编码、排障或只读分析任务给本地 Codex。
- `review_with_codex`：在只读沙箱中审查未提交改动、分支差异或自定义目标（支持 `adversarial: true`）。
- `codex_job_status`：查询任务进度或最终结果，或列出最近任务。
- `codex_job_cancel`：取消等待确认或运行中的任务，并中止宿主机验证进程。

**4. 自动寻找本机 Codex 运行时**
`resolveCodexLaunch()`（见 [lib/codex-rpc.mjs](./lib/codex-rpc.mjs)）按顺序查找 `codex app-server --stdio`：
1. 环境变量 `CODEX_CLI_BIN` / `CODEX_CLI_JS`
2. 全局 npm 包 `@openai/codex`
3. OpenAI Codex / ChatGPT 桌面端内置引擎
4. VS Code / Antigravity / Cursor 的 `openai.chatgpt-*` 扩展内置二进制

## 环境要求

- Node.js >= 18
- 本机 `~/.codex` 已有有效登录态（例如通过 `codex login`、Codex 桌面端或 VS Code Codex 扩展登录）

## 安装与构建

克隆到 Antigravity 全局插件目录：

```powershell
# Windows (PowerShell)
git clone https://github.com/kami-sakura171/Codex-SideKick-In-Antigravity.git "$env:USERPROFILE\.gemini\config\plugins\codex-sidekick"
cd "$env:USERPROFILE\.gemini\config\plugins\codex-sidekick"
npm install --omit=dev
```

```bash
# macOS / Linux
git clone https://github.com/kami-sakura171/Codex-SideKick-In-Antigravity.git ~/.gemini/config/plugins/codex-sidekick
cd ~/.gemini/config/plugins/codex-sidekick
npm install --omit=dev
```

仓库自带构建好的 [dist/app.html](./dist/app.html)。修改 `src/` 前端文件后，装全依赖再重新打包：

```bash
npm install
npm run build
npm test -- --test-isolation=none tests/audit.test.mjs
```

安装后在 Antigravity 插件管理中启用或重载插件，即可从右侧栏 `+` 菜单或左侧「插件」里打开 **Codex Sidekick**。

## 目录说明

```text
codex-sidekick/
├── plugin.json                      # Antigravity 插件清单
├── mcp_config.json                  # MCP Server 启动配置
├── server.mjs                       # MCP 工具与 UI 资源入口
├── build.mjs                        # esbuild 打包脚本 -> dist/app.html
├── lib/
│   ├── codex-rpc.mjs                # codex app-server 生命周期、RPC 与任务调度
│   ├── headless-utils.mjs           # 工作区快照、范围审计、脱敏与宿主机验证
│   ├── run-card.mjs                 # 聊天内联选型与进度卡片 HTML
│   └── account-state.mjs            # 额度快照合并与本地 JWT 声明解析
├── src/                             # 侧边栏前端源码（气泡、Markdown、工具卡片、主题等）
├── dist/app.html                    # 构建后的单文件侧边栏 UI
├── skills/codex-sidekick/SKILL.md   # Agent 调用说明
└── tests/audit.test.mjs             # 单元测试
```

## 隐私与安全

- 会话历史和认证凭据留在本地 `~/.codex`，插件不会外发任何 Token。
- 后台任务落盘与返回前会对常见密钥和 JWT 做脱敏；设置面板展示的订阅截止时间来自本地 `id_token` 缓存，若通过第三方或代充续费，以账号实际状态为准。
