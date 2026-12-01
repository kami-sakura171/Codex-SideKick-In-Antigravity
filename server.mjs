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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_URI = 'ui://codex-sidekick/app.html';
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

server.registerTool(
  'ask_codex',
  {
    title: 'Ask Local Codex CLI',
    description:
      'Delegate a coding, review, analysis, or shell task to your locally installed OpenAI Codex CLI (`codex app-server`) and wait for its final output.',
    inputSchema: {
      prompt: z.string().min(1).describe('Task or question for Codex.'),
      cwd: z.string().optional().describe('Optional working directory override.'),
      model: z.string().optional().describe('Optional Codex model slug (e.g. gpt-6.2-sol, gpt-6.1-sol).'),
      effort: z
        .enum(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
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
    },
  },
  async ({ prompt, cwd, model, effort, sandbox, threadId }) => {
    try {
      const res = await codex.askCodex({ prompt, cwd, model, effort, sandbox, threadId });
      const cmdNote = res.commands.length
        ? `\n[Commands: ${res.commands.map((c) => `${c.command} (${c.exitCode ?? c.status})`).join('; ')}]`
        : '';
      const diffNote = res.fileChanges.length
        ? `\n[Files changed: ${res.fileChanges.map((f) => f.path).join(', ')}]`
        : '';
      const errNote = res.error ? `\n[Error: ${res.error}]` : '';
      return {
        isError: Boolean(res.error && !res.text),
        content: [
          {
            type: 'text',
            text: `[Codex · ${res.model} · effort:${res.effort} · thread:${res.threadId}]${cmdNote}${diffNote}${errNote}\n\n${res.text}`,
          },
        ],
        structuredContent: res,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `Codex Sidekick error: ${err.message}` }],
      };
    }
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
  { refreshThreads: z.boolean().optional() },
  async ({ refreshThreads } = {}) => {
    await codex.ensureRunning();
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
    if (!codex.live.isStreaming && !codex.live.pendingApproval) {
      return appResult(await codex.getFullUiState());
    }
    return appResult({
      isStreaming: codex.live.isStreaming,
      rateLimits: codex.rateLimits,
      tokenUsage: codex.tokenUsage,
      live: {
        ...codex.live,
        toolExecutions: [...codex.live.toolExecutions],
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
