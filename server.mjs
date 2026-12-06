import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import { CodexRuntimeManager, writeLocalClipboard } from './lib/codex-rpc.mjs';
import { buildInlineRunCardHtml } from './lib/run-card.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://codex-sidekick/app.html';
const RUN_CARD_URI = 'ui://codex-sidekick/run-card.html';
const APP_HTML_PATH = process.env.CODEX_SIDEKICK_HTML || path.join(__dirname, 'dist', 'app.html');

function resolveDataDir() {
  const arg = process.argv.find((a) => a.startsWith('--data-dir='));
  if (arg) {
    const val = arg.slice('--data-dir='.length).trim();
    if (val && !val.includes('${PLUGIN_DATA}')) return val;
  }
  if (process.env.PLUGIN_DATA) return process.env.PLUGIN_DATA;
  return path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'codex-sidekick');
}

function loadAppHtml() {
  if (!fs.existsSync(APP_HTML_PATH)) {
    return '<!doctype html><html><body><p>Codex Sidekick UI bundle not found. Run build.mjs.</p></body></html>';
  }
  return fs.readFileSync(APP_HTML_PATH, 'utf-8');
}

function appResult(structuredContent, textSummary = '') {
  return {
    content: [{ type: 'text', text: textSummary || 'ok' }],
    structuredContent,
  };
}

const codex = new CodexRuntimeManager(resolveDataDir());

const server = new McpServer({
  name: 'codex-sidekick',
  version: '0.1.0',
});

registerAppResource(
  server,
  'Codex Sidekick UI',
  APP_URI,
  {
    description: 'Interactive side-pane workbench powered by local OpenAI Codex CLI (app-server)',
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: loadAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

registerAppTool(
  server,
  'open_codex_panel',
  {
    title: 'Codex Sidekick',
    description:
      'Open the Codex Sidekick workbench in the Antigravity side pane, powered by your local OpenAI Codex CLI (`codex app-server`).',
    inputSchema: {
      prefillPrompt: z
        .string()
        .optional()
        .describe('Optional draft prompt to prefill into the Codex Sidekick composer.'),
    },
    _meta: {
      ui: {
        resourceUri: APP_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'Codex Sidekick' },
          { type: 'global', title: 'Codex Sidekick' },
        ],
      },
    },
  },
  async ({ prefillPrompt } = {}) => {
    try {
      const state = await codex.getFullUiState({ prefillPrompt: prefillPrompt || '' });
      return appResult(
        state,
        `Codex Sidekick ready (model: ${state.model}, effort: ${state.effort}, cwd: ${state.cwd}).`,
      );
    } catch (err) {
      return appResult(
        { backend: 'codex-app-server', initError: err.message, prefillPrompt: prefillPrompt || '' },
        `Codex Sidekick failed to start: ${err.message}`,
      );
    }
  },
);

registerAppResource(
  server,
  'Codex Sidekick Run Card',
  RUN_CARD_URI,
  {
    description: 'Inline live progress card for Codex delegated tasks and code reviews',
  },
  async () => ({
    contents: [
      {
        uri: RUN_CARD_URI,
        mimeType: RESOURCE_MIME_TYPE,
        text: buildInlineRunCardHtml({
          title: 'Codex Sidekick',
          accentColor: '#38bdf8',
          statusToolName: 'app_codex_run_card_state',
          initialSnapshot: { jobs: codex.listHeadlessJobs(5) },
        }),
        _meta: {
          ui: {
            prefersBorder: false,
          },
        },
      },
    ],
  }),
);

function formatCodexJobResponse(res) {
  return {
    isError: res.status === 'failed',
    content: [{ type: 'text', text: `Codex job ${res.jobId}: ${res.status}. ${res.currentAction || ''} Use codex_job_status with detail="result" for output.` }],
    structuredContent: res,
  };
}

