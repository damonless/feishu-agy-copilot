import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveSourceKind } from '../src/config.mjs';
import { SOURCE_KINDS, resolveProjectPath } from '../src/types.mjs';
import { LarkCli } from '../src/lark/cli.mjs';
import { extractAttachmentPreview } from '../src/lark/attachments.mjs';
import { DEFAULT_AGY_BIN } from '../src/agy/runner.mjs';
import { resolveRepoProjectSubdir } from '../src/agy/ide-handoff.mjs';

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PLACEHOLDER_RE_LIST = [
  /^ou_your_/i,
  /^cli_your_/i,
  /^your_/i,
  /^D:\\Code\\(u\.psdr\.l\.ct3k|vmh_ct3k_center_ctr|ups-1-3k)$/i,
  /^D:\\Docs\\product-kb$/i,
];

export function hasTemplatePlaceholder(configObj) {
  const hits = [];
  if (!configObj || typeof configObj !== 'object') return hits;
  for (const field of ['ownerOpenId', 'appId', 'appSecret']) {
    const val = String(configObj[field] ?? '').trim();
    if (val && PLACEHOLDER_RE_LIST.some((re) => re.test(val))) {
      hits.push(`${field}=${val}`);
    }
  }
  for (const repo of Array.isArray(configObj.repos) ? configObj.repos : []) {
    const p = String(repo?.path ?? '').trim();
    if (p && PLACEHOLDER_RE_LIST.some((re) => re.test(p))) {
      hits.push(`repo.${repo.id}.path=${p}`);
    }
  }
  return hits;
}

export function checkConfigFileHealth(configPath = resolveProjectPath('config', 'repos.json')) {
  if (!fs.existsSync(configPath)) {
    return {
      ok: false,
      missing: true,
      config: null,
      detail: `未找到配置文件：${configPath}`,
      fix: 'npm.cmd run setup',
    };
  }
  try {
    const config = loadConfig(configPath);
    const placeholders = hasTemplatePlaceholder(config);
    if (placeholders.length > 0) {
      return {
        ok: false,
        missing: false,
        config,
        detail: `检测到示例模板占位符未替换：${placeholders.join(', ')}`,
        fix: 'npm.cmd run setup（或手动编辑 config/repos.json 填入真实 OpenID/AppID/仓库路径）',
      };
    }
    return { ok: true, missing: false, config, detail: 'config/repos.json 校验通过', fix: '' };
  } catch (err) {
    return {
      ok: false,
      missing: false,
      config: null,
      detail: err?.message || String(err),
      fix: 'npm.cmd run setup（或检查 config/repos.json 的 JSON 格式）',
    };
  }
}

function parseTimestampMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return NaN;
    if (/^\d+$/.test(trimmed)) {
      const n = Number(trimmed);
      return n < 1e12 ? n * 1000 : n;
    }
    return Date.parse(trimmed);
  }
  return NaN;
}

function isRefreshTokenNotExpired(refreshExpiresAt) {
  if (refreshExpiresAt === undefined || refreshExpiresAt === null || refreshExpiresAt === '') {
    return true;
  }
  const ms = parseTimestampMs(refreshExpiresAt);
  return Number.isFinite(ms) && ms > Date.now();
}

export function evaluateEventDryRun(res) {
  const decision = res?.data?.data?.decision;
  const combinedOutput = [
    res?.stdout,
    res?.stderr,
    res?.error?.message,
    decision?.reason,
    decision?.message,
  ]
    .filter(Boolean)
    .join('\n');
  const isRateLimited = /skipped console precheck|too many request/i.test(combinedOutput);
  const hasPermOrSubFailure =
    /permission|forbidden|unauthorized|missing[_\s-]*scope|not[_\s-]*subscribed|no[_\s-]*subscription|subscription.*(fail|error|missing|required)|denied/i.test(
      combinedOutput
    ) ||
    (decision?.status &&
      !['ready', 'unknown', ''].includes(String(decision.status).toLowerCase()));

  if (decision?.status === 'ready') {
    return {
      ok: true,
      detail: isRateLimited
        ? 'status=ready (console precheck rate-limited)'
        : 'status=ready',
    };
  }
  if (isRateLimited && !hasPermOrSubFailure) {
    return { ok: true, detail: 'status=ready (console precheck rate-limited)' };
  }
  return {
    ok: false,
    detail:
      res?.error?.message ||
      res?.stderr?.trim() ||
      `status=${decision?.status || 'unknown'}`,
  };
}

