import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

export const CASE_STATES = Object.freeze({
  COLLECTING: 'COLLECTING',
  ENRICHING: 'ENRICHING',
  TRIAGING: 'TRIAGING',
  WAITING_MORE: 'WAITING_MORE',
  PENDING_TARGET_PICK: 'PENDING_TARGET_PICK',
  PENDING_CLARIFY: 'PENDING_CLARIFY',
  PENDING_REPO_SELECT: 'PENDING_REPO_SELECT',
  PENDING_APPROVAL: 'PENDING_APPROVAL',
  ANALYZING_CODE: 'ANALYZING_CODE',
  PENDING_REPLY_REVIEW: 'PENDING_REPLY_REVIEW',
  PENDING_TASK_CONFIRM: 'PENDING_TASK_CONFIRM',
  COMPLETED: 'COMPLETED',
  IGNORED: 'IGNORED',
  ERROR: 'ERROR',
});

export const TERMINAL_CASE_STATES = Object.freeze(
  new Set([CASE_STATES.COMPLETED, CASE_STATES.IGNORED]),
);

export const IN_FLIGHT_CASE_STATES = Object.freeze(
  new Set([
    CASE_STATES.ENRICHING,
    CASE_STATES.TRIAGING,
    CASE_STATES.ANALYZING_CODE,
  ]),
);

export const INTENTS = Object.freeze({
  WAIT_MORE: 'WAIT_MORE',
  IGNORE: 'IGNORE',
  NEED_CLARIFICATION: 'NEED_CLARIFICATION',
  NEED_MORE_HISTORY: 'NEED_MORE_HISTORY',
  NO_ACTIVE_DEMAND: 'NO_ACTIVE_DEMAND',
  READY_CODE_QA: 'READY_CODE_QA',
  READY_TASK: 'READY_TASK',
});

export const SOURCE_KINDS = Object.freeze({
  CODE: 'code',
  KNOWLEDGE: 'knowledge',
});

export const CARD_ACTIONS = Object.freeze({
  PICK_LOOKUP_TARGET: 'pick_lookup_target',
  SELECT_REPO: 'select_repo',
  SELECT_BRANCH: 'select_branch',
  TOGGLE_APPROVAL_ADVANCED: 'toggle_approval_advanced',
  APPLY_APPROVAL_OPTIONS: 'apply_approval_options',
  APPROVE_RECOMMENDED_REPO: 'approve_recommended_repo',
  HANDOFF_DEEP_QA: 'handoff_deep_qa',
  LOAD_MORE_HISTORY: 'load_more_history',
  CONVERT_TO_TASK: 'convert_to_task',
  CONVERT_TO_CODE_QA: 'convert_to_code_qa',
  RECHECK_AUTH: 'recheck_auth',
  CONFIRM_COPY_REPLY: 'confirm_copy_reply',
  SEND_PLAIN_TEXT_REPLY: 'send_plain_text_reply',
  REANALYZE: 'reanalyze',
  CANCEL_RERUN: 'cancel_rerun',
  SWITCH_REPO: 'switch_repo',
  CONFIRM_CREATE_TASK: 'confirm_create_task',
  SUBMIT_QUICK_TASK: 'submit_quick_task',
  COPY_FOLLOWUP: 'copy_followup',
  RERUN_WITH_CONTEXT: 'rerun_with_context',
  IGNORE: 'ignore',
  UNDO_IGNORE: 'undo_ignore',
  FORCE_ANALYZE_WAITING: 'force_analyze_waiting',
  CONFIRM_NEW_CHAT: 'confirm_new_chat',
  CANCEL_NEW_CHAT: 'cancel_new_chat',
  UPGRADE_DIRECT_CHAT: 'upgrade_direct_chat',
  APPLY_PENDING_FOLLOWUPS: 'apply_pending_followups',
  QUICK_PICK_RECENT_CONTACT: 'quick_pick_recent_contact',
  SUBMIT_QUICK_LOOKUP: 'submit_quick_lookup',
  SUBMIT_QUICK_CODE_QA: 'submit_quick_code_qa',
  SUBMIT_QUICK_HANDOFF: 'submit_quick_handoff',
});

export const BOT_MENU_KEYS = Object.freeze({
  LOOKUP_COLLEAGUE: 'menu_lookup_colleague',
  CODE_QA: 'menu_code_qa',
  CREATE_TASK: 'menu_create_task',
  IDE_HANDOFF: 'menu_ide_handoff',
  NEW_CHAT: 'menu_new_chat',
  STATUS: 'menu_status',
  REPOS: 'menu_repos',
  AUTH: 'menu_auth',
  HELP: 'menu_help',
});

export const RECOMMENDED_BOT_MENU_KEYS = Object.freeze([
  BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
  BOT_MENU_KEYS.CODE_QA,
  BOT_MENU_KEYS.CREATE_TASK,
  BOT_MENU_KEYS.NEW_CHAT,
  BOT_MENU_KEYS.HELP,
]);

export function resolveProjectPath(...segments) {
  return path.join(PROJECT_ROOT, ...segments);
}

export const DEFAULT_RESOURCE_DIR = resolveProjectPath('data', 'resources');
export const DEFAULT_HANDOFF_DIR = resolveProjectPath('data', 'handoffs');
export const RESOURCE_DOWNLOAD_SUBDIR = 'lark-im-resources';

export function resolveResourceDownloadDir(baseDir = DEFAULT_RESOURCE_DIR) {
  const resolved = path.resolve(baseDir || DEFAULT_RESOURCE_DIR);
  return path.basename(resolved) === RESOURCE_DOWNLOAD_SUBDIR
    ? resolved
    : path.join(resolved, RESOURCE_DOWNLOAD_SUBDIR);
}