const dispatchSchema = {
  confirmDispatch: z.boolean().optional().describe('Default true: return immediately with an inline model/effort picker; false dispatches without confirmation.'),
  timeoutMs: z.number().int().positive().max(2147483647).optional().describe('Job-wide deadline in milliseconds, including confirmation, execution, verification, and repairs.'),
};
const workerPolicySchema = {
  allowNewFiles: z.boolean().optional().describe('Allow new files (default false).'),
  testPolicy: z.enum(['none', 'requested-only', 'allowed']).optional().describe('Worker test policy (default requested-only).'),
  allowDependencies: z.boolean().optional().describe('Allow dependency changes (default false).'),
  verificationOwner: z.enum(['host', 'orchestrator', 'worker']).optional().describe('Verification owner (default host); verifyCommand always runs on the host.'),
  maxChangedFiles: z.number().int().nonnegative().optional(),
  maxAddedLines: z.number().int().nonnegative().optional(),
  maxDeletedLines: z.number().int().nonnegative().optional(),
};

registerAppTool(
  server,
  'ask_codex',
  {
    title: 'Ask Local Codex CLI',
    description:
      'Delegate a coding, debugging, investigation, or shell task to your locally installed OpenAI Codex CLI (`codex app-server`). Defaults to gpt-6.1-sol/medium independently of panel preferences. Returns an inline confirmation picker by default; use confirmDispatch:false to skip. Supports strict allowedPaths audits and host verification; maxFixRounds defaults to 0. Avoid over-delegating tiny <15-line edits.',
    inputSchema: {
      ...dispatchSchema,
      ...workerPolicySchema,
      prompt: z.string().min(1).describe('Bounded task goal, target files/symbols, constraints, and acceptance criteria for Codex.'),
      cwd: z.string().optional().describe('Optional working directory override.'),
      model: z.string().optional().describe('Optional Codex model slug.'),
      effort: z
        .enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
        .optional()
        .describe('Optional reasoning effort level.'),
      sandbox: z
        .enum(['read-only', 'workspace-write', 'danger-full-access'])
        .optional()
        .describe('Sandbox mode (defaults to workspace-write).'),
      threadId: z
        .string()
        .optional()
        .describe('Optional existing Codex thread ID to continue in the same session.'),
      allowedPaths: z
        .array(z.string().trim().min(1, 'allowedPaths patterns must not be blank'))
        .optional()
        .describe('Optional relative path/glob whitelist for write auditing (e.g. ["src/auth/**", "tests/**"]).'),
      verifyCommand: z
        .string()
        .optional()
        .describe('Optional post-edit verification command (e.g. "npm test" or "node --check index.js"). The host runs it once; opt into repairs with maxFixRounds.'),
      maxFixRounds: z
        .number()
        .int()
        .min(0)
        .max(2)
        .optional()
        .describe('Max automatic fix rounds when verifyCommand fails (default 0, max 2).'),
      background: z
        .boolean()
        .optional()
        .describe('Run detached and return jobId immediately (recommended for large refactors or long tasks).'),
    },
    _meta: {
      ui: {
        resourceUri: RUN_CARD_URI,
      },
    },
  },
  async (args) => {
    try {
      const res = await codex.askCodex(args);
      return formatCodexJobResponse(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex Sidekick error: ${err.message}` }],
      };
    }
  },
);

registerAppTool(
  server,
  'review_with_codex',
  {
    title: 'Review Code with Codex',
    description:
      'Run a read-only code or adversarial architecture/design review using local OpenAI Codex (`review/start`). Uses a read-only sandbox and audits writes. Returns an inline confirmation picker by default. Model/effort are applied through thread start/resume configuration.',
    inputSchema: {
      ...dispatchSchema,
      cwd: z.string().optional().describe('Optional repository working directory.'),
      target: z
        .enum(['uncommitted', 'baseBranch', 'custom'])
        .optional()
        .describe('Review scope: uncommitted changes (default), diff against baseBranch, or custom instructions.'),
      baseRef: z
        .string()
        .optional()
        .describe('Base branch name when target="baseBranch" (e.g. "main").'),
      instructions: z
        .string()
        .optional()
        .describe('Custom review focus or instructions (required if target="custom"; optional focus for adversarial review).'),
      adversarial: z
        .boolean()
        .optional()
        .describe('Enable adversarial design-challenge review probing assumptions, races, data loss, security, and simpler alternatives.'),
      model: z.string().optional().describe('Optional Codex model slug.'),
      effort: z
        .enum(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
        .optional()
        .describe('Optional reasoning effort level.'),
      background: z
        .boolean()
        .optional()
        .describe('Run review in background and return jobId immediately.'),
      threadId: z.string().optional().describe('Optional existing Codex thread ID.'),
    },
    _meta: {
      ui: {
        resourceUri: RUN_CARD_URI,
      },
    },
  },
  async (args) => {
    try {
      const res = await codex.reviewWithCodex(args || {});
      return formatCodexJobResponse(res);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex review error: ${err.message}` }],
      };
    }
  },
);

