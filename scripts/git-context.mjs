import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_SCOPES,
  parseCommitMessage,
  validateCommitMessage,
} from './validate-commit-msg.mjs';

const ALLOWED_SCOPE_SET = new Set(ALLOWED_SCOPES);
const ARCH_VALUE_RE = /^\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;
const SUPERSEDES_VALUE_RE = /^(?:([0-9a-f]{7,40})\s+)?\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
}

/**
 * Load milestone tags sorted by creator date (oldest -> newest).
 * @param {string} cwd
 */
export function loadMilestoneTags(cwd) {
  const raw = runGit(cwd, [
    'for-each-ref',
    '--sort=creatordate',
    '--format=%(refname:short)%00%(objecttype)%00%(creatordate:iso-strict)%00%(*objectname:short)%00%(objectname:short)%00%(contents)%1e',
    'refs/tags',
  ]);

  const all = [];
  for (const record of raw.split('\x1e')) {
    const trimmedRecord = record.replace(/^\n+/, '');
    if (!trimmedRecord) continue;
    const parts = trimmedRecord.split('\x00');
    const name = (parts[0] ?? '').trim();
    if (!name) continue;
    const objectType = (parts[1] ?? '').trim();
    const date = (parts[2] ?? '').trim();
    const derefShortSha = (parts[3] ?? '').trim();
    const objectShortSha = (parts[4] ?? '').trim();
    const body = parts.slice(5).join('\x00').trim();

    all.push({
      name,
      objectType,
      isAnnotated: objectType === 'tag',
      date,
      targetSha: derefShortSha || objectShortSha,
      body,
    });
  }

  return {
    annotated: all.filter((t) => t.isAnnotated),
    lightweight: all.filter((t) => !t.isAnnotated),
    all,
  };
}

function resolveCommitScopes(parsedHeader, trailers) {
  if (!parsedHeader?.scope) return [];
  if (parsedHeader.scope !== 'multi') {
    return [parsedHeader.scope];
  }
  const scopesTrailers = trailers.filter((t) => t.key === 'Scopes');
  const set = new Set();
  for (const st of scopesTrailers) {
    for (const part of st.value.split(',')) {
      const s = part.trim();
      if (s && s !== 'multi' && ALLOWED_SCOPE_SET.has(s)) {
        set.add(s);
      }
    }
  }
  return [...set];
}

/**
 * Load and parse commit history (oldest -> newest).
 * @param {string} cwd
 * @param {{ range?: string, filePath?: string }} [opts]
 */
export function loadCommitHistory(cwd, { range, filePath } = {}) {
  const args = ['log', '--reverse', '--format=%x1e%H%x00%h%x00%aI%x00%s%x00%b'];
  if (range) args.push(range);
  if (filePath) {
    args.push('--', filePath);
  }

  let raw = '';
  try {
    raw = runGit(cwd, args);
  } catch (err) {
    const stderr = String(err?.stderr ?? err?.message ?? '');
    if (!range && /does not have any commits yet|bad default revision 'HEAD'/i.test(stderr)) {
      return [];
    }
    throw err;
  }

  const commits = [];
  for (const record of raw.split('\x1e')) {
    if (!record) continue;
    const parts = record.split('\x00');
    if (parts.length < 4) continue;
    const sha = parts[0].trim();
    const shortSha = parts[1].trim();
    const date = parts[2].trim();
    const subject = parts[3].trim();
    const body = parts.slice(4).join('\x00').replace(/\n+$/, '');

    const fullMsg = body ? `${subject}\n\n${body}` : subject;
    const parsed = parseCommitMessage(fullMsg);
    const validation = validateCommitMessage(fullMsg);
    const parsedHeader = validation.parsedHeader;
    const scopes = resolveCommitScopes(parsedHeader, parsed.trailers);

    commits.push({
      sha,
      shortSha,
      date,
      subject,
      body,
      raw: fullMsg,
      header: parsed.header,
      parsedHeader,
      type: parsedHeader?.type ?? null,
      scope: parsedHeader?.scope ?? null,
      scopes,
      trailers: parsed.trailers,
      validation,
    });
  }

  return commits;
}

