import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import {
  createDetachedWorktree,
  createGitBranchManager,
  cleanupOrphanWorktrees,
  formatBranchOptionLabel,
  isSafeGitRef,
  listRepoBranches,
  rankBranchCandidates,
  removeDetachedWorktree,
  resolveManualBranchInput,
} from '../src/git/branches.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'feishu-git-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args, envExtra = {}) {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Committer',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      ...envExtra,
    },
  }).trim();
}

function commitFile(repoDir, fileName, content, message, isoDate) {
  fs.writeFileSync(path.join(repoDir, fileName), content, 'utf8');
  git(repoDir, ['add', fileName]);
  const dateEnv = isoDate
    ? { GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate }
    : {};
  git(repoDir, ['commit', '-m', message], dateEnv);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function setupRepoWithRemote() {
  const baseDir = makeTempDir('feishu-git-suite-');
  const remoteDir = path.join(baseDir, 'remote.git');
  const mainRepoDir = path.join(baseDir, 'main-repo');
  const secondaryWtDir = path.join(baseDir, 'secondary-wt');
  const ephemeralRoot = path.join(baseDir, 'ephemeral-wt');

  fs.mkdirSync(remoteDir, { recursive: true });
  git(remoteDir, ['init', '--bare']);

  git(baseDir, ['init', '-b', 'main', mainRepoDir]);
  commitFile(mainRepoDir, 'version.txt', 'base-v1\n', 'initial commit', '2026-10-01T10:00:00Z');
  git(mainRepoDir, ['remote', 'add', 'origin', remoteDir]);
  git(mainRepoDir, ['push', '-u', 'origin', 'main']);

  // Create origin/HEAD symref on remote & local remote-tracking ref
  git(remoteDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(mainRepoDir, ['remote', 'set-head', 'origin', 'main']);

  // Branch 1: Chinese name, synced local + origin
  git(mainRepoDir, ['checkout', '-b', 'Dev_6KU_Para_天科纳能_GTH']);
  commitFile(mainRepoDir, 'paygo.c', '// 天科纳能 PAYGO\n', 'add paygo', '2026-11-10T10:00:00Z');
  git(mainRepoDir, ['push', '-u', 'origin', 'Dev_6KU_Para_天科纳能_GTH']);

  // Branch 2: Ampersand name, secondary worktree checked out, synced
  git(mainRepoDir, ['checkout', '-b', 'Debug_Voice&PF1.0', 'main']);
  commitFile(mainRepoDir, 'voice.c', '// voice & pf\n', 'add voice', '2026-11-12T10:00:00Z');
  git(mainRepoDir, ['push', '-u', 'origin', 'Debug_Voice&PF1.0']);

  // Branch 3: Diverged local vs origin
  git(mainRepoDir, ['checkout', '-b', 'Dev_Diverged_Branch', 'main']);
  commitFile(mainRepoDir, 'div.c', 'remote-v1\n', 'remote version', '2026-11-05T10:00:00Z');
  git(mainRepoDir, ['push', '-u', 'origin', 'Dev_Diverged_Branch']);
  commitFile(mainRepoDir, 'div.c', 'local-v2\n', 'local ahead commit', '2026-11-15T10:00:00Z');

  // Branch 4: Origin-only branch (push then delete local)
  git(mainRepoDir, ['checkout', '-b', 'Dev_Origin_Only', 'main']);
  commitFile(mainRepoDir, 'orig.c', 'origin-only\n', 'origin only commit', '2026-11-08T10:00:00Z');
  git(mainRepoDir, ['push', '-u', 'origin', 'Dev_Origin_Only']);

  // Switch primary repo back to main before deleting Dev_Origin_Only & adding secondary worktree
  git(mainRepoDir, ['checkout', 'main']);
  git(mainRepoDir, ['branch', '-D', 'Dev_Origin_Only']);

  // Secondary user worktree on Debug_Voice&PF1.0
  git(mainRepoDir, ['worktree', 'add', secondaryWtDir, 'Debug_Voice&PF1.0']);

  return { baseDir, remoteDir, mainRepoDir, secondaryWtDir, ephemeralRoot };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
});

describe('isSafeGitRef', () => {
  it('accepts valid local/origin branch refs including CJK and ampersands, and rejects unsafe refs', () => {
    assert.equal(isSafeGitRef('refs/heads/main'), true);
    assert.equal(isSafeGitRef('refs/heads/Dev_6KU_Para_天科纳能_GTH'), true);
    assert.equal(isSafeGitRef('refs/heads/Debug_Voice&PF1.0'), true);
    assert.equal(isSafeGitRef('refs/remotes/origin/feature/sub-1'), true);

    assert.equal(isSafeGitRef('refs/remotes/origin/HEAD'), false);
    assert.equal(isSafeGitRef('main'), false);
    assert.equal(isSafeGitRef('refs/tags/v1.0'), false);
    assert.equal(isSafeGitRef('refs/heads/'), false);
    assert.equal(isSafeGitRef('refs/heads//bad'), false);
    assert.equal(isSafeGitRef('refs/heads/bad/'), false);
    assert.equal(isSafeGitRef('refs/heads/.hidden'), false);
    assert.equal(isSafeGitRef('refs/heads/a..b'), false);
    assert.equal(isSafeGitRef('refs/heads/a.lock'), false);
    assert.equal(isSafeGitRef('refs/heads/a.'), false);
    assert.equal(isSafeGitRef('refs/heads/a b'), false);
    assert.equal(isSafeGitRef('refs/heads/a\x00b'), false);
    assert.equal(isSafeGitRef('refs/heads/a~1'), false);
    assert.equal(isSafeGitRef('refs/heads/a^1'), false);
    assert.equal(isSafeGitRef('refs/heads/a:b'), false);
    assert.equal(isSafeGitRef('refs/heads/a?b'), false);
    assert.equal(isSafeGitRef('refs/heads/a*b'), false);
    assert.equal(isSafeGitRef('refs/heads/a[b'), false);
    assert.equal(isSafeGitRef('refs/heads/a\\b'), false);
    assert.equal(isSafeGitRef('refs/heads/-flag'), false);
  });
});

describe('listRepoBranches & formatBranchOptionLabel', () => {
  it('handles CJK/ampersand names, origin/HEAD filtering, SHA dedup vs divergence, and secondary worktrees', async () => {
    const { mainRepoDir } = setupRepoWithRemote();
    const branches = await listRepoBranches(mainRepoDir);

    // origin/HEAD must be filtered out
    assert.equal(branches.some((b) => b.ref === 'refs/remotes/origin/HEAD'), false);

    // Synced Chinese branch deduplicated into 1 entry
    const cjkMatches = branches.filter((b) => b.shortName === 'Dev_6KU_Para_天科纳能_GTH');
    assert.equal(cjkMatches.length, 1);
    assert.equal(cjkMatches[0].source, 'local+origin');
    assert.equal(cjkMatches[0].hasDivergedPeer, false);
    assert.equal(cjkMatches[0].ref, 'refs/heads/Dev_6KU_Para_天科纳能_GTH');
    assert.equal(cjkMatches[0].isCheckedOut, false);

    // Secondary user worktree branch detected as isCheckedOut: true
    const voiceMatches = branches.filter((b) => b.shortName === 'Debug_Voice&PF1.0');
    assert.equal(voiceMatches.length, 1);
    assert.equal(voiceMatches[0].isCheckedOut, true);
    assert.equal(voiceMatches[0].source, 'local+origin');

    // Primary worktree branch also detected as isCheckedOut: true
    const mainBranch = branches.find((b) => b.shortName === 'main');
    assert.ok(mainBranch);
    assert.equal(mainBranch.isCheckedOut, true);

    // Diverged branch keeps BOTH local and origin entries with hasDivergedPeer: true
    const diverged = branches.filter((b) => b.shortName === 'Dev_Diverged_Branch');
    assert.equal(diverged.length, 2);
    const divLocal = diverged.find((b) => b.source === 'local');
    const divOrigin = diverged.find((b) => b.source === 'origin');
    assert.ok(divLocal);
    assert.ok(divOrigin);
    assert.equal(divLocal.hasDivergedPeer, true);
    assert.equal(divLocal.ref, 'refs/heads/Dev_Diverged_Branch');
    assert.equal(divLocal.refShort, 'Dev_Diverged_Branch');
    assert.equal(divOrigin.hasDivergedPeer, true);
    assert.equal(divOrigin.ref, 'refs/remotes/origin/Dev_Diverged_Branch');
    assert.equal(divOrigin.refShort, 'origin/Dev_Diverged_Branch');
    assert.notEqual(divLocal.fullSha, divOrigin.fullSha);

    // Origin-only branch
    const originOnly = branches.find((b) => b.shortName === 'Dev_Origin_Only');
    assert.ok(originOnly);
    assert.equal(originOnly.source, 'origin');
    assert.equal(originOnly.hasDivergedPeer, false);
    assert.equal(originOnly.refShort, 'origin/Dev_Origin_Only');

    // Sorted descending by committerUnix
    for (let i = 1; i < branches.length; i += 1) {
      assert.ok(branches[i - 1].committerUnix >= branches[i].committerUnix);
    }

    // Label formatting checks
    const labelMatched = formatBranchOptionLabel(cjkMatches[0], { matchedHint: true });
    assert.ok(labelMatched.startsWith('★ '));
    assert.ok(labelMatched.includes('Dev_6KU_Para_天科纳能_GTH'));
    assert.ok(labelMatched.includes('(11-10)'));
    assert.ok(Array.from(labelMatched).length <= 64);

    const labelWt = formatBranchOptionLabel(voiceMatches[0]);
    assert.ok(labelWt.startsWith('[工作区] '));

    const labelDivLocal = formatBranchOptionLabel(divLocal);
    assert.ok(labelDivLocal.includes(`[本地@${divLocal.shortSha}]`));

    const labelDivOrigin = formatBranchOptionLabel(divOrigin);
    assert.ok(labelDivOrigin.includes(`origin/Dev_Diverged_Branch [@${divOrigin.shortSha}]`));

    const longBranch = {
      shortName: 'Dev_Extremely_Long_Customer_Firmware_Customization_Branch_Name_2026_V99',
      refShort: 'Dev_Extremely_Long_Customer_Firmware_Customization_Branch_Name_2026_V99',
      source: 'local',
      hasDivergedPeer: false,
      isCheckedOut: true,
      shortSha: 'abcdef1',
      committerDate: '2026-11-20',
    };
    const truncated = formatBranchOptionLabel(longBranch);
    assert.ok(Array.from(truncated).length <= 64);
    assert.ok(truncated.endsWith('(11-20)'));
  });
});

describe('rankBranchCandidates & resolveManualBranchInput', () => {
  it('ranks candidates accurately and guards auto-selection against ambiguity and weak context', async () => {
    const { mainRepoDir } = setupRepoWithRemote();
    const branches = await listRepoBranches(mainRepoDir);

    // 1. Exact hint auto-selection
    const exactRes = rankBranchCandidates(branches, {
      branchHints: ['Dev_6KU_Para_天科纳能_GTH'],
    });
    assert.equal(exactRes.autoSelectedRef, 'refs/heads/Dev_6KU_Para_天科纳能_GTH');
    assert.equal(exactRes.options[0].value, 'refs/heads/Dev_6KU_Para_天科纳能_GTH');
    assert.ok(exactRes.options[0].text.startsWith('★ '));

    // 2. Strong single-hint substring auto-selection
    const singleHintRes = rankBranchCandidates(branches, {
      branchHints: ['天科纳能'],
    });
    assert.equal(singleHintRes.autoSelectedRef, 'refs/heads/Dev_6KU_Para_天科纳能_GTH');
    assert.equal(singleHintRes.matchedCount, 1);

    // 3. Zero match leaves autoSelectedRef === ''
    const zeroRes = rankBranchCandidates(branches, {
      branchHints: ['NonExistentCustomerXYZ'],
    });
    assert.equal(zeroRes.autoSelectedRef, '');
    assert.equal(zeroRes.matchedCount, 0);

    // 4. >=2 ambiguous matches (e.g. diverged local+origin matching same shortName) leaves autoSelectedRef === ''
    const divergedAmbig = rankBranchCandidates(branches, {
      branchHints: ['Dev_Diverged_Branch'],
    });
    assert.equal(divergedAmbig.autoSelectedRef, '');
    assert.equal(divergedAmbig.matchedCount, 2);

    // Explicit origin/... disambiguates diverged exact match
    const divergedOriginExact = rankBranchCandidates(branches, {
      branchHints: ['origin/Dev_Diverged_Branch'],
    });
    assert.equal(divergedOriginExact.autoSelectedRef, 'refs/remotes/origin/Dev_Diverged_Branch');

    // 5. Multiple distinct branches matching substring hint -> ambiguous, no auto-select
    const multiSub = rankBranchCandidates(branches, {
      branchHints: ['Dev_'],
    });
    assert.equal(multiSub.autoSelectedRef, '');
    assert.ok(multiSub.matchedCount >= 2);

    // 6. contextText weak match boosts rank but MUST NOT auto-select
    const ctxOnly = rankBranchCandidates(branches, {
      branchHints: [],
      contextText: '客户反馈 Dev_Origin_Only 分支有问题',
    });
    assert.equal(ctxOnly.autoSelectedRef, '');
    assert.equal(ctxOnly.matchedCount, 0);
    assert.equal(ctxOnly.options[0].value, 'refs/remotes/origin/Dev_Origin_Only');
  });

  it('resolves manual branch queries safely across exact, unique, ambiguous, not_found, and invalid inputs', async () => {
    const { mainRepoDir } = setupRepoWithRemote();
    const branches = await listRepoBranches(mainRepoDir);

    assert.equal(resolveManualBranchInput(branches, '   ').status, 'empty');

    const exact = resolveManualBranchInput(branches, 'debug_voice&pf1.0');
    assert.equal(exact.status, 'exact');
    assert.equal(exact.branch.shortName, 'Debug_Voice&PF1.0');

    const unique = resolveManualBranchInput(branches, '6ku 天科纳能');
    assert.equal(unique.status, 'unique');
    assert.equal(unique.branch.shortName, 'Dev_6KU_Para_天科纳能_GTH');

    const ambigSub = resolveManualBranchInput(branches, 'Dev_');
    assert.equal(ambigSub.status, 'ambiguous');
    assert.ok(ambigSub.totalMatches >= 2);

    const ambigDiverged = resolveManualBranchInput(branches, 'Dev_Diverged_Branch');
    assert.equal(ambigDiverged.status, 'ambiguous');
    assert.equal(ambigDiverged.totalMatches, 2);

    const exactOriginDiverged = resolveManualBranchInput(branches, 'origin/Dev_Diverged_Branch');
    assert.equal(exactOriginDiverged.status, 'exact');
    assert.equal(exactOriginDiverged.branch.ref, 'refs/remotes/origin/Dev_Diverged_Branch');

    const notFound = resolveManualBranchInput(branches, 'does_not_exist_123');
    assert.equal(notFound.status, 'not_found');

    assert.equal(resolveManualBranchInput(branches, '--exec=evil').status, 'invalid');
    assert.equal(resolveManualBranchInput(branches, 'foo..bar').status, 'invalid');
    assert.equal(resolveManualBranchInput(branches, 'bad\x07ctrl').status, 'invalid');
  });
});

describe('detached worktrees & orphan cleanup', () => {
  it('isolates detached worktree from dirty primary edits, cleans up safely, and enforces root boundary', async () => {
    const { baseDir, mainRepoDir, secondaryWtDir, ephemeralRoot } = setupRepoWithRemote();
    const manager = createGitBranchManager({ ephemeralRoot });

    // Dirty uncommitted edits in primary worktree on checked-out branch `main`
    const trackedPath = path.join(mainRepoDir, 'version.txt');
    const untrackedPath = path.join(mainRepoDir, 'dirty-untracked.tmp');
    fs.writeFileSync(trackedPath, 'DIRTY_LOCAL_EDIT\n', 'utf8');
    fs.writeFileSync(untrackedPath, 'untracked-secret\n', 'utf8');

    const created = await manager.createDetachedWorktree({
      repoPath: mainRepoDir,
      repoId: 'INV3KU',
      caseId: 'case_123456',
      branchRef: 'refs/heads/main',
    });

    try {
      assert.ok(fs.existsSync(created.worktreePath));
      assert.equal(path.dirname(created.worktreePath), path.resolve(ephemeralRoot));
      // Detached worktree must see ONLY committed snapshot, NOT dirty edits
      assert.equal(
        fs.readFileSync(path.join(created.worktreePath, 'version.txt'), 'utf8').replace(/\r\n/g, '\n'),
        'base-v1\n'
      );
      assert.equal(fs.existsSync(path.join(created.worktreePath, 'dirty-untracked.tmp')), false);

      // Primary worktree dirty edits must remain untouched
      assert.equal(fs.readFileSync(trackedPath, 'utf8'), 'DIRTY_LOCAL_EDIT\n');
      assert.equal(fs.readFileSync(untrackedPath, 'utf8'), 'untracked-secret\n');
    } finally {
      await manager.removeDetachedWorktree({
        repoPath: mainRepoDir,
        worktreePath: created.worktreePath,
      });
    }

    assert.equal(fs.existsSync(created.worktreePath), false);

    // Boundary safety: removeDetachedWorktree must reject paths outside or equal to ephemeralRoot
    await assert.rejects(
      () =>
        removeDetachedWorktree({
          repoPath: mainRepoDir,
          worktreePath: ephemeralRoot,
          ephemeralRoot,
        }),
      /outside ephemeral worktree root/
    );
    await assert.rejects(
      () =>
        removeDetachedWorktree({
          repoPath: mainRepoDir,
          worktreePath: secondaryWtDir,
          ephemeralRoot,
        }),
      /outside ephemeral worktree root/
    );
    await assert.rejects(
      () =>
        removeDetachedWorktree({
          repoPath: mainRepoDir,
          worktreePath: path.join(baseDir, 'ephemeral-wt-sibling'),
          ephemeralRoot,
        }),
      /outside ephemeral worktree root/
    );

    // cleanupOrphanWorktrees removes ONLY entries inside ephemeralRoot, leaving secondary user worktrees intact
    const orphanDir = path.join(ephemeralRoot, 'orphan-1234');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'stale.txt'), 'stale', 'utf8');

    const cleanupRes = await cleanupOrphanWorktrees([{ id: 'INV3KU', path: mainRepoDir }], {
      ephemeralRoot,
    });
    assert.equal(cleanupRes.removedEntries.length, 1);
    assert.equal(fs.existsSync(orphanDir), false);
    assert.equal(fs.existsSync(secondaryWtDir), true);
    assert.equal(fs.existsSync(path.join(secondaryWtDir, 'voice.c')), true);
  });
});

