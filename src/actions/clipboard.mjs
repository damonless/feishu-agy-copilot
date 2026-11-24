import { spawn } from 'node:child_process';

const CLIPBOARD_PS_COMMAND =
  '[Console]::InputEncoding = [Text.UTF8Encoding]::new($false); $t = [Console]::In.ReadToEnd(); Set-Clipboard -Value $t';

export async function writeClipboardWindows(text, { spawnFn = spawn, timeoutMs = 10000 } = {}) {
  const payload = String(text ?? '');

  return new Promise((resolve, reject) => {
    const child = spawnFn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', CLIPBOARD_PS_COMMAND],
      {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let stderr = '';
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const finishOk = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill?.();
        } catch {
          // Ignore kill errors
        }
        finishErr(new Error(`powershell Set-Clipboard timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    child.stdout?.resume?.();

    child.stderr?.on('data', (chunk) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    });

    child.on('error', (err) => {
      finishErr(err);
    });

    child.stdin?.on?.('error', (err) => {
      if (err?.code === 'EPIPE') {
        return;
      }
      finishErr(err);
    });

    child.on('close', (code) => {
      if (code === 0) {
        finishOk();
      } else {
        finishErr(
          new Error(
            `powershell Set-Clipboard failed with exit code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`
          )
        );
      }
    });

    try {
      child.stdin.write(payload, 'utf8');
      child.stdin.end();
    } catch (err) {
      finishErr(err);
    }
  });
}