/**
 * Derive active and superseded invariants, decisions, and rejected alternatives.
 * Iterates oldest -> newest.
 * @param {ReturnType<typeof loadCommitHistory>} commits
 */
export function computeKnowledgeState(commits) {
  const invariants = [];
  const decisions = [];
  const rejected = [];
  const supersessions = [];

  for (const commit of commits) {
    const baseScope = commit.scope ?? 'unknown';
    const baseScopes = commit.scopes.length > 0 ? commit.scopes : [baseScope];

    // Process Supersedes trailers first so a commit replacing an earlier entry with the same key
    // does not immediately retire its own newly added entry.
    for (const trailer of commit.trailers) {
      if (trailer.key !== 'Supersedes') continue;
      const m = trailer.value.match(SUPERSEDES_VALUE_RE);
      if (!m) continue;
      const [, refSha, key, reason] = m;
      const supInfo = {
        sha: commit.sha,
        shortSha: commit.shortSha,
        date: commit.date,
        refSha: refSha ?? null,
        key,
        reason: reason.trim(),
      };
      supersessions.push(supInfo);

      const allEntries = [...invariants, ...decisions, ...rejected];
      const keyMatches = allEntries.filter((e) => e.active && e.key === key);
      let targets = keyMatches;
      if (refSha) {
        const shaAndKeyMatches = keyMatches.filter((e) => e.sha.startsWith(refSha));
        if (shaAndKeyMatches.length > 0) {
          targets = shaAndKeyMatches;
        }
      }
      for (const entry of targets) {
        entry.active = false;
        entry.supersededBy = {
          sha: commit.sha,
          shortSha: commit.shortSha,
          key,
          reason: reason.trim(),
        };
      }
    }

    for (const trailer of commit.trailers) {
      if (trailer.key !== 'Invariant' && trailer.key !== 'Decision' && trailer.key !== 'Rejected') {
        continue;
      }
      const m = trailer.value.match(ARCH_VALUE_RE);
      if (!m) continue;
      const [, key, text] = m;
      const entry = {
        kind: trailer.key,
        key,
        text: text.trim(),
        sha: commit.sha,
        shortSha: commit.shortSha,
        date: commit.date,
        scope: baseScope,
        scopes: baseScopes,
        active: true,
        supersededBy: null,
      };
      if (trailer.key === 'Invariant') invariants.push(entry);
      else if (trailer.key === 'Decision') decisions.push(entry);
      else rejected.push(entry);
    }
  }

  return {
    invariants,
    decisions,
    rejected,
    supersessions,
  };
}

function matchesScope(entryOrCommit, scope) {
  if (!scope) return true;
  if (entryOrCommit.scope === scope) return true;
  return Array.isArray(entryOrCommit.scopes) && entryOrCommit.scopes.includes(scope);
}

function shortDate(iso) {
  return String(iso ?? '').slice(0, 10) || 'unknown';
}

function groupByScope(entries) {
  const map = new Map();
  for (const entry of entries) {
    const key = entry.scope || 'unknown';
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(entry);
  }
  return map;
}

/**
 * Render the compact, budget-enforced repository brief.
 */
