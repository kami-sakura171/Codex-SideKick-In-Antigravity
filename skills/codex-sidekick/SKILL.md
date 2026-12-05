---
name: codex-sidekick
description: Use Codex Sidekick to open the local OpenAI Codex CLI (`codex app-server`) side-pane workbench, delegate coding/debugging/investigation tasks, or run read-only & adversarial code reviews with your locally signed-in Codex CLI.
---

# Codex Sidekick

This plugin connects Antigravity to your locally installed **OpenAI Codex CLI** (`codex app-server --stdio`), reusing your existing local ChatGPT / Codex login (`~/.codex/auth.json` & `~/.codex/config.toml`).

## Available MCP Tools (server `codex-sidekick_sidekick`)

- **`open_codex_panel`**: Opens or focuses the Codex Sidekick workbench in the Antigravity side pane (`aux_pane` / `global`), optionally prefilling a draft prompt.
- **`ask_codex`** *(eager)*: Delegates a coding, debugging, refactoring, or analysis task to local Codex. Supports `cwd`, `model`, `effort`, `sandbox`, `threadId`, `allowedPaths`, `verifyCommand`, `maxFixRounds`, and `background`. Renders an inline live progress card in chat.
- **`review_with_codex`** *(eager)*: Runs a **read-only** code or adversarial architecture/design review (`uncommitted`, `baseBranch`, or `custom`), supporting `adversarial: true` and `background: true`.
- **`codex_job_status`** *(eager)*: Polls progress or fetches results of a background/recent Codex job (`jobId`), or lists recent jobs.
- **`codex_job_cancel`**: Cancels a running background Codex job.

## Delegation & Anti-Over-Delegation Boundaries

- **Delegate to Codex when**:
  - Multi-file investigation, complex >15-line coding/refactoring, test-suite generation, or diagnosing long build/test logs.
  - The user asks for a second opinion, uncommitted diff review, or adversarial design challenge (`review_with_codex`).
- **Handle directly in Antigravity when**:
  - Trivial Q&A, single-file surgical edits under ~15 lines, or changes tightly coupled to implicit chat context.

## Shaping a High-Signal Codex Prompt

1. **State the goal and acceptance check, not step-by-step micro-instructions**: Tell Codex the desired end state and how it will be verified (or pass `verifyCommand: "npm test"`).
2. **Name targets & constraints**: Specify exact file paths/symbols and preserve constraints ("do not touch X", "keep public API", "no new deps").
3. **Pass errors verbatim**: Forward exact stack traces or failing command output rather than paraphrasing.
4. **Scope & safety**:
   - Pass `sandbox: "read-only"` for pure investigation.
   - Pass `allowedPaths` (e.g. `["src/auth/**"]`) to audit writes on scoped refactors.
   - Pass `verifyCommand` (with `maxFixRounds: 1` or `2`) so Codex automatically validates and self-fixes before returning.
   - Pass `background: true` for large refactors or long-running tasks, then check with `codex_job_status`.

## Guidelines

- When the user asks to open the Codex panel / side-pane / workbench, call `open_codex_panel`.
- When the user asks to review uncommitted changes, a branch diff, or challenge a design, call `review_with_codex` (with `adversarial: true` for design challenges).
- Return Codex's review verdict or final findings accurately without fabricating unverified results.
