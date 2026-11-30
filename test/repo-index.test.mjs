import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import { buildRepoReadOnlyIndex, extractSearchKeywords } from '../src/git/repo-index.mjs';

const tempDirs = [];

function makeTempDir(prefix = 'feishu-repo-index-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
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
    },
  }).trim();
}

function writeAndStage(repoDir, relPath, content) {
  const full = path.join(repoDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  git(repoDir, ['add', relPath]);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore cleanup failures
    }
  }
});

describe('extractSearchKeywords', () => {
  it('maps Chinese inverter/UPS terms to ASCII stems, prioritizes exact fault codes as Bucket 0, and rejects unsafe CLI/shell tokens and om_* IDs', () => {
    const keywords = extractSearchKeywords(
      '请排查 软启 告警 E03 --open-files-in-pager=calc -e foo|bar $PATH ;whoami om_abc123456 https://x.feishu.cn/docx/123'
    );
    assert.deepEqual(keywords, ['E03', 'SoftStart', 'Soft', 'Fault', 'Warn', 'Alarm']);

    for (const kw of keywords) {
      assert.match(kw, /^[A-Za-z0-9_]{2,32}$/);
      assert.equal(kw.toLowerCase().includes('calc'), false);
      assert.equal(kw.toLowerCase().includes('pager'), false);
      assert.equal(kw.toLowerCase().startsWith('om_'), false);
    }

    assert.deepEqual(
      extractSearchKeywords('--open-files-in-pager=calc -e foo|bar ;rm -rf / $PATH om_999'),
      []
    );
    assert.deepEqual(extractSearchKeywords(''), []);
    assert.deepEqual(extractSearchKeywords(null), []);
  });

  it('uses bucketed quotas (6 Chinese stems + ASCII up to 10) and filters Feishu/oscilloscope noise', () => {
    const keywords = extractSearchKeywords(
      'softstart SoftStart VbusBoost GridRelay FaultCode 母线 过流 电池 发电机 波形 温度 通讯 继电器'
    );
    assert.equal(keywords.length, 10);
    const lowerSet = new Set(keywords.map((k) => k.toLowerCase()));
    assert.equal(lowerSet.size, 10);

    // Case 23a13f0f-like noisy input: CH1..CH4, Image, Sticker + 50Hz/过压/逆变 + extra English tokens
    const noisy = extractSearchKeywords(
      'CH1 CH2 CH3 CH4 ch5 ch6 ch7 ch8 Image Sticker File Video Audio Post Media Card Text Msg ' +
        'Foo1 Foo2 Foo3 Foo4 Foo5 Foo6 50Hz 过压 逆变'
    );
    for (const noise of ['ch1', 'ch2', 'ch3', 'ch4', 'image', 'sticker', 'file', 'video', 'text', 'msg']) {
      assert.equal(
        noisy.some((k) => k.toLowerCase() === noise),
        false,
        `expected noise word "${noise}" to be filtered`
      );
    }
    assert.ok(noisy.includes('50Hz'));
    assert.ok(noisy.includes('OVP'));
    assert.ok(noisy.includes('HighVolt'));
    assert.ok(noisy.includes('Inv'));
    assert.equal(noisy.length, 10);

    const parallelAndGrid = extractSearchKeywords('并机 离网 市电 AC输入');
    assert.ok(parallelAndGrid.includes('Para'));
    assert.ok(parallelAndGrid.includes('OffGrid'));
    assert.ok(parallelAndGrid.includes('Line'));
    assert.ok(parallelAndGrid.includes('Grid'));
  });
});