export function renderBrief(data, opts = {}) {
  const budget = Number.isFinite(opts.budget) && opts.budget > 0 ? opts.budget : 10000;
  const limit = Number.isFinite(opts.limit) && opts.limit > 0 ? opts.limit : 25;
  const { tags, commits, knowledge } = data;

  const annotatedTags = tags.annotated;
  const latestTag = annotatedTags.length > 0 ? annotatedTags[annotatedTags.length - 1] : null;
  const earlierTags = annotatedTags.length > 1 ? annotatedTags.slice(0, -1) : [];

  const activeInvariants = knowledge.invariants.filter((i) => i.active);
  const retiredInvariants = knowledge.invariants.filter((i) => !i.active);
  const activeDecisions = knowledge.decisions.filter((d) => d.active);
  const activeRejected = knowledge.rejected.filter((r) => r.active);

  // Commits since latest annotated tag
  let commitsSinceTag = commits;
  if (latestTag) {
    const tagIdx = commits.findIndex(
      (c) => c.shortSha === latestTag.targetSha || c.sha.startsWith(latestTag.targetSha)
    );
    if (tagIdx !== -1) {
      commitsSinceTag = commits.slice(tagIdx + 1);
    }
  }
  const cappedCommits = commitsSinceTag.slice(-limit).reverse(); // newest first
  const initialOmittedCommits = Math.max(0, commitsSinceTag.length - cappedCommits.length);

  const statsLines = [
    '# Git Context Brief',
    '',
    '## Repo Stats',
    `- Commits: ${commits.length} | Annotated Milestone Tags: ${annotatedTags.length} | Active Invariants: ${activeInvariants.length} (${retiredInvariants.length} retired) | Active Decisions: ${activeDecisions.length} | Rejected: ${activeRejected.length}`,
  ];

  const footerLines = [
    '## Drill-Down Commands',
    '- `node scripts/git-context.mjs --scope <scope>` — scope-filtered commits, invariants, decisions, rejected',
    '- `node scripts/git-context.mjs --path <relPath>` — path-filtered history and invariants',
    '- `node scripts/git-context.mjs --invariants [--include-superseded]` — full invariant ledger',
    '- `node scripts/git-context.mjs --decisions [--include-superseded]` — full decision ledger',
    '- `node scripts/git-context.mjs --lint-history [range]` — validate protocol compliance & Supersedes ancestry',
  ];

  // Build mutable sections so we can strictly stay <= budget
  let earlierTagLines = earlierTags.map((t) => {
    const firstLine = t.body.split('\n').find((l) => l.trim().length > 0) ?? '(no summary)';
    return `- ${t.name} (${shortDate(t.date)}, ${t.targetSha}): ${firstLine}`;
  });

  let latestTagLines = latestTag
    ? [
        `### Latest Milestone: ${latestTag.name} (${shortDate(latestTag.date)}, ${latestTag.targetSha})`,
        ...(latestTag.body ? latestTag.body.split('\n') : ['(no tag message)']),
      ]
    : ['- (no annotated milestone tags yet)'];

  let commitLines = cappedCommits.map(
    (c) => `- ${c.shortSha} (${shortDate(c.date)}) ${c.header}`
  );
  let omittedCommitsCount = initialOmittedCommits;

  const groupedInvariants = groupByScope(activeInvariants);
  let invariantLines = [];
  if (activeInvariants.length === 0) {
    invariantLines.push('- (none)');
  } else {
    for (const [scopeName, list] of groupedInvariants.entries()) {
      invariantLines.push(`### ${scopeName}`);
      for (const inv of list) {
        invariantLines.push(`- [${inv.key}] ${inv.text} (${inv.shortSha})`);
      }
    }
  }

  const newestDecisions = [...activeDecisions].reverse();
  let decisionLines = newestDecisions.map(
    (d) => `- [${d.key}] (${d.scope}, ${d.shortSha}) ${d.text}`
  );
  let omittedDecisionsCount = 0;

  function assemble() {
    const sections = [];
    sections.push(statsLines.join('\n'));

    const milestoneSection = ['## Milestone Epochs'];
    if (earlierTagLines.length > 0) {
      milestoneSection.push(...earlierTagLines);
    }
    milestoneSection.push(...latestTagLines);
    sections.push(milestoneSection.join('\n'));

    const commitsHeader = latestTag
      ? `## Commits Since ${latestTag.name} (${commitsSinceTag.length} total)`
      : `## Recent Commits (${commitsSinceTag.length} total)`;
    const commitSection = [commitsHeader];
    if (commitLines.length === 0) {
      commitSection.push('- (none)');
    } else {
      commitSection.push(...commitLines);
      if (omittedCommitsCount > 0) {
        commitSection.push(`- (... ${omittedCommitsCount} earlier commits omitted)`);
      }
    }
    sections.push(commitSection.join('\n'));

    const invSection = [
      `## Active Invariants (${activeInvariants.length} active, ${retiredInvariants.length} retired)`,
      ...invariantLines,
    ];
    sections.push(invSection.join('\n'));

    const decSection = [`## Recent Active Decisions (${activeDecisions.length} active)`];
    if (decisionLines.length === 0 && omittedDecisionsCount === 0) {
      decSection.push('- (none)');
    } else {
      decSection.push(...decisionLines);
      if (omittedDecisionsCount > 0) {
        decSection.push(`- (... ${omittedDecisionsCount} older active decisions omitted)`);
      }
    }
    sections.push(decSection.join('\n'));

    sections.push(footerLines.join('\n'));
    return sections.join('\n\n');
  }

  let output = assemble();

  // Stage 1: trim oldest decisions first
  while (output.length > budget && decisionLines.length > 0) {
    decisionLines.pop();
    omittedDecisionsCount += 1;
    output = assemble();
  }

  // Stage 2: trim oldest commits since tag
  while (output.length > budget && commitLines.length > 0) {
    commitLines.pop();
    omittedCommitsCount += 1;
    output = assemble();
  }

  // Stage 3: trim oldest earlier milestone tags
  while (output.length > budget && earlierTagLines.length > 0) {
    earlierTagLines.shift();
    output = assemble();
  }

  // Stage 4: trim invariant lines from the end if still over budget
  let omittedInvariants = 0;
  while (output.length > budget && invariantLines.length > 1) {
    const removed = invariantLines.pop();
    if (removed && !removed.startsWith('### ')) {
      omittedInvariants += 1;
    }
    if (omittedInvariants > 0) {
      const note = `- (... ${omittedInvariants} invariants omitted for budget)`;
      invariantLines = invariantLines.filter((l) => !l.includes('invariants omitted for budget)'));
      invariantLines.push(note);
    }
    output = assemble();
  }

  // Stage 5: trim latest tag body lines from end if tag body alone is huge
  while (output.length > budget && latestTagLines.length > 2) {
    latestTagLines.pop();
    output = assemble();
  }

  // Final hard guard to guarantee <= budget
  if (output.length > budget) {
    output = output.slice(0, budget);
  }

  return output;
}

