import fs from 'node:fs';
import path from 'node:path';
import { resolveProjectPath } from '../types.mjs';

const PROJECT_MARKERS = ['.codegraph', '.evo', 'AGENTS.md'];

function isSafeChildSubdir(repoPath, candidateSubdir) {
  if (typeof candidateSubdir !== 'string') return false;
  const trimmed = candidateSubdir.trim();
  if (!trimmed) return false;
  if (trimmed === '.') return true;
  if (path.isAbsolute(trimmed)) return false;

  const resolvedRepo = path.resolve(repoPath);
  const resolvedTarget = path.resolve(resolvedRepo, trimmed);
  const rel = path.relative(resolvedRepo, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveRepoProjectSubdir(repoPath, configuredSubdir = '') {
  if (typeof repoPath !== 'string' || !repoPath.trim()) {
    return '.';
  }

  const resolvedRepo = path.resolve(repoPath.trim());
  const trimmedConfigured = typeof configuredSubdir === 'string' ? configuredSubdir.trim() : '';

  if (trimmedConfigured) {
    if (trimmedConfigured === '.') {
      return '.';
    }
    if (isSafeChildSubdir(resolvedRepo, trimmedConfigured)) {
      const targetPath = path.resolve(resolvedRepo, trimmedConfigured);
      try {
        const lstat = fs.lstatSync(targetPath);
        if (!lstat.isSymbolicLink() && lstat.isDirectory()) {
          const realRepo = fs.realpathSync(resolvedRepo);
          const realTarget = fs.realpathSync(targetPath);
          const realRel = path.relative(realRepo, realTarget);
          if (realRel === '' || (!realRel.startsWith('..') && !path.isAbsolute(realRel))) {
            const rel = path.relative(resolvedRepo, targetPath);
            return rel === '' ? '.' : rel.replace(/\\/g, '/');
          }
        }
      } catch {
        // Fall through to auto-detection
      }
    }
  }

  try {
    if (!fs.existsSync(resolvedRepo) || !fs.statSync(resolvedRepo).isDirectory()) {
      return '.';
    }
    const entries = fs
      .readdirSync(resolvedRepo, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'node_modules')
      .sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const childDir = path.join(resolvedRepo, entry.name);
      const hasMarker = PROJECT_MARKERS.some((marker) => fs.existsSync(path.join(childDir, marker)));
      if (hasMarker) {
        return entry.name;
      }
    }
  } catch {
    // Ignore filesystem errors and fall back to '.'
  }

  return '.';
}

function resolveProjectPathForPrompt(repoPath, projectSubdir) {
  if (!repoPath) return '';
  if (!projectSubdir || projectSubdir === '.') {
    return path.resolve(repoPath);
  }
  return path.resolve(repoPath, projectSubdir);
}

function formatAttachmentPaths(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return '';
  }
  const lines = attachments
    .map((item, idx) => {
      if (typeof item === 'string') {
        return `- ${item}`;
      }
      if (!item || typeof item !== 'object') {
        return '';
      }
      const absPath = item.local_path || item.localPath || item.path || '';
      const name = item.name || item.fileName || item.key || `attachment-${idx + 1}`;
      if (absPath && name) {
        return `- ${name}: \`${absPath}\``;
      }
      if (absPath) {
        return `- \`${absPath}\``;
      }
      return `- ${name}`;
    })
    .filter(Boolean);
  return lines.join('\n');
}