function createDeferredGitSpawn(onSpawn) {
  const pending = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    const entry = { bin, args, opts, child };
    pending.push(entry);
    onSpawn?.(entry, pending);
    return child;
  };
  return { spawnFn, pending };
}

describe('createGitBranchManager caching, parallelization, dedup, and prewarm', () => {
  it('spawns worktree and for-each-ref in parallel, caches repeated calls, and dedups concurrent in-flight calls', async () => {
    const { spawnFn, pending } = createDeferredGitSpawn();
    const manager = createGitBranchManager({ spawnFn, branchCacheTtlMs: 60000 });

    const p1 = manager.listRepoBranches('C:\\fake\\repo-a');
    const p2 = manager.listRepoBranches('C:\\fake\\repo-a');

    // Both worktree and for-each-ref must launch in parallel before either closes,
    // and the second concurrent caller must dedup onto the single in-flight pair.
    assert.equal(pending.length, 2);
    assert.ok(pending[0].args.includes('worktree'));
    assert.ok(pending[1].args.includes('for-each-ref'));

    pending[0].child.stdout.emit('data', 'worktree C:/fake/repo-a\nbranch refs/heads/main\n');
    pending[0].child.emit('close', 0);
    pending[1].child.stdout.emit(
      'data',
      'refs/heads/main\tmain\tabc1234\tabc1234000000000000000000000000000000000\t1700000000\t2026-11-24\n'
    );
    pending[1].child.emit('close', 0);

    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(res1.length, 1);
    assert.equal(res1[0].shortName, 'main');
    assert.equal(res1[0].isCheckedOut, true);
    assert.deepEqual(res2, res1);
    assert.notEqual(res1, res2);

    // Mutating returned array must not pollute cache
    res1.push({ shortName: 'mutated' });

    // Cached hit triggers 0 git spawns
    const res3 = await manager.listRepoBranches('C:\\fake\\repo-a');
    assert.equal(pending.length, 2);
    assert.equal(res3.length, 1);
    assert.equal(res3[0].shortName, 'main');
  });

  it('forces fresh git scan on bypassCache, invalidateBranchCache, and branchCacheTtlMs=0', async () => {
    const { mainRepoDir } = setupRepoWithRemote();
    let spawnCount = 0;
    const countingSpawn = (bin, args, opts) => {
      spawnCount += 1;
      return spawn(bin, args, opts);
    };

    const manager = createGitBranchManager({ spawnFn: countingSpawn, branchCacheTtlMs: 60000 });
    await manager.listRepoBranches(mainRepoDir);
    assert.equal(spawnCount, 2);

    // Cached
    await manager.listRepoBranches(mainRepoDir);
    assert.equal(spawnCount, 2);

    // bypassCache forces fresh scan and refreshes cache
    await manager.listRepoBranches(mainRepoDir, { bypassCache: true });
    assert.equal(spawnCount, 4);
    await manager.listRepoBranches(mainRepoDir);
    assert.equal(spawnCount, 4);

    // invalidateBranchCache(repoPath) forces fresh scan
    manager.invalidateBranchCache(mainRepoDir);
    await manager.listRepoBranches(mainRepoDir);
    assert.equal(spawnCount, 6);

    // invalidateBranchCache() clears all
    manager.invalidateBranchCache();
    await manager.listRepoBranches(mainRepoDir);
    assert.equal(spawnCount, 8);

    // branchCacheTtlMs: 0 disables caching
    let uncachedCount = 0;
    const uncachedManager = createGitBranchManager({
      spawnFn: (bin, args, opts) => {
        uncachedCount += 1;
        return spawn(bin, args, opts);
      },
      branchCacheTtlMs: 0,
    });
    await uncachedManager.listRepoBranches(mainRepoDir);
    await uncachedManager.listRepoBranches(mainRepoDir);
    assert.equal(uncachedCount, 4);
  });

  it('prewarmRepoBranches warms valid repos, skips missing paths, and counts failures without throwing', async () => {
    const { baseDir, mainRepoDir } = setupRepoWithRemote();
    const secondRepoDir = path.join(baseDir, 'second-repo');
    git(baseDir, ['init', '-b', 'main', secondRepoDir]);
    commitFile(secondRepoDir, 'readme.txt', 'hello\n', 'init second', '2026-11-01T10:00:00Z');

    const nonGitDir = makeTempDir('feishu-non-git-');
    const missingRepoDir = path.join(baseDir, 'definitely-missing-repo');

    // Without custom spawnFn: missingRepoDir is skipped via fs.existsSync, nonGitDir fails gracefully
    const defaultManager = createGitBranchManager();
    const prewarmRes = await defaultManager.prewarmRepoBranches([
      mainRepoDir,
      { path: secondRepoDir },
      missingRepoDir,
      nonGitDir,
      null,
      { path: '' },
    ]);
    assert.deepEqual(prewarmRes, { warmed: 2, failed: 1 });

    // With counting spawnFn: verify prewarm populates cache so subsequent reads do 0 git spawns
    let spawnCount = 0;
    const countingManager = createGitBranchManager({
      spawnFn: (bin, args, opts) => {
        spawnCount += 1;
        return spawn(bin, args, opts);
      },
    });
    const countedPrewarm = await countingManager.prewarmRepoBranches([
      mainRepoDir,
      { path: secondRepoDir },
      nonGitDir,
    ]);
    assert.deepEqual(countedPrewarm, { warmed: 2, failed: 1 });
    const countAfterPrewarm = spawnCount;

    const branchesA = await countingManager.listRepoBranches(mainRepoDir);
    const branchesB = await countingManager.listRepoBranches(secondRepoDir);
    assert.ok(branchesA.length > 0);
    assert.equal(branchesB.length, 1);
    assert.equal(spawnCount, countAfterPrewarm);
  });

  it('serves stale branches immediately via stale-while-revalidate and refreshes in background without blocking', async () => {
    const { spawnFn, pending } = createDeferredGitSpawn();
    const manager = createGitBranchManager({
      spawnFn,
      branchCacheTtlMs: 30,
      staleWhileRevalidateMs: 5000,
    });

    // 1. Initial cold fetch
    const pInit = manager.listRepoBranches('C:\\fake\\repo-swr');
    assert.equal(pending.length, 2);
    pending[0].child.stdout.emit('data', 'worktree C:/fake/repo-swr\nbranch refs/heads/main\n');
    pending[0].child.emit('close', 0);
    pending[1].child.stdout.emit(
      'data',
      'refs/heads/main\tmain\t1111111\t1111111000000000000000000000000000000000\t1700000000\t2026-11-24\n'
    );
    pending[1].child.emit('close', 0);
    const initial = await pInit;
    assert.equal(initial.length, 1);
    assert.equal(initial[0].shortName, 'main');

    // 2. Wait past 30ms fresh TTL into SWR window
    await new Promise((r) => setTimeout(r, 50));

    // 3. Stale hit returns immediately (< 30ms) BEFORE background git spawn closes, and triggers 1 background refresh
    const t0 = Date.now();
    const staleRes1 = await manager.listRepoBranches('C:\\fake\\repo-swr');
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 30, `SWR stale read must return immediately, got ${elapsedMs}ms`);
    assert.equal(staleRes1.length, 1);
    assert.equal(staleRes1[0].shortName, 'main');
    assert.equal(pending.length, 4, 'SWR must trigger background worktree + for-each-ref refresh');

    // 4. Concurrent second stale read deduplicates onto the existing background refresh (no extra spawns)
    const staleRes2 = await manager.listRepoBranches('C:\\fake\\repo-swr');
    assert.equal(staleRes2.length, 1);
    assert.equal(pending.length, 4, 'Concurrent stale reads must not spawn duplicate background refreshes');

    // 5. Complete background refresh with an added branch -> subsequent read returns updated list with 0 new spawns
    pending[2].child.stdout.emit('data', 'worktree C:/fake/repo-swr\nbranch refs/heads/main\n');
    pending[2].child.emit('close', 0);
    pending[3].child.stdout.emit(
      'data',
      'refs/heads/main\tmain\t1111111\t1111111000000000000000000000000000000000\t1700000000\t2026-11-24\n' +
        'refs/heads/Dev_New\tDev_New\t2222222\t2222222000000000000000000000000000000000\t1700000100\t2026-11-30\n'
    );
    pending[3].child.emit('close', 0);
    await new Promise((r) => setTimeout(r, 15));

    const refreshed = await manager.listRepoBranches('C:\\fake\\repo-swr');
    assert.equal(pending.length, 4);
    assert.equal(refreshed.length, 2);
    assert.equal(refreshed[0].shortName, 'Dev_New');

    // 6. Background SWR failure is swallowed cleanly without breaking cached reads
    await new Promise((r) => setTimeout(r, 50));
    const staleBeforeFail = await manager.listRepoBranches('C:\\fake\\repo-swr');
    assert.equal(staleBeforeFail.length, 2);
    assert.equal(pending.length, 6);
    pending[4].child.emit('close', 1);
    pending[5].child.stderr.emit('data', 'transient git error');
    pending[5].child.emit('close', 128);
    await new Promise((r) => setTimeout(r, 15));

    // 7. bypassCache: true forces a foreground refresh (does not return stale data)
    const bypassPromise = manager.listRepoBranches('C:\\fake\\repo-swr', { bypassCache: true });
    assert.equal(pending.length, 8);
    pending[6].child.stdout.emit('data', 'worktree C:/fake/repo-swr\nbranch refs/heads/main\n');
    pending[6].child.emit('close', 0);
    pending[7].child.stdout.emit(
      'data',
      'refs/heads/Dev_Forced\tDev_Forced\t3333333\t3333333000000000000000000000000000000000\t1700000200\t2026-11-30\n'
    );
    pending[7].child.emit('close', 0);
    const forced = await bypassPromise;
    assert.equal(forced.length, 1);
    assert.equal(forced[0].shortName, 'Dev_Forced');
  });

  it('removeDetachedWorktree always runs git worktree prune even when fs.rmSync fails, and retries/succeeds cleanly', async (t) => {
    const baseDir = makeTempDir('feishu-wt-prune-');
    const repoDir = path.join(baseDir, 'repo');
    const ephemeralRoot = path.join(baseDir, 'ephemeral-wt');
    const targetWt = path.join(ephemeralRoot, 'wt-locked');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(targetWt, { recursive: true });

    const gitCalls = [];
    const mockSpawn = (bin, args) => {
      gitCalls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit('close', 0));
      return child;
    };

    // 1. Success path runs worktree remove -> rmSync (maxRetries: 8, retryDelay: 250) -> worktree prune
    let rmOptsSeen = null;
    const realRmSync = fs.rmSync.bind(fs);
    const rmMock = t.mock.method(fs, 'rmSync', (target, opts) => {
      rmOptsSeen = opts;
      return realRmSync(target, opts);
    });

    await removeDetachedWorktree({
      repoPath: repoDir,
      worktreePath: targetWt,
      ephemeralRoot,
      spawnFn: mockSpawn,
    });
    rmMock.mock.restore();

    assert.equal(rmOptsSeen.maxRetries, 8);
    assert.equal(rmOptsSeen.retryDelay, 250);
    assert.equal(fs.existsSync(targetWt), false);
    assert.ok(gitCalls.some((a) => a.includes('remove')));
    assert.ok(gitCalls.some((a) => a.includes('prune')));

    // 2. Failure path: fs.rmSync throws EBUSY -> git worktree prune still runs in finally
    gitCalls.length = 0;
    fs.mkdirSync(targetWt, { recursive: true });
    const failingRmMock = t.mock.method(fs, 'rmSync', () => {
      throw new Error('EBUSY: resource busy');
    });

    try {
      await assert.rejects(
        () =>
          removeDetachedWorktree({
            repoPath: repoDir,
            worktreePath: targetWt,
            ephemeralRoot,
            spawnFn: mockSpawn,
          }),
        /EBUSY/
      );
      assert.ok(gitCalls.some((a) => a.includes('prune')), 'git worktree prune must run in finally');
    } finally {
      failingRmMock.mock.restore();
    }
  });
});