registerAppTool(
  server,
  'codex_job_status',
  {
    title: 'Codex Job Status',
    description: 'Compact job status by default. Use detail:result for final output or full for diagnostics; sinceRevision and bounded waitMs (up to 30000) support long polling.',
    inputSchema: {
      jobId: z.string().optional().describe('Specific jobId to inspect; omit to list recent jobs.'),
      limit: z.number().int().min(1).max(30).optional().describe('Max recent jobs to return when jobId is omitted.'),
      detail: z.enum(['summary', 'result', 'full']).optional(),
      sinceRevision: z.number().int().nonnegative().optional(),
      waitMs: z.number().int().min(0).max(30000).optional(),
    },
    _meta: {
      ui: {
        resourceUri: RUN_CARD_URI,
      },
    },
  },
  async ({ jobId, limit, detail, sinceRevision, waitMs } = {}) => {
    const result = jobId
      ? await codex.headlessJobStatus(jobId, { detail, sinceRevision, waitMs })
      : { jobs: await Promise.all(codex.listHeadlessJobs(limit || 10).map(j => codex.headlessJobStatus(j.jobId, { detail }))) };
    if (!result) return { isError: true, content: [{ type: 'text', text: `Unknown job: ${jobId}` }] };
    return { content: [{ type: 'text', text: jobId ? `Codex job ${jobId}: ${result.status}` : 'Recent Codex jobs' }], structuredContent: result };
  },
);

server.registerTool(
  'codex_job_cancel',
  {
    title: 'Cancel Codex Job',
    description: 'Cancel a running background Codex task or review.',
    inputSchema: {
      jobId: z.string().min(1).describe('The running jobId to cancel.'),
    },
  },
  async ({ jobId }) => {
    try {
      const job = await codex.cancelHeadlessJob(jobId);
      return appResult(job, `Codex 任务 ${job.jobId} 状态: ${job.status}`);
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `取消失败: ${err.message}` }],
      };
    }
  },
);

for (const [name, confirm] of [['app_codex_confirm_dispatch', true], ['app_codex_cancel_dispatch', false]]) {
  registerAppTool(server, name, {
    description: confirm ? 'Confirm model and effort and dispatch this waiting job.' : 'Cancel this waiting dispatch.',
    inputSchema: confirm ? { jobId: z.string(), model: z.string(), effort: z.string() } : { jobId: z.string() },
    _meta: { ui: { resourceUri: RUN_CARD_URI, visibility: ['app'] } },
  }, async (args) => {
    try {
      const job = confirm ? await codex.confirmHeadlessDispatch(args) : await codex.cancelHeadlessJob(args.jobId);
      return { content: [{ type: 'text', text: `Codex job ${job.jobId}: ${job.status}` }], structuredContent: job };
    } catch (err) { return { isError: true, content: [{ type: 'text', text: err.message }] }; }
  });
}