describe('buildRepoReadOnlyIndex', () => {
  it('indexes app C/H sources, excludes HAL/Middlewares/binaries, greps keywords, and extracts C function outlines', async () => {
    const repoDir = makeTempDir();
    git(repoDir, ['init', '-b', 'main']);

    writeAndStage(
      repoDir,
      'App/softstart.c',
      [
        '#include "softstart.h"',
        '',
        'void SoftStart_DeclOnly(void);',
        '',
        'static uint16_t s_soft_timer = 0;',
        '',
        'void SoftStart_Check(uint16_t bus_volt)',
        '{',
        '    if (bus_volt > 450) {',
        '        Fault_Raise(FAULT_SOFT_START);',
        '    }',
        '}',
        '',
        'uint16_t',
        'SoftStart_GetDelayMs(void)',
        '{',
        '    return s_soft_timer;',
        '}',
        '',
      ].join('\n')
    );

    writeAndStage(
      repoDir,
      'App/softstart.h',
      '#ifndef SOFTSTART_H\n#define SOFTSTART_H\n#define FAULT_SOFT_START 61\nvoid SoftStart_Check(uint16_t bus_volt);\n#endif\n'
    );

    writeAndStage(
      repoDir,
      'Drivers/STM32F4xx_HAL_Driver/Src/stm32f4xx_hal.c',
      'void HAL_SoftStart_Stub(void) {\n    // SoftStart vendor file should be omitted from primary list\n}\n'
    );

    writeAndStage(repoDir, 'Middlewares/Third_Party/rtos.c', 'void RTOS_Init(void) {}\n');
    writeAndStage(repoDir, 'Build/firmware.bin', 'binary-stub');
    writeAndStage(repoDir, 'README.md', '# Firmware\n');

    git(repoDir, ['commit', '-m', 'init repo']);

    const index = await buildRepoReadOnlyIndex({
      worktreePath: repoDir,
      queryText: '软启时间是多少',
    });

    assert.ok(index.includes(`Worktree root: ${repoDir}`));
    assert.ok(index.includes('2 vendor/HAL omitted'));
    assert.ok(index.includes('- App/softstart.c'));
    assert.ok(index.includes('- App/softstart.h'));
    assert.ok(index.includes('- README.md'));
    assert.equal(index.includes('stm32f4xx_hal.c'), false);
    assert.equal(index.includes('Middlewares/Third_Party/rtos.c'), false);
    assert.equal(index.includes('firmware.bin'), false);

    // Keyword grep hits prefer App/* over HAL
    assert.ok(index.includes('Keyword grep hits (terms: SoftStart, Soft):'));
    assert.ok(index.includes('App/softstart.c:'));

    // C function outline includes actual definitions and excludes prototype SoftStart_DeclOnly and if(...)
    assert.ok(index.includes('C function outline:'));
    const outlineSection = index.split('C function outline:')[1] || '';
    assert.ok(outlineSection.includes('App/softstart.c:7 SoftStart_Check'));
    assert.ok(outlineSection.includes('App/softstart.c:15 SoftStart_GetDelayMs'));
    assert.equal(outlineSection.includes('SoftStart_DeclOnly'), false);
    assert.equal(/\bif\b/.test(outlineSection), false);
  });

  it('skips symlinked C files in C function outline extraction', async (t) => {
    const repoDir = makeTempDir('feishu-symlink-idx-');
    const outsideDir = makeTempDir('feishu-outside-idx-');
    git(repoDir, ['init', '-b', 'main']);

    const outsideFile = path.join(outsideDir, 'secret.c');
    fs.writeFileSync(outsideFile, 'void Outside_SecretFn(void)\n{\n}\n', 'utf8');

    writeAndStage(repoDir, 'App/main.c', 'void Main_Loop(void)\n{\n}\n');
    const symlinkPath = path.join(repoDir, 'App', 'linked.c');
    try {
      fs.symlinkSync(outsideFile, symlinkPath);
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip(`OS symlink permission unavailable (${err.code})`);
        return;
      }
      throw err;
    }
    git(repoDir, ['add', 'App/linked.c']);
    git(repoDir, ['commit', '-m', 'init with symlink']);

    const index = await buildRepoReadOnlyIndex({
      worktreePath: repoDir,
      queryText: '',
    });

    assert.ok(index.includes('App/main.c:1 Main_Loop'));
    assert.equal(index.includes('Outside_SecretFn'), false);
    assert.equal(index.includes('App/linked.c:1'), false);
  });

  it('skips symlinked C files via fs.lstatSync check regardless of OS symlink privileges', async (t) => {
    const repoDir = makeTempDir('feishu-symlink-mock-idx-');
    git(repoDir, ['init', '-b', 'main']);

    writeAndStage(repoDir, 'App/main.c', 'void Main_Loop(void)\n{\n}\n');
    writeAndStage(repoDir, 'App/linked.c', 'void Mocked_SymlinkFn(void)\n{\n}\n');
    git(repoDir, ['commit', '-m', 'init with mocked symlink target']);

    const origLstatSync = fs.lstatSync.bind(fs);
    t.mock.method(fs, 'lstatSync', (targetPath, ...args) => {
      if (path.basename(String(targetPath)) === 'linked.c') {
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          size: 64,
        };
      }
      return origLstatSync(targetPath, ...args);
    });

    const index = await buildRepoReadOnlyIndex({
      worktreePath: repoDir,
      queryText: '',
    });

    assert.ok(index.includes('App/main.c:1 Main_Loop'));
    assert.equal(index.includes('Mocked_SymlinkFn'), false);
    assert.equal(index.includes('App/linked.c:1'), false);
  });

  it('kills git child and returns empty string gracefully when git output exceeds 4MB maxBuffer', async () => {
    const dir = makeTempDir('feishu-maxbuf-idx-');
    let killed = false;
    const mockSpawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        killed = true;
      };
      queueMicrotask(() => {
        // Emit > 4MB of tracked file names
        const chunk = Buffer.alloc(1024 * 1024, 'a');
        for (let i = 0; i < 5; i += 1) {
          child.stdout.write(chunk);
        }
      });
      return child;
    };

    const res = await buildRepoReadOnlyIndex({
      worktreePath: dir,
      queryText: '过压',
      spawnFn: mockSpawn,
    });
    assert.equal(res, '');
    assert.equal(killed, true);
  });

  it('returns empty string gracefully on non-git or missing paths', async () => {
    const nonGitDir = makeTempDir('feishu-non-git-idx-');
    const missingDir = path.join(nonGitDir, 'does-not-exist');

    assert.equal(await buildRepoReadOnlyIndex({ worktreePath: nonGitDir, queryText: '软启' }), '');
    assert.equal(await buildRepoReadOnlyIndex({ worktreePath: missingDir, queryText: '软启' }), '');
    assert.equal(await buildRepoReadOnlyIndex({ worktreePath: '' }), '');
  });

  it('prioritizes exact fault codes and C identifiers (Bucket 0) ahead of broad Chinese stems (Bucket 1) and runs git grep with bounded concurrency <= 4', async () => {
    const keywords = extractSearchKeywords(
      'alpha beta gamma delta epsilon zeta 过压 过流 电池 温度 E03 Fault_BusOVP'
    );
    assert.equal(keywords[0], 'E03');
    assert.equal(keywords[1], 'Fault_BusOVP');
    assert.ok(keywords.length <= 10);

    // Adjacent CJK without spaces still extracts exact codes & C identifiers while rejecting unsafe tokens
    const cjkAdjacent = extractSearchKeywords(
      '机器报E03故障，逆变器50Hz并网报错Fault_BusOVP怎么办 --open-files-in-pager=calc foo|bar $PATH om_abc123456'
    );
    assert.equal(cjkAdjacent[0], 'E03');
    assert.equal(cjkAdjacent[1], '50Hz');
    assert.equal(cjkAdjacent[2], 'Fault_BusOVP');
    assert.equal(cjkAdjacent.some((k) => k.includes('pager') || k.includes('om_')), false);

    // Verify bounded concurrency <= 4 during git grep fan-out
    const dir = makeTempDir('feishu-conc-idx-');
    let activeGreps = 0;
    let maxObservedGreps = 0;
    const mockSpawn = (bin, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      const isLs = args.includes('ls-files');
      const isGrep = args.includes('grep');
      if (isGrep) {
        activeGreps += 1;
        if (activeGreps > maxObservedGreps) maxObservedGreps = activeGreps;
      }
      setTimeout(() => {
        if (isLs) {
          child.stdout.end('App/main.c\n');
          child.emit('close', 0);
        } else {
          if (isGrep) activeGreps -= 1;
          child.stdout.end('');
          child.emit('close', 1);
        }
      }, 15);
      return child;
    };

    await buildRepoReadOnlyIndex({
      worktreePath: dir,
      queryText: 'E03 Fault_BusOVP VbusBoost GridRelay 过压 过流 电池 温度 逆变 软启',
      spawnFn: mockSpawn,
    });
    assert.ok(maxObservedGreps >= 2, `expected concurrent grep execution, got ${maxObservedGreps}`);
    assert.ok(maxObservedGreps <= 4, `expected grep concurrency <= 4, got ${maxObservedGreps}`);
  });
});
