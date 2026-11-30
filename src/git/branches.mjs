import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const EPHEMERAL_WT_ROOT = path.join(os.tmpdir(), 'feishu-agy-wt');

const REF_PREFIX_RE = /^refs\/(?:heads|remotes\/origin)\/(.+)$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const UNSAFE_REF_CHARS_RE = /[~^:?*\[\\]/;
const CONTEXT_BRANCH_TOKEN_RE = /(?:Dev|Debug|Customization|Master|Develop|Release)_[A-Za-z0-9._\-\u4e00-\u9fa5&]+/gi;
const MAX_OPTION_LABEL_LEN = 64;

/**
 * Validate that a Git ref is a safe local or origin branch ref.
 */
export function isSafeGitRef(ref) {
  if (typeof ref !== 'string' || !ref) {
    return false;
  }
  if (ref === 'refs/remotes/origin/HEAD') {
    return false;
  }
  const match = REF_PREFIX_RE.exec(ref);
  if (!match) {
    return false;
  }
  const suffix = match[1];
  if (!suffix || suffix.startsWith('/') || suffix.endsWith('/') || suffix.startsWith('-')) {
    return false;
  }
  if (
    CONTROL_CHARS_RE.test(ref) ||
    /\s/.test(ref) ||
    UNSAFE_REF_CHARS_RE.test(ref) ||
    ref.includes('..') ||
    ref.includes('//') ||
    ref.includes('/.') ||
    ref.endsWith('.lock') ||
    ref.endsWith('.')
  ) {
    return false;
  }
  return true;
}

function assertStrictlyInsideRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (!rel || rel === '.' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `Refusing operation outside ephemeral worktree root "${resolvedRoot}": "${resolvedTarget}"`
    );
  }
  return { resolvedRoot, resolvedTarget };
}

const DEFAULT_EXEC_GIT_MAX_BUFFER = 4 * 1024 * 1024;

