import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function resolveRepoRoot() {
  const args = process.argv.slice(2);
  const cwdIdx = args.indexOf('--cwd');
  if (cwdIdx !== -1 && args[cwdIdx + 1]) {
    return path.resolve(args[cwdIdx + 1]);
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function main() {
  const repoRoot = resolveRepoRoot();
  const gitDir = path.join(repoRoot, '.git');
  if (!fs.existsSync(gitDir)) {
    process.exit(0);
  }

  execFileSync('git', ['config', '--local', 'core.hooksPath', '.githooks'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });
  execFileSync('git', ['config', '--local', 'commit.template', '.gitmessage'], {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  if (process.platform !== 'win32') {
    const hookPath = path.join(repoRoot, '.githooks', 'commit-msg');
    if (fs.existsSync(hookPath)) {
      fs.chmodSync(hookPath, 0o755);
    }
  }
}

main();