/**
 * Render scope-filtered or path-filtered view.
 */
export function renderScopedView(data, opts = {}) {
  const { scope, filePath } = opts;
  const { commits, knowledge } = data;

  const filteredCommits = scope ? commits.filter((c) => matchesScope(c, scope)) : commits;
  const commitScopes = new Set();
  for (const c of filteredCommits) {
    for (const s of c.scopes) commitScopes.add(s);
  }

  const filterFn = scope
    ? (e) => matchesScope(e, scope)
    : filePath
      ? (e) =>
          filteredCommits.some((c) => c.sha === e.sha) ||
          e.scopes.some((s) => commitScopes.has(s))
      : () => true;

  const activeInvariants = knowledge.invariants.filter((e) => e.active && filterFn(e));
  const activeDecisions = knowledge.decisions.filter((e) => e.active && filterFn(e));
  const activeRejected = knowledge.rejected.filter((e) => e.active && filterFn(e));

  const title = scope && filePath
    ? `# Scoped Git View: scope=${scope}, path=${filePath}`
    : scope
      ? `# Scoped Git View: ${scope}`
      : `# Path Git View: ${filePath}`;

  const lines = [title, ''];

  lines.push(`## Matching Commits (${filteredCommits.length})`);
  if (filteredCommits.length === 0) {
    lines.push('- (none)');
  } else {
    for (const c of [...filteredCommits].reverse()) {
      lines.push(`- ${c.shortSha} (${shortDate(c.date)}) ${c.header}`);
      for (const t of c.trailers) {
        lines.push(`  ${t.key}: ${t.value}`);
      }
    }
  }
  lines.push('');

  lines.push(`## Active Invariants (${activeInvariants.length})`);
  if (activeInvariants.length === 0) {
    lines.push('- (none)');
  } else {
    for (const i of activeInvariants) {
      lines.push(`- [${i.key}] (${i.scope}, ${i.shortSha}) ${i.text}`);
    }
  }
  lines.push('');

  lines.push(`## Active Decisions (${activeDecisions.length})`);
  if (activeDecisions.length === 0) {
    lines.push('- (none)');
  } else {
    for (const d of [...activeDecisions].reverse()) {
      lines.push(`- [${d.key}] (${d.scope}, ${d.shortSha}) ${d.text}`);
    }
  }
  lines.push('');

  lines.push(`## Rejected Alternatives (${activeRejected.length})`);
  if (activeRejected.length === 0) {
    lines.push('- (none)');
  } else {
    for (const r of [...activeRejected].reverse()) {
      lines.push(`- [${r.key}] (${r.scope}, ${r.shortSha}) ${r.text}`);
    }
  }

  return lines.join('\n');
}

