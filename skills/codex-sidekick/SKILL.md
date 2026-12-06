---
name: codex-sidekick
description: Use Codex Sidekick to open the local OpenAI Codex CLI (`codex app-server`) side-pane workbench, delegate coding/debugging/investigation tasks, or run read-only & adversarial code reviews with your locally signed-in Codex CLI.
---

# Codex Sidekick

This plugin connects Antigravity to your locally installed **OpenAI Codex CLI** (`codex app-server --stdio`), reusing your existing local ChatGPT / Codex login (`~/.codex/auth.json` & `~/.codex/config.toml`).

## Available MCP Tools (server `codex-sidekick_sidekick`)

- **`open_codex_panel`**: Opens or focuses the Codex Sidekick workbench in the Antigravity side pane (`aux_pane` / `global`), optionally prefilling a draft prompt.
- **`ask_codex`** *(eager)*: Delegates a coding, debugging, refactoring, or analysis task to local Codex. Returns a job and an inline model/effort picker before starting by default. Supports bounded write policies, host verification, thread continuation, and background execution.
- **`review_with_codex`** *(eager)*: Runs a **read-only** code or adversarial architecture/design review (`uncommitted`, `baseBranch`, or `custom`), supporting `adversarial: true` and `background: true`.
- **`codex_job_status`** *(eager)*: Returns compact job summaries by default. Use `detail: "result"` for final output or `"full"` for diagnostics. Supports `sinceRevision` and `waitMs` up to 30000, or lists recent jobs.
- **`codex_job_cancel`**: Cancels a waiting or running job, interrupts the Codex turn, and aborts host verification.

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
   - Pass `allowedPaths` (e.g. `["src/auth/**"]`) to enforce a write whitelist. The host compares workspace bytes and Git index entries with the baseline, preserving pre-existing dirty files. It audits after the initial turn, each repair, and each verification command. Violations fail the job with `scopeStatus: "scope_violation"`; edits are left for Antigravity to inspect.
   - Pass `verifyCommand` for host verification. The worker is told that the host owns this check and must not repeat it. `maxFixRounds` defaults to `0`; opt into `1` or `2` only when repairs are wanted. Repair prompts retain the original task and scope.
   - Pass `background: true` for large refactors or long-running tasks, then check with `codex_job_status`.

## Guidelines

- When the user asks to open the Codex panel / side-pane / workbench, call `open_codex_panel`.
- When the user asks to review uncommitted changes, a branch diff, or challenge a design, call `review_with_codex` (with `adversarial: true` for design challenges).
- Return Codex's review verdict or final findings accurately without fabricating unverified results.


## Confirmation and polling workflow

Headless delegation defaults to `model: "gpt-6.1-sol"`, `effort: "medium"`, `sandbox: "workspace-write"` for tasks and `"read-only"` for reviews. These defaults do not follow the interactive panel's preferences. Caller selections are validated against the live model list; unavailable selections fall back to an available model and the nearest supported effort. If model discovery fails, the picker offers the default model with medium effort.

1. Call `ask_codex` or `review_with_codex`. With the default `confirmDispatch: true`, the call returns immediately with `jobId`, `status: "awaiting_confirmation"`, and the inline card. No Codex turn starts yet.
2. The user chooses **模型** and **思考强度** under **请选择模型以及思考强度**, then clicks **确定（开始分派）** or **取消**. The app-only tools `app_codex_confirm_dispatch` and `app_codex_cancel_dispatch` handle these actions. Confirmation starts the same job and turns the same card into progress UI.
3. Antigravity polls `codex_job_status({ jobId, sinceRevision, waitMs: 10000 })`. Save the returned `revision` for the next poll. A poll returns on a state change, completion, or the wait limit. A confirmation job can stay pending across multiple polls; do not dispatch a duplicate task.
4. Once terminal, fetch `codex_job_status({ jobId, detail: "result" })`. Final text lives in `structuredContent.text`; the text content block contains only a short status to avoid duplicating the answer. `detail: "full"` includes model choices, command records, and audit diagnostics.

For an already agreed delegation, pass `confirmDispatch: false`. Combine it with `background: true` to dispatch immediately and poll. With both flags false, the call waits for the completed job. `timeoutMs` is a job-wide deadline covering confirmation, thread setup, execution, verification, and repairs (default 300000, or 900000 for background jobs). Cancellation also aborts the verification process tree. A supplied `threadId` stays locked from job creation through cleanup; other jobs and panel mutations on that thread are rejected while it is locked.

## Worker contract and scope budgets

Antigravity owns the task and acceptance decision. Codex receives additive `developerInstructions` on thread start/resume and must make minimal sufficient edits, avoid unrequested tests, dependencies, docs, formatting, and refactors, and return blockers instead of expanding scope. The host leaves `baseInstructions` untouched.

Task policy fields are `allowNewFiles` (default false), `testPolicy` (`"none"`, `"requested-only"` by default, or `"allowed"`), `allowDependencies` (default false), and `verificationOwner` (`"host"` by default, `"orchestrator"`, or `"worker"`). These fields are included in the worker contract. `verifyCommand` always runs on the host when supplied. New-file restrictions, `allowedPaths`, and optional `maxChangedFiles`, `maxAddedLines`, and `maxDeletedLines` are enforced by the workspace audit, including writes made by shell commands and verification. Line budgets measure the net edit from the initial workspace baseline.

Review focus instructions apply to all targets. `baseRef` is required and validated for `baseBranch`, including adversarial reviews. The installed app-server schema supports `developerInstructions`, `model`, and `config` on both `thread/start` and `thread/resume`; review model and reasoning effort are set there using `review_model` and `model_reasoning_effort`. `review/start` accepts the target and delivery mode, with no direct model or effort fields. Unsupported settings surface as failed jobs rather than being silently sent as unknown review parameters.
