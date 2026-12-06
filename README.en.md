# Codex Sidekick

[中文](./README.md) | [English](./README.en.md)

An Antigravity plugin that wires your local `codex app-server` into Antigravity's side pane and MCP toolset. It reuses your existing `~/.codex` login, config, and thread history without extra API key setup.

## What It Includes

**1. Side-Pane Workbench**
- Create, search, resume (`thread/resume`), and archive (`thread/archive`) local Codex threads.
- Switch models, adjust reasoning effort (`Ctrl+Shift+M` to cycle), toggle Fast mode, and pick between three permission presets (`Ask for approval`, `Auto review`, `Full access`).
- Supports inline command/file approvals, `+X -Y` diff summaries, collapsible reasoning steps, image attachments, `@` file mentions, `/review`, `/compact`, and automatic host light/dark theme matching.
- The Settings popover reads `account/read` and `account/rateLimits/read` for plan type, 5h/7d rate-limit bars, reset times, reset credits, and `cwd`. If local `id_token` claims include subscription dates, they are shown explicitly as cached credential metadata rather than live billing status.

**2. Bounded Delegation & Code Review**
- **Pre-dispatch picker**: `confirmDispatch` defaults to `true`. Calling `ask_codex` or `review_with_codex` renders an inline picker card populated from live `codex.models` and their supported reasoning efforts (defaulting to `gpt-6.1-sol` + `medium`) before starting the turn. Pass `confirmDispatch: false` to dispatch immediately.
- **Scope & verification controls**: Headless delegation defaults are decoupled from interactive panel preferences, and `maxFixRounds` defaults to `0`. Supports `allowedPaths`, `allowNewFiles`, `testPolicy`, `allowDependencies`, and edit budgets (`maxChangedFiles`, `maxAddedLines`, `maxDeletedLines`), audited against workspace snapshots after each turn and host verification run.
- **Compact polling**: `codex_job_status` returns compact summaries by default and supports `sinceRevision`, bounded `waitMs` (up to 30000), and `detail: "result" | "full"`.

**3. MCP Tools (`codex-sidekick_sidekick`)**
- `open_codex_panel`: Open or focus the Codex Sidekick side pane, optionally with `prefillPrompt`.
- `ask_codex`: Delegate coding, debugging, or read-only investigation to local Codex.
- `review_with_codex`: Run a read-only review on uncommitted changes, a branch diff, or custom instructions (with optional `adversarial: true`).
- `codex_job_status`: Check job progress, wait for changes, fetch results, or list recent jobs.
- `codex_job_cancel`: Cancel a waiting or running job and abort any active host verification subprocess.

**4. Local Runtime Discovery**
`resolveCodexLaunch()` in [lib/codex-rpc.mjs](./lib/codex-rpc.mjs) looks for `codex app-server --stdio` in this order:
1. `CODEX_CLI_BIN` / `CODEX_CLI_JS` environment variables
2. Global `@openai/codex` npm package
3. Bundled OpenAI Codex / ChatGPT Desktop client runtime
4. Bundled `openai.chatgpt-*` extension binary in VS Code / Antigravity / Cursor

## Requirements

- Node.js >= 18
- An authenticated local `~/.codex` environment (via `codex login`, Codex Desktop, or the VS Code Codex extension)

## Installation & Build

Clone into Antigravity's global plugins directory:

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

A prebuilt [dist/app.html](./dist/app.html) is included. If you edit files under `src/`, install devDependencies and rebuild:

```bash
npm install
npm run build
node --test --test-isolation=none tests/audit.test.mjs
```

Enable or reload the plugin in Antigravity, then open **Codex Sidekick** from the side-pane `+` menu or the **Plugins** sidebar.

## Layout

```text
codex-sidekick/
├── plugin.json                      # Antigravity plugin manifest
├── mcp_config.json                  # Stdio MCP server config
├── server.mjs                       # MCP tools and UI resource registration
├── build.mjs                        # esbuild bundler -> dist/app.html
├── lib/
│   ├── codex-rpc.mjs                # codex app-server lifecycle, RPC, and job orchestration
│   ├── headless-utils.mjs           # Workspace snapshots, scope audits, redaction, verification
│   ├── run-card.mjs                 # Inline model/effort picker and progress card HTML
│   └── account-state.mjs            # Rate-limit merging and local JWT claim parsing
├── src/                             # Side-pane frontend (bubbles, markdown, tool cards, theme)
├── dist/app.html                    # Prebuilt single-file side-pane UI
├── skills/codex-sidekick/SKILL.md   # Agent skill instructions
└── tests/audit.test.mjs             # Unit tests
```

## Privacy & Security

- Thread history and auth credentials stay in your local `~/.codex` directory; raw tokens are never sent to the UI.
- Headless job persistence and tool responses redact recognized API keys and JWTs. Subscription dates in Settings come from local `id_token` cache claims and may lag behind external or third-party billing.
