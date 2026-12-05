/**
 * Normalizes backend history messages and active streaming live state into one
 * unified ordered block model.
 */
export function normalizeAssistantBlocks(msg) {
  if (Array.isArray(msg?.blocks) && msg.blocks.length > 0) {
    return msg.blocks;
  }
  const blocks = [];
  if (msg?.thinking) {
    blocks.push({ id: `${msg.id}_think`, kind: 'thinking', text: msg.thinking });
  }
  const nonEditTools = (msg?.toolExecutions || []).filter((t) => t.toolName !== 'file_change');
  if (nonEditTools.length > 0) {
    blocks.push({ id: `${msg.id}_tg`, kind: 'toolGroup', tools: nonEditTools });
  }
  if (msg?.text) {
    blocks.push({ id: `${msg.id}_txt`, kind: 'assistantText', text: msg.text, phase: null });
  }
  if (Array.isArray(msg?.fileEdits) && msg.fileEdits.length > 0) {
    blocks.push({ id: `${msg.id}_fc`, kind: 'fileChanges', files: msg.fileEdits });
  }
  return blocks;
}

export function extractRawMarkdownFromBlocks(blocks = []) {
  return blocks
    .filter((b) => b.kind === 'assistantText' || b.kind === 'plan')
    .map((b) => (b.kind === 'plan' ? `**Plan**\n${b.text}` : b.text))
    .filter(Boolean)
    .join('\n\n');
}

export function buildLiveBlocks(live) {
  if (!live?.isStreaming) return [];
  if (Array.isArray(live.blocks) && live.blocks.length > 0) {
    return live.blocks;
  }
  return normalizeAssistantBlocks({
    id: live.activeTurnId || 'live',
    thinking: live.thinking || '',
    toolExecutions: live.toolExecutions || [],
    text: live.text || '',
    fileEdits: [],
  });
}

function hashText(value) {
  const str = String(value ?? '');
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return `${str.length}:${(h >>> 0).toString(36)}`;
}

export function computeBlockSignature(block, { expandedToolGroups, expandedToolCards, expandedEdits, expandedThinking, msgId }) {
  if (!block) return '';
  if (block.kind === 'thinking') {
    const open = expandedThinking.has(block.id) ? 1 : 0;
    return `think:${block.id}:${hashText(block.text)}:${open}`;
  }
  if (block.kind === 'assistantText' || block.kind === 'plan') {
    return `${block.kind}:${block.id}:${block.phase || ''}:${hashText(block.text)}`;
  }
  if (block.kind === 'toolGroup') {
    const groupOpen = expandedToolGroups.has(block.id) ? 1 : 0;
    const toolsSig = (block.tools || [])
      .map((t) => {
        const cardOpen = expandedToolCards.has(String(t.toolCallId || t.title || '')) ? 1 : 0;
        return `${t.toolCallId}:${t.status}:${Boolean(t.isError)}:${t.exitCode ?? ''}:${hashText(t.title)}:${hashText(t.output)}:${t.error ? hashText(t.error) : ''}:${cardOpen}`;
      })
      .join('|');
    return `tg:${block.id}:${groupOpen}:${toolsSig}`;
  }
  if (block.kind === 'fileChanges') {
    const editOpen = expandedEdits.has(`${msgId}_${block.id}`) ? 1 : 0;
    const filesSig = (block.files || [])
      .map((f) => `${f.path}:${f.added || 0}:${f.removed || 0}:${hashText(f.diff)}`)
      .join('|');
    return `fc:${block.id}:${editOpen}:${filesSig}`;
  }
  return `${block.kind}:${block.id}`;
}