export function buildDeepHandoffPrompt({
  caseData = {},
  repo = {},
  projectSubdir = '.',
  branch = null,
  ownerNotes = '',
  focusHint = '',
  branchMismatchWarning = '',
} = {}) {
  const caseId = caseData?.case_id || caseData?.caseId || 'unknown-case';
  const payload = caseData?.payload && typeof caseData.payload === 'object' ? caseData.payload : {};
  const triage = caseData?.triage && typeof caseData.triage === 'object' ? caseData.triage : {};

  const repoLabel = repo?.label || repo?.id || 'unknown-repo';
  const repoPath = repo?.path || '';
  const effectiveSubdir = projectSubdir || '.';
  const resolvedProjectPath = resolveProjectPathForPrompt(repoPath, effectiveSubdir);

  const branchLabel = branch?.displayName || branch?.shortName || branch?.ref || '';
  const branchLine = branchLabel
    ? `${branchLabel}${branch?.shortSha ? ` @ ${branch.shortSha}` : ''}`
    : '(默认工作区当前分支)';

  const problemSummary =
    payload.problem_summary || triage.problem_summary || triage.summary || '暂未提取问题背景';
  const demandSummary =
    payload.demand_summary || triage.demand_summary || '请基于同事原话排查根因并给出回复建议';
  const combinedText = payload.combinedText || caseData?.combinedText || '(无原始消息文本)';
  const attachments =
    payload.attachments || payload.enriched?.attachments || caseData?.attachments || [];
  const attachmentLines = formatAttachmentPaths(attachments);
  const guidance = [ownerNotes, focusHint, payload.extraGuidance, payload.focusHint]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean)
    .join('\n');

  const rawCombined = String(combinedText).trim();
  const fenceMatches = rawCombined.match(/`+/g) || [];
  const maxRun = fenceMatches.reduce((m, s) => Math.max(m, s.length), 2);
  const fence = '`'.repeat(maxRun + 1);

  const sections = [
    `# Antigravity 深度排查交接（Case: ${caseId}）`,
    '',
    '## 目标仓库与分支',
    `- **Case ID**: \`${caseId}\``,
    `- **目标仓库**: \`${repoLabel}\`${repo?.id ? ` (id: \`${repo.id}\`)` : ''}`,
    `- **仓库根目录**: \`${repoPath || '(未配置)'}\``,
    `- **工程子目录 (projectPath)**: \`${resolvedProjectPath || '(未配置)'}\` (subdir: \`${effectiveSubdir}\`)`,
    `- **目标分支**: \`${branchLine}\``,
  ];

  if (branchMismatchWarning && String(branchMismatchWarning).trim()) {
    sections.push('', '## ⚠️ 分支不一致提醒', String(branchMismatchWarning).trim());
  }

  sections.push(
    '',
    '## 诉求摘要',
    `- **问题背景**: ${problemSummary}`,
    `- **核心诉求**: ${demandSummary}`,
    '',
    '## 同事原始对话与上下文',
    `${fence}text`,
    rawCombined,
    fence
  );

  if (attachmentLines) {
    sections.push('', '## 本地附件路径', attachmentLines);
  }

  if (guidance) {
    sections.push('', '## 负责人补充提示', guidance);
  }

  sections.push(
    '',
    '## 深度排查指令（Antigravity IDE）',
    `请打开并针对 \`${resolvedProjectPath || repoPath || repoLabel}\` 执行深度只读根因排查：`,
    `1. 先使用 \`evo_search\` / \`evo_inspect\`（显式传入 \`workspace: "${resolvedProjectPath || repoPath}"\`）检索该工程 \`.evo/\` 中的历史根因与仓库规约。`,
    `2. 使用 \`codegraph_explore\`（显式传入 \`projectPath: "${resolvedProjectPath || repoPath}"\`）定位关键调用链与 \`.codegraph/\` 符号拓扑，再结合 \`read_file\` 精读相关固件源码与 \`#ifdef\` 条件编译分支。`,
    '3. 输出源码实锤（精确到文件与行号）、保护/控制链分析、假设边界，以及可直接回复飞书同事的专业中文答复草稿。'
  );

  return sections.join('\n');
}

export async function executeDeepHandoff({
  caseId,
  prompt,
  repo = {},
  projectSubdir = '.',
  branch = null,
  handoffDir = resolveProjectPath('data', 'handoffs'),
  writeClipboardFn = null,
  conversationServiceUrl = '',
  csrfToken = '',
  fetchFn = globalThis.fetch,
} = {}) {
  const safeCaseId = String(caseId || 'handoff').replace(/[^A-Za-z0-9_.-]/g, '_') || 'handoff';
  const promptText = String(prompt ?? '');
  const repoLabel = repo?.label || repo?.id || 'Code QA';
  const branchTag = branch?.displayName || branch?.shortName || '';
  const title = branchTag
    ? `[Feishu] ${repoLabel} (${branchTag}) - ${safeCaseId}`
    : `[Feishu] ${repoLabel} - ${safeCaseId}`;

  fs.mkdirSync(handoffDir, { recursive: true });
  const filePath = path.join(handoffDir, `${safeCaseId}.md`);
  fs.writeFileSync(filePath, promptText, 'utf8');

  let copiedToClipboard = false;
  try {
    if (typeof writeClipboardFn === 'function') {
      await writeClipboardFn(promptText);
      copiedToClipboard = true;
    } else if (process.platform === 'win32') {
      const { writeClipboardWindows } = await import('../actions/clipboard.mjs');
      await writeClipboardWindows(promptText);
      copiedToClipboard = true;
    }
  } catch {
    copiedToClipboard = false;
  }

  const baseServiceUrl = typeof conversationServiceUrl === 'string' ? conversationServiceUrl.trim().replace(/\/+$/, '') : '';
  const cleanCsrf = typeof csrfToken === 'string' ? csrfToken.trim() : '';

  if (baseServiceUrl && cleanCsrf && typeof fetchFn === 'function') {
    try {
      const res = await fetchFn(
        `${baseServiceUrl}/product.v1.ConversationService/CreateConversation`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Connect-Protocol-Version': '1',
            'x-antigravity-csrf-token': cleanCsrf,
          },
          body: JSON.stringify({
            title,
            model: 'pro',
            tags: ['feishu-handoff'],
            prompt: [{ text: promptText }],
          }),
          signal: AbortSignal.timeout(8000),
        }
      );
      if (res?.ok) {
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = null;
        }
        const conversationId =
          data?.conversationId ?? data?.conversation_id ?? data?.id ?? null;
        return {
          ok: true,
          mode: 'conversation_service',
          conversationId,
          title,
          filePath,
          copiedToClipboard,
          projectSubdir,
        };
      }
    } catch {
      // Fall back gracefully to clipboard + file handoff
    }
  }

  return {
    ok: true,
    mode: 'clipboard_file',
    filePath,
    copiedToClipboard,
    conversationId: null,
    title,
    projectSubdir,
  };
}
