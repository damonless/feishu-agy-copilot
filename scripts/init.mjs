import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';
import { SOURCE_KINDS, resolveProjectPath } from '../src/types.mjs';

const PLACEHOLDER_PATTERNS = [
  /^ou_your_/i,
  /^cli_your_/i,
  /^your_/i,
  /^D:\\Code\\ups-1-3k$/i,
  /^D:\\Docs\\product-kb$/i,
];

export function isPlaceholderValue(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s) return false;
  return PLACEHOLDER_PATTERNS.some((re) => re.test(s));
}

export function validateConfigAnswers(answers) {
  const errors = [];
  const ownerOpenId = String(answers?.ownerOpenId ?? '').trim();
  const appId = String(answers?.appId ?? '').trim();
  const repos = Array.isArray(answers?.repos) ? answers.repos : [];

  if (!ownerOpenId || !/^ou_[A-Za-z0-9_-]+$/.test(ownerOpenId) || isPlaceholderValue(ownerOpenId)) {
    errors.push('ownerOpenId 必须为有效的飞书用户 Open ID（以 ou_ 开头，不能使用占位符）');
  }
  if (!appId || !/^cli_[A-Za-z0-9_-]+$/.test(appId) || isPlaceholderValue(appId)) {
    errors.push('appId 必须为有效的飞书应用 App ID（以 cli_ 开头，不能使用占位符）');
  }
  const appSecret = String(answers?.appSecret ?? '').trim();
  if (appSecret && isPlaceholderValue(appSecret)) {
    errors.push('appSecret 不能填写示例占位符（如暂不配置请留空）');
  }
  if (repos.length === 0) {
    errors.push('至少需要配置 1 个仓库或知识库目录');
  }
  const seenIds = new Set();
  for (const [idx, repo] of repos.entries()) {
    const id = String(repo?.id ?? '').trim();
    const repoPath = String(repo?.path ?? '').trim();
    const hint = String(repo?.hint ?? '').trim();
    if (!id) {
      errors.push(`第 ${idx + 1} 个仓库缺少 id`);
    } else if (seenIds.has(id)) {
      errors.push(`仓库 id 重复：${id}`);
    } else {
      seenIds.add(id);
    }
    if (!repoPath || isPlaceholderValue(repoPath)) {
      errors.push(`仓库 ${id || `#${idx + 1}`} 缺少有效的本地目录路径`);
    }
    if (!hint) {
      errors.push(`仓库 ${id || `#${idx + 1}`} 建议填写简要说明（hint），便于自动推荐`);
    }
  }
  return errors;
}

export function buildConfigFromAnswers({
  ownerOpenId = '',
  appId = '',
  appSecret = '',
  defaultTasklistGuid = '',
  repos = [],
} = {}) {
  return {
    ownerOpenId: String(ownerOpenId).trim(),
    appId: String(appId).trim(),
    appSecret: String(appSecret).trim(),
    defaultTasklistGuid: String(defaultTasklistGuid).trim(),
    repos: (Array.isArray(repos) ? repos : []).map((r) => {
      const kind =
        String(r?.kind || '').trim().toLowerCase() === SOURCE_KINDS.KNOWLEDGE ||
        String(r?.kind || '').trim().toLowerCase() === 'knowledge_base'
          ? SOURCE_KINDS.KNOWLEDGE
          : SOURCE_KINDS.CODE;
      const entry = {
        id: String(r?.id || '').trim(),
        label: String(r?.label || r?.id || '').trim(),
        kind,
        path: String(r?.path || '').trim(),
        hint: String(r?.hint || '').trim(),
      };
      if (kind === SOURCE_KINDS.CODE) {
        entry.projectSubdir = String(r?.projectSubdir || '.').trim() || '.';
      }
      return entry;
    }),
  };
}

async function runInteractiveSetup() {
  const configPath = resolveProjectPath('config', 'repos.json');
  const rl = readline.createInterface({ input, output });

  try {
    console.log('\n=== Joey Copilot 交互式初始化向导 ===\n');

    if (fs.existsSync(configPath)) {
      const overwrite = (
        await rl.question(`检测到已存在 ${configPath}，是否覆盖重新配置？(y/N): `)
      )
        .trim()
        .toLowerCase();
      if (overwrite !== 'y' && overwrite !== 'yes') {
        console.log('已取消初始化，保留现有配置。');
        return;
      }
    }

    const ownerOpenId = (await rl.question('1. 请输入你的飞书 ownerOpenId（以 ou_ 开头）: ')).trim();
    const appId = (await rl.question('2. 请输入飞书应用 appId（以 cli_ 开头）: ')).trim();
    const appSecret = (
      await rl.question('3. 请输入飞书应用 appSecret（强烈建议填写，用于卡片秒级响应与底部菜单；留空可稍后补）: ')
    ).trim();
    const defaultTasklistGuid = (
      await rl.question('4. 默认飞书任务清单 GUID（可选，直接回车留空）: ')
    ).trim();

    const repos = [];
    console.log('\n5. 添加业务仓库或知识库目录（至少 1 个）：');
    while (true) {
      const index = repos.length + 1;
      const id = (await rl.question(`   [${index}] 仓库简称/ID（例如 UPS1-3K 或 KB-DOCS）: `)).trim();
      const label =
        (await rl.question(`   [${index}] 展示名称（直接回车默认同 ID: ${id || '-'}）: `)).trim() || id;
      const kindAnswer = (
        await rl.question(`   [${index}] 类型 [1=代码仓库(默认), 2=知识库目录(文档/表格，无需 Git)]: `)
      ).trim();
      const kind = kindAnswer === '2' || /^k/i.test(kindAnswer) ? SOURCE_KINDS.KNOWLEDGE : SOURCE_KINDS.CODE;
      const repoPath = (await rl.question(`   [${index}] 本地绝对路径（例如 D:\\Code\\repo）: `)).trim();
      if (repoPath && !fs.existsSync(repoPath)) {
        console.log(`   ⚠️ 提示：目录当前不存在（${repoPath}），请稍后确认路径是否正确。`);
      }
      let projectSubdir = '.';
      if (kind === SOURCE_KINDS.CODE) {
        projectSubdir =
          (await rl.question('   [' + index + '] 工程子目录（默认 .，单仓多子目录可填子目录名）: ')).trim() || '.';
      }
      const hint = (
        await rl.question(`   [${index}] 简要说明/适用范围（帮助 Joey 自动推荐，例如 离网逆变器 3KU 固件）: `)
      ).trim();

      repos.push({ id, label, kind, path: repoPath, projectSubdir, hint });

      const addMore = (await rl.question('   是否继续添加下一个仓库/知识库？(y/N): '))
        .trim()
        .toLowerCase();
      if (addMore !== 'y' && addMore !== 'yes') {
        break;
      }
    }

    const answers = { ownerOpenId, appId, appSecret, defaultTasklistGuid, repos };
    const errors = validateConfigAnswers(answers);
    if (errors.length > 0) {
      console.error('\n❌ 配置校验未通过：');
      for (const err of errors) {
        console.error(`  - ${err}`);
      }
      console.error('\n未写入文件，请重新运行 npm.cmd run setup。');
      process.exitCode = 1;
      return;
    }

    const configObj = buildConfigFromAnswers(answers);
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, `${JSON.stringify(configObj, null, 2)}\n`, 'utf8');

    console.log(`\n✅ 已生成配置文件：${configPath}`);
    console.log('\n接下来请按顺序执行：');
    console.log('  1) npm.cmd run auth:login   # 完成飞书个人授权登录');
    console.log('  2) npm.cmd run smoke        # 一键环境自检');
    console.log('  3) npm.cmd start            # 前台试运行（确认正常后可安装隐藏守护）');
    console.log('  4) powershell -ExecutionPolicy Bypass -File .\\scripts\\install-watchdog.ps1\n');
  } finally {
    rl.close();
  }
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
  await runInteractiveSetup();
}
