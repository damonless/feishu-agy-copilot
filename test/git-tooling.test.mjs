import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_TYPES,
  TIER2_TYPES,
  ALLOWED_SCOPES,
  PROTOCOL_TRAILERS,
  PASSTHROUGH_TRAILERS,
  parseCommitMessage,
  validateCommitMessage,
  formatValidationReport,
} from '../scripts/validate-commit-msg.mjs';
import {
  loadMilestoneTags,
  loadCommitHistory,
  computeKnowledgeState,
  renderBrief,
  renderScopedView,
  renderKnowledgeLedger,
  lintHistory,
} from '../scripts/git-context.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VALIDATOR_PATH = path.join(REPO_ROOT, 'scripts', 'validate-commit-msg.mjs');
const GIT_CONTEXT_PATH = path.join(REPO_ROOT, 'scripts', 'git-context.mjs');
const SETUP_HOOKS_PATH = path.join(REPO_ROOT, 'scripts', 'setup-git-hooks.mjs');
const HOOK_PATH = path.join(REPO_ROOT, '.githooks', 'commit-msg');

const tempDirs = [];

function makeTempDir(prefix = 'git-tooling-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    ...opts,
  });
}

function initTempGitRepo(prefix = 'git-tooling-repo-') {
  const dir = makeTempDir(prefix);
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function commitFile(dir, relPath, content, message, envExtra = {}) {
  const abs = path.join(dir, relPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  git(dir, ['add', relPath]);
  const msgFile = path.join(dir, '.tmp-commit-msg.txt');
  fs.writeFileSync(msgFile, message, 'utf8');
  try {
    git(dir, ['commit', '-F', msgFile], {
      env: { ...process.env, ...envExtra },
    });
  } finally {
    if (fs.existsSync(msgFile)) fs.unlinkSync(msgFile);
  }
  return git(dir, ['rev-parse', 'HEAD']).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('validate-commit-msg protocol', () => {
  it('exports canonical constants', () => {
    assert.deepEqual(ALLOWED_TYPES, [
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
    assert.deepEqual(TIER2_TYPES, ['feat', 'refactor', 'perf']);
    assert.deepEqual(ALLOWED_SCOPES, [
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
    assert.ok(PROTOCOL_TRAILERS.includes('Verify'));
    assert.ok(PASSTHROUGH_TRAILERS.includes('Signed-off-by'));
  });

  it('accepts valid Tier 1 fix and docs messages', () => {
    const fixMsg = [
      'fix(core): guard null session id during dispatch',
      '',
      'Why: empty session ids crashed downstream lookup.',
      '- add early null check before map lookup',
      '',
      'Verify: node --test test/orchestrator.test.mjs -> 12 passed',
    ].join('\n');

    const fixRes = validateCommitMessage(fixMsg);
    assert.equal(fixRes.valid, true);
    assert.equal(fixRes.tier, 1);
    assert.equal(fixRes.errors.length, 0);

    const docsMsg = [
      'docs(tooling): document commit trailer rules',
      '',
      'Why: contributors need clear examples for Tier 2 trailers.',
      '',
      'Verify: n/a (documentation-only update)',
      'Signed-off-by: Test User <test@example.com>',
    ].join('\n');

    const docsRes = validateCommitMessage(docsMsg);
    assert.equal(docsRes.valid, true);
    assert.equal(docsRes.tier, 1);
  });

  it('accepts valid Tier 2 feat, multi-scope, and breaking (!) messages', () => {
    const featMsg = [
      'feat(agy): support structured stream timeouts',
      '',
      'Why: hung subprocesses stalled the worker queue.',
      '- enforce idle deadline and kill child tree',
      '',
      'Decision: [agy-idle-timeout] bound inactivity at 120s instead of fixed wall time',
      'Invariant: [agy-no-orphan-proc] child process groups are terminated on timeout',
      'Verify: node --test test/agy-actions.test.mjs -> all passed',
    ].join('\n');

    const featRes = validateCommitMessage(featMsg);
    assert.equal(featRes.valid, true);
    assert.equal(featRes.tier, 2);

    const multiMsg = [
      'fix(multi): align store and context key normalization',
      '',
      'Why: mismatched case keys caused cache misses across modules.',
      '',
      'Scopes: store, context',
      'Invariant: [normalized-session-keys] all session keys are lowercased before lookup',
      'Verify: node --test test/infra.test.mjs -> passed',
    ].join('\n');

    const multiRes = validateCommitMessage(multiMsg);
    assert.equal(multiRes.valid, true);
    assert.equal(multiRes.tier, 2);

    const breakingMsg = [
      'fix(config)!: require explicit tenant allowlist',
      '',
      'Why: implicit wildcard allowlist posed cross-tenant exposure risk.',
      '',
      'Breaking: deployments without ALLOWED_TENANTS now fail fast on startup',
      'Decision: [strict-tenant-allowlist] fail closed when allowlist env is unset',
      'Verify: node --test test/infra.test.mjs -> passed',
    ].join('\n');

    const breakingRes = validateCommitMessage(breakingMsg);
    assert.equal(breakingRes.valid, true);
    assert.equal(breakingRes.tier, 2);
  });

  it('strips comments, CRLF, and git scissors lines cleanly', () => {
    const raw = [
      'fix(store): handle missing lockfile gracefully\r',
      '\r',
      '# Please enter the commit message for your changes.\r',
      'Why: cold starts have no existing lockfile.\r',
      '\r',
      'Verify: node --test test/infra.test.mjs -> passed\r',
      '# ------------------------ >8 ------------------------\r',
      '# Do not modify or remove the line above.\r',
      'Everything below scissors should be ignored even if invalid!\r',
    ].join('\n');

    const parsed = parseCommitMessage(raw);
    assert.equal(parsed.header, 'fix(store): handle missing lockfile gracefully');
    assert.equal(parsed.body, 'Why: cold starts have no existing lockfile.');
    assert.equal(parsed.trailers.length, 1);
    assert.equal(parsed.trailers[0].key, 'Verify');

    const res = validateCommitMessage(raw);
    assert.equal(res.valid, true);
  });

  it('exempts Merge, Revert, fixup!, squash!, amend! commits', () => {
    for (const hdr of [
      "Merge branch 'feature/x' into main",
      'Revert "feat(core): something"',
      'fixup! fix(core): prior commit',
      'squash! feat(agy): prior commit',
      'amend! docs(tooling): prior commit',
    ]) {
      const res = validateCommitMessage(hdr);
      assert.equal(res.valid, true, `expected exempt for ${hdr}`);
      assert.equal(res.exempted, true);
    }
  });

  it('rejects all invalid commit message cases with specific error codes', () => {
    const cases = [
      {
        name: 'header > 72 chars',
        msg: `fix(core): ${'a'.repeat(65)}\n\nWhy: test\n\nVerify: ok`,
        code: 'header-too-long',
      },
      {
        name: 'uppercase subject',
        msg: 'fix(core): Capitalized subject\n\nWhy: test\n\nVerify: ok',
        code: 'header-subject-case',
      },
      {
        name: 'trailing period',
        msg: 'fix(core): trailing period.\n\nWhy: test\n\nVerify: ok',
        code: 'header-subject-period',
      },
      {
        name: 'invalid type',
        msg: 'wip(core): work in progress\n\nWhy: test\n\nVerify: ok',
        code: 'header-type-invalid',
      },
      {
        name: 'unknown scope',
        msg: 'fix(unknown-mod): bad scope\n\nWhy: test\n\nVerify: ok',
        code: 'header-scope-invalid',
      },
      {
        name: 'multiline header',
        msg: 'fix(core): line one\nline two\n\nWhy: test\n\nVerify: ok',
        code: 'header-multiline',
      },
      {
        name: 'missing body',
        msg: 'fix(core): no body\n\nVerify: ok',
        code: 'body-missing',
      },
      {
        name: 'missing Why:',
        msg: 'fix(core): missing why line\n\nJust some text\n\nVerify: ok',
        code: 'body-why-missing',
      },
      {
        name: 'missing Verify:',
        msg: 'fix(core): missing verify\n\nWhy: broken\n\nRefs: #1',
        code: 'trailer-verify-missing',
      },
      {
        name: 'Verify placeholder slop',
        msg: 'fix(core): placeholder verify\n\nWhy: broken\n\nVerify: todo',
        code: 'trailer-verify-placeholder',
      },
      {
        name: 'Verify n/a alone',
        msg: 'docs(tooling): update readme\n\nWhy: clarity\n\nVerify: n/a',
        code: 'trailer-verify-placeholder',
      },
      {
        name: 'Tier 2 missing arch trailer',
        msg: 'feat(core): add feature\n\nWhy: needed\n\nVerify: npm test -> pass',
        code: 'tier2-trailer-missing',
      },
      {
        name: 'multi missing Scopes:',
        msg: 'fix(multi): cross module\n\nWhy: needed\n\nDecision: [k-1] choice\nVerify: ok',
        code: 'trailer-scopes-missing',
      },
      {
        name: 'multi < 2 scopes',
        msg: 'fix(multi): cross module\n\nWhy: needed\n\nScopes: core\nDecision: [k-1] choice\nVerify: ok',
        code: 'trailer-scopes-invalid',
      },
      {
        name: 'breaking ! missing Breaking:',
        msg: 'fix(core)!: breaking fix\n\nWhy: needed\n\nDecision: [k-1] choice\nVerify: ok',
        code: 'trailer-breaking-missing',
      },
      {
        name: 'missing [kebab-key]',
        msg: 'feat(core): add feature\n\nWhy: needed\n\nDecision: no brackets here\nVerify: ok',
        code: 'trailer-arch-format',
      },
      {
        name: 'unknown trailer key Decisions:',
        msg: 'feat(core): add feature\n\nWhy: needed\n\nDecisions: [k-1] plural key\nVerify: ok',
        code: 'trailer-key-unknown',
      },
    ];

    for (const c of cases) {
      const res = validateCommitMessage(c.msg);
      assert.equal(res.valid, false, `Expected invalid for: ${c.name}`);
      assert.ok(
        res.errors.some((e) => e.code === c.code),
        `Expected error code "${c.code}" for "${c.name}", got: ${JSON.stringify(res.errors)}`
      );
      const report = formatValidationReport(res);
      assert.ok(report.includes(`[${c.code}]`));
    }
  });

  it('runs CLI via --stdin', () => {
    const validMsg = 'fix(core): handle edge case\n\nWhy: avoid crash\n\nVerify: unit test passed\n';
    const out = execFileSync(process.execPath, [VALIDATOR_PATH, '--stdin'], {
      input: validMsg,
      encoding: 'utf8',
    });
    assert.match(out, /valid/i);

    assert.throws(() => {
      execFileSync(process.execPath, [VALIDATOR_PATH, '--stdin'], {
        input: 'bad header',
        encoding: 'utf8',
        stdio: 'pipe',
      });
    });
  });
});

describe('git-context.mjs knowledge ledger and CLI', () => {
  it('tracks tags, invariants, decisions, rejected, supersessions, and lint-history', () => {
    const repo = initTempGitRepo();

    const sha1 = commitFile(
      repo,
      'src/a.mjs',
      'export const a = 1;\n',
      [
        'feat(core): introduce initial event bus',
        '',
        'Why: decouple transport from worker actions.',
        '',
        'Invariant: [single-queue] events are processed sequentially per chat',
        'Decision: [in-memory-bus] use EventEmitter instead of Redis for MVP',
        'Rejected: [redis-streams] rejected due to local deployment overhead',
        'Verify: node --test -> passed',
      ].join('\n')
    );

    git(repo, ['tag', '-a', 'v0.1.0', '-m', 'Milestone 1: Core event bus MVP']);

    const sha2 = commitFile(
      repo,
      'src/b.mjs',
      'export const b = 2;\n',
      [
        'refactor(multi): replace in-memory bus with persistent sqlite queue',
        '',
        'Why: in-memory events were lost on daemon restart.',
        '',
        'Scopes: core, store',
        `Supersedes: ${sha1.slice(0, 7)} [in-memory-bus] replaced by durable sqlite queue`,
        'Decision: [sqlite-queue] persist pending tasks in local sqlite WAL',
        'Verify: node --test -> passed',
      ].join('\n')
    );

    const sha3 = commitFile(
      repo,
      'src/b.mjs',
      'export const b = 3;\n',
      [
        'fix(store): bound sqlite wal checkpoint size',
        '',
        'Why: unbounded WAL growth slowed reads.',
        '',
        'Verify: node --test -> passed',
      ].join('\n')
    );

    const tags = loadMilestoneTags(repo);
    assert.equal(tags.annotated.length, 1);
    assert.equal(tags.annotated[0].name, 'v0.1.0');

    const commits = loadCommitHistory(repo);
    assert.equal(commits.length, 3);

    const knowledge = computeKnowledgeState(commits);
    assert.equal(knowledge.invariants.length, 1);
    assert.equal(knowledge.invariants[0].active, true);

    assert.equal(knowledge.decisions.length, 2);
    const oldDecision = knowledge.decisions.find((d) => d.key === 'in-memory-bus');
    const newDecision = knowledge.decisions.find((d) => d.key === 'sqlite-queue');
    assert.equal(oldDecision.active, false);
    assert.equal(oldDecision.supersededBy.sha, sha2);
    assert.equal(newDecision.active, true);

    const brief = renderBrief({ tags, commits, knowledge });
    assert.match(brief, /v0\.1\.0/);
    assert.match(brief, /single-queue/);
    assert.match(brief, /sqlite-queue/);
    assert.doesNotMatch(brief, /in-memory-bus/);

    const scopedCore = renderScopedView({ tags, commits, knowledge }, { scope: 'core' });
    assert.match(scopedCore, /introduce initial event bus/);
    assert.match(scopedCore, /replace in-memory bus/);
    assert.doesNotMatch(scopedCore, /bound sqlite wal checkpoint size/);

    const pathCommits = loadCommitHistory(repo, { filePath: 'src/b.mjs' });
    assert.equal(pathCommits.length, 2);
    assert.equal(pathCommits[1].sha, sha3);

    const activeLedger = renderKnowledgeLedger(
      { tags, commits, knowledge },
      { kind: 'decisions', includeSuperseded: false }
    );
    assert.match(activeLedger, /sqlite-queue/);
    assert.doesNotMatch(activeLedger, /in-memory-bus/);

    const fullLedger = renderKnowledgeLedger(
      { tags, commits, knowledge },
      { kind: 'decisions', includeSuperseded: true }
    );
    assert.match(fullLedger, /sqlite-queue/);
    assert.match(fullLedger, /in-memory-bus/);
    assert.match(fullLedger, /SUPERSEDED/);

    const lintOk = lintHistory(repo);
    assert.equal(lintOk.ok, true);
    assert.equal(lintOk.totalCommits, 3);

    // Dangling Supersedes SHA should fail lintHistory
    commitFile(
      repo,
      'src/c.mjs',
      'export const c = 4;\n',
      [
        'refactor(core): update queue semantics',
        '',
        'Why: test dangling sha check.',
        '',
        'Supersedes: deadbeef123 [sqlite-queue] nonexistent commit sha',
        'Verify: node --test -> passed',
      ].join('\n')
    );

    const lintFail = lintHistory(repo);
    assert.equal(lintFail.ok, false);
    assert.equal(lintFail.failures.length, 1);
    assert.ok(lintFail.failures[0].errors.some((e) => e.code === 'supersedes-invalid-sha'));

    // CLI checks
    const cliBrief = execFileSync(
      process.execPath,
      [GIT_CONTEXT_PATH, '--cwd', repo, '--invariants', '--include-superseded'],
      { encoding: 'utf8' }
    );
    assert.match(cliBrief, /single-queue/);
  });

  it('handles 300 commits + 10 annotated tags within --budget 8000', () => {
    const repo = initTempGitRepo('git-scale-');

    const chunks = [];
    const totalCommits = 300;
    const baseTs = 1700000000;

    for (let i = 1; i <= totalCommits; i++) {
      const ts = baseTs + i * 60;
      const scope = ALLOWED_SCOPES[i % (ALLOWED_SCOPES.length - 1)];
      let msg;
      if (i % 30 === 0) {
        msg = [
          `feat(${scope}): milestone feature batch ${i}`,
          '',
          `Why: deliver planned architectural batch ${i} with full persistence guarantees.`,
          '',
          `Decision: [batch-dec-${i}] adopt strategy ${i} for subsystem ${scope} throughput`,
          `Invariant: [batch-inv-${i}] subsystem ${scope} invariant ${i} remains preserved`,
          'Verify: node --test -> all passed',
        ].join('\n');
      } else if (i === 95) {
        msg = [
          `refactor(${scope}): retire earlier batch-inv-30`,
          '',
          'Why: batch 30 invariant was replaced by stronger batch 90 guarantee.',
          '',
          'Supersedes: [batch-inv-30] replaced by unified invariant in batch 90',
          'Verify: node --test -> all passed',
        ].join('\n');
      } else {
        msg = [
          `fix(${scope}): resolve edge case number ${i}`,
          '',
          `Why: prevent regression ${i} under concurrent load.`,
          '',
          'Verify: node --test -> passed',
        ].join('\n');
      }

      const msgBuf = Buffer.from(msg, 'utf8');
      const fileBuf = Buffer.from(`commit=${i}\n`, 'utf8');

      chunks.push(`commit refs/heads/main\n`);
      chunks.push(`mark :${i}\n`);
      chunks.push(`author Test <test@example.com> ${ts} +0000\n`);
      chunks.push(`committer Test <test@example.com> ${ts} +0000\n`);
      chunks.push(`data ${msgBuf.length}\n`);
      chunks.push(msg);
      chunks.push('\n');
      if (i > 1) {
        chunks.push(`from :${i - 1}\n`);
      }
      chunks.push('M 100644 inline app.txt\n');
      chunks.push(`data ${fileBuf.length}\n`);
      chunks.push(`commit=${i}\n`);
      chunks.push('\n');

      if (i % 30 === 0) {
        const tagNum = i / 30;
        const tagMsg = `Milestone v0.${tagNum}.0\n\nSummary for milestone epoch ${tagNum} at commit ${i}.`;
        const tagBuf = Buffer.from(tagMsg, 'utf8');
        chunks.push(`tag v0.${tagNum}.0\n`);
        chunks.push(`from :${i}\n`);
        chunks.push(`tagger Test <test@example.com> ${ts + 1} +0000\n`);
        chunks.push(`data ${tagBuf.length}\n`);
        chunks.push(tagMsg);
        chunks.push('\n');
      }
    }

    execFileSync('git', ['fast-import', '--quiet'], {
      cwd: repo,
      input: chunks.join(''),
      encoding: 'utf8',
    });

    const startMs = Date.now();
    const brief = execFileSync(
      process.execPath,
      [GIT_CONTEXT_PATH, '--cwd', repo, '--brief', '--budget', '8000'],
      { encoding: 'utf8' }
    );
    const elapsedMs = Date.now() - startMs;

    assert.ok(brief.length <= 8000, `Expected brief <= 8000 chars, got ${brief.length}`);
    assert.match(brief, /v0\.10\.0/);
    assert.match(brief, /Summary for milestone epoch 10/);
    assert.doesNotMatch(brief, /\[batch-inv-30\]/);
    assert.match(brief, /1 retired/);
    assert.ok(elapsedMs < 10000, `Expected fast execution, took ${elapsedMs}ms`);
  });
});

describe('live .githooks/commit-msg and setup-git-hooks.mjs', () => {
  it('.githooks/commit-msg uses pure LF line endings (no CR bytes)', () => {
    const buf = fs.readFileSync(HOOK_PATH);
    assert.equal(buf.includes(0x0d), false, '.githooks/commit-msg must not contain \\r');
  });

  it('setup-git-hooks.mjs configures local git hooksPath and commit.template', () => {
    const repo = initTempGitRepo('git-setup-');
    execFileSync(process.execPath, [SETUP_HOOKS_PATH, '--cwd', repo], {
      encoding: 'utf8',
    });
    assert.equal(git(repo, ['config', '--local', '--get', 'core.hooksPath']).trim(), '.githooks');
    assert.equal(git(repo, ['config', '--local', '--get', 'commit.template']).trim(), '.gitmessage');
  });

  it('enforces protocol in a live git commit via .githooks/commit-msg', () => {
    const repo = initTempGitRepo('git-live-hook-');

    // Stage repo's hook & validator into temp repo so git rev-parse --show-toplevel resolves locally
    fs.mkdirSync(path.join(repo, '.githooks'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
    fs.copyFileSync(HOOK_PATH, path.join(repo, '.githooks', 'commit-msg'));
    fs.copyFileSync(VALIDATOR_PATH, path.join(repo, 'scripts', 'validate-commit-msg.mjs'));
    if (process.platform !== 'win32') {
      fs.chmodSync(path.join(repo, '.githooks', 'commit-msg'), 0o755);
    }

    git(repo, ['config', '--local', 'core.hooksPath', '.githooks']);

    fs.writeFileSync(path.join(repo, 'index.js'), 'console.log(1);\n', 'utf8');
    git(repo, ['add', 'index.js']);

    // Invalid commit message must be rejected by the commit-msg hook
    assert.throws(() => {
      git(repo, ['commit', '-m', 'Bad commit message without format']);
    });

    // Valid commit message must succeed
    const validMsg = [
      'feat(core): add initial entrypoint',
      '',
      'Why: bootstrap project runtime.',
      '',
      'Decision: [esm-entry] use native ESM entrypoint',
      'Verify: node --test -> passed',
    ].join('\n');
    git(repo, ['commit', '-m', validMsg]);

    const logSubject = git(repo, ['log', '-1', '--pretty=%s']).trim();
    assert.equal(logSubject, 'feat(core): add initial entrypoint');
  });
});

describe('Batch 3 onboarding, smoke-check hardening, zero-hardcode, and HTML manual verification', () => {
  it('eliminates C:\\Users\\Administrator hardcoding and deprecated autostart scripts', () => {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, 'scripts', 'install-autostart.ps1')),
      false,
      'deprecated install-autostart.ps1 must be removed'
    );
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, 'scripts', 'uninstall-autostart.ps1')),
      false,
      'deprecated uninstall-autostart.ps1 must be removed'
    );

    const filesToCheck = [
      'src/agy/runner.mjs',
      'src/lark/cli.mjs',
      'scripts/feishu-watchdog-launcher.vbs',
      'scripts/install-watchdog.ps1',
      'scripts/uninstall-watchdog.ps1',
      'scripts/smoke-check.mjs',
      'scripts/init.mjs',
      'scripts/auth-login.mjs',
      'config/repos.example.json',
      'README.md',
      'docs/Joey-Copilot-产品设计说明书.html',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.equal(
        /C:\\Users\\Administrator/i.test(content),
        false,
        `Found hardcoded C:\\Users\\Administrator path in ${rel}`
      );
    }

    const uninstallPs = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'uninstall-watchdog.ps1'),
      'utf8'
    );
    assert.ok(uninstallPs.includes('watchdog.pipeName'), 'uninstall-watchdog.ps1 must read pipeName dynamically');

    const vbs = fs.readFileSync(
      path.join(REPO_ROOT, 'scripts', 'feishu-watchdog-launcher.vbs'),
      'utf8'
    );
    assert.ok(vbs.includes('launcher-error.log'), 'VBS launcher must log startup errors');
  });

  it('validates interactive init.mjs helpers and smoke-check.mjs missing/placeholder short-circuit', async () => {
    const {
      validateConfigAnswers,
      buildConfigFromAnswers,
      isPlaceholderValue,
    } = await import('../scripts/init.mjs');
    const {
      checkConfigFileHealth,
      hasTemplatePlaceholder,
    } = await import('../scripts/smoke-check.mjs');

    assert.equal(isPlaceholderValue('ou_your_open_id'), true);
    assert.equal(isPlaceholderValue('cli_your_app_id'), true);
    assert.equal(isPlaceholderValue('ou_real_12345'), false);

    const badErrors = validateConfigAnswers({
      ownerOpenId: 'ou_your_open_id',
      appId: 'cli_your_app_id',
      repos: [],
    });
    assert.ok(badErrors.length >= 3);

    const goodAnswers = {
      ownerOpenId: 'ou_real_owner_1',
      appId: 'cli_real_app_1',
      appSecret: 'sec_123',
      repos: [
        { id: 'r1', label: 'Repo 1', kind: 'code', path: 'D:\\RealCode\\r1', projectSubdir: '.', hint: 'Firmware' },
        { id: 'kb1', label: 'KB 1', kind: 'knowledge', path: 'D:\\RealDocs\\kb1', hint: 'Docs' },
      ],
    };
    assert.deepEqual(validateConfigAnswers(goodAnswers), []);
    const built = buildConfigFromAnswers(goodAnswers);
    assert.equal(built.repos[0].kind, 'code');
    assert.equal(built.repos[0].projectSubdir, '.');
    assert.equal(built.repos[1].kind, 'knowledge');
    assert.equal('projectSubdir' in built.repos[1], false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-smoke-check-'));
    try {
      const missingRes = checkConfigFileHealth(path.join(tmpDir, 'nonexistent.json'));
      assert.equal(missingRes.ok, false);
      assert.equal(missingRes.missing, true);
      assert.ok(missingRes.fix.includes('npm.cmd run setup'));

      const placeholderCfgPath = path.join(tmpDir, 'placeholder.json');
      fs.writeFileSync(
        placeholderCfgPath,
        JSON.stringify({
          ownerOpenId: 'ou_your_open_id',
          appId: 'cli_your_app_id',
          repos: [{ id: 'r1', path: 'D:\\Code\\ups-1-3k', hint: 'demo' }],
        }),
        'utf8'
      );
      const phRes = checkConfigFileHealth(placeholderCfgPath);
      assert.equal(phRes.ok, false);
      assert.equal(phRes.missing, false);
      assert.ok(phRes.detail.includes('占位符'));
      assert.ok(hasTemplatePlaceholder(phRes.config).length >= 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifies refactored HTML manual satisfies all 6 UX/CSS/JS requirements', () => {
    const html = fs.readFileSync(
      path.join(REPO_ROOT, 'docs', 'Joey-Copilot-产品设计说明书.html'),
      'utf8'
    );
    // 1. Dual-role toggle
    assert.ok(html.includes('data-role="daily"'));
    assert.ok(html.includes('data-role="ops"'));
    // 2. Zero inline style= and zero rowspan
    assert.equal(/\sstyle\s*=/i.test(html), false, 'HTML manual must not contain inline style= attributes');
    assert.equal(/\srowspan\s*=/i.test(html), false, 'HTML manual must not contain rowspan attributes');
    // 3. Search collapses hero, multi-term highlight, chips, keyboard shortcuts
    assert.ok(html.includes('body.searching .hero'));
    assert.ok(html.includes('mark.hl'));
    assert.ok(html.includes('class="search-chip"'));
    assert.ok(html.includes("ev.key.toLowerCase() === 'k'"));
    // 4. Bottom-of-page TOC highlight
    assert.ok(html.includes('window.innerHeight + window.scrollY'));
    // 5. Mobile drawer & 1-click copy buttons for menu_* and npm.cmd
    assert.ok(html.includes('id="mobileMenuBtn"'));
    assert.ok(html.includes('id="drawerBackdrop"'));
    assert.ok(html.includes('data-copy="menu_lookup_colleague"'));
    assert.ok(html.includes('data-copy="npm.cmd run setup"'));
    assert.ok(html.includes('data-copy="npm.cmd run auth:login"'));
    // 6. Mock card 示意图 label & print light hero
    assert.ok(html.includes('示意图'));
    assert.ok(html.includes('@media print'));
    assert.ok(html.includes('knowledge'));
    // 7. Accuracy & UX regressions: 5s startup auth delay, no leaked markdown backticks in prose,
    //    cross-role TOC click, scrollY > 0 guard, and file:/// clipboard fallback
    assert.ok(html.includes('服务启动 5 秒后'));
    assert.equal(html.includes('服务启动 15 秒后'), false);
    assert.equal(html.includes('`.xlsx`'), false);
    assert.equal(html.includes('`git switch`'), false);
    assert.ok(html.includes('targetRole && targetRole !== currentRole'));
    assert.ok(html.includes('window.scrollY > 0'));
    assert.ok(html.includes("document.execCommand('copy')"));
  });

  it('rejects placeholder appSecret in init.mjs and smoke-check.mjs', async () => {
    const { validateConfigAnswers } = await import('../scripts/init.mjs');
    const { hasTemplatePlaceholder } = await import('../scripts/smoke-check.mjs');

    const errs = validateConfigAnswers({
      ownerOpenId: 'ou_real_owner_1',
      appId: 'cli_real_app_1',
      appSecret: 'your_app_secret',
      repos: [{ id: 'R1', path: 'E:\\Code\\R1', hint: '固件' }],
    });
    assert.ok(errs.some((e) => e.includes('appSecret')));
    assert.ok(
      hasTemplatePlaceholder({
        ownerOpenId: 'ou_real_owner_1',
        appId: 'cli_real_app_1',
        appSecret: 'your_secret_value',
        repos: [],
      }).some((h) => h.startsWith('appSecret='))
    );
  });
});
