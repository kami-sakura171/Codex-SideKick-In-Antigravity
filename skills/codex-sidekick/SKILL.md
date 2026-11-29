---
name: codex-sidekick
description: Use Codex Sidekick to open the local OpenAI Codex CLI (`codex app-server`) side-pane workbench or delegate coding, code review, and research tasks to your locally signed-in Codex CLI (`@openai/codex`).
---

# Codex Sidekick

This plugin connects Antigravity to your locally installed **OpenAI Codex CLI** (`codex app-server --stdio`), reusing your existing local ChatGPT / Codex login (`~/.codex/auth.json` & `~/.codex/config.toml`).

## Available MCP Tools (server `codex-sidekick_sidekick`)

- **`open_codex_panel`**: Opens or focuses the Codex Sidekick workbench in the Antigravity side pane (`aux_pane` / `global`), optionally prefilling a draft prompt.
- **`ask_codex`**: Delegates a coding, debugging, review, or shell task to your local Codex CLI (`codex app-server`) and waits for its final answer, executed commands, file changes, and thread ID. Supports optional `cwd`, `model`, `effort`, `sandbox`, and `threadId` continuation.

## Guidelines

- When the user asks to open the Codex panel / side-pane / workbench, call `open_codex_panel`.
- When the user asks to send or delegate a task to local `codex`, call `ask_codex`.