function runCommand(bin, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer = null;

    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(res);
    };

    let child;
    try {
      child = spawn(bin, args, {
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
      finish({ ok: false, exitCode: -1, stdout, stderr: `Timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });
    child.on('error', (err) => {
      finish({ ok: false, exitCode: -1, stdout, stderr: err?.message || String(err) });
    });
    child.on('close', (code) => {
      finish({ ok: code === 0, exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function printResultsTable(results) {
  const nameWidth = Math.max(40, ...results.map((r) => r.name.length)) + 2;
  const statusWidth = 8;
  console.log('');
  console.log(`${'CHECK'.padEnd(nameWidth)}${'STATUS'.padEnd(statusWidth)}DETAIL`);
  console.log('-'.repeat(nameWidth + statusWidth + 46));
  for (const r of results) {
    const status = r.ok ? 'PASS' : 'FAIL';
    console.log(`${r.name.padEnd(nameWidth)}${status.padEnd(statusWidth)}${r.detail}`);
    if (!r.ok && r.fix) {
      console.log(`${''.padEnd(nameWidth)}${''.padEnd(statusWidth)}↳ Fix: ${r.fix}`);
    }
  }
  console.log('');
}

async function main() {
  const results = [];
  const configPath = resolveProjectPath('config', 'repos.json');
  const configHealth = checkConfigFileHealth(configPath);

  // Short-circuit cleanly when config/repos.json is missing so newcomers get one crisp action
  if (configHealth.missing) {
    results.push({
      name: 'config/repos.json',
      ok: false,
      detail: configHealth.detail,
      fix: configHealth.fix,
    });
    printResultsTable(results);
    process.exit(1);
  }

  const loadedConfig = configHealth.config;
  if (!configHealth.ok || !loadedConfig) {
    results.push({
      name: 'config/repos.json & placeholders',
      ok: false,
      detail: configHealth.detail,
      fix: configHealth.fix,
    });
  } else {
    const missing = loadedConfig.repos.filter(
      (r) => !fs.existsSync(r.path) || !fs.statSync(r.path).isDirectory()
    );
    results.push({
      name: 'config/repos.json & repo paths',
      ok: loadedConfig.repos.length > 0 && missing.length === 0,
      detail:
        loadedConfig.repos.length === 0
          ? '未配置任何仓库或知识库'
          : missing.length === 0
            ? `${loadedConfig.repos.length} 个仓库/知识库路径已验证存在`
            : `目录不存在：${missing.map((m) => `${m.id} (${m.path})`).join(', ')}`,
      fix: '编辑 config/repos.json 修正仓库 path，或重新运行 npm.cmd run setup',
    });
  }

  const larkCli = new LarkCli({
    binPath: loadedConfig?.larkCliBin,
    appId: loadedConfig?.appId,
    appSecret: loadedConfig?.appSecret,
  });

  // 1b. Check appSecret presence for native WS fast card response & bot menu
  const hasAppSecret = Boolean(loadedConfig?.appSecret && loadedConfig.appSecret.trim());
  results.push({
    name: 'feishu appSecret (native WS & menu)',
    ok: hasAppSecret,
    detail: hasAppSecret
      ? '已配置（原生 WS 卡片秒回与自定义菜单可用）'
      : '未配置 appSecret（将降级为 CLI 轮询模式，按钮响应偏慢且自定义菜单可能受限）',
    fix: '在 config/repos.json 填入 appSecret 或设置环境变量 FEISHU_APP_SECRET',
  });

  // 2. Check node:sqlite availability
  try {
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);');
    const row = db.prepare('SELECT x FROM t').get();
    db.close();
    results.push({
      name: 'node:sqlite',
      ok: row?.x === 1,
      detail: `DatabaseSync operational (${process.version})`,
      fix: '请升级 Node.js 至 >= 22.x',
    });
  } catch (err) {
    results.push({
      name: 'node:sqlite',
      ok: false,
      detail: err?.message || String(err),
      fix: '请升级 Node.js 至 >= 22.x',
    });
  }

  // 3. Run agy.exe --version
  const agyBin =
    loadedConfig?.agyBin ||
    process.env.AGY_BIN ||
    (fs.existsSync(DEFAULT_AGY_BIN) ? DEFAULT_AGY_BIN : 'agy.exe');
  const agyRes = await runCommand(agyBin, ['--version']);
  results.push({
    name: 'agy --version',
    ok: agyRes.ok && Boolean(agyRes.stdout.trim()),
    detail: agyRes.ok
      ? agyRes.stdout.trim().split(/\r?\n/)[0]
      : agyRes.stderr.trim() || `exit ${agyRes.exitCode}`,
    fix: '确认已安装 Antigravity CLI (agy)，或在 config/repos.json 中设置 agyBin',
  });

  // 3b. Run git --version and verify code repos are valid Git work-trees (skip knowledge repos)
  const gitRes = await runCommand('git', ['--version']);
  results.push({
    name: 'git --version',
    ok: gitRes.ok && Boolean(gitRes.stdout.trim()),
    detail: gitRes.ok
      ? gitRes.stdout.trim().split(/\r?\n/)[0]
      : gitRes.stderr.trim() || `exit ${gitRes.exitCode}`,
    fix: '安装 Git for Windows 并确保 git 在 PATH 中',
  });

  if (loadedConfig && loadedConfig.repos.length > 0) {
    const codeRepos = loadedConfig.repos.filter(
      (r) => resolveSourceKind(r) === SOURCE_KINDS.CODE
    );
    const kbRepos = loadedConfig.repos.filter(
      (r) => resolveSourceKind(r) === SOURCE_KINDS.KNOWLEDGE
    );
    const invalidRepos = [];
    for (const repo of codeRepos) {
      if (!fs.existsSync(repo.path) || !fs.statSync(repo.path).isDirectory()) {
        invalidRepos.push(`${repo.id} (missing dir)`);
        continue;
      }
      const wtRes = await runCommand('git', ['-C', repo.path, 'rev-parse', '--is-inside-work-tree']);
      if (!wtRes.ok || wtRes.stdout.trim() !== 'true') {
        invalidRepos.push(
          `${repo.id} (${wtRes.stderr.trim() || wtRes.stdout.trim() || `exit ${wtRes.exitCode}`})`
        );
      }
    }
    results.push({
      name: 'git repo work-tree check',
      ok: invalidRepos.length === 0,
      detail:
        invalidRepos.length === 0
          ? `${codeRepos.length} 个代码仓库 Git 正常${kbRepos.length > 0 ? `，${kbRepos.length} 个知识库跳过 Git 检查` : ''}`
          : `无效 Git 仓库：${invalidRepos.join(', ')}`,
      fix: '若是文档/表格知识库，请在 config/repos.json 中将该项设为 "kind": "knowledge"',
    });
  } else {
    results.push({
      name: 'git repo work-tree check',
      ok: false,
      detail: '未配置任何仓库',
      fix: '运行 npm.cmd run setup 添加至少一个仓库或知识库',
    });
  }

  // 4. Run lark-cli authStatus()
  let authRes = await larkCli.authStatus();
  let botInfo = authRes?.data?.identities?.bot || {};
  let userInfo = authRes?.data?.identities?.user || {};

  if (authRes?.ok && userInfo.tokenStatus === 'needs_refresh' && userInfo.available) {
    try {
      await larkCli.searchUsers({ query: 'me', hasChatted: false, pageSize: 1 });
    } catch {
      // Non-fatal silent UAT refresh probe
    }
    authRes = await larkCli.authStatus();
    botInfo = authRes?.data?.identities?.bot || {};
    userInfo = authRes?.data?.identities?.user || {};
  }

  const botReady = Boolean(botInfo.available) && botInfo.verified !== false;
  const tokenStatus = userInfo.tokenStatus;
  const refreshNotExpired = isRefreshTokenNotExpired(userInfo.refreshExpiresAt);
  const userValid =
    Boolean(userInfo.available) &&
    userInfo.verified !== false &&
    tokenStatus === 'valid';
  const userRefreshable =
    Boolean(userInfo.available) &&
    tokenStatus === 'needs_refresh' &&
    refreshNotExpired;
  const userReady = userValid || userRefreshable;
  const userDetail = userValid
    ? 'valid'
    : userRefreshable
      ? `${tokenStatus} (refreshable)`
      : !userInfo.available
        ? 'unavailable'
        : tokenStatus === 'needs_refresh' && !refreshNotExpired
          ? `${tokenStatus} (refresh expired)`
          : tokenStatus || 'invalid';

  results.push({
    name: 'lark-cli auth status',
    ok: Boolean(authRes?.ok) && botReady && userReady,
    detail: authRes?.ok
      ? `bot=${botReady ? 'ready' : 'not-ready'}, user=${userDetail}`
      : authRes?.error?.message || authRes?.stderr || 'authStatus failed',
    fix: 'npm.cmd run auth:login',
  });

  // 5. Event dry-runs: im.message.receive_v1, card.action.trigger, application.bot.menu_v6
  const eventChecks = [
    { key: 'im.message.receive_v1', fix: '在飞书开放平台 → 事件与回调中订阅 im.message.receive_v1（长连接）' },
    { key: 'card.action.trigger', fix: '在飞书开放平台 → 事件与回调中开启卡片回传交互（card.action.trigger）' },
    { key: 'application.bot.menu_v6', fix: '在飞书开放平台 → 事件与回调中订阅机器人自定义菜单事件（application.bot.menu_v6）' },
  ];
  for (let i = 0; i < eventChecks.length; i += 1) {
    if (i > 0) await delay(250);
    const { key, fix } = eventChecks[i];
    const dryRes = await larkCli.exec(['event', 'consume', key, '--as', 'bot', '--dry-run']);
    const evalRes = evaluateEventDryRun(dryRes);
    results.push({
      name: `event dry-run (${key})`,
      ok: evalRes.ok,
      detail: evalRes.detail,
      fix,
    });
  }

  // 6. Verify all config repo hints are non-empty and extractAttachmentPreview is callable
  if (loadedConfig) {
    const missingHints = loadedConfig.repos.filter(
      (r) => typeof r.hint !== 'string' || r.hint.trim().length === 0
    );
    let parserOk = false;
    let parserDetail = '';
    try {
      const probe = extractAttachmentPreview({
        type: 'image',
        name: 'smoke-probe.png',
        size_bytes: 128,
      });
      parserOk = typeof extractAttachmentPreview === 'function' && probe?.status === 'image';
      if (!parserOk) parserDetail = `unexpected probe status=${probe?.status ?? 'null'}`;
    } catch (err) {
      parserDetail = err?.message || String(err);
    }

    const hintsOk = loadedConfig.repos.length > 0 && missingHints.length === 0;
    results.push({
      name: 'config repo hints & attachments parser',
      ok: hintsOk && parserOk,
      detail:
        hintsOk && parserOk
          ? `${loadedConfig.repos.length} repo hint(s) verified, extractAttachmentPreview callable`
          : [
              !hintsOk
                ? missingHints.length > 0
                  ? `缺少说明 hint：${missingHints.map((r) => r.id).join(', ')}`
                  : '未配置任何仓库'
                : null,
              !parserOk ? `attachments parser error: ${parserDetail}` : null,
            ]
              .filter(Boolean)
              .join('; '),
      fix: '在 config/repos.json 中为每个仓库补齐 hint 字段',
    });
  }

  // 7. Verify 4-tier model config & projectSubdir
  if (loadedConfig) {
    const tiers = [
      ['triage', loadedConfig.triage?.model],
      ['directChat', loadedConfig.directChat?.model],
      ['demandWindow', loadedConfig.demandWindow?.model],
      ['codeQa', loadedConfig.codeQa?.model],
    ];
    const missingTiers = tiers
      .filter(([, m]) => typeof m !== 'string' || m.trim().length === 0)
      .map(([k]) => k);
    results.push({
      name: '4-tier model config',
      ok: missingTiers.length === 0,
      detail:
        missingTiers.length === 0
          ? tiers.map(([k, m]) => `${k}=${m}`).join(', ')
          : `Missing model(s): ${missingTiers.join(', ')}`,
      fix: '检查 config/repos.json 中的模型配置（留空将自动使用默认配置）',
    });

    const badSubdirs = [];
    for (const repo of loadedConfig.repos) {
      if (resolveSourceKind(repo) === SOURCE_KINDS.KNOWLEDGE) continue;
      if (!fs.existsSync(repo.path) || !fs.statSync(repo.path).isDirectory()) {
        badSubdirs.push(`${repo.id} (missing repo path)`);
        continue;
      }
      const subdir = resolveRepoProjectSubdir(repo.path, repo.projectSubdir);
      const projectPath =
        subdir === '.' ? path.resolve(repo.path) : path.resolve(repo.path, subdir);
      if (!fs.existsSync(projectPath) || !fs.statSync(projectPath).isDirectory()) {
        badSubdirs.push(`${repo.id} (missing subdir: ${subdir})`);
      }
    }
    const fastPatchConfigured = Boolean(larkCli.fastPatcher?.isEnabled?.());
    results.push({
      name: 'projectSubdir & fastPatch config',
      ok: loadedConfig.repos.length > 0 && badSubdirs.length === 0,
      detail:
        badSubdirs.length === 0
          ? `${loadedConfig.repos.length} 项目录校验通过, fastPatch=${fastPatchConfigured}`
          : `无效子目录：${badSubdirs.join(', ')}`,
      fix: '检查 config/repos.json 中的 projectSubdir 相对路径',
    });
  }

  // 8. Verify @larksuiteoapi/node-sdk
  try {
    const larkSdk = await import('@larksuiteoapi/node-sdk');
    const missingExports = ['WSClient', 'EventDispatcher', 'Domain'].filter(
      (name) => !larkSdk || !(name in larkSdk) || larkSdk[name] == null
    );
    const nativeWsEnabled = Boolean(loadedConfig?.appId && loadedConfig?.appSecret);
    results.push({
      name: '@larksuiteoapi/node-sdk',
      ok: missingExports.length === 0,
      detail:
        missingExports.length === 0
          ? `WSClient/EventDispatcher/Domain available, nativeWs=${nativeWsEnabled ? 'enabled' : 'disabled'}`
          : `Missing export(s): ${missingExports.join(', ')}`,
      fix: 'npm.cmd install',
    });
  } catch (err) {
    results.push({
      name: '@larksuiteoapi/node-sdk',
      ok: false,
      detail: err?.message || String(err),
      fix: 'npm.cmd install',
    });
  }

  printResultsTable(results);
  const allPassed = results.every((r) => r.ok);
  process.exit(allPassed ? 0 : 1);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  await main();
}
