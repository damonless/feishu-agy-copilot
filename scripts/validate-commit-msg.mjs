import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_TYPES = Object.freeze([
  'feat',
  'refactor',
  'perf',
  'fix',
  'docs',
  'test',
  'chore',
  'build',
  'ci',
  'revert',
]);

export const TIER2_TYPES = Object.freeze(['feat', 'refactor', 'perf']);

export const ALLOWED_SCOPES = Object.freeze([
  'core',
  'config',
  'store',
  'lark-transport',
  'cards',
  'context',
  'agy',
  'git',
  'actions',
  'watchdog',
  'tooling',
  'multi',
]);

export const PROTOCOL_TRAILERS = Object.freeze([
  'Scopes',
  'Decision',
  'Rejected',
  'Invariant',
  'Supersedes',
  'Breaking',
  'Verify',
  'Refs',
]);

export const PASSTHROUGH_TRAILERS = Object.freeze([
  'Signed-off-by',
  'Co-authored-by',
  'Reviewed-by',
  'Acked-by',
  'Cherry-picked-from',
]);

const ALLOWED_TYPE_SET = new Set(ALLOWED_TYPES);
const TIER2_TYPE_SET = new Set(TIER2_TYPES);
const ALLOWED_SCOPE_SET = new Set(ALLOWED_SCOPES);
const KNOWN_TRAILER_SET = new Set([...PROTOCOL_TRAILERS, ...PASSTHROUGH_TRAILERS]);
const ARCH_TRAILER_SET = new Set(['Decision', 'Rejected', 'Invariant', 'Supersedes']);

const EXEMPT_HEADER_RE = /^(Merge |Revert "|fixup! |squash! |amend! )/;
const SCISSORS_RE = /^# -+ >8 -+$/m;
const TRAILER_LINE_RE = /^([A-Za-z][A-Za-z0-9-]*):\s+(.*)$/;
const HEADER_LOOSE_RE = /^([A-Za-z0-9_-]+)(?:\(([^)]*)\))?(!)?:\s*(.*)$/;
const HEADER_STRICT_RE = /^([a-z]+)\(([a-z0-9-]+)\)(!)?: (?! )(.+)$/;
const ARCH_VALUE_RE = /^\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;
const SUPERSEDES_VALUE_RE = /^(?:([0-9a-f]{7,40})\s+)?\[([a-z0-9][a-z0-9-]{1,47})\]\s+(\S.*)$/;
const PLACEHOLDER_SLOP_RE = /^(?:none|todo|tbd|wip|n\/a|na|tba|pending|\.\.\.|[-?]+)\.?$/i;

function isPlaceholderSlop(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return true;
  return PLACEHOLDER_SLOP_RE.test(trimmed);
}

function isValidVerifyValue(value) {
  const trimmed = String(value ?? '').trim();
  if (!trimmed) return false;
  if (isPlaceholderSlop(trimmed)) return false;

  const naMatch = trimmed.match(/^n\/a(?:\s*\((.*)\))?$/i);
  if (naMatch) {
    const reason = (naMatch[1] ?? '').trim();
    if (!reason || isPlaceholderSlop(reason)) {
      return false;
    }
  }
  return true;
}

/**
 * Parse a raw Git commit message into header, body, and native trailers.
 * @param {string} raw
 * @returns {{ header: string, body: string, trailers: Array<{ key: string, value: string, line: string }> }}
 */
export function parseCommitMessage(raw) {
  let text = String(raw ?? '').replace(/\r\n/g, '\n');

  const scissorsMatch = text.match(SCISSORS_RE);
  if (scissorsMatch && typeof scissorsMatch.index === 'number') {
    text = text.slice(0, scissorsMatch.index);
  }

  const stripped = text
    .split('\n')
    .filter((line) => !line.startsWith('#'))
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/(?:\n[ \t]*)+$/, '');

  if (!stripped.trim()) {
    return { header: '', body: '', trailers: [] };
  }

  const paragraphs = stripped
    .split(/\n\s*\n/)
    .map((p) => p.replace(/^(?:[ \t]*\n)+/, '').replace(/(?:\n[ \t]*)+$/, ''))
    .filter((p) => p.trim().length > 0);

  if (paragraphs.length === 0) {
    return { header: '', body: '', trailers: [] };
  }

  const header = paragraphs[0];
  let trailers = [];
  let body = '';

  if (paragraphs.length >= 2) {
    const lastParagraph = paragraphs[paragraphs.length - 1];
    const nonEmptyLines = lastParagraph
      .split('\n')
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);

    const allTrailerLines =
      nonEmptyLines.length > 0 && nonEmptyLines.every((line) => /^[A-Za-z][A-Za-z0-9-]*:\s+.*$/.test(line));

    if (allTrailerLines) {
      trailers = nonEmptyLines.map((line) => {
        const match = line.match(TRAILER_LINE_RE);
        return {
          key: match[1],
          value: match[2].trim(),
          line,
        };
      });
      body = paragraphs.slice(1, -1).join('\n\n');
    } else {
      body = paragraphs.slice(1).join('\n\n');
    }
  }

  return { header, body, trailers };
}