registerAppTool(
  server,
  'app_codex_run_card_state',
  {
    description: 'Internal live polling endpoint for Codex inline run card.',
    inputSchema: {
      jobId: z.string().optional(),
    },
    _meta: {
      ui: {
        resourceUri: RUN_CARD_URI,
        visibility: ['app'],
      },
    },
  },
  async ({ jobId } = {}) => {
    if (jobId) {
      return { content: [], structuredContent: { job: codex.getHeadlessJob(jobId) } };
    }
    return appResult({ jobs: codex.listHeadlessJobs(5) });
  },
);

function registerAppOnlyTool(name, description, inputSchema, handler) {
  registerAppTool(
    server,
    name,
    {
      description,
      inputSchema,
      _meta: {
        ui: {
          resourceUri: APP_URI,
          visibility: ['app'],
        },
      },
    },
    async (...args) => {
      try {
        return await handler(...args);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: err?.message || String(err) }],
        };
      }
    },
  );
}

registerAppOnlyTool(
  'app_codex_state',
  'Get full Codex app-server workbench state for the UI.',
  { refreshThreads: z.boolean().optional(), refreshAccount: z.boolean().optional() },
  async ({ refreshThreads, refreshAccount } = {}) => {
    await codex.ensureRunning();
    if (refreshAccount) await codex.refreshAccount({ force: true });
    if (refreshThreads) {
      await codex.refreshThreads();
    }
    return appResult(await codex.getFullUiState());
  },
);

registerAppOnlyTool(
  'app_codex_poll',
  'Lightweight live poll while Codex is streaming or awaiting approval.',
  {},
  async () => {
    await codex.ensureRunning();
    await codex.refreshAccount();
    if (!codex.live.isStreaming && !codex.live.pendingApproval) {
      return appResult(await codex.getFullUiState());
    }
    const state = await codex.getFullUiState();
    return appResult({
      threadId: codex.activeThread?.id || '',
      isStreaming: codex.live.isStreaming,
      rateLimits: codex.rateLimits,
      rateLimitsByLimitId: { ...codex.rateLimitsByLimitId },
      accountUpdatedAt: codex.accountUpdatedAt,
      accountRefreshError: codex.accountRefreshError,
      resetCreditsCount: codex.rateLimitResetCredits?.availableCount ?? 0,
      tokenUsage: codex.tokenUsage,
      live: {
        ...state.live,
      },
    });
  },
);

registerAppOnlyTool(
  'app_codex_upload_image',
  'Validate and store an image attachment before sending a Codex message.',
  {
    name: z.string().optional(),
    mimeType: z.string().optional(),
    dataBase64: z.string().min(1),
    width: z.number().optional(),
    height: z.number().optional(),
  },
  async ({ name, mimeType, dataBase64, width, height }) =>
    appResult(codex.uploadImageAttachment({ name, mimeType, dataBase64, width, height })),
);

registerAppOnlyTool(
  'app_codex_get_attachment_preview',
  'Read a controlled preview data URL for an uploaded or historical image attachment.',
  {
    attachmentId: z.string().min(1),
  },
  async ({ attachmentId }) => appResult(codex.getAttachmentPreview(attachmentId)),
);

registerAppOnlyTool(
  'app_codex_copy_text',
  'Write text to the local machine clipboard via stdin when browser clipboard APIs are restricted.',
  {
    text: z.string(),
  },
  async ({ text }) => appResult(await writeLocalClipboard(text)),
);

registerAppOnlyTool(
  'app_codex_send',
  'Send a prompt (text and/or uploaded image attachments) or steer an active Codex turn.',
  {
    message: z.string().optional().default(''),
    attachmentIds: z.array(z.string()).max(4).optional().default([]),
    mode: z.enum(['send', 'steer']).optional(),
  },
  async ({ message, attachmentIds, mode }) =>
    appResult(await codex.sendMessage({ message, attachmentIds, mode })),
);

registerAppOnlyTool(
  'app_codex_abort',
  'Interrupt the currently active Codex turn.',
  {},
  async () => appResult(await codex.abort()),
);

registerAppOnlyTool(
  'app_codex_new_thread',
  'Start a fresh Codex conversation thread.',
  {},
  async () => appResult(await codex.newThread()),
);

