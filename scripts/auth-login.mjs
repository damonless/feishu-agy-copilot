import { spawn } from 'node:child_process';
import { loadConfig } from '../src/config.mjs';
import { resolveLarkCliBin } from '../src/lark/cli.mjs';
import { resolveProjectPath } from '../src/types.mjs';

let preferredBin = '';
try {
  const cfg = loadConfig(resolveProjectPath('config', 'repos.json'));
  preferredBin = cfg.larkCliBin || '';
} catch {
  preferredBin = '';
}

const bin = resolveLarkCliBin(preferredBin);
const extraArgs = process.argv.slice(2);
const args = extraArgs.length > 0 ? ['auth', 'login', ...extraArgs] : ['auth', 'login', '--recommend'];

console.log(`Running: ${bin} ${args.join(' ')}`);

const child = spawn(bin, args, {
  stdio: 'inherit',
  shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin),
});

child.on('error', (err) => {
  console.error(`Failed to launch lark-cli (${bin}): ${err?.message || err}`);
  console.error('请确认已安装 @larksuite/cli，或在 config/repos.json 中设置 larkCliBin。');
  process.exit(1);
});

child.on('close', (code) => {
  process.exit(code ?? 1);
});
