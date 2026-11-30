import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { resolveProjectPath } from './types.mjs';
import { acquireSingleInstanceLock, SingleFlightQueue } from './core/locks.mjs';
import { CopilotDb } from './store/db.mjs';
import { LarkCli } from './lark/cli.mjs';
import { LarkEventBus } from './lark/event-bus.mjs';
import { FlagPoller } from './lark/flag-poller.mjs';
import { AgyRunner } from './agy/runner.mjs';
import { CopilotOrchestrator } from './core/orchestrator.mjs';

const DEFAULT_WATCHDOG_PIPE = '\\\\.\\pipe\\feishu-agy-copilot-ctl';

function resolveControlPipeName(configuredPipeName) {
  const raw =
    typeof configuredPipeName === 'string' && configuredPipeName.trim()
      ? configuredPipeName.trim()
      : DEFAULT_WATCHDOG_PIPE;
  if (process.platform === 'win32') {
    return raw;
  }
  if (raw.startsWith('\\\\.\\pipe\\')) {
    const base = raw.slice('\\\\.\\pipe\\'.length).replace(/[^A-Za-z0-9_.-]/g, '_');
    return path.join(os.tmpdir(), `${base || 'feishu-agy-copilot-ctl'}.sock`);
  }
  return raw;
}

function probePipeAlive(pipePath, timeoutMs = 1000) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive) => {
      if (settled) return;
      settled = true;
      resolve(alive);
    };

    const client = net.createConnection(pipePath);
    const timer = setTimeout(() => {
      client.destroy();
      done(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }

    client.once('connect', () => {
      clearTimeout(timer);
      client.end();
      done(true);
    });

    client.once('error', () => {
      clearTimeout(timer);
      done(false);
    });
  });
}

function listenControlServer(server, pipePath) {
  return new Promise((resolve) => {
    const onError = (err) => {
      server.off('listening', onListening);
      resolve({ ok: false, error: err });
    };
    const onListening = () => {
      server.off('error', onError);
      resolve({ ok: true });
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(pipePath);
  });
}

async function startControlPipeServer(pipePath, onShutdown, getStatus = null) {
  const createServer = () => {
    const server = net.createServer((socket) => {
      let buffer = '';
      socket.setEncoding('utf8');
      socket.on('error', () => {
        // Ignore transient client disconnect errors
      });
      socket.on('data', (chunk) => {
        buffer += chunk;
        if (buffer.length > 65536) {
          socket.destroy();
          return;
        }
        let newlineIdx;
        while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIdx).trim();
          buffer = buffer.slice(newlineIdx + 1);
          if (!line) continue;

          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            socket.write(`${JSON.stringify({ ok: false, error: 'invalid_json' })}\n`);
            continue;
          }

          if (msg?.cmd === 'ping') {
            const extraStatus = typeof getStatus === 'function' ? getStatus() || {} : {};
            socket.write(`${JSON.stringify({ ok: true, pid: process.pid, ...extraStatus })}\n`);
          } else if (msg?.cmd === 'shutdown') {
            socket.end(`${JSON.stringify({ ok: true, stopping: true })}\n`, () => {
              onShutdown('PIPE_SHUTDOWN');
            });
          } else {
            socket.write(
              `${JSON.stringify({ ok: false, error: `unknown_cmd:${String(msg?.cmd || '')}` })}\n`
            );
          }
        }
      });
    });
    return server;
  };

  let server = createServer();
  let attempt = await listenControlServer(server, pipePath);

  if (!attempt.ok && attempt.error?.code === 'EADDRINUSE') {
    const busy = await probePipeAlive(pipePath);
    if (busy) {
      console.warn(
        `[feishu-agy-copilot] Control pipe "${pipePath}" is already busy; continuing without control pipe.`
      );
      return null;
    }

    if (process.platform !== 'win32') {
      try {
        fs.unlinkSync(pipePath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') {
          console.warn(
            `[feishu-agy-copilot] Failed to unlink stale control socket "${pipePath}":`,
            unlinkErr?.message || unlinkErr
          );
          return null;
        }
      }
      server = createServer();
      attempt = await listenControlServer(server, pipePath);
    }
  }

  if (!attempt.ok) {
    console.warn(
      `[feishu-agy-copilot] Control pipe "${pipePath}" failed to listen (${attempt.error?.code || attempt.error?.message || 'unknown'}); continuing without control pipe.`
    );
    return null;
  }

  server.on('error', (err) => {
    console.warn('[feishu-agy-copilot] Control pipe server error:', err?.message || err);
  });

  return server;
}

function closeControlServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = setTimeout(done, 1000);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    try {
      server.close(() => {
        clearTimeout(timer);
        done();
      });
    } catch {
      clearTimeout(timer);
      done();
    }
  });
}

async function main() {
  const configPath = resolveProjectPath('config', 'repos.json');
  const config = loadConfig(configPath);
  const lock = acquireSingleInstanceLock();

  let orchestrator = null;
  let controlServer = null;
  let shuttingDown = false;

  const shutdown = async (signal, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[feishu-agy-copilot] Received ${signal}, shutting down gracefully...`);
    try {
      if (orchestrator) {
        await orchestrator.stop();
      }
    } catch (err) {
      console.error('[feishu-agy-copilot] Error during orchestrator shutdown:', err);
    }
    try {
      await closeControlServer(controlServer);
    } catch (err) {
      console.error('[feishu-agy-copilot] Error closing control pipe server:', err);
    }
    try {
      lock.release();
    } catch (err) {
      console.error('[feishu-agy-copilot] Error releasing lock:', err);
    }
    process.exit(exitCode);
  };

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
    process.on(sig, () => void shutdown(sig, 0));
  }
  process.on('uncaughtException', (err) => {
    console.error('[feishu-agy-copilot] Uncaught exception:', err);
    void shutdown('uncaughtException', 1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[feishu-agy-copilot] Unhandled rejection:', reason);
    void shutdown('unhandledRejection', 1);
  });

  try {
    const db = new CopilotDb();
    const uatQueue = new SingleFlightQueue();
    const larkCli = new LarkCli({
      binPath: config.larkCliBin,
      appId: config.appId,
      appSecret: config.appSecret,
      logger: console,
    });
    const eventBus = new LarkEventBus({
      larkCli,
      appId: config.appId,
      appSecret: config.appSecret,
      logger: console,
    });
    const flagPoller = config.flagPoller?.enabled
      ? new FlagPoller({
          larkCli,
          uatQueue,
          db,
          intervalMs: config.flagPoller.intervalMs,
        })
      : null;

    const agyRunner = new AgyRunner({
      agyBin: config.agyBin,
      triageMode: config.triage.mode,
      triageModel: config.triage.model,
      triageTimeoutMs: config.triage.timeoutMs,
      recycleAfterTurns: config.triage.recycleAfterTurns,
      directChatMode: config.directChat.mode,
      directChatModel: config.directChat.model,
      directChatTimeoutMs: config.directChat.timeoutMs,
      directChatMaxTurns: config.directChat.maxTurns,
      directChatIdleTimeoutMs: config.directChat.idleTimeoutMs,
      demandWindowMode: config.demandWindow.mode,
      demandWindowModel: config.demandWindow.model,
      demandWindowTimeoutMs: config.demandWindow.timeoutMs,
      demandWindowRecycleAfterTurns: config.demandWindow.recycleAfterTurns,
      codeQaModel: config.codeQa.model,
      codeQaTimeoutMs: config.codeQa.timeoutMs,
      logger: console,
    });

    orchestrator = new CopilotOrchestrator({
      config,
      configPath,
      db,
      larkCli,
      uatQueue,
      eventBus,
      flagPoller,
      agyRunner,
    });

    const pipePath = resolveControlPipeName(config.watchdog?.pipeName);
    controlServer = await startControlPipeServer(
      pipePath,
      (sig) => {
        void shutdown(sig, 0);
      },
      () => ({
        eventBusReady: Boolean(eventBus.isReady?.()),
        transportMode: eventBus.transportMode || eventBus.mode || 'cli',
      })
    );

    orchestrator.start();
    console.info(
      `[feishu-agy-copilot] Started (owner=${config.ownerOpenId}, repos=${config.repos.length}, eventTransport=${eventBus.mode || 'cli'}, flagPoller=${Boolean(flagPoller)}, pipe=${controlServer ? pipePath : 'disabled'})`
    );
  } catch (err) {
    console.error('[feishu-agy-copilot] Fatal startup error:', err);
    try {
      if (orchestrator) {
        await orchestrator.stop();
      }
    } catch {
      // Ignore cleanup errors on failed startup
    }
    try {
      await closeControlServer(controlServer);
    } catch {
      // Ignore control server cleanup errors
    }
    lock.release();
    process.exit(1);
  }
}

await main();