registerAppOnlyTool(
  'app_codex_read_thread',
  'Phase 1: Read history of an existing Codex thread immediately before resuming.',
  {
    threadId: z.string().min(1),
  },
  async ({ threadId }) => appResult(await codex.readThread(threadId)),
);

registerAppOnlyTool(
  'app_codex_resume_thread',
  'Phase 2: Resume an already-read Codex thread for writable turns.',
  {
    threadId: z.string().min(1),
    cwdOverride: z.string().optional(),
    skipResume: z.boolean().optional(),
    expectedSeq: z.number().optional(),
  },
  async ({ threadId, cwdOverride, skipResume, expectedSeq }) =>
    appResult(await codex.resumeActiveThread(threadId, { cwdOverride, skipResume, expectedSeq })),
);

registerAppOnlyTool(
  'app_codex_switch_thread',
  'Read history and resume an existing Codex thread.',
  {
    threadId: z.string().min(1),
    cwdOverride: z.string().optional(),
    skipResume: z.boolean().optional(),
  },
  async ({ threadId, cwdOverride, skipResume }) =>
    appResult(await codex.switchThread(threadId, { cwdOverride, skipResume })),
);

registerAppOnlyTool(
  'app_codex_load_more_threads',
  'Load the next page of historical Codex threads.',
  {},
  async () => appResult(await codex.loadMoreThreads()),
);

registerAppOnlyTool(
  'app_codex_load_older_turns',
  'Load an older page of turns for a paginated Codex thread.',
  { threadId: z.string().optional() },
  async ({ threadId } = {}) => appResult(await codex.loadOlderTurns(threadId)),
);

registerAppOnlyTool(
  'app_codex_archive_thread',
  'Archive an existing Codex thread.',
  { threadId: z.string().min(1) },
  async ({ threadId }) => appResult(await codex.archiveThread(threadId)),
);

registerAppOnlyTool(
  'app_codex_compact',
  'Compact the active Codex thread context.',
  {},
  async () => appResult(await codex.compactThread()),
);

registerAppOnlyTool(
  'app_codex_review',
  'Run Codex inline code review on uncommitted changes or custom instructions.',
  { instructions: z.string().optional() },
  async ({ instructions } = {}) => appResult(await codex.startReview({ instructions })),
);

registerAppOnlyTool(
  'app_codex_set_model',
  'Update preferred Codex model and reasoning effort.',
  {
    model: z.string().optional(),
    effort: z.string().optional(),
  },
  async ({ model, effort } = {}) => appResult(await codex.setModelAndEffort({ model, effort })),
);

registerAppOnlyTool(
  'app_codex_set_config',
  'Update Codex Sidekick workspace, sandbox mode, approval policy, reviewer, service tier, runtime, or timeout.',
  {
    cwd: z.string().optional(),
    sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).optional(),
    approvalPolicy: z.enum(['on-request', 'never', 'untrusted']).optional(),
    approvalsReviewer: z.enum(['user', 'auto_review']).optional(),
    serviceTier: z.enum(['default', 'fast']).optional(),
    runtimeSource: z.enum(['auto', 'npm-cli', 'desktop-client', 'ide-extension', 'custom']).optional(),
    customRuntimePath: z.string().optional(),
    resumeTimeoutMs: z.number().optional(),
  },
  async (patch) => {
    codex.updateConfig(patch);
    return appResult(await codex.getFullUiState());
  },
);

registerAppOnlyTool(
  'app_codex_respond_approval',
  'Respond to a pending Codex command, file change, or user input approval request.',
  {
    requestId: z.union([z.string(), z.number()]).optional(),
    decision: z.string().optional(),
    answers: z.record(z.any()).optional(),
  },
  async (args) => appResult(await codex.respondApproval(args)),
);

registerAppOnlyTool(
  'app_codex_list_files',
  'List workspace files for @file mention autocomplete.',
  { query: z.string().optional() },
  async ({ query } = {}) => appResult({ files: codex.listFiles(query || '', 40) }),
);

const transport = new StdioServerTransport();
await server.connect(transport);