function execGit({
  repoPath,
  args,
  gitBin = 'git',
  spawnFn = spawn,
  timeoutMs = 15000,
  maxBuffer = DEFAULT_EXEC_GIT_MAX_BUFFER,
}) {
  return new Promise((resolve) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;

    const getStdout = () => Buffer.concat(stdoutChunks).toString('utf8');
    const getStderr = () => Buffer.concat(stderrChunks).toString('utf8');

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    const fullArgs = [
      '-c',
      'core.quotepath=false',
      ...(repoPath ? ['-C', repoPath] : []),
      ...args,
    ];

    let child;
    try {
      child = spawnFn(gitBin, fullArgs, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ ok: false, exitCode: -1, stdout: '', stderr: err?.message || String(err) });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finish({
        ok: false,
        exitCode: -1,
        stdout: getStdout(),
        stderr: `Git command timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    const handleChunk = (targetChunks, chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (totalBytes + buf.length > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - totalBytes);
        if (remaining > 0) {
          targetChunks.push(buf.subarray(0, remaining));
          totalBytes += remaining;
        }
        try {
          child.kill();
        } catch {
          // ignore
        }
        const errOut = getStderr();
        const overflowMsg = `Git output exceeded maxBuffer (${maxBuffer} bytes)`;
        finish({
          ok: false,
          exitCode: -1,
          stdout: getStdout(),
          stderr: errOut ? `${errOut}\n${overflowMsg}` : overflowMsg,
        });
        return;
      }
      targetChunks.push(buf);
      totalBytes += buf.length;
    };

    child.stdout?.on('data', (chunk) => handleChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk) => handleChunk(stderrChunks, chunk));
    child.on('error', (err) => {
      finish({ ok: false, exitCode: -1, stdout: getStdout(), stderr: err?.message || String(err) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, exitCode: code ?? 1, stdout: getStdout(), stderr: getStderr() });
    });
  });
}

function parseCheckedOutRefs(porcelainOutput) {
  const checkedOut = new Set();
  if (!porcelainOutput) {
    return checkedOut;
  }
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('branch refs/heads/')) {
      checkedOut.add(line.slice('branch '.length));
    }
  }
  return checkedOut;
}

/**
 * List local and origin branches for a Git repository, deduplicating matching SHAs
 * and marking branches checked out in any worktree.
 */
export async function listRepoBranches(repoPath, { gitBin = 'git', spawnFn, timeoutMs } = {}) {
  if (!repoPath || typeof repoPath !== 'string') {
    throw new Error('repoPath must be a non-empty string');
  }

  const [wtRes, refRes] = await Promise.all([
    execGit({
      repoPath,
      args: ['worktree', 'list', '--porcelain'],
      gitBin,
      spawnFn,
      timeoutMs,
    }),
    execGit({
      repoPath,
      args: [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname)%09%(refname:short)%09%(objectname:short)%09%(objectname)%09%(committerdate:unix)%09%(committerdate:short)',
        'refs/heads',
        'refs/remotes/origin',
      ],
      gitBin,
      spawnFn,
      timeoutMs,
    }),
  ]);
  const checkedOutRefs = wtRes.ok ? parseCheckedOutRefs(wtRes.stdout) : new Set();

  if (!refRes.ok) {
    throw new Error(
      `Failed to list branches for "${repoPath}": ${refRes.stderr.trim() || `exit ${refRes.exitCode}`}`
    );
  }

  const grouped = new Map();

  for (const rawLine of refRes.stdout.split(/\r?\n/)) {
    if (!rawLine) continue;
    const parts = rawLine.split('\t');
    if (parts.length < 6) continue;

    const [refname, shortFromGit, shortSha, fullSha, unixStr, committerDate] = parts;
    if (refname === 'refs/remotes/origin/HEAD' || shortFromGit === 'origin/HEAD') {
      continue;
    }

    const committerUnix = Number.parseInt(unixStr, 10) || 0;
    let kind = '';
    let shortName = '';

    if (refname.startsWith('refs/heads/')) {
      kind = 'local';
      shortName = refname.slice('refs/heads/'.length);
    } else if (refname.startsWith('refs/remotes/origin/')) {
      kind = 'origin';
      shortName = refname.slice('refs/remotes/origin/'.length);
    } else {
      continue;
    }

    if (!shortName) continue;

    let entry = grouped.get(shortName);
    if (!entry) {
      entry = { local: null, origin: null };
      grouped.set(shortName, entry);
    }
    entry[kind] = {
      refname,
      shortName,
      shortSha,
      fullSha,
      committerUnix,
      committerDate,
    };
  }

  const branches = [];
  for (const [shortName, { local, origin }] of grouped.entries()) {
    const localRef = `refs/heads/${shortName}`;
    const isCheckedOut = checkedOutRefs.has(localRef);

    if (local && origin) {
      if (local.fullSha === origin.fullSha) {
        branches.push({
          ref: localRef,
          shortName,
          refShort: shortName,
          shortSha: local.shortSha,
          fullSha: local.fullSha,
          committerUnix: Math.max(local.committerUnix, origin.committerUnix),
          committerDate: local.committerDate || origin.committerDate,
          source: 'local+origin',
          hasDivergedPeer: false,
          isCheckedOut,
        });
      } else {
        branches.push(
          {
            ref: localRef,
            shortName,
            refShort: shortName,
            shortSha: local.shortSha,
            fullSha: local.fullSha,
            committerUnix: local.committerUnix,
            committerDate: local.committerDate,
            source: 'local',
            hasDivergedPeer: true,
            isCheckedOut,
          },
          {
            ref: `refs/remotes/origin/${shortName}`,
            shortName,
            refShort: `origin/${shortName}`,
            shortSha: origin.shortSha,
            fullSha: origin.fullSha,
            committerUnix: origin.committerUnix,
            committerDate: origin.committerDate,
            source: 'origin',
            hasDivergedPeer: true,
            isCheckedOut: false,
          }
        );
      }
    } else if (local) {
      branches.push({
        ref: localRef,
        shortName,
        refShort: shortName,
        shortSha: local.shortSha,
        fullSha: local.fullSha,
        committerUnix: local.committerUnix,
        committerDate: local.committerDate,
        source: 'local',
        hasDivergedPeer: false,
        isCheckedOut,
      });
    } else if (origin) {
      branches.push({
        ref: `refs/remotes/origin/${shortName}`,
        shortName,
        refShort: `origin/${shortName}`,
        shortSha: origin.shortSha,
        fullSha: origin.fullSha,
        committerUnix: origin.committerUnix,
        committerDate: origin.committerDate,
        source: 'origin',
        hasDivergedPeer: false,
        isCheckedOut: false,
      });
    }
  }

  branches.sort((a, b) => {
    if (b.committerUnix !== a.committerUnix) {
      return b.committerUnix - a.committerUnix;
    }
    return a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0;
  });

  return branches;
}

function truncateMiddlePreserveAffixes(prefix, body, suffix, maxLen = MAX_OPTION_LABEL_LEN) {
  const full = `${prefix}${body}${suffix}`;
  const chars = Array.from(full);
  if (chars.length <= maxLen) {
    return full;
  }
  const prefixChars = Array.from(prefix);
  const suffixChars = Array.from(suffix);
  const availableForBody = maxLen - prefixChars.length - suffixChars.length;
  if (availableForBody <= 1) {
    return Array.from(full).slice(0, maxLen).join('');
  }
  const bodyChars = Array.from(body);
  if (availableForBody <= 4) {
    return `${prefix}${bodyChars.slice(0, availableForBody - 1).join('')}…${suffix}`;
  }
  const headLen = Math.max(1, Math.ceil((availableForBody - 1) * 0.6));
  const tailLen = Math.max(1, availableForBody - 1 - headLen);
  const truncatedBody = `${bodyChars.slice(0, headLen).join('')}…${bodyChars.slice(-tailLen).join('')}`;
  return `${prefix}${truncatedBody}${suffix}`;
}

/**
 * Format a concise Feishu dropdown option label (<= 64 chars) for a branch.
 */
export function formatBranchOptionLabel(branch, { matchedHint = false } = {}) {
  const prefix = matchedHint ? '★ ' : branch.isCheckedOut ? '[工作区] ' : '';
  let display;
  if (branch.hasDivergedPeer) {
    display =
      branch.source === 'origin'
        ? `origin/${branch.shortName} [@${branch.shortSha}]`
        : `${branch.shortName} [本地@${branch.shortSha}]`;
  } else if (branch.source === 'origin') {
    display = `origin/${branch.shortName}`;
  } else {
    display = branch.shortName;
  }

  const dateMatch = typeof branch.committerDate === 'string'
    ? /^\d{4}-(\d{2}-\d{2})/.exec(branch.committerDate.trim())
    : null;
  const dateSuffix = dateMatch ? ` (${dateMatch[1]})` : '';

  return truncateMiddlePreserveAffixes(prefix, display, dateSuffix, MAX_OPTION_LABEL_LEN);
}

function extractValidHintTokens(hint) {
  const tokens = [];
  const trimmed = hint.trim();
  if (!trimmed) return tokens;

  const hasCjk = /[\u4e00-\u9fa5]{2,}/.test(trimmed);
  const hasAscii = /[A-Za-z0-9]{3,}/.test(trimmed);
  if (hasCjk || hasAscii) {
    tokens.push(trimmed);
  }

  for (const m of trimmed.matchAll(/[\u4e00-\u9fa5]{2,}|[A-Za-z0-9._/&-]{3,}/g)) {
    const tok = m[0];
    if (tok !== trimmed && (/[A-Za-z0-9]{3,}/.test(tok) || /[\u4e00-\u9fa5]{2,}/.test(tok))) {
      tokens.push(tok);
    }
  }
  return tokens;
}

function hasBoundaryMatch(haystackLower, needleLower) {
  let idx = haystackLower.indexOf(needleLower);
  while (idx !== -1) {
    const before = idx === 0 ? '' : haystackLower[idx - 1];
    const afterIdx = idx + needleLower.length;
    const after = afterIdx >= haystackLower.length ? '' : haystackLower[afterIdx];
    const sepRe = /^$|[_/.\-&]/;
    const isCjkNeedle = /^[\u4e00-\u9fa5]+$/.test(needleLower);
    const beforeOk = sepRe.test(before) || (isCjkNeedle && !/[\u4e00-\u9fa5]/.test(before));
    const afterOk = sepRe.test(after) || (isCjkNeedle && !/[\u4e00-\u9fa5]/.test(after));
    if (beforeOk && afterOk) {
      return true;
    }
    idx = haystackLower.indexOf(needleLower, idx + 1);
  }
  return false;
}

/**
 * Rank branch candidates using strong hints, weak context tokens, and worktree/recency signals.
 */
export function rankBranchCandidates(
  branches,
  { branchHints = [], contextText = '', limit = 20 } = {}
) {
  const normalizedHints = [];
  const seenHints = new Set();
  for (const raw of Array.isArray(branchHints) ? branchHints : []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seenHints.has(key)) continue;
    seenHints.add(key);
    normalizedHints.push({
      raw: trimmed,
      lower: key,
      tokens: extractValidHintTokens(trimmed).map((t) => t.toLowerCase()),
    });
  }

  const contextTokens = [];
  if (typeof contextText === 'string' && contextText.trim()) {
    const seenCtx = new Set();
    for (const m of contextText.matchAll(new RegExp(CONTEXT_BRANCH_TOKEN_RE.source, 'gi'))) {
      const tok = m[0].toLowerCase();
      if (!seenCtx.has(tok)) {
        seenCtx.add(tok);
        contextTokens.push(tok);
      }
    }
  }

  const exactMatches = [];
  const strongHintMatches = [];
  const contextMatches = [];

  const scored = branches.map((branch, idx) => {
    const shortLower = branch.shortName.toLowerCase();
    const refShortLower = branch.refShort.toLowerCase();

    let isExact = false;
    let matchedHintsCount = 0;
    let hasBoundary = false;

    for (const hint of normalizedHints) {
      if (shortLower === hint.lower || refShortLower === hint.lower) {
        isExact = true;
        matchedHintsCount += 1;
        hasBoundary = true;
        continue;
      }

      let hintMatched = false;
      for (const tok of hint.tokens) {
        if (shortLower.includes(tok) || refShortLower.includes(tok)) {
          hintMatched = true;
          if (hasBoundaryMatch(shortLower, tok) || hasBoundaryMatch(refShortLower, tok)) {
            hasBoundary = true;
          }
        }
      }
      if (hintMatched) {
        matchedHintsCount += 1;
      }
    }

    let score = 0;
    if (isExact) {
      score += 1000 + Math.max(0, matchedHintsCount - 1) * 50;
      exactMatches.push(branch);
      strongHintMatches.push(branch);
    } else if (matchedHintsCount > 0) {
      score += 500 + (hasBoundary ? 120 : 0) + Math.max(0, matchedHintsCount - 1) * 50;
      strongHintMatches.push(branch);
    }

    const branchCjkSegments = branch.shortName.match(/[\u4e00-\u9fa5]{2,}/g) || [];
    const hasCjkContextMatch =
      typeof contextText === 'string' &&
      contextText.length > 0 &&
      branchCjkSegments.some((seg) => contextText.includes(seg));
    const hasTokenContextMatch = contextTokens.some(
      (tok) => shortLower.includes(tok) || refShortLower.includes(tok)
    );

    if (hasCjkContextMatch || hasTokenContextMatch) {
      score += 150;
      contextMatches.push(branch);
    }

    if (branch.isCheckedOut) {
      score += 120;
    }

    const recencyTieBreaker = (branch.committerUnix || 0) / 1e11 + Math.max(0, 1 - idx * 1e-4);
    score += recencyTieBreaker;

    return {
      branch,
      score,
      matchedHint: isExact || matchedHintsCount > 0,
    };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.branch.committerUnix !== a.branch.committerUnix) {
      return b.branch.committerUnix - a.branch.committerUnix;
    }
    return a.branch.ref < b.branch.ref ? -1 : a.branch.ref > b.branch.ref ? 1 : 0;
  });

  let autoSelectedBranch = null;
  if (exactMatches.length === 1) {
    autoSelectedBranch = exactMatches[0];
  } else if (exactMatches.length === 0 && strongHintMatches.length === 1) {
    autoSelectedBranch = strongHintMatches[0];
  }
  const autoSelectedRef = autoSelectedBranch ? autoSelectedBranch.ref : '';

  // Default preselection priority for approval UI:
  // 1) Unique hint match (autoSelectedBranch)
  // 2) Checked-out workspace branch (isCheckedOut)
  // 3) Most recent commit branch (branches[0] / scored[0])
  let defaultSelectedBranch = autoSelectedBranch;
  let defaultSelectedReason = autoSelectedBranch ? 'hint_match' : '';
  if (!defaultSelectedBranch && Array.isArray(branches) && branches.length > 0) {
    const checkedOut =
      scored.find((item) => item.branch.isCheckedOut)?.branch ||
      branches.find((b) => b.isCheckedOut) ||
      null;
    if (checkedOut) {
      defaultSelectedBranch = checkedOut;
      defaultSelectedReason = 'workspace';
    } else if (scored.length > 0) {
      defaultSelectedBranch = scored[0].branch;
      defaultSelectedReason = 'recent';
    }
  }
  const defaultSelectedRef = defaultSelectedBranch ? defaultSelectedBranch.ref : '';

  const cap = Number.isInteger(limit) && limit >= 0 ? limit : 20;
  const topScored = scored.slice(0, cap);

  const ensureIncluded = (targetRef) => {
    if (targetRef && cap > 0 && !topScored.some((item) => item.branch.ref === targetRef)) {
      const targetItem = scored.find((item) => item.branch.ref === targetRef);
      if (targetItem) {
        topScored[topScored.length - 1] = targetItem;
      }
    }
  };
  ensureIncluded(autoSelectedRef);
  ensureIncluded(defaultSelectedRef);

  const options = topScored.map((item) => ({
    value: item.branch.ref,
    text: formatBranchOptionLabel(item.branch, { matchedHint: item.matchedHint }),
    branch: item.branch,
  }));

  const uniqueContextBranch =
    !autoSelectedBranch && contextMatches.length === 1 ? contextMatches[0] : null;

  return {
    options,
    ranked: scored.map((item) => item.branch),
    autoSelectedRef,
    autoSelectedBranch,
    uniqueContextBranch,
    contextMatchedCount: contextMatches.length,
    defaultSelectedRef,
    defaultSelectedBranch,
    defaultSelectedReason,
    matchedCount: strongHintMatches.length,
  };
}

/**
 * Resolve a manual user branch input against available branch entries.
 */
export function resolveManualBranchInput(branches, rawInput) {
  const query = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!query) {
    return { status: 'empty', query: '' };
  }

  if (CONTROL_CHARS_RE.test(query)) {
    return { status: 'invalid', query, reason: 'Branch input contains control characters' };
  }
  if (query.includes('..')) {
    return { status: 'invalid', query, reason: 'Branch input cannot contain ".."' };
  }
  if (query.startsWith('-')) {
    return { status: 'invalid', query, reason: 'Branch input cannot start with "-"' };
  }
  if (UNSAFE_REF_CHARS_RE.test(query)) {
    return { status: 'invalid', query, reason: 'Branch input contains unsafe ref characters' };
  }

  const lower = query.toLowerCase();

  const refMatches = branches.filter((b) => b.ref.toLowerCase() === lower);
  if (refMatches.length === 1) {
    return { status: 'exact', branch: refMatches[0], matches: refMatches, query };
  }

  const shortNameMatches = branches.filter((b) => b.shortName.toLowerCase() === lower);
  if (shortNameMatches.length === 1) {
    return { status: 'exact', branch: shortNameMatches[0], matches: shortNameMatches, query };
  }
  if (shortNameMatches.length > 1) {
    return {
      status: 'ambiguous',
      query,
      matches: shortNameMatches.slice(0, 20),
      totalMatches: shortNameMatches.length,
    };
  }

  const refShortMatches = branches.filter((b) => b.refShort.toLowerCase() === lower);
  if (refShortMatches.length === 1) {
    return { status: 'exact', branch: refShortMatches[0], matches: refShortMatches, query };
  }
  if (refShortMatches.length > 1) {
    return {
      status: 'ambiguous',
      query,
      matches: refShortMatches.slice(0, 20),
      totalMatches: refShortMatches.length,
    };
  }

  const tokens = lower.split(/\s+/).filter(Boolean);
  const subMatches = branches.filter((b) => {
    const shortL = b.shortName.toLowerCase();
    const refShortL = b.refShort.toLowerCase();
    return tokens.every((tok) => shortL.includes(tok) || refShortL.includes(tok));
  });

  if (subMatches.length === 1) {
    return { status: 'unique', branch: subMatches[0], matches: subMatches, query };
  }
  if (subMatches.length > 1) {
    return {
      status: 'ambiguous',
      query,
      matches: subMatches.slice(0, 20),
      totalMatches: subMatches.length,
    };
  }

  return { status: 'not_found', query, matches: [], totalMatches: 0 };
}

function sanitizeAsciiSlug(raw, fallback, maxLen) {
  const cleaned = String(raw ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, maxLen);
  return cleaned || fallback;
}

/**
 * Create an isolated detached Git worktree under ephemeralRoot pointing to the committed
 * snapshot of branchRef (never modifying the primary repository worktree).
 */
export async function createDetachedWorktree({
  repoPath,
  repoId = 'repo',
  caseId = 'case',
  branchRef,
  ephemeralRoot = EPHEMERAL_WT_ROOT,
  gitBin = 'git',
  spawnFn,
  timeoutMs,
} = {}) {
  if (!repoPath || typeof repoPath !== 'string') {
    throw new Error('repoPath must be a non-empty string');
  }
  if (!isSafeGitRef(branchRef)) {
    throw new Error(`Unsafe or invalid Git ref: "${branchRef}"`);
  }

  const revRes = await execGit({
    repoPath,
    args: ['rev-parse', '--verify', `${branchRef}^{commit}`],
    gitBin,
    spawnFn,
    timeoutMs,
  });

  const commitSha = revRes.stdout.trim();
  if (!revRes.ok || !/^[0-9a-f]{40}$/i.test(commitSha)) {
    throw new Error(
      `Failed to resolve commit for "${branchRef}" in "${repoPath}": ${
        revRes.stderr.trim() || `exit ${revRes.exitCode}`
      }`
    );
  }

  const safeRepoId = sanitizeAsciiSlug(repoId, 'repo', 24);
  const safeCase8 = sanitizeAsciiSlug(caseId, 'case', 8);
  const randHex = crypto.randomBytes(4).toString('hex');
  const dirName = `${safeRepoId}-${safeCase8}-${randHex}`;

  const { resolvedRoot, resolvedTarget: worktreePath } = assertStrictlyInsideRoot(
    ephemeralRoot,
    path.join(ephemeralRoot, dirName)
  );
  fs.mkdirSync(resolvedRoot, { recursive: true });

  const addRes = await execGit({
    repoPath,
    args: ['worktree', 'add', '--detach', worktreePath, commitSha],
    gitBin,
    spawnFn,
    timeoutMs,
  });

  if (!addRes.ok) {
    if (fs.existsSync(worktreePath)) {
      fs.rmSync(worktreePath, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    }
    throw new Error(
      `Failed to create detached worktree at "${worktreePath}": ${
        addRes.stderr.trim() || `exit ${addRes.exitCode}`
      }`
    );
  }

  return {
    worktreePath,
    repoPath,
    ref: branchRef,
    commitSha,
    shortSha: commitSha.slice(0, 7),
  };
}

/**
 * Remove an ephemeral detached worktree strictly inside ephemeralRoot and prune repo metadata.
 */
export async function removeDetachedWorktree({
  repoPath,
  worktreePath,
  ephemeralRoot = EPHEMERAL_WT_ROOT,
  gitBin = 'git',
  spawnFn,
  timeoutMs,
} = {}) {
  if (!worktreePath || typeof worktreePath !== 'string') {
    throw new Error('worktreePath must be a non-empty string');
  }

  const { resolvedTarget } = assertStrictlyInsideRoot(ephemeralRoot, worktreePath);

  const hasRepo = typeof repoPath === 'string' && repoPath.length > 0 && fs.existsSync(repoPath);

  try {
    if (hasRepo) {
      await execGit({
        repoPath,
        args: ['worktree', 'remove', '--force', resolvedTarget],
        gitBin,
        spawnFn,
        timeoutMs,
      });
    }

    if (fs.existsSync(resolvedTarget)) {
      fs.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    }
  } finally {
    if (hasRepo) {
      await execGit({
        repoPath,
        args: ['worktree', 'prune'],
        gitBin,
        spawnFn,
        timeoutMs,
      });
    }
  }
}

/**
 * Remove orphaned entries directly inside ephemeralRoot and prune worktree metadata on repos.
 */
export async function cleanupOrphanWorktrees(
  repos = [],
  { ephemeralRoot = EPHEMERAL_WT_ROOT, gitBin = 'git', spawnFn, timeoutMs, logger } = {}
) {
  const removedEntries = [];
  const prunedRepos = [];
  const errors = [];

  const resolvedRoot = path.resolve(ephemeralRoot);
  if (fs.existsSync(resolvedRoot)) {
    let entries = [];
    try {
      entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
    } catch (err) {
      errors.push(err);
      logger?.warn?.(`Failed to read ephemeral worktree root "${resolvedRoot}": ${err.message}`);
    }

    for (const entry of entries) {
      const candidate = path.resolve(resolvedRoot, entry.name);
      try {
        const { resolvedTarget } = assertStrictlyInsideRoot(resolvedRoot, candidate);
        fs.rmSync(resolvedTarget, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
        removedEntries.push(resolvedTarget);
      } catch (err) {
        errors.push(err);
        logger?.warn?.(`Failed to remove orphan worktree "${candidate}": ${err.message}`);
      }
    }
  }

  for (const repo of Array.isArray(repos) ? repos : []) {
    const repoPath = typeof repo === 'string' ? repo : repo?.path;
    if (!repoPath || !fs.existsSync(repoPath)) continue;
    try {
      const res = await execGit({
        repoPath,
        args: ['worktree', 'prune'],
        gitBin,
        spawnFn,
        timeoutMs,
      });
      if (res.ok) {
        prunedRepos.push(repoPath);
      } else {
        const msg = res.stderr.trim() || `exit ${res.exitCode}`;
        errors.push(new Error(`worktree prune failed for "${repoPath}": ${msg}`));
        logger?.warn?.(`worktree prune failed for "${repoPath}": ${msg}`);
      }
    } catch (err) {
      errors.push(err);
      logger?.warn?.(`worktree prune error for "${repoPath}": ${err.message}`);
    }
  }

  return { removedEntries, prunedRepos, errors };
}

/**
 * Resolve the current HEAD commit SHA of a repository worktree.
 */
export async function getHeadCommitSha(repoPath, { gitBin = 'git', spawnFn, timeoutMs = 5000 } = {}) {
  if (!repoPath || typeof repoPath !== 'string' || !repoPath.trim()) {
    return { ok: false, commitSha: '' };
  }
  const hasCustomSpawn = typeof spawnFn === 'function';
  if (!hasCustomSpawn && !fs.existsSync(repoPath)) {
    return { ok: false, commitSha: '' };
  }
  try {
    const res = await execGit({
      repoPath,
      args: ['rev-parse', '--verify', 'HEAD'],
      gitBin,
      spawnFn,
      timeoutMs,
    });
    const commitSha = res.stdout.trim();
    if (res.ok && /^[0-9a-f]{40}$/i.test(commitSha)) {
      return { ok: true, commitSha };
    }
    return { ok: false, commitSha: '' };
  } catch {
    return { ok: false, commitSha: '' };
  }
}

/**
 * Create a Git branch manager bound with default options.
 */
export function createGitBranchManager(defaultOpts = {}) {
  const ephemeralRoot = defaultOpts.ephemeralRoot ?? EPHEMERAL_WT_ROOT;
  const branchCacheTtlMs =
    typeof defaultOpts.branchCacheTtlMs === 'number' &&
    Number.isFinite(defaultOpts.branchCacheTtlMs) &&
    defaultOpts.branchCacheTtlMs >= 0
      ? defaultOpts.branchCacheTtlMs
      : 120000;
  const staleWhileRevalidateMs =
    typeof defaultOpts.staleWhileRevalidateMs === 'number' &&
    Number.isFinite(defaultOpts.staleWhileRevalidateMs) &&
    defaultOpts.staleWhileRevalidateMs >= 0
      ? defaultOpts.staleWhileRevalidateMs
      : branchCacheTtlMs > 0
        ? 60 * 60 * 1000
        : 0;
  const branchCache = new Map();
  const inFlight = new Map();

  const manager = {
    ephemeralRoot,
    isSafeGitRef,
    formatBranchOptionLabel,
    rankBranchCandidates,
    resolveManualBranchInput,
    async listRepoBranches(repoPath, opts = {}) {
      const effectiveTtlMs =
        typeof opts.branchCacheTtlMs === 'number' &&
        Number.isFinite(opts.branchCacheTtlMs) &&
        opts.branchCacheTtlMs >= 0
          ? opts.branchCacheTtlMs
          : branchCacheTtlMs;
      const effectiveSwrMs =
        typeof opts.staleWhileRevalidateMs === 'number' &&
        Number.isFinite(opts.staleWhileRevalidateMs) &&
        opts.staleWhileRevalidateMs >= 0
          ? opts.staleWhileRevalidateMs
          : effectiveTtlMs > 0
            ? staleWhileRevalidateMs
            : 0;
      const bypassCache = Boolean(opts.bypassCache);
      const allowStale = opts.allowStale !== false;
      const cacheKey = repoPath ? path.resolve(String(repoPath)) : '';

      const startRefresh = (trackInFlight = true) => {
        let wrapped;
        wrapped = listRepoBranches(repoPath, { ...defaultOpts, ...opts })
          .then((branches) => {
            if (cacheKey && effectiveTtlMs > 0) {
              const nowMs = Date.now();
              branchCache.set(cacheKey, {
                branches,
                fetchedAt: nowMs,
                expiresAt: nowMs + effectiveTtlMs,
                staleUntil: nowMs + effectiveTtlMs + effectiveSwrMs,
              });
            }
            return branches;
          })
          .finally(() => {
            if (cacheKey && inFlight.get(cacheKey) === wrapped) {
              inFlight.delete(cacheKey);
            }
          });
        if (cacheKey && trackInFlight) {
          inFlight.set(cacheKey, wrapped);
        }
        return wrapped;
      };

      if (cacheKey && effectiveTtlMs > 0 && !bypassCache) {
        if (branchCache.has(cacheKey)) {
          const cached = branchCache.get(cacheKey);
          const nowMs = Date.now();
          if (nowMs < cached.expiresAt) {
            return [...cached.branches];
          }
          if (allowStale && effectiveSwrMs > 0 && nowMs < cached.staleUntil) {
            if (!inFlight.has(cacheKey)) {
              void startRefresh(true).catch(() => {});
            }
            return [...cached.branches];
          }
          branchCache.delete(cacheKey);
        }
        if (inFlight.has(cacheKey)) {
          const res = await inFlight.get(cacheKey);
          return [...res];
        }
      }

      const branches = await startRefresh(!bypassCache);
      return [...branches];
    },
    invalidateBranchCache(repoPath) {
      if (typeof repoPath === 'string' && repoPath.length > 0) {
        branchCache.delete(path.resolve(repoPath));
      } else {
        branchCache.clear();
      }
    },
    async prewarmRepoBranches(repos = []) {
      const list = Array.isArray(repos) ? repos : [];
      const hasCustomSpawn = typeof defaultOpts.spawnFn === 'function';
      const targets = [];
      for (const item of list) {
        const repoPath = typeof item === 'string' ? item : item?.path;
        if (!repoPath || typeof repoPath !== 'string') continue;
        if (!hasCustomSpawn && !fs.existsSync(repoPath)) continue;
        targets.push(repoPath);
      }
      if (targets.length === 0) {
        return { warmed: 0, failed: 0 };
      }
      const results = await Promise.allSettled(
        targets.map((p) => manager.listRepoBranches(p))
      );
      let warmed = 0;
      let failed = 0;
      for (const r of results) {
        if (r.status === 'fulfilled') warmed += 1;
        else failed += 1;
      }
      return { warmed, failed };
    },
    createDetachedWorktree(opts = {}) {
      return createDetachedWorktree({ ...defaultOpts, ...opts });
    },
    removeDetachedWorktree(opts = {}) {
      return removeDetachedWorktree({ ...defaultOpts, ...opts });
    },
    getHeadCommitSha(repoPath, opts = {}) {
      return getHeadCommitSha(repoPath, { ...defaultOpts, ...opts });
    },
    cleanupOrphanWorktrees(repos = [], opts = {}) {
      return cleanupOrphanWorktrees(repos, { ...defaultOpts, ...opts });
    },
  };

  return manager;
}