/**
 * Render full invariants or decisions ledger.
 */
export function renderKnowledgeLedger(data, opts = {}) {
  const { kind = 'invariants', scope = null, includeSuperseded = false } = opts;
  const { knowledge } = data;
  const source = kind === 'decisions' ? knowledge.decisions : knowledge.invariants;

  const filtered = source.filter(
    (entry) => (includeSuperseded || entry.active) && (!scope || matchesScope(entry, scope))
  );

  const label = kind === 'decisions' ? 'Decisions' : 'Invariants';
  const lines = [
    `# ${label} Ledger${scope ? ` (scope: ${scope})` : ''}${includeSuperseded ? ' [including superseded]' : ''}`,
    '',
  ];

  if (filtered.length === 0) {
    lines.push('- (none)');
    return lines.join('\n');
  }

  for (const entry of [...filtered].reverse()) {
    const status = entry.active
      ? 'ACTIVE'
      : `SUPERSEDED by ${entry.supersededBy?.shortSha ?? 'unknown'} (${entry.supersededBy?.reason ?? ''})`;
    lines.push(`- [${entry.key}] (${entry.scope}, ${entry.shortSha}, ${shortDate(entry.date)}) [${status}] ${entry.text}`);
  }

  return lines.join('\n');
}

function isAncestorCommit(cwd, ancestorRef, descendantSha) {
  try {
    const resolved = runGit(cwd, ['rev-parse', '--verify', `${ancestorRef}^{commit}`]).trim();
    if (!resolved || resolved === descendantSha) return false;
    execFileSync('git', ['merge-base', '--is-ancestor', resolved, descendantSha], {
      cwd,
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Lint commit history for protocol compliance and valid Supersedes SHA ancestry.
 * @param {string} cwd
 * @param {string} [range]
 */
export function lintHistory(cwd, range) {
  const commits = loadCommitHistory(cwd, { range });
  const failures = [];

  for (const commit of commits) {
    const commitErrors = [...commit.validation.errors];

    for (const trailer of commit.trailers) {
      if (trailer.key !== 'Supersedes') continue;
      const m = trailer.value.match(SUPERSEDES_VALUE_RE);
      if (!m) continue;
      const refSha = m[1];
      if (refSha && !isAncestorCommit(cwd, refSha, commit.sha)) {
        commitErrors.push({
          code: 'supersedes-invalid-sha',
          message: `Supersedes SHA "${refSha}" does not resolve to an ancestor of ${commit.shortSha}.`,
          hint: 'Reference a valid ancestor commit SHA (7-40 hex chars) or omit the SHA.',
        });
      }
    }

    if (commitErrors.length > 0) {
      failures.push({
        sha: commit.sha,
        shortSha: commit.shortSha,
        header: commit.header,
        errors: commitErrors,
      });
    }
  }

  return {
    ok: failures.length === 0,
    totalCommits: commits.length,
    failures,
  };
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'brief',
    budget: 10000,
    limit: 25,
    scope: null,
    filePath: null,
    includeSuperseded: false,
    range: undefined,
    json: false,
    cwd: process.cwd(),
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--brief') {
      opts.mode = 'brief';
    } else if (arg === '--budget' && argv[i + 1]) {
      opts.budget = Number(argv[++i]);
    } else if (arg === '--limit' && argv[i + 1]) {
      opts.limit = Number(argv[++i]);
    } else if (arg === '--scope' && argv[i + 1]) {
      opts.scope = argv[++i];
      if (opts.mode === 'brief') opts.mode = 'scope';
    } else if (arg === '--path' && argv[i + 1]) {
      opts.filePath = argv[++i];
      if (opts.mode === 'brief') opts.mode = 'path';
    } else if (arg === '--invariants') {
      opts.mode = 'invariants';
    } else if (arg === '--decisions') {
      opts.mode = 'decisions';
    } else if (arg === '--include-superseded') {
      opts.includeSuperseded = true;
    } else if (arg === '--lint-history') {
      opts.mode = 'lint-history';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        opts.range = argv[++i];
      }
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--cwd' && argv[i + 1]) {
      opts.cwd = path.resolve(argv[++i]);
    }
  }

  return opts;
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
}

function runCli() {
  const opts = parseCliArgs(process.argv.slice(2));

  if (opts.mode === 'lint-history') {
    const result = lintHistory(opts.cwd, opts.range);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else if (result.ok) {
      process.stdout.write(`History lint passed (${result.totalCommits} commits checked).\n`);
    } else {
      const lines = [
        `History lint failed (${result.failures.length}/${result.totalCommits} commits invalid):`,
      ];
      for (const f of result.failures) {
        lines.push(`- ${f.shortSha} ${f.header}`);
        for (const err of f.errors) {
          lines.push(`  [${err.code}] ${err.message}`);
        }
      }
      process.stderr.write(`${lines.join('\n')}\n`);
    }
    process.exit(result.ok ? 0 : 1);
  }

  const tags = loadMilestoneTags(opts.cwd);
  const commits = loadCommitHistory(opts.cwd, {
    filePath: opts.mode === 'path' ? opts.filePath : undefined,
  });
  const knowledgeCommits =
    opts.mode === 'path' ? loadCommitHistory(opts.cwd) : commits;
  const knowledge = computeKnowledgeState(knowledgeCommits);
  const data = { tags, commits, knowledge, cwd: opts.cwd };

  if (opts.mode === 'invariants' || opts.mode === 'decisions') {
    if (opts.json) {
      const source = opts.mode === 'decisions' ? knowledge.decisions : knowledge.invariants;
      const items = source.filter(
        (e) =>
          (opts.includeSuperseded || e.active) && (!opts.scope || matchesScope(e, opts.scope))
      );
      process.stdout.write(`${JSON.stringify({ kind: opts.mode, items }, null, 2)}\n`);
    } else {
      process.stdout.write(
        `${renderKnowledgeLedger(data, {
          kind: opts.mode,
          scope: opts.scope,
          includeSuperseded: opts.includeSuperseded,
        })}\n`
      );
    }
    return;
  }

  if (opts.mode === 'scope' || opts.mode === 'path') {
    if (opts.json) {
      const filteredCommits = opts.scope
        ? commits.filter((c) => matchesScope(c, opts.scope))
        : commits;
      process.stdout.write(
        `${JSON.stringify({ scope: opts.scope, filePath: opts.filePath, commits: filteredCommits, knowledge }, null, 2)}\n`
      );
    } else {
      process.stdout.write(
        `${renderScopedView(data, { scope: opts.scope, filePath: opts.filePath })}\n`
      );
    }
    return;
  }

  // default: brief
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ tags, commitsCount: commits.length, knowledge }, null, 2)}\n`
    );
  } else {
    process.stdout.write(
      `${renderBrief(data, { budget: opts.budget, limit: opts.limit })}\n`
    );
  }
}

if (isMainModule(import.meta.url)) {
  runCli();
}