describe('Batch 2 branch truncation and CJK customer context ranking', () => {
  it('formatBranchOptionLabel preserves head, ellipsis, tail, and date suffix', () => {
    const longBranch = {
      shortName: 'Dev_Extremely_Long_Customer_Firmware_Customization_Branch_Name_2026_V99',
      refShort: 'Dev_Extremely_Long_Customer_Firmware_Customization_Branch_Name_2026_V99',
      source: 'local',
      hasDivergedPeer: false,
      isCheckedOut: true,
      shortSha: 'abcdef1',
      committerDate: '2026-11-20',
    };
    const label = formatBranchOptionLabel(longBranch);
    assert.ok(Array.from(label).length <= 64);
    assert.ok(label.startsWith('[工作区] Dev_'));
    assert.ok(label.includes('…'));
    assert.ok(label.includes('_V99'));
    assert.ok(label.endsWith('(11-20)'));
  });

  it('rankBranchCandidates boosts Chinese customer branch from contextText without auto-selecting', () => {
    const branches = [
      {
        ref: 'refs/heads/main',
        shortName: 'main',
        refShort: 'main',
        shortSha: '1111111',
        fullSha: '1'.repeat(40),
        committerUnix: 1700000200,
        committerDate: '2026-11-20',
        source: 'local',
        hasDivergedPeer: false,
        isCheckedOut: false,
      },
      {
        ref: 'refs/heads/Dev_6KU_Para_天科纳能_GTH',
        shortName: 'Dev_6KU_Para_天科纳能_GTH',
        refShort: 'Dev_6KU_Para_天科纳能_GTH',
        shortSha: '2222222',
        fullSha: '2'.repeat(40),
        committerUnix: 1700000100,
        committerDate: '2026-11-10',
        source: 'local',
        hasDivergedPeer: false,
        isCheckedOut: false,
      },
    ];
    const ranked = rankBranchCandidates(branches, {
      branchHints: [],
      contextText: '客户反馈天科纳能并机软启有问题',
    });
    assert.equal(ranked.autoSelectedRef, '');
    assert.equal(ranked.options[0].value, 'refs/heads/Dev_6KU_Para_天科纳能_GTH');
  });
});
