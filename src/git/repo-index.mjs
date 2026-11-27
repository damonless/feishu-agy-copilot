import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const BINARY_OR_MEDIA_EXT_RE =
  /\.(?:o|obj|hex|bin|axf|elf|out|map|lib|a|dll|exe|png|jpe?g|gif|pdf|xlsx?|docx?|zip|7z|rar)$/i;

const APP_SOURCE_EXT_RE =
  /\.(?:c|h|cpp|hpp|s|asm|ld|icf|cproject|mk|cmake)$/i;

const VENDOR_OR_HAL_PATH_RE =
  /(?:^|\/)(?:Drivers\/STM32[^/]*|Drivers\/CMSIS[^/]*|[^/]*HAL_Driver[^/]*|Middlewares)(?:\/|$)/i;

const GREP_VENDOR_OR_UCOS_PATH_RE =
  /(?:^|\/)(?:Drivers\/STM32[^/]*|Drivers\/CMSIS[^/]*|[^/]*HAL_Driver[^/]*|Middlewares|uCOS[^/]*)(?:\/|$)/i;

const SAFE_ASCII_TOKEN_RE = /^[A-Za-z0-9_]{2,32}$/;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'from',
  'that',
  'this',
  'have',
  'has',
  'was',
  'were',
  'are',
  'not',
  'but',
  'can',
  'will',
  'all',
  'any',
  'use',
  'via',
  'http',
  'https',
  'www',
  'com',
  'cn',
  'org',
  'net',
  'docx',
  'wiki',
  'sheet',
  'sheets',
  'base',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'pdf',
  'txt',
  'log',
  'csv',
  'xlsx',
  'xls',
  'doc',
  'zip',
  'true',
  'false',
  'null',
  'undefined',
  'none',
  'image',
  'sticker',
  'file',
  'video',
  'audio',
  'post',
  'media',
  'card',
  'text',
  'msg',
  'ch1',
  'ch2',
  'ch3',
  'ch4',
  'ch5',
  'ch6',
  'ch7',
  'ch8',
]);

const CHINESE_TERM_MAPPINGS = [
  { pattern: /50\s*hz/i, stems: ['50Hz'] },
  { pattern: /60\s*hz/i, stems: ['60Hz'] },
  { pattern: /软启/, stems: ['SoftStart', 'Soft'] },
  { pattern: /过压|高压/, stems: ['OVP', 'HighVolt', 'OverVolt'] },
  { pattern: /母线|欠压/, stems: ['Bus', 'OVP', 'UVP'] },
  { pattern: /并机/, stems: ['Para', 'Parallel'] },
  { pattern: /离网/, stems: ['OffGrid', 'Inv'] },
  { pattern: /市电|AC输入/i, stems: ['Line', 'Grid', 'AC'] },
  { pattern: /发电机|并网|逆变/, stems: ['Inv', 'Gen', 'Grid', 'Line'] },
  { pattern: /告警|报警|故障|报错/, stems: ['Fault', 'Warn', 'Alarm'] },
  { pattern: /过流|过载|短路/, stems: ['OCP', 'OverLoad', 'Short'] },
  { pattern: /电池|充电|放电/, stems: ['Bat', 'Chg', 'DisChg'] },
  { pattern: /波形|锁相|过零|频率/, stems: ['Wave', 'PLL', 'Zero', 'Freq'] },
  { pattern: /温度|风扇|过温/, stems: ['Temp', 'Fan', 'OTP'] },
  { pattern: /通讯|通信|升级|引导|boot/i, stems: ['Sci', 'Can', 'Uart', 'Boot', 'IAP'] },
  { pattern: /继电器|切换/, stems: ['Rly', 'Relay', 'Switch'] },
];

const C_CONTROL_KEYWORDS = new Set([
  'if',
  'else',
  'for',
  'while',
  'switch',
  'return',
  'sizeof',
  'typeof',
  'defined',
  'case',
  'default',
  'do',
]);

const MAX_CHINESE_BUCKET_KEYWORDS = 6;
const MAX_KEYWORDS = 10;
const MAX_GREP_LINES_PER_TERM = 15;
const MAX_GREP_TEXT_CHARS = 160;
const MAX_C_FILES_FOR_OUTLINE = 150;
const MAX_C_FILE_BYTES = 512 * 1024;

const DEFAULT_GIT_MAX_BUFFER = 4 * 1024 * 1024;

