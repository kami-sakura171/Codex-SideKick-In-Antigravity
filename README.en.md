# Codex Sidekick (Antigravity Plugin)

[中文](./README.md) | [English](./README.en.md)

A **Google Antigravity** side-pane workbench and MCP agent bridge powered by your local **OpenAI Codex** runtime (`codex app-server --stdio`). It reuses your existing local `~/.codex` login, config, and thread history with zero extra API key setup.

---

## Features

### 1. Official Codex-Style Side-Pane UI
- **Home & Recent Chat Dropdown**: Shows your 3 most recent local threads on the home view with a **View all** trigger; the top-right history menu includes instant search (`recentTasksSearch`), hover-to-archive actions (`thread/archive`), and one-click thread resumption (`thread/resume`).
- **Reasoning Effort Slider & Model Switcher**: Discrete track/dot slider with pointer drag & `Ctrl+Shift+M` cycling, ⚡ Fast mode toggle (`serviceTierForTurn`), one-click reset to defaults, and a full model picker view.
- **3 Approval / Sandbox Presets + Live Approval Bar**:
  - **Ask for approval** (`workspace-write` + `on-request`)
  - **Auto review** (`workspace-write` + `approvalsReviewer: auto_review`)
  - **Full access** (`danger-full-access` + `never`)
  - Renders inline approval / input prompts above the composer for commands, file changes, and `requestUserInput`.
- **Developer Workflow**: Collapsible reasoning & command execution steps, edited-files `+X -Y` diff summary cards, mid-turn steering (`turn/steer`), interruption (`turn/interrupt`), `@` workspace file mentions, `/review` uncommitted changes review, and `/compact` context compaction.
- **Subscription & Quota Overview**: The top-right **Settings** card displays your ChatGPT plan badge, remaining Plus cycle days & expiration date (parsed locally from `id_token` claims in `~/.codex/auth.json`), 5h / 7d rate-limit bars, available Full Reset credits, and active workspace `cwd`.

### 2. Multi-Source Runtime Auto-Discovery (CLI Optional)
`resolveCodexLaunch()` in [lib/codex-rpc.mjs](./lib/codex-rpc.mjs) automatically locates a local Codex binary (`app-server --stdio`) in priority order:
1. `CODEX_CLI_BIN` / `CODEX_CLI_JS` environment variables
2. Global npm `@openai/codex` CLI (`bin/codex.js`)
3. Bundled **OpenAI Codex / ChatGPT Desktop Client** runtime (`%LOCALAPPDATA%\OpenAI\Codex\bin\` on Windows, `/Applications/Codex.app/Contents/Resources/codex` on macOS)
4. Bundled **VS Code / Antigravity / Cursor** `openai.chatgpt-*` extension binary

### 3. Antigravity Agent Tooling
Registers public MCP tools on server `codex-sidekick_sidekick` along with [skills/codex-sidekick/SKILL.md](./skills/codex-sidekick/SKILL.md):
- `open_codex_panel`: Opens or focuses the Codex Sidekick workbench in Antigravity's side pane (`aux_pane` / `global`), with optional `prefillPrompt`.
- `ask_codex`: Delegates coding, debugging, review, or shell tasks to local `codex app-server` and returns the final answer, executed commands, file changes, and `threadId`.

---

## Prerequisites

- **Node.js >= 18**
- **An authenticated local Codex environment** (any one of the following):
  - `@openai/codex` installed globally and logged in via `codex login`, or
  - OpenAI Codex / ChatGPT Desktop Client or VS Code `openai.chatgpt` extension signed in with an existing `~/.codex/auth.json`.

---

## Installation

Clone this repository into Antigravity's global plugins directory (`~/.gemini/config/plugins/codex-sidekick`):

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

> A prebuilt single-file UI bundle ([dist/app.html](./dist/app.html)) is included. If you modify [src/app.js](./src/app.js) or [src/styles.css](./src/styles.css), install devDependencies and rebuild:
> ```bash
> npm install
> npm run build
> ```

Restart or reload Antigravity, then open **Codex Sidekick** from the right-pane `+` menu, the left sidebar under **Plugins**, or by asking Antigravity directly to open the Codex panel or delegate a task with `ask_codex`.

---

## Project Structure

```text
codex-sidekick/
├── plugin.json                      # Antigravity plugin manifest
├── mcp_config.json                  # Stdio MCP server definition
├── server.mjs                       # MCP Server, UI resource & tool handlers
├── build.mjs                        # esbuild single-file bundle script -> dist/app.html
├── assets/logo.svg                  # Plugin icon
├── lib/codex-rpc.mjs                # codex app-server JSON-RPC 2.0 runtime manager
├── src/
│   ├── app.js                       # Workbench UI logic
│   └── styles.css                   # Dark UI & slider/popover styles
├── dist/app.html                    # Prebuilt single-file MCP App bundle
└── skills/codex-sidekick/SKILL.md   # Antigravity skill instructions
```

## Privacy & Security

- Conversations, model caches, and credentials remain locally in `~/.codex`.
- Plus subscription dates shown in Settings are read strictly from local `id_token` metadata claims; raw tokens are never sent to the frontend UI or logged.