/**
 * Validate a commit message against the canonical governance protocol.
 * @param {string} raw
 */
export function validateCommitMessage(raw) {
  const { header, body, trailers } = parseCommitMessage(raw);
  const errors = [];

  if (!header) {
    errors.push({
      code: 'header-missing',
      message: 'Commit header is missing.',
      hint: 'Start with `<type>(<scope>)[!]: <subject>` (<= 72 chars).',
    });
    return {
      valid: false,
      exempted: false,
      tier: 1,
      header,
      parsedHeader: null,
      body,
      trailers,
      errors,
    };
  }

  if (!header.includes('\n') && EXEMPT_HEADER_RE.test(header)) {
    return {
      valid: true,
      exempted: true,
      tier: 0,
      header,
      parsedHeader: null,
      body,
      trailers,
      errors: [],
    };
  }

  let parsedHeader = null;

  if (header.includes('\n')) {
    errors.push({
      code: 'header-multiline',
      message: 'Header paragraph must be a single line separated from the body by a blank line.',
      hint: 'Insert a blank line between the subject line and the body.',
    });
  } else {
    if (header.length > 72) {
      errors.push({
        code: 'header-too-long',
        message: `Header is ${header.length} chars (max 72).`,
        hint: 'Shorten the subject to keep the full header <= 72 chars.',
      });
    }

    const strictMatch = header.match(HEADER_STRICT_RE);
    if (strictMatch) {
      const [, type, scope, bang, subject] = strictMatch;
      parsedHeader = {
        type,
        scope,
        breaking: Boolean(bang),
        subject,
      };

      if (!ALLOWED_TYPE_SET.has(type)) {
        errors.push({
          code: 'header-type-invalid',
          message: `Invalid commit type "${type}".`,
          hint: `Allowed types: ${ALLOWED_TYPES.join(', ')}.`,
        });
      }

      if (!ALLOWED_SCOPE_SET.has(scope)) {
        errors.push({
          code: 'header-scope-invalid',
          message: `Unknown scope "${scope}".`,
          hint: `Allowed scopes: ${ALLOWED_SCOPES.join(', ')}.`,
        });
      }

      if (!/^[a-z0-9]/.test(subject)) {
        errors.push({
          code: 'header-subject-case',
          message: 'Subject must start with a lowercase ASCII letter or digit.',
          hint: 'Use imperative lowercase start, e.g. `add retry backoff`.',
        });
      }

      if (subject.endsWith('.')) {
        errors.push({
          code: 'header-subject-period',
          message: 'Subject must not end with a period.',
          hint: 'Remove the trailing `.` from the header.',
        });
      }
    } else {
      const looseMatch = header.match(HEADER_LOOSE_RE);
      if (looseMatch && looseMatch[2] !== undefined) {
        const [, type, scope, bang, subject] = looseMatch;
        parsedHeader = {
          type,
          scope,
          breaking: Boolean(bang),
          subject: subject ?? '',
        };

        if (!ALLOWED_TYPE_SET.has(type)) {
          errors.push({
            code: 'header-type-invalid',
            message: `Invalid commit type "${type}".`,
            hint: `Allowed types: ${ALLOWED_TYPES.join(', ')}.`,
          });
        }
        if (!ALLOWED_SCOPE_SET.has(scope)) {
          errors.push({
            code: 'header-scope-invalid',
            message: `Unknown scope "${scope}".`,
            hint: `Allowed scopes: ${ALLOWED_SCOPES.join(', ')}.`,
          });
        }
        if (!subject || !/^[^ ].*$/.test(subject) || !header.includes(': ')) {
          errors.push({
            code: 'header-format',
            message: 'Header must match `<type>(<scope>)[!]: <subject>` with a single space after `:`.',
            hint: 'Example: `fix(core): guard empty message payload`.',
          });
        } else {
          if (!/^[a-z0-9]/.test(subject)) {
            errors.push({
              code: 'header-subject-case',
              message: 'Subject must start with a lowercase ASCII letter or digit.',
              hint: 'Use imperative lowercase start.',
            });
          }
          if (subject.endsWith('.')) {
            errors.push({
              code: 'header-subject-period',
              message: 'Subject must not end with a period.',
              hint: 'Remove the trailing `.` from the header.',
            });
          }
        }
      } else {
        errors.push({
          code: 'header-format',
          message: 'Header must match `<type>(<scope>)[!]: <subject>`.',
          hint: `Example: \`feat(core): add commit governance validator\`.`,
        });
      }
    }
  }

  const isTier2 = Boolean(
    parsedHeader &&
      (TIER2_TYPE_SET.has(parsedHeader.type) ||
        parsedHeader.scope === 'multi' ||
        parsedHeader.breaking)
  );
  const tier = isTier2 ? 2 : 1;

  // Body validation
  if (!body || !body.trim()) {
    errors.push({
      code: 'body-missing',
      message: 'Commit body is required and must be separated from header and trailers by blank lines.',
      hint: 'Add a `Why: <motivation/root cause>` paragraph.',
    });
  } else {
    const firstBodyLine = body.split('\n')[0];
    if (!/^Why:\s+\S+/.test(firstBodyLine)) {
      errors.push({
        code: 'body-why-missing',
        message: 'First body line must start with `Why: <motivation or root cause>`.',
        hint: 'Explain why this change is needed on the first line of the body.',
      });
    }
  }

  // Trailer validation
  for (const trailer of trailers) {
    if (!KNOWN_TRAILER_SET.has(trailer.key)) {
      errors.push({
        code: 'trailer-key-unknown',
        message: `Unknown trailer key "${trailer.key}".`,
        hint: `Allowed trailers: ${[...PROTOCOL_TRAILERS, ...PASSTHROUGH_TRAILERS].join(', ')}.`,
      });
    }
  }

  const verifyTrailers = trailers.filter((t) => t.key === 'Verify');
  if (verifyTrailers.length === 0) {
    errors.push({
      code: 'trailer-verify-missing',
      message: 'Required `Verify:` trailer is missing.',
      hint: 'Add `Verify: <command + observed result>` or `Verify: n/a (<reason>)`.',
    });
  } else {
    for (const vt of verifyTrailers) {
      if (!isValidVerifyValue(vt.value)) {
        errors.push({
          code: 'trailer-verify-placeholder',
          message: `Invalid Verify trailer value "${vt.value}".`,
          hint: 'Provide command + observed result or `n/a (<reason>)`; placeholders like todo/none/wip/n/a alone are rejected.',
        });
      }
    }
  }

  if (parsedHeader?.scope === 'multi') {
    const scopesTrailers = trailers.filter((t) => t.key === 'Scopes');
    if (scopesTrailers.length === 0) {
      errors.push({
        code: 'trailer-scopes-missing',
        message: 'Commits with scope `multi` require a `Scopes:` trailer.',
        hint: 'Add `Scopes: <scope-a>, <scope-b>` with >= 2 canonical scopes (excluding `multi`).',
      });
    } else {
      for (const st of scopesTrailers) {
        const parts = st.value
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        const invalidParts = parts.filter((s) => s === 'multi' || !ALLOWED_SCOPE_SET.has(s));
        const uniqueValid = new Set(parts.filter((s) => s !== 'multi' && ALLOWED_SCOPE_SET.has(s)));
        if (invalidParts.length > 0 || uniqueValid.size < 2) {
          errors.push({
            code: 'trailer-scopes-invalid',
            message: `Invalid \`Scopes:\` trailer "${st.value}".`,
            hint: 'Provide >= 2 unique canonical scopes separated by commas, excluding `multi`.',
          });
        }
      }
    }
  }

  if (parsedHeader?.breaking) {
    const breakingTrailers = trailers.filter((t) => t.key === 'Breaking');
    if (breakingTrailers.length === 0) {
      errors.push({
        code: 'trailer-breaking-missing',
        message: 'Breaking commits (`!`) require a `Breaking:` trailer.',
        hint: 'Add `Breaking: <migration or compatibility impact>`.',
      });
    } else {
      for (const bt of breakingTrailers) {
        if (isPlaceholderSlop(bt.value)) {
          errors.push({
            code: 'trailer-breaking-placeholder',
            message: `Invalid Breaking trailer value "${bt.value}".`,
            hint: 'Describe the actual breaking change.',
          });
        }
      }
    }
  }

  const archTrailers = trailers.filter((t) => ARCH_TRAILER_SET.has(t.key));
  if (isTier2 && archTrailers.length === 0) {
    errors.push({
      code: 'tier2-trailer-missing',
      message: 'Tier 2 commit (`feat`, `refactor`, `perf`, `!`, or `multi`) requires at least one architectural trailer.',
      hint: 'Add at least one of: `Decision:`, `Rejected:`, `Invariant:`, or `Supersedes:`.',
    });
  }

  for (const at of archTrailers) {
    if (at.key === 'Supersedes') {
      const m = at.value.match(SUPERSEDES_VALUE_RE);
      if (!m) {
        errors.push({
          code: 'trailer-supersedes-format',
          message: `Invalid Supersedes trailer "${at.value}".`,
          hint: 'Format: `Supersedes: [sha] [<kebab-key>] <reason>` (`[sha]` optional, 7-40 hex chars).',
        });
      } else if (isPlaceholderSlop(m[3])) {
        errors.push({
          code: 'trailer-arch-placeholder',
          message: `Placeholder text in Supersedes trailer "${at.value}".`,
          hint: 'Provide a concrete reason after `[<kebab-key>]`.',
        });
      }
    } else {
      const m = at.value.match(ARCH_VALUE_RE);
      if (!m) {
        errors.push({
          code: 'trailer-arch-format',
          message: `Invalid ${at.key} trailer "${at.value}".`,
          hint: `Format: \`${at.key}: [<kebab-key>] <concrete statement>\` (key 2-48 lowercase alnum/hyphens).`,
        });
      } else if (isPlaceholderSlop(m[2])) {
        errors.push({
          code: 'trailer-arch-placeholder',
          message: `Placeholder text in ${at.key} trailer "${at.value}".`,
          hint: 'Provide a non-placeholder statement after `[<kebab-key>]`.',
        });
      }
    }
  }

  return {
    valid: errors.length === 0,
    exempted: false,
    tier,
    header,
    parsedHeader,
    body,
    trailers,
    errors,
  };
}

