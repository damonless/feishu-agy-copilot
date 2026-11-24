import { loadConfig } from './config.mjs';
import { resolveProjectPath } from './types.mjs';
import { acquireSingleInstanceLock, SingleFlightQueue } from './core/locks.mjs';
import { CopilotDb } from './store/db.mjs';
import { LarkCli } from './lark/cli.mjs';
import { LarkEventBus } from './lark/event-bus.mjs';
import { FlagPoller } from './lark/flag-poller.mjs';
import { AgyRunner } from './agy/runner.mjs';
import { CopilotOrchestrator } from './core/orchestrator.mjs';

async function main() {
  const configPath = resolveProjectPath('config', 'repos.json');
  const config = loadConfig(configPath);
  const lock = acquireSingleInstanceLock();

  let orchestrator = null;
  let shuttingDown = false;

  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.info(`[feishu-agy-copilot] Received ${signal}, shutting down gracefully...`);
    try {
      if (orchestrator) {
        await orchestrator.stop();
      }
    } catch (err) {
      console.error('[feishu-agy-copilot] Error during shutdown:', err);
    } finally {
      try {
        lock.release();
      } catch (err) {
        console.error('[feishu-agy-copilot] Error releasing lock:', err);
      }
      process.exit(0);
    }
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  try {
    const db = new CopilotDb();
    const uatQueue = new SingleFlightQueue();
    const larkCli = new LarkCli();
    const eventBus = new LarkEventBus({ larkCli });
    const flagPoller = config.flagPoller?.enabled
      ? new FlagPoller({
          larkCli,
          uatQueue,
          db,
          intervalMs: config.flagPoller.intervalMs,
        })
      : null;

    const agyRunner = new AgyRunner({
      triageMode: config.triage.mode,
      triageModel: config.triage.model,
      triageTimeoutMs: config.triage.timeoutMs,
      recycleAfterTurns: config.triage.recycleAfterTurns,
      codeQaModel: config.codeQa.model,
      codeQaTimeoutMs: config.codeQa.timeoutMs,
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

    orchestrator.start();
    console.info(
      `[feishu-agy-copilot] Started (owner=${config.ownerOpenId}, repos=${config.repos.length}, flagPoller=${Boolean(flagPoller)})`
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
    lock.release();
    process.exit(1);
  }
}

await main();