function runGit({
  worktreePath,
  args,
  gitBin = 'git',
  spawnFn = spawn,
  timeoutMs = 10000,
  maxBuffer = DEFAULT_GIT_MAX_BUFFER,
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

    const fullArgs = ['-c', 'core.quotepath=false', '-C', worktreePath, ...args];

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

function isApplicationSourceFile(relPath) {
  const base = path.posix.basename(relPath);
  return APP_SOURCE_EXT_RE.test(base) || /^readme/i.test(base);
}

const EXACT_CODE_OR_IDENT_RE =
  /^(?:[EFWefw]\d{1,3}[A-Za-z]?|\d{2,4}(?:Hz|V|A|kW|ms|us|mV)|[A-Za-z0-9]+_[A-Za-z0-9_]+|[A-Z]{2,}[0-9]+[A-Za-z0-9_]*|[A-Z][a-z]+[A-Z][A-Za-z0-9]*)$/;
const MAX_EXACT_BUCKET_KEYWORDS = 4;
const GREP_CONCURRENCY = 4;

async function runWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const runners = Array.from({ length: limit }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx;
      nextIdx += 1;
      results[idx] = await workerFn(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

/**
 * Extract up to 10 validated ASCII search keywords from mixed Chinese/English query text
 * using bucketed quotas:
 * - Bucket 0 (up to 4 terms): exact fault codes (E03/F12/50Hz) and C identifiers (Fault_BusOVP/VbusBoost)
 * - Bucket 1 (up to 6 Chinese stems): Chinese inverter/UPS domain stems
 * - Bucket 2 (fill remaining up to 10): additional exact/generic ASCII tokens
 */
export function extractSearchKeywords(queryText) {
  if (typeof queryText !== 'string' || !queryText.trim()) {
    return [];
  }

  const seenLower = new Set();
  const result = [];

  const addTerm = (term, cap) => {
    if (result.length >= cap) return false;
    if (typeof term !== 'string' || !SAFE_ASCII_TOKEN_RE.test(term)) return false;
    const lower = term.toLowerCase();
    if (STOP_WORDS.has(lower) || lower.startsWith('om_') || /^\d+$/.test(term)) return false;
    if (seenLower.has(lower)) return false;
    seenLower.add(lower);
    result.push(term);
    return true;
  };

  // Split ASCII tokens upfront (including across CJK boundaries so e.g. "机器报E03故障"
  // or "逆变器50Hz报错Fault_BusOVP" extracts E03/50Hz/Fault_BusOVP cleanly while keeping
  // unsafe CLI/shell tokens like "--open-files-in-pager=calc" or "foo|bar" intact for rejection).
  const rawTokens = queryText.split(/[\s,，。、：；！？()（）【】《》"'\`[\]{}\u4e00-\u9fa5]+/);
  const priorityIdentifiers = [];
  const genericTokens = [];
  for (const token of rawTokens) {
    if (!token) continue;
    if (EXACT_CODE_OR_IDENT_RE.test(token)) {
      priorityIdentifiers.push(token);
    } else {
      genericTokens.push(token);
    }
  }

  // Bucket 0 (up to 4 terms): exact fault codes & identifiers first
  for (const token of priorityIdentifiers) {
    if (result.length >= MAX_EXACT_BUCKET_KEYWORDS) break;
    addTerm(token, MAX_EXACT_BUCKET_KEYWORDS);
  }

  // Bucket 1 (up to 6 Chinese stems): Chinese domain mappings
  let chineseAdded = 0;
  for (const { pattern, stems } of CHINESE_TERM_MAPPINGS) {
    if (chineseAdded >= MAX_CHINESE_BUCKET_KEYWORDS || result.length >= MAX_KEYWORDS) break;
    if (pattern.test(queryText)) {
      for (const stem of stems) {
        if (chineseAdded >= MAX_CHINESE_BUCKET_KEYWORDS || result.length >= MAX_KEYWORDS) break;
        if (addTerm(stem, MAX_KEYWORDS)) {
          chineseAdded += 1;
        }
      }
    }
  }

  // Bucket 2 (fill remaining quota up to MAX_KEYWORDS = 10): overflow exact identifiers, then generic ASCII
  for (const token of priorityIdentifiers) {
    if (result.length >= MAX_KEYWORDS) break;
    addTerm(token, MAX_KEYWORDS);
  }
  for (const token of genericTokens) {
    if (result.length >= MAX_KEYWORDS) break;
    addTerm(token, MAX_KEYWORDS);
  }

  return result;
}

function stripCommentsFromLine(line, state) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        return out;
      }
      state.inBlockComment = false;
      i = end + 2;
      continue;
    }
    if (line[i] === '/' && line[i + 1] === '*') {
      state.inBlockComment = true;
      i += 2;
      continue;
    }
    if (line[i] === '/' && line[i + 1] === '/') {
      break;
    }
    out += line[i];
    i += 1;
  }
  return out;
}

function countBracesOutsideStrings(code) {
  let delta = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < code.length; i += 1) {
    const ch = code[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;
    if (ch === '{') delta += 1;
    else if (ch === '}') delta -= 1;
  }
  return delta;
}

function extractCFunctionsFromSource(relPath, content, maxLinesRemaining) {
  if (!content || maxLinesRemaining <= 0) return [];

  const lines = content.split(/\r?\n/);
  const commentState = { inBlockComment: false };
  const results = [];
  let braceDepth = 0;
  let candidate = null;

  for (let idx = 0; idx < lines.length && results.length < maxLinesRemaining; idx += 1) {
    const rawLine = lines[idx];
    const clean = stripCommentsFromLine(rawLine, commentState);
    const trimmed = clean.trim();
    const lineNum = idx + 1;

    if (!trimmed) {
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (candidate && idx - candidate.lineIndex > 6) {
        candidate = null;
      }
      continue;
    }

    if (candidate) {
      if (trimmed.includes(';')) {
        candidate = null;
      } else if (trimmed.includes('{')) {
        results.push(`${relPath}:${candidate.lineNum} ${candidate.fnName}`);
        candidate = null;
      } else if (idx - candidate.lineIndex > 6) {
        candidate = null;
      }
    }

    const isUnindented = !/^\s/.test(rawLine);
    if (!candidate && (braceDepth === 0 || isUnindented)) {
      const hasDisallowedPrefix = /^(?:typedef|struct|enum|union|extern)\b/.test(trimmed);
      const fnMatch = trimmed.match(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (
        !hasDisallowedPrefix &&
        fnMatch &&
        !C_CONTROL_KEYWORDS.has(fnMatch[1]) &&
        !/=/.test(trimmed.slice(0, fnMatch.index))
      ) {
        const afterParen = trimmed.slice(fnMatch.index + fnMatch[1].length);
        if (afterParen.includes('{') && !afterParen.split('{')[0].includes(';')) {
          results.push(`${relPath}:${lineNum} ${fnMatch[1]}`);
        } else if (!afterParen.includes(';')) {
          candidate = { lineNum, lineIndex: idx, fnName: fnMatch[1] };
        }
      }
    }

    braceDepth = Math.max(0, braceDepth + countBracesOutsideStrings(clean));
  }

  return results;
}

/**
 * Build a compact read-only index of an embedded-C / Git worktree for headless plan-mode QA.
 * Returns '' gracefully on missing/non-git directories or unexpected git/fs failures.
 */
export async function buildRepoReadOnlyIndex({
  worktreePath,
  queryText = '',
  maxFiles = 450,
  maxGrepLines = 80,
  maxFunctionLines = 180,
  maxTotalChars = 28000,
  gitBin = 'git',
  spawnFn,
} = {}) {
  try {
    if (typeof worktreePath !== 'string' || !worktreePath.trim() || !fs.existsSync(worktreePath)) {
      return '';
    }

    const lsRes = await runGit({
      worktreePath,
      args: ['ls-files'],
      gitBin,
      spawnFn,
      timeoutMs: 10000,
    });
    if (!lsRes.ok) {
      return '';
    }

    const trackedFiles = lsRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    const appFiles = [];
    const otherNonVendorFiles = [];
    let vendorCount = 0;

    for (const file of trackedFiles) {
      if (BINARY_OR_MEDIA_EXT_RE.test(file)) continue;
      if (VENDOR_OR_HAL_PATH_RE.test(file)) {
        vendorCount += 1;
        continue;
      }
      if (isApplicationSourceFile(file)) {
        appFiles.push(file);
      } else {
        otherNonVendorFiles.push(file);
      }
    }

    const combinedCandidateFiles = [...appFiles, ...otherNonVendorFiles];
    const listedFiles = combinedCandidateFiles.slice(0, Math.max(0, maxFiles));
    const omittedNonVendorCount = Math.max(0, combinedCandidateFiles.length - listedFiles.length);

    // Targeted host-side keyword grep (bounded concurrency, deterministic keyword-order merge)
    const keywords = extractSearchKeywords(queryText);
    const safeKeywords = keywords.filter((term) => SAFE_ASCII_TOKEN_RE.test(term));
    const grepLines = [];
    const seenHitKeys = new Set();
    const grepHitFiles = [];
    const seenHitFiles = new Set();

    const grepResults = await runWithConcurrency(safeKeywords, GREP_CONCURRENCY, (term) =>
      runGit({
        worktreePath,
        args: ['grep', '-n', '-i', '-F', '-I', '-e', term, '--', '*.c', '*.h', '*.cpp', '*.hpp'],
        gitBin,
        spawnFn,
        timeoutMs: 8000,
      })
    );

    for (const grepRes of grepResults) {
      if (grepLines.length >= maxGrepLines) break;
      // git grep returns exit code 1 when 0 matches are found
      if (!grepRes || (!grepRes.ok && grepRes.exitCode !== 1)) continue;
      if (!grepRes.stdout) continue;

      const rawMatches = grepRes.stdout.split(/\r?\n/).filter(Boolean);
      const appHits = [];
      const vendorHits = [];

      for (const line of rawMatches) {
        const m = line.match(/^([^:]+):(\d+):(.*)$/);
        if (!m) continue;
        const hit = { file: m[1], lineNum: m[2], text: m[3] };
        if (GREP_VENDOR_OR_UCOS_PATH_RE.test(hit.file)) {
          vendorHits.push(hit);
        } else {
          appHits.push(hit);
        }
      }

      const preferredHits = appHits.length > 0 ? appHits : vendorHits;
      let addedForTerm = 0;
      for (const hit of preferredHits) {
        if (addedForTerm >= MAX_GREP_LINES_PER_TERM || grepLines.length >= maxGrepLines) break;
        const dedupeKey = `${hit.file}:${hit.lineNum}`;
        if (seenHitKeys.has(dedupeKey)) continue;
        seenHitKeys.add(dedupeKey);

        const snippet = hit.text.trim().slice(0, MAX_GREP_TEXT_CHARS);
        grepLines.push(`${hit.file}:${hit.lineNum}: ${snippet}`);
        addedForTerm += 1;

        if (!seenHitFiles.has(hit.file)) {
          seenHitFiles.add(hit.file);
          grepHitFiles.push(hit.file);
        }
      }
    }

    // Compact C function outline on app .c files (prioritizing grep hit .c files)
    const appCFiles = appFiles.filter((f) => /\.c$/i.test(f));
    const appCSet = new Set(appCFiles);
    const prioritizedCFiles = [];
    const seenCFiles = new Set();

    for (const hitFile of grepHitFiles) {
      if (appCSet.has(hitFile) && !seenCFiles.has(hitFile)) {
        seenCFiles.add(hitFile);
        prioritizedCFiles.push(hitFile);
      }
    }
    for (const cFile of appCFiles) {
      if (!seenCFiles.has(cFile)) {
        seenCFiles.add(cFile);
        prioritizedCFiles.push(cFile);
      }
    }

    const functionLines = [];
    const filesToScan = prioritizedCFiles.slice(0, MAX_C_FILES_FOR_OUTLINE);
    for (const relFile of filesToScan) {
      if (functionLines.length >= maxFunctionLines) break;
      const absPath = path.join(worktreePath, relFile);
      try {
        const stat = fs.lstatSync(absPath);
        if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_C_FILE_BYTES) continue;
        const src = fs.readFileSync(absPath, 'utf8');
        const extracted = extractCFunctionsFromSource(
          relFile,
          src,
          maxFunctionLines - functionLines.length
        );
        functionLines.push(...extracted);
      } catch {
        // Ignore unreadable files
      }
    }

    const sections = [
      `Worktree root: ${worktreePath}`,
      `Tracked source files: ${listedFiles.length} shown (${vendorCount} vendor/HAL omitted${
        omittedNonVendorCount > 0 ? `, ${omittedNonVendorCount} additional non-vendor omitted` : ''
      })`,
    ];

    if (listedFiles.length > 0) {
      sections.push('', 'Source files:', ...listedFiles.map((f) => `- ${f}`));
    }

    if (keywords.length > 0) {
      sections.push('', `Keyword grep hits (terms: ${keywords.join(', ')}):`);
      if (grepLines.length > 0) {
        sections.push(...grepLines);
      } else {
        sections.push('(no matches)');
      }
    }

    if (functionLines.length > 0) {
      sections.push('', 'C function outline:', ...functionLines);
    }

    let output = sections.join('\n');
    if (output.length > maxTotalChars) {
      const suffix = '\n...[repoIndex truncated]';
      const keep = Math.max(0, maxTotalChars - suffix.length);
      output = output.slice(0, keep) + suffix;
    }
    return output;
  } catch {
    return '';
  }
}