/**
 * Format a validation result into a concise human-readable report.
 * @param {ReturnType<typeof validateCommitMessage>} result
 * @returns {string}
 */
export function formatValidationReport(result) {
  if (result.valid) {
    if (result.exempted) {
      return `Commit message valid (exempted): ${result.header}`;
    }
    return `Commit message valid (Tier ${result.tier}): ${result.header}`;
  }

  const lines = [
    `Commit message failed validation (${result.errors.length} error${result.errors.length === 1 ? '' : 's'}, Tier ${result.tier}):`,
    '',
  ];

  for (const err of result.errors) {
    lines.push(`- [${err.code}] ${err.message}`);
    if (err.hint) {
      lines.push(`  Hint: ${err.hint}`);
    }
  }

  lines.push('');
  if (result.tier === 2) {
    lines.push('Tier 2 template (ready to paste):');
    lines.push('  feat(core): <imperative lowercase summary>');
    lines.push('');
    lines.push('  Why: <concise motivation or root cause>');
    lines.push('  - <optional key delta>');
    lines.push('');
    lines.push('  Decision: [<kebab-key>] <architectural choice and rationale>');
    lines.push('  Verify: <command + observed result>');
  } else {
    lines.push('Tier 1 template (ready to paste):');
    lines.push('  fix(core): <imperative lowercase summary>');
    lines.push('');
    lines.push('  Why: <concise motivation or root cause>');
    lines.push('  - <optional key delta>');
    lines.push('');
    lines.push('  Verify: <command + observed result | n/a (reason)>');
  }

  return lines.join('\n');
}

function isMainModule(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
}

function runCli() {
  const args = process.argv.slice(2);
  let raw = '';

  if (args.includes('--stdin')) {
    raw = fs.readFileSync(0, 'utf8');
  } else if (args[0]) {
    const filePath = path.resolve(args[0]);
    raw = fs.readFileSync(filePath, 'utf8');
  } else {
    process.stderr.write('Usage: node scripts/validate-commit-msg.mjs <file-path> | --stdin\n');
    process.exit(1);
  }

  const result = validateCommitMessage(raw);
  if (result.valid) {
    process.stdout.write(`${formatValidationReport(result)}\n`);
    process.exit(0);
  } else {
    process.stderr.write(`${formatValidationReport(result)}\n`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  runCli();
}
