import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const CASE_STATES = Object.freeze({
  COLLECTING: 'COLLECTING',
  ENRICHING: 'ENRICHING',
  TRIAGING: 'TRIAGING',
  WAITING_MORE: 'WAITING_MORE',
  PENDING_CLARIFY: 'PENDING_CLARIFY',
  PENDING_REPO_SELECT: 'PENDING_REPO_SELECT',
  ANALYZING_CODE: 'ANALYZING_CODE',
  PENDING_REPLY_REVIEW: 'PENDING_REPLY_REVIEW',
  PENDING_TASK_CONFIRM: 'PENDING_TASK_CONFIRM',
  COMPLETED: 'COMPLETED',
  IGNORED: 'IGNORED',
  ERROR: 'ERROR',
});

export const INTENTS = Object.freeze({
  WAIT_MORE: 'WAIT_MORE',
  IGNORE: 'IGNORE',
  NEED_CLARIFICATION: 'NEED_CLARIFICATION',
  READY_CODE_QA: 'READY_CODE_QA',
  READY_TASK: 'READY_TASK',
});

export const CARD_ACTIONS = Object.freeze({
  SELECT_REPO: 'select_repo',
  CONFIRM_COPY_REPLY: 'confirm_copy_reply',
  REANALYZE: 'reanalyze',
  SWITCH_REPO: 'switch_repo',
  CONFIRM_CREATE_TASK: 'confirm_create_task',
  COPY_FOLLOWUP: 'copy_followup',
  RERUN_WITH_CONTEXT: 'rerun_with_context',
  IGNORE: 'ignore',
});

export function resolveProjectPath(...segments) {
  return path.join(PROJECT_ROOT, ...segments);
}
