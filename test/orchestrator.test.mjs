import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BOT_MENU_KEYS, CASE_STATES, CARD_ACTIONS, INTENTS } from '../src/types.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import { SingleFlightQueue } from '../src/core/locks.mjs';
import { FlagPoller } from '../src/lark/flag-poller.mjs';
import { buildDemandApprovalCard, validateCard2Schema } from '../src/lark/cards.mjs';
import {
  createGitBranchManager,
  formatBranchOptionLabel,
  getHeadCommitSha,
  rankBranchCandidates,
  resolveManualBranchInput,
} from '../src/git/branches.mjs';
import { CopilotOrchestrator } from '../src/core/orchestrator.mjs';

const OWNER_ID = 'ou_owner_joey';
const COLLEAGUE_ID = 'ou_colleague_bob';
const STRANGER_ID = 'ou_stranger_eve';

function createTempConfigFile(repos, extraConfig = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-orch-'));
  const filePath = path.join(dir, 'repos.json');
  const payload = {
    ownerOpenId: OWNER_ID,
    ...(extraConfig.botOpenId ? { botOpenId: extraConfig.botOpenId } : {}),
    appId: 'cli_test_app',
    defaultTasklistGuid: 'tl_default_1',
    flagPoller: { enabled: true, intervalMs: 60000, ...(extraConfig.flagPoller || {}) },
    debounce: { textMs: 15, mediaMs: 25, maxWaitMs: 60, ...(extraConfig.debounce || {}) },
    triage: { mode: 'stream', model: 'gemini-3.8-flash-low', timeoutMs: 5000, recycleAfterTurns: 10 },
    directChat: {
      mode: 'stream',
      model: 'gemini-4-hydrogen-low',
      timeoutMs: 5000,
      maxTurns: 10,
      idleTimeoutMs: 1800000,
      thinkingEmoji: 'THINKING',
      ...(extraConfig.directChat || {}),
    },
    codeQa: { model: 'claude-sonnet-5-5-medium', timeoutMs: 5000, ...(extraConfig.codeQa || {}) },
    ideHandoff: {
      handoffDir: path.join(dir, 'handoffs'),
      ...(extraConfig.ideHandoff || {}),
    },
    lookup: {
      pageSize: 25,
      maxPages: 3,
      maxMessages: 60,
      expandStep: 20,
      maxLookbackDays: 7,
      maxAttachmentBytes: 15728640,
      ...(extraConfig.lookup || {}),
    },
    authCheckIntervalMs: extraConfig.authCheckIntervalMs ?? 0,
    ...(extraConfig.startupAuthCheckDelayMs !== undefined
      ? { startupAuthCheckDelayMs: extraConfig.startupAuthCheckDelayMs }
      : {}),
    repos: repos || [
      { id: 'repo-ups', label: '6-10k-ups-hv-single', path: 'C:\\repos\\ups', hint: 'UPS firmware' },
      { id: 'repo-wt', label: 'vmh_ct3k_wt', path: 'C:\\repos\\wt', hint: 'WT firmware' },
    ],
  };
  fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  return { dir, filePath, config: payload };
}

function createHarness({
  triageHandler,
  directChatHandler,
  extractDemandWindowHandler,
  analyzeHandler,
  mgetHandler,
  listChatHandler,
  listFlagsHandler,
  searchUsersHandler,
  searchChatsHandler,
  sendPlainTextHandler,
  addReactionHandler,
  deleteReactionHandler,
  authStatusHandler,
  createTaskHandler,
  gitManager,
  repos,
  extraConfig,
  withRealFlagPoller = false,
} = {}) {
  const { dir, filePath, config } = createTempConfigFile(repos, extraConfig);
  const db = new CopilotDb(':memory:');
  const uatQueue = new SingleFlightQueue();
  const eventBus = new EventEmitter();
  eventBus.start = () => {};
  eventBus.stop = async () => {};

  const sentCards = [];
  const patchedCards = [];
  const sentPlainTexts = [];
  const reactionsAdded = [];
  const reactionsDeleted = [];
  const createdTasks = [];
  const clipboardWrites = [];
  const triageCalls = [];
  const directChatCalls = [];
  let directChatResets = 0;
  let directChatTurns = 0;
  const demandWindowCalls = [];
  const analyzeCalls = [];
  const cancelCalls = [];
  const branchCalls = [];
  const prewarmCalls = [];
  const createdWorktrees = [];
  const removedWorktrees = [];
  let cardSeq = 0;

  const defaultMockBranchesForRepo = (repoPath) => {
    const p = String(repoPath || '').toLowerCase();
    if (p.includes('wt')) {
      return [
        {
          ref: 'refs/heads/main',
          shortName: 'main',
          refShort: 'main',
          shortSha: '444dddd',
          fullSha: '444dddd000000000000000000000000000000000',
          committerUnix: 1732400000,
          committerDate: '2026-11-24',
          source: 'local+origin',
          hasDivergedPeer: false,
          isCheckedOut: true,
        },
        {
          ref: 'refs/heads/Debug_WT_CAN',
          shortName: 'Debug_WT_CAN',
          refShort: 'Debug_WT_CAN',
          shortSha: '555eeee',
          fullSha: '555eeee000000000000000000000000000000000',
          committerUnix: 1732350000,
          committerDate: '2026-11-23',
          source: 'local',
          hasDivergedPeer: false,
          isCheckedOut: false,
        },
      ];
    }
    return [
      {
        ref: 'refs/heads/main',
        shortName: 'main',
        refShort: 'main',
        shortSha: '111aaaa',
        fullSha: '111aaaa000000000000000000000000000000000',
        committerUnix: 1732400000,
        committerDate: '2026-11-24',
        source: 'local+origin',
        hasDivergedPeer: false,
        isCheckedOut: true,
      },
      {
        ref: 'refs/heads/Dev_zy',
        shortName: 'Dev_zy',
        refShort: 'Dev_zy',
        shortSha: '222bbbb',
        fullSha: '222bbbb000000000000000000000000000000000',
        committerUnix: 1732300000,
        committerDate: '2026-11-23',
        source: 'local',
        hasDivergedPeer: false,
        isCheckedOut: false,
      },
      {
        ref: 'refs/remotes/origin/Customization_天科纳能_V156',
        shortName: 'Customization_天科纳能_V156',
        refShort: 'origin/Customization_天科纳能_V156',
        shortSha: '333cccc',
        fullSha: '333cccc000000000000000000000000000000000',
        committerUnix: 1732200000,
        committerDate: '2026-11-22',
        source: 'origin',
        hasDivergedPeer: false,
        isCheckedOut: false,
      },
    ];
  };

  const mockGitManager = {
    formatBranchOptionLabel,
    rankBranchCandidates,
    resolveManualBranchInput,
    async listRepoBranches(repoPath, opts = {}) {
      branchCalls.push({ repoPath, opts });
      return defaultMockBranchesForRepo(repoPath);
    },
    async prewarmRepoBranches(reposList = []) {
      prewarmCalls.push(
        (Array.isArray(reposList) ? reposList : []).map((r) =>
          typeof r === 'string' ? { path: r } : { id: r?.id || '', path: r?.path || '' }
        )
      );
      return { warmed: Array.isArray(reposList) ? reposList.length : 0, failed: 0 };
    },
    async createDetachedWorktree({ repoPath, repoId, caseId, branchRef }) {
      const branches = defaultMockBranchesForRepo(repoPath);
      const matched = branches.find((b) => b.ref === branchRef) || branches[0];
      const worktreePath = path.join(
        os.tmpdir(),
        'feishu-agy-wt-mock',
        `${repoId || 'repo'}-${String(caseId || 'case').slice(0, 8)}-${createdWorktrees.length + 1}`
      );
      const snapshot = {
        worktreePath,
        repoPath,
        ref: branchRef,
        commitSha: matched?.fullSha || '111aaaa000000000000000000000000000000000',
        shortSha: matched?.shortSha || '111aaaa',
      };
      createdWorktrees.push(snapshot);
      return snapshot;
    },
    async removeDetachedWorktree({ repoPath, worktreePath }) {
      removedWorktrees.push({ repoPath, worktreePath });
    },
    async cleanupOrphanWorktrees() {
      return { removedEntries: [], prunedRepos: [], errors: [] };
    },
  };

  const effectiveGitManager = gitManager || mockGitManager;

  const larkCli = {
    async sendInteractiveCard({ userId, card, idempotencyKey }) {
      assert.equal(validateCard2Schema(card), true, 'Sent card must be valid Card 2.0');
      cardSeq += 1;
      const msgId = `om_card_${cardSeq}`;
      sentCards.push({ userId, card, idempotencyKey, messageId: msgId });
      return { ok: true, data: { ok: true, data: { message_id: msgId } } };
    },
    async patchInteractiveCard({ messageId, card }) {
      assert.equal(validateCard2Schema(card), true, 'Patched card must be valid Card 2.0');
      patchedCards.push({ messageId, card });
      return { ok: true, data: { ok: true } };
    },
    async sendPlainText(opts) {
      sentPlainTexts.push(opts);
      if (sendPlainTextHandler) return sendPlainTextHandler(opts);
      return { ok: true, data: { ok: true, data: { message_id: `om_txt_${sentPlainTexts.length}` } } };
    },
    async addMessageReaction(opts) {
      reactionsAdded.push(opts);
      if (addReactionHandler) return addReactionHandler(opts);
      return {
        ok: true,
        reactionId: `react_${reactionsAdded.length}`,
        data: { data: { reaction_id: `react_${reactionsAdded.length}` } },
      };
    },
    async deleteMessageReaction(opts) {
      reactionsDeleted.push(opts);
      if (deleteReactionHandler) return deleteReactionHandler(opts);
      return { ok: true, data: { code: 0 } };
    },
    async mgetMessages(opts) {
      if (mgetHandler) return mgetHandler(opts);
      return { ok: true, data: { ok: true, data: { messages: [] } } };
    },
    async listChatMessages(opts) {
      if (listChatHandler) return listChatHandler(opts);
      return { ok: true, data: { ok: true, data: { messages: [] } } };
    },
    async listFlags(opts) {
      if (listFlagsHandler) return listFlagsHandler(opts);
      return { ok: true, data: { ok: true, data: { flag_items: [], has_more: false, page_token: '' } } };
    },
    async fetchDoc() {
      return { ok: true, data: { ok: true, data: { document: { content: 'Doc excerpt' } } } };
    },
    async createTask(opts) {
      createdTasks.push(opts);
      if (createTaskHandler) return createTaskHandler(opts);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            task: {
              guid: 'task_guid_100',
              summary: opts.summary,
              url: 'https://applink.feishu.cn/client/todo/detail?guid=task_guid_100',
            },
          },
        },
      };
    },
    async authStatus() {
      if (authStatusHandler) return authStatusHandler();
      return {
        ok: true,
        data: {
          identities: {
            bot: { available: true, verified: true, status: 'ready', appName: 'Joey' },
            user: {
              available: true,
              verified: true,
              status: 'ready',
              tokenStatus: 'valid',
              expiresAt: '2099-01-01T00:00:00+08:00',
              refreshExpiresAt: '2099-01-08T00:00:00+08:00',
            },
          },
        },
      };
    },
  };

  if (searchUsersHandler) {
    larkCli.searchUsers = searchUsersHandler;
  }
  if (searchChatsHandler) {
    larkCli.searchChats = searchChatsHandler;
  }

  let cancelByKeyHandler = null;
  const agyRunner = {
    disposed: false,
    setCancelByKeyHandler(fn) {
      cancelByKeyHandler = fn;
    },
    cancelByKey(key) {
      cancelCalls.push(key);
      if (typeof cancelByKeyHandler === 'function') {
        return cancelByKeyHandler(key);
      }
      return false;
    },
    async triage(prompt) {
      triageCalls.push(prompt);
      if (triageHandler) return triageHandler(prompt, triageCalls.length);
      return {
        conversationId: 'conv_triage_1',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: '逆变器 E03 故障排查',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    async directChat(promptOrBuilder, opts = {}) {
      const isFirstTurn = directChatTurns === 0;
      const prompt =
        typeof promptOrBuilder === 'function'
          ? promptOrBuilder({ isFirstTurn })
          : String(promptOrBuilder ?? '');
      directChatCalls.push({ prompt, isFirstTurn, opts });
      directChatTurns += 1;
      if (directChatHandler) {
        return directChatHandler(prompt, { isFirstTurn, turn: directChatTurns, opts });
      }
      return {
        conversationId: 'conv_chat_mock',
        reply: `直聊回复 #${directChatTurns}`,
        turns: directChatTurns,
        maxTurns: config.directChat?.maxTurns ?? 10,
      };
    },
    resetDirectChat() {
      directChatResets += 1;
      directChatTurns = 0;
    },
    getDirectChatStatus() {
      return {
        active: directChatTurns > 0,
        turns: directChatTurns,
        maxTurns: config.directChat?.maxTurns ?? 10,
        model: config.directChat?.model || 'gemini-4-hydrogen-low',
      };
    },
    async extractDemandWindow(prompt) {
      demandWindowCalls.push(prompt);
      if (extractDemandWindowHandler) {
        return extractDemandWindowHandler(prompt, demandWindowCalls.length);
      }
      return {
        conversationId: 'conv_dw_1',
        structured: {
          decision: INTENTS.READY_CODE_QA,
          start_message_id: '',
          end_message_id: '',
          time_range_label: '',
          problem_summary: '测试问题摘要',
          demand_summary: '测试需求摘要',
          recommended_repo_ids: ['repo-ups'],
          recommendation_reason: '匹配 UPS 固件',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    async analyzeCode(opts) {
      analyzeCalls.push(opts);
      if (analyzeHandler) return analyzeHandler(opts, analyzeCalls.length);
      return {
        conversationId: 'conv_qa_1',
        structured: {
          internal_analysis: '根因在 `src/fault.c:42`',
          evidence_files: ['src/fault.c:40-55'],
          external_reply_draft: '您好，经核查代码，E03 故障由母线过压保护阈值触发导致，建议确认采样电阻分压比。',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
    dispose() {
      this.disposed = true;
    },
  };

  const flagPoller = withRealFlagPoller
    ? new FlagPoller({ larkCli, uatQueue, db, intervalMs: 60000, logger: { info() {}, warn() {}, error() {} } })
    : Object.assign(new EventEmitter(), { start() {}, stop() {} });

  const orchestrator = new CopilotOrchestrator({
    config,
    configPath: filePath,
    db,
    larkCli,
    uatQueue,
    eventBus,
    flagPoller,
    agyRunner,
    gitManager: effectiveGitManager,
    writeClipboard: async (text) => {
      clipboardWrites.push(text);
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  const cleanup = async () => {
    await orchestrator.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    config,
    configPath: filePath,
    db,
    eventBus,
    flagPoller,
    orchestrator,
    sentCards,
    patchedCards,
    sentPlainTexts,
    reactionsAdded,
    reactionsDeleted,
    createdTasks,
    clipboardWrites,
    triageCalls,
    directChatCalls,
    get directChatResets() {
      return directChatResets;
    },
    demandWindowCalls,
    analyzeCalls,
    cancelCalls,
    agyRunner,
    branchCalls,
    prewarmCalls,
    createdWorktrees,
    removedWorktrees,
    cleanup,
  };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

test('Scenario 1 (Code QA): merge_forward -> READY_CODE_QA -> SELECT_REPO -> analyzeCode -> CONFIRM_COPY_REPLY', async () => {
  const h = createHarness({
    mgetHandler: async ({ messageIds }) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: messageIds[0],
              msg_type: 'merge_forward',
              content: '同事问：6-10k 逆变器报 E03 故障码怎么排查？',
            },
          ],
        },
      },
    }),
  });

  try {
    h.orchestrator.start();

    h.eventBus.emit('message', {
      message_id: 'om_mf_qa_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'merge_forward',
      content: '[Merge Forward]',
      create_time: '1000',
    });

    await sleep(90);

    assert.equal(h.triageCalls.length, 1);
    assert.ok(h.triageCalls[0].includes('6-10k 逆变器报 E03 故障码怎么排查'));
    assert.equal(h.sentCards.length, 1);
    assert.equal(h.sentCards[0].userId, OWNER_ID);
    assert.equal(h.sentCards[0].card.header.title.content, '正在处理新消息');

    const approvalPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '请确认目标仓库与分支'
    );
    assert.ok(approvalPatch, 'Should patch card to unified repo+branch approval card');

    const cases = h.db.listRecentCases(5);
    assert.equal(cases.length, 1);
    const caseId = cases[0].case_id;
    assert.equal(cases[0].state, CASE_STATES.PENDING_APPROVAL);

    // Click SELECT_REPO -> switches repo & refreshes branch dropdown without analyzing
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId,
        repoId: 'repo-ups',
      }),
    });

    assert.equal(h.analyzeCalls.length, 0, 'SELECT_REPO must not start analyzeCode directly');
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_APPROVAL);

    // Submit repo + branch approval
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/main',
        branch_input: '',
        extra_guidance: '',
      }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.createdWorktrees.length, 1);
    assert.equal(h.removedWorktrees.length, 1);
    assert.equal(h.analyzeCalls[0].repoPath, h.createdWorktrees[0].worktreePath);

    const analyzingPatch = h.patchedCards.find((p) =>
      JSON.stringify(p.card).includes('6-10k-ups-hv-single') &&
      JSON.stringify(p.card).includes('main')
    );
    assert.ok(analyzingPatch, 'Should patch card with analyzing snapshot progress message');

    const reviewPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '分析完成 · 请确认回复'
    );
    assert.ok(reviewPatch, 'Should patch card to reply review card');
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // Non-destructive copy: writes clipboard, keeps PENDING_REPLY_REVIEW, does NOT auto-send duplicate plain text
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({
        reply_draft: '您好，E03 故障请先检查母线采样电阻分压比。',
      }),
    });

    assert.deepEqual(h.clipboardWrites, ['您好，E03 故障请先检查母线采样电阻分压比。']);
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(h.sentPlainTexts.length, 0, 'Copy must not auto-broadcast duplicate plain text');
    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '分析完成 · 请确认回复');
    assert.ok(JSON.stringify(lastPatch.card).includes('已复制到剪贴板'));
    assert.ok(JSON.stringify(lastPatch.card).includes('您好，E03 故障请先检查母线采样电阻分压比。'));
  } finally {
    await h.cleanup();
  }
});

test('Scenario 1B (Clarification): group @Joey -> NEED_CLARIFICATION sent ONLY to owner -> COPY_FOLLOWUP & RERUN_WITH_CONTEXT', async () => {
  let triageTurn = 0;
  const h = createHarness({
    triageHandler: async (prompt) => {
      triageTurn += 1;
      if (triageTurn === 1) {
        return {
          conversationId: 'conv_t_1',
          structured: {
            intent: INTENTS.NEED_CLARIFICATION,
            summary: '同事反馈机器开机无反应，缺少具体型号',
            missing_info: ['机器型号', '固件版本'],
            suggested_followup_reply: '您好，方便确认下机器具体型号和当前固件版本吗？',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'MID',
          },
        };
      }
      assert.ok(prompt.includes('Owner notes:\n型号是 VMH CT3K'));
      return {
        conversationId: 'conv_t_2',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: 'VMH CT3K 开机无反应排查',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    h.eventBus.emit('message', {
      message_id: 'om_grp_clarify_1',
      chat_id: 'oc_group_support',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 机器开机没反应怎么回事',
      create_time: '2000',
    });

    await sleep(70);

    // Strictly NEVER send cards to colleague or group chat
    assert.equal(h.sentCards.length, 1);
    assert.equal(h.sentCards[0].userId, OWNER_ID);
    assert.notEqual(h.sentCards[0].userId, COLLEAGUE_ID);
    assert.notEqual(h.sentCards[0].userId, 'oc_group_support');

    // Quiet passive group @Joey: sends clarify card directly (no noisy pre-triage progress card)
    const clarifyCard =
      h.sentCards.find((c) => c.card.header.title.content === '需要补充信息') ||
      h.patchedCards.find((p) => p.card.header.title.content === '需要补充信息');
    assert.ok(clarifyCard);
    const caseId = h.db.listRecentCases(1)[0].case_id;
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_CLARIFY);

    // Test RERUN_WITH_CONTEXT first
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_name: CARD_ACTIONS.RERUN_WITH_CONTEXT,
      form_value: JSON.stringify({ extra_context: '型号是 VMH CT3K' }),
    });
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_APPROVAL);

    // Also test non-destructive COPY_FOLLOWUP on another clarify case (stays PENDING_CLARIFY for quoted continuation)
    triageTurn = 0;
    h.eventBus.emit('message', {
      message_id: 'om_grp_clarify_2',
      chat_id: 'oc_group_support_2',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 告警了帮看下',
      create_time: '3000',
    });

    await sleep(70);
    const cases2 = h.db.listRecentCases(5);
    const case2 = cases2.find((c) => c.source_msg_id === 'om_grp_clarify_2');
    assert.equal(case2.state, CASE_STATES.PENDING_CLARIFY);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.COPY_FOLLOWUP,
        caseId: case2.case_id,
      }),
    });

    assert.deepEqual(h.clipboardWrites, ['您好，方便确认下机器具体型号和当前固件版本吗？']);
    assert.equal(h.db.getCase(case2.case_id).state, CASE_STATES.PENDING_CLARIFY);
  } finally {
    await h.cleanup();
  }
});

test('Scenario 2 (Task Creation): READY_TASK -> buildTaskPreviewCard -> CONFIRM_CREATE_TASK (edits & overflow description fallback)', async () => {
  const longDescription = '详细需求说明：需要核对 ADC 采样与保护阈值配置。'.repeat(35); // > 900 chars
  assert.ok(longDescription.length > 900);

  const h = createHarness({
    triageHandler: async () => ({
      conversationId: 'conv_task_1',
      structured: {
        intent: INTENTS.READY_TASK,
        summary: '周五前完成 E03 阈值核对',
        missing_info: [],
        suggested_followup_reply: '',
        task_draft: {
          summary: '核对 E03 保护阈值',
          description: longDescription,
          due_iso: '2026-11-30',
        },
        confidence: 'HIGH',
      },
    }),
  });

  try {
    h.orchestrator.start();

    h.eventBus.emit('message', {
      message_id: 'om_task_msg_1',
      chat_id: 'oc_group_pm',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 下周一前把 E03 保护阈值核对一下',
      create_time: '4000',
    });

    await sleep(70);

    const previewCard =
      h.sentCards.find((c) => c.card.header.title.content === '待办任务预览') ||
      h.patchedCards.find((p) => p.card.header.title.content === '待办任务预览');
    assert.ok(previewCard);
    const caseData = h.db.listRecentCases(1)[0];
    assert.equal(caseData.state, CASE_STATES.PENDING_TASK_CONFIRM);

    // Simulate submitting overflow task preview where task_description input is ""
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: caseData.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({
        task_summary: '核对 E03 保护阈值（已确认）',
        task_description: '',
        task_due: '2026-12-01',
      }),
    });

    assert.equal(h.createdTasks.length, 1);
    assert.equal(h.createdTasks[0].assignee, OWNER_ID);
    assert.equal(h.createdTasks[0].summary, '核对 E03 保护阈值（已确认）');
    assert.equal(h.createdTasks[0].description, longDescription);
    assert.equal(h.createdTasks[0].due, '2026-12-01');
    assert.equal(h.createdTasks[0].tasklistId, 'tl_default_1');

    assert.equal(h.db.getCase(caseData.case_id).state, CASE_STATES.COMPLETED);
    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '✅ 飞书任务已创建');
    assert.ok(JSON.stringify(lastPatch.card).includes('task_guid_100'));
  } finally {
    await h.cleanup();
  }
});

test('Flag Poller Trigger: cold start skips old flags, new om_ flag enters triage, duplicates ignored', async () => {
  let pollCall = 0;
  const h = createHarness({
    withRealFlagPoller: true,
    listFlagsHandler: async () => {
      pollCall += 1;
      if (pollCall === 1) {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              flag_items: [{ item_id: 'om_flag_old_1' }, { item_id: 'oc_chat_bookmark_1' }],
              has_more: false,
              page_token: 'pt_cold',
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            flag_items: [
              { item_id: 'om_flag_old_1' },
              { item_id: 'om_flag_new_1', chat_id: 'oc_flag_chat' },
            ],
            messages: [
              {
                message_id: 'om_flag_new_1',
                chat_id: 'oc_flag_chat',
                chat_type: 'group',
                sender: { id: COLLEAGUE_ID },
                message_type: 'text',
                content: '逆变器 MPPT 追踪异常怎么定位？',
              },
            ],
            has_more: false,
            page_token: 'pt_2',
          },
        },
      };
    },
  });

  try {
    h.orchestrator._bindListeners();

    // Cold start tick: fast-forwards without triggering triage
    await h.flagPoller.tick();
    assert.equal(h.triageCalls.length, 0);

    // Second tick: emits om_flag_new_1 -> enters enrichment & triage
    await h.flagPoller.tick();
    await sleep(30);

    assert.equal(h.triageCalls.length, 1);
    assert.ok(h.triageCalls[0].includes('逆变器 MPPT 追踪异常怎么定位？'));
    const cases = h.db.listRecentCases(5);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].source_msg_id, 'om_flag_new_1');
    assert.equal(cases[0].state, CASE_STATES.PENDING_APPROVAL);

    // Third tick with same flag -> ignored cleanly
    await h.flagPoller.tick();
    await sleep(20);
    assert.equal(h.triageCalls.length, 1);
  } finally {
    await h.cleanup();
  }
});

test('Security Gate, DM Slash Commands, WAIT_MORE reuse, and Auth Alert', async () => {
  let triageIdx = 0;
  let authOk = false;
  const h = createHarness({
    triageHandler: async () => {
      triageIdx += 1;
      if (triageIdx === 1) {
        return {
          conversationId: 'conv_wait',
          structured: {
            intent: INTENTS.WAIT_MORE,
            summary: '第一段半句话',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'MID',
          },
        };
      }
      return {
        conversationId: 'conv_ready',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: '合并后的完整问题',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    authStatusHandler: async () =>
      authOk
        ? {
            ok: true,
            data: {
              identities: {
                bot: { available: true, verified: true, status: 'ready', appName: 'Joey' },
                user: { available: true, verified: true, status: 'ready', tokenStatus: 'valid' },
              },
            },
          }
        : {
            ok: true,
            data: {
              identities: {
                bot: { available: true, verified: true, status: 'ready', appName: 'Joey' },
                user: { available: true, verified: false, status: 'expired', tokenStatus: 'expired' },
              },
            },
          },
  });

  try {
    h.orchestrator.start();

    // 1. Unauthorized p2p sender ignored
    await h.orchestrator.handleMessage({
      message_id: 'om_unauth_1',
      chat_id: 'oc_stranger',
      chat_type: 'p2p',
      sender_id: STRANGER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '帮我查下代码',
    });

    // 2. Bot self-loop ignored
    await h.orchestrator.handleMessage({
      message_id: 'om_bot_self_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'bot',
      message_type: 'text',
      content: 'bot echo',
    });

    // 3. Unauthorized card_action operator ignored
    const resUnauthAction = await h.orchestrator.handleCardAction({
      operator_id: STRANGER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: 'fake' }),
    });
    assert.equal(resUnauthAction, null);

    await sleep(50);
    assert.equal(h.triageCalls.length, 0);
    assert.equal(h.sentCards.length, 0);

    // 4. DM slash commands /status, /repos, /auth, /help work without agyRunner
    await h.orchestrator.handleMessage({
      message_id: 'om_cmd_status',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/status',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_cmd_repos',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/repos',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_cmd_auth',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/auth',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_cmd_help',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/help',
    });

    assert.equal(h.triageCalls.length, 0);
    assert.equal(h.sentCards.length, 4);
    assert.equal(h.sentCards[0].card.header.title.content, 'Joey Copilot 运行状态');
    assert.equal(h.sentCards[1].card.header.title.content, '已加载仓库（2）');
    assert.equal(h.sentCards[2].card.header.title.content, '飞书授权需要重新登录');
    assert.equal(h.sentCards[3].card.header.title.content, 'Joey Copilot 使用帮助');

    // 5. WAIT_MORE -> subsequent message reuses existing WAITING_MORE case
    await h.orchestrator.handleMessage({
      message_id: 'om_wait_1',
      chat_id: 'oc_wait_chat',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 在吗，我想问个问题',
      create_time: '1000',
    });
    await sleep(70);
    let cases = h.db.listRecentCases(5);
    assert.equal(cases.length, 1);
    assert.equal(cases[0].state, CASE_STATES.WAITING_MORE);
    const originalCaseId = cases[0].case_id;

    await h.orchestrator.handleMessage({
      message_id: 'om_wait_2',
      chat_id: 'oc_wait_chat',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '母线过压保护阈值是多少？',
      create_time: '2000',
    });
    await sleep(70);
    cases = h.db.listRecentCases(5);
    assert.equal(cases.length, 1, 'Should reuse existing WAITING_MORE case');
    assert.equal(cases[0].case_id, originalCaseId);
    assert.equal(cases[0].state, CASE_STATES.PENDING_APPROVAL);
    assert.ok(h.triageCalls[1].includes('在吗，我想问个问题'));
    assert.ok(h.triageCalls[1].includes('母线过压保护阈值是多少？'));

    // 6. Periodic auth check sends buildAuthAlertCard when token invalid
    const check = await h.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(check.ok, false);
    const alertCard = h.sentCards.find((c) => c.card.header.title.content === '飞书授权告警');
    assert.ok(alertCard, 'Should send auth alert card to owner');
  } finally {
    await h.cleanup();
  }
});

test('REANALYZE (with & without repo_id), SWITCH_REPO, IGNORE, and >900-char reply overflow', async () => {
  const longReply = '详细排查结论：请检查母线电压采样电阻分压比与过压阈值寄存器配置。'.repeat(35);
  assert.ok(longReply.length > 900);

  let triageCount = 0;
  let analyzeCount = 0;
  const h = createHarness({
    triageHandler: async () => {
      triageCount += 1;
      if (triageCount === 1) {
        throw new Error('simulated triage timeout');
      }
      if (triageCount === 2) {
        return {
          conversationId: 'conv_t_recover',
          structured: {
            intent: INTENTS.READY_CODE_QA,
            summary: '恢复后的代码排查',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'HIGH',
          },
        };
      }
      return {
        conversationId: 'conv_t_ignore',
        structured: {
          intent: INTENTS.IGNORE,
          summary: '收到谢谢',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    analyzeHandler: async ({ repoPath, conversationId }) => {
      analyzeCount += 1;
      assert.equal(conversationId, undefined, 'Detached worktree runs must not reuse stale conversationId');
      if (analyzeCount === 1 || analyzeCount === 2) {
        assert.ok(repoPath.includes('repo-ups'), `Expected ups snapshot path, got ${repoPath}`);
      } else if (analyzeCount === 3) {
        assert.ok(repoPath.includes('repo-wt'), `Expected wt snapshot path, got ${repoPath}`);
      }
      return {
        conversationId: `conv_qa_${analyzeCount}`,
        structured: {
          internal_analysis: '分析完成',
          evidence_files: ['src/main.c:10-20'],
          external_reply_draft: longReply,
          needs_more_info: analyzeCount === 2,
          followup_questions: analyzeCount === 2 ? ['请提供 ADC 寄存器原始读数'] : [],
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Triage failure -> ERROR card -> REANALYZE without repo_id recovers via _triageAndRoute
    await h.orchestrator.handleMessage({
      message_id: 'om_err_recover_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '帮我排查下 E03 母线过压故障 https://corp.feishu.cn/docx/FaultDoc1',
      create_time: '1000',
    });
    await sleep(60);

    const case1 = h.db.listRecentCases(5)[0];
    assert.equal(case1.state, CASE_STATES.ERROR);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: case1.case_id }),
    });
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_APPROVAL);

    // 2. SELECT_REPO (switches platform) -> APPROVE_RECOMMENDED_REPO -> REANALYZE -> SWITCH_REPO -> SELECT_REPO -> APPROVE_RECOMMENDED_REPO
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: case1.case_id,
        repoId: 'repo-ups',
      }),
    });
    assert.equal(h.analyzeCalls.length, 0);
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: case1.case_id }),
    });
    const reanalyzePatch = h.patchedCards.at(-1);
    assert.ok(JSON.stringify(reanalyzePatch.card).includes('请提供 ADC 寄存器原始读数'));

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.SWITCH_REPO, caseId: case1.case_id }),
    });
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_APPROVAL);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: case1.case_id,
        repoId: 'repo-wt',
      }),
    });
    assert.equal(h.analyzeCalls.length, 2);
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/Debug_WT_CAN', branch_input: '', extra_guidance: '' }),
    });
    assert.equal(h.analyzeCalls.length, 3);

    // 3. Overflow CONFIRM_COPY_REPLY: non-destructive copy keeps PENDING_REPLY_REVIEW so user can edit and re-copy; non-empty note combines cleanly
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(h.clipboardWrites[0], longReply);
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // Editing & copying again on PENDING_REPLY_REVIEW is allowed without destroying the card
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '二次补充说明' }),
    });
    assert.equal(h.clipboardWrites.length, 2);
    assert.equal(h.clipboardWrites[1], `${longReply}\n\n补充备注：二次补充说明`);

    const overflowNoteCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_overflow_note_case',
      inbox_card_msg_id: 'om_card_overflow_note',
      analysis_json: { external_reply_draft: longReply },
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: overflowNoteCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '另请附带固件版本号' }),
    });
    assert.equal(h.clipboardWrites[2], `${longReply}\n\n补充备注：另请附带固件版本号`);

    // 4. INTENTS.IGNORE triage intent & CARD_ACTIONS.IGNORE button
    await h.orchestrator.handleMessage({
      message_id: 'om_ignore_triage',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '收到谢谢 [image]',
      create_time: '2000',
    });
    await sleep(60);
    const ignoredCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_ignore_triage');
    assert.equal(ignoredCase.state, CASE_STATES.IGNORED);

    const manualIgnoreCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPO_SELECT,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_manual_ign',
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: manualIgnoreCase.case_id }),
    });
    assert.equal(h.db.getCase(manualIgnoreCase.case_id).state, CASE_STATES.IGNORED);
  } finally {
    await h.cleanup();
  }
});

test('Edge cases: cards.mjs task form fields, group WAITING_MORE sender isolation, flagged merge_forward, >200 case lookup, concurrency guard', async () => {
  const mgetAsLog = [];
  let triageIdx = 0;
  let resolveSlowAnalyze;
  const slowAnalyzeGate = new Promise((r) => {
    resolveSlowAnalyze = r;
  });

  const h = createHarness({
    mgetHandler: async (opts) => {
      mgetAsLog.push(opts.as);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: opts.messageIds[0],
                chat_id: 'oc_priv_group',
                chat_type: 'group',
                sender_id: COLLEAGUE_ID,
                msg_type: 'merge_forward',
                content: 'Flagged 合并转发：CAN 通信超时排查',
              },
            ],
          },
        },
      };
    },
    triageHandler: async () => {
      triageIdx += 1;
      if (triageIdx === 1) {
        return {
          conversationId: 'conv_1',
          structured: {
            intent: INTENTS.WAIT_MORE,
            summary: '等同事补充',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'MID',
          },
        };
      }
      if (triageIdx === 2) {
        return {
          conversationId: 'conv_2',
          structured: {
            intent: INTENTS.READY_TASK,
            summary: '另一位同事的待办',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: {
              summary: '默认标题',
              description: '默认超长描述'.repeat(160),
              due_iso: '2026-12-05',
            },
            confidence: 'HIGH',
          },
        };
      }
      return {
        conversationId: 'conv_3',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: 'CAN 通信超时',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    analyzeHandler: async () => {
      await slowAnalyzeGate;
      return {
        conversationId: 'conv_slow',
        structured: {
          internal_analysis: 'ok',
          evidence_files: [],
          external_reply_draft: 'reply',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Different senders in the same group do NOT hijack each other's WAITING_MORE case
    await h.orchestrator.handleMessage({
      message_id: 'om_iso_1',
      chat_id: 'oc_shared_grp',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 在吗',
      create_time: '1000',
    });
    await sleep(60);

    await h.orchestrator.handleMessage({
      message_id: 'om_iso_2',
      chat_id: 'oc_shared_grp',
      chat_type: 'group',
      sender_id: 'ou_colleague_alice',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 周五前帮我梳理一下 CAN 协议变更',
      create_time: '2000',
    });
    await sleep(60);

    const sharedCases = h.db.listRecentCases(10);
    assert.equal(sharedCases.length, 2, 'Different sender in same group must get a separate case');
    const aliceCase = sharedCases.find((c) => c.source_sender_open_id === 'ou_colleague_alice');
    assert.equal(aliceCase.state, CASE_STATES.PENDING_TASK_CONFIRM);

    // 2. Submit using real cards.mjs field names (summary, description, due) with whitespace summary fallback
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: aliceCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({ summary: '   ', description: '', due: '2026-12-06' }),
    });
    assert.equal(h.createdTasks[0].summary, '默认标题');
    assert.equal(h.createdTasks[0].due, '2026-12-06');
    assert.ok(h.createdTasks[0].description.length > 900);

    // 3. Flagged merge_forward hydrates via as='user' and does NOT merge into WAITING_MORE in same chat
    await h.orchestrator.handleFlagMessage({
      message_id: 'om_flag_mf_1',
      chat_id: 'oc_shared_grp',
      message_type: 'merge_forward',
      content: '[Merge Forward]',
    });
    assert.equal(mgetAsLog[0], 'user');
    const afterFlagCases = h.db.listRecentCases(10);
    assert.equal(afterFlagCases.length, 3);
    const flagCase = afterFlagCases.find((c) => c.source_msg_id === 'om_flag_mf_1');
    assert.equal(flagCase.state, CASE_STATES.PENDING_APPROVAL);

    // 4. Lookup by inbox_card_msg_id works even when >200 newer cases exist
    const oldTarget = h.db.createCase({
      state: CASE_STATES.PENDING_REPO_SELECT,
      inbox_card_msg_id: 'om_old_card_999',
      source_msg_id: 'om_old_src_999',
    });
    for (let i = 0; i < 205; i += 1) {
      h.db.createCase({ state: CASE_STATES.COMPLETED, source_msg_id: `om_pad_${i}` });
    }
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_old_card_999',
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE }),
    });
    assert.equal(h.db.getCase(oldTarget.case_id).state, CASE_STATES.IGNORED);

    // 5. Concurrent double-click on same case is deduplicated while analyzeCode is in flight
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: flagCase.case_id,
        repoId: 'repo-ups',
      }),
    });
    const p1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: flagCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    await sleep(10);
    const p2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: flagCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    resolveSlowAnalyze();
    await Promise.all([p1, p2]);
    assert.equal(h.analyzeCalls.length, 1, 'Double click must not start duplicate analyzeCode');
  } finally {
    await h.cleanup();
  }
});


test('Startup crash recovery, graceful stop draining, GATE-7 group filter, and backfilledMessageIds seen tracking', async () => {
  let resolveSlowTriage;
  const slowTriageGate = new Promise((r) => {
    resolveSlowTriage = r;
  });
  let eventBusStoppedAt = 0;
  let triageFinishedAt = 0;

  const h = createHarness({
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_bf_prev_1',
              chat_id: 'oc_grp_gate7',
              sender_id: COLLEAGUE_ID,
              message_type: 'text',
              content: '前一条上下文：今天测试样机时发现异常',
              create_time: '900',
            },
            {
              message_id: 'om_gate7_mention',
              chat_id: 'oc_grp_gate7',
              sender_id: COLLEAGUE_ID,
              message_type: 'text',
              content: '帮我看下这台逆变器',
              create_time: '1000',
            },
          ],
        },
      },
    }),
    triageHandler: async () => {
      await slowTriageGate;
      triageFinishedAt = Date.now();
      return {
        conversationId: 'conv_drain',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: 'GATE-7 验收',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  const origStop = h.eventBus.stop.bind(h.eventBus);
  h.eventBus.stop = async () => {
    eventBusStoppedAt = Date.now();
    await origStop();
  };

  try {
    // 1. Seed stale in-flight cases before start()
    const staleEnrich = h.db.createCase({
      state: CASE_STATES.ENRICHING,
      source_msg_id: 'om_stale_1',
      inbox_card_msg_id: 'om_stale_card_1',
    });
    const staleAnalyze = h.db.createCase({
      state: CASE_STATES.ANALYZING_CODE,
      source_msg_id: 'om_stale_2',
    });

    h.orchestrator.start();
    await sleep(20);

    assert.equal(h.db.getCase(staleEnrich.case_id).state, CASE_STATES.ERROR);
    assert.equal(h.db.getCase(staleAnalyze.case_id).state, CASE_STATES.ERROR);
    const recoveryPatch = h.patchedCards.find((p) => p.messageId === 'om_stale_card_1');
    assert.ok(recoveryPatch, 'Should patch error card for stale case with inbox_card_msg_id');
    assert.equal(recoveryPatch.card.header.title.content, '服务重启中断');

    // 2. GATE-7: random group chatter without @Joey or mentions is ignored BEFORE markMessageSeen
    await h.orchestrator.handleMessage({
      message_id: 'om_grp_noise_1',
      chat_id: 'oc_grp_gate7',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '中午吃什么？',
      create_time: '800',
    });
    assert.equal(h.db.isMessageSeen('om_grp_noise_1'), false);

    // 3. GATE-7: group message with mentions array (even without literal @Joey text) is accepted
    h.eventBus.emit('message', {
      message_id: 'om_gate7_mention',
      chat_id: 'oc_grp_gate7',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '帮我看下这台逆变器',
      mentions: [{ id: { open_id: 'ou_bot_joey' }, name: 'Joey' }],
      create_time: '1000',
    });

    await sleep(35);
    assert.equal(h.triageCalls.length, 1);

    // 4. stop() waits for in-flight triage task before closing eventBus, agyRunner, and db
    const stopPromise = h.orchestrator.stop();
    await sleep(25);
    assert.equal(eventBusStoppedAt, 0, 'stop() must drain in-flight tasks before stopping eventBus');

    resolveSlowTriage();
    await stopPromise;

    assert.ok(triageFinishedAt > 0);
    assert.ok(eventBusStoppedAt >= triageFinishedAt);
  } finally {
    // Re-create closed db only for cleanup dir removal
    await h.cleanup();
  }
});

test('Backfilled message IDs marked seen and Terminal state replay guard blocks all side effects', async () => {
  const h = createHarness({
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_bf_seen_check',
              chat_id: 'oc_grp_bf',
              sender_id: COLLEAGUE_ID,
              message_type: 'text',
              content: '前情提要',
              create_time: '950',
            },
            {
              message_id: 'om_bf_anchor',
              chat_id: 'oc_grp_bf',
              sender_id: COLLEAGUE_ID,
              message_type: 'text',
              content: '@Joey 看下这个问题',
              create_time: '1000',
            },
          ],
        },
      },
    }),
  });

  try {
    h.orchestrator.start();
    h.eventBus.emit('message', {
      message_id: 'om_bf_anchor',
      chat_id: 'oc_grp_bf',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 看下这个问题',
      create_time: '1000',
    });
    await sleep(60);

    assert.equal(h.db.isMessageSeen('om_bf_seen_check'), true, 'Backfilled message ID must be marked seen');

    const completedCase = h.db.createCase({
      state: CASE_STATES.COMPLETED,
      repo_id: 'repo-ups',
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_term_1',
      triage_json: {
        suggested_followup_reply: '不应重复复制的追问',
        task_draft: { summary: '不应重复创建的任务', description: 'desc', due_iso: '2026-12-01' },
      },
      analysis_json: { external_reply_draft: '不应重复复制的回复' },
      payload: { recommendedRepoId: 'repo-ups', enriched: { combinedText: 'x' } },
    });

    const ignoredCase = h.db.createCase({
      state: CASE_STATES.IGNORED,
      repo_id: 'repo-ups',
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_term_2',
    });

    for (const action of [
      CARD_ACTIONS.CONFIRM_CREATE_TASK,
      CARD_ACTIONS.CONFIRM_COPY_REPLY,
      CARD_ACTIONS.COPY_FOLLOWUP,
      CARD_ACTIONS.REANALYZE,
      CARD_ACTIONS.SELECT_REPO,
      CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
    ]) {
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({ action, caseId: completedCase.case_id, repoId: 'repo-ups' }),
      });
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({ action, caseId: ignoredCase.case_id, repoId: 'repo-ups' }),
      });
    }

    assert.equal(h.createdTasks.length, 0);
    assert.equal(h.clipboardWrites.length, 0);
    assert.equal(h.analyzeCalls.length, 0);
    assert.equal(h.db.getCase(completedCase.case_id).state, CASE_STATES.COMPLETED);
    assert.equal(h.db.getCase(ignoredCase.case_id).state, CASE_STATES.IGNORED);
  } finally {
    await h.cleanup();
  }
});

test('DM Lookup Main Flow: elastic NEED_MORE_HISTORY -> PENDING_APPROVAL -> APPROVE_RECOMMENDED_REPO -> CONFIRM_COPY_REPLY + mobile plain text', async () => {
  const nowMs = Date.now();
  let dwCalls = 0;

  const h = createHarness({
    searchUsersHandler: async ({ query }) => {
      assert.equal(query, '张三');
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            users: [
              {
                open_id: 'ou_zhangsan',
                name: '张三',
                p2p_chat_id: 'oc_p2p_zhangsan',
              },
            ],
          },
        },
      };
    },
    listChatHandler: async ({ chatId, pageToken }) => {
      assert.equal(chatId, 'oc_p2p_zhangsan');
      if (!pageToken) {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'om_zs_3',
                  sender_id: 'ou_zhangsan',
                  sender_name: '张三',
                  message_type: 'text',
                  content: '对的，就是刚才那个 E03 故障',
                  create_time: String(nowMs - 60000),
                },
                {
                  message_id: 'om_zs_2',
                  sender_id: OWNER_ID,
                  sender_name: 'Joey',
                  message_type: 'text',
                  content: '具体是什么机型？',
                  create_time: String(nowMs - 120000),
                },
              ],
              has_more: true,
              page_token: 'pt_zs_page_2',
            },
          },
        };
      }
      if (pageToken === 'pt_zs_page_2') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'om_zs_1',
                  sender_id: 'ou_zhangsan',
                  sender_name: '张三',
                  message_type: 'text',
                  content: '6-10k UPS 机器在满载切换时偶尔报 E03',
                  create_time: String(nowMs - 180000),
                },
              ],
              has_more: true,
              page_token: 'pt_zs_page_3',
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_zs_0',
                sender_id: 'ou_zhangsan',
                sender_name: '张三',
                message_type: 'text',
                content: '更早之前的历史寒暄',
                create_time: String(nowMs - 300000),
              },
            ],
            has_more: false,
            page_token: '',
          },
        },
      };
    },
    extractDemandWindowHandler: async (prompt) => {
      dwCalls += 1;
      if (dwCalls === 1) {
        assert.ok(prompt.includes('[id:om_zs_3]'));
        return {
          conversationId: 'conv_dw_1',
          structured: {
            decision: INTENTS.NEED_MORE_HISTORY,
            start_message_id: 'om_zs_2',
            end_message_id: 'om_zs_3',
            time_range_label: '',
            problem_summary: '',
            demand_summary: '',
            recommended_repo_ids: [],
            recommendation_reason: '',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'LOW',
          },
        };
      }
      assert.ok(prompt.includes('[id:om_zs_1]'));
      return {
        conversationId: `conv_dw_${dwCalls}`,
        structured: {
          decision: INTENTS.READY_CODE_QA,
          start_message_id: 'om_zs_1',
          end_message_id: 'om_zs_3',
          time_range_label: '刚刚 ~ 3分钟前',
          problem_summary: '6-10k UPS 满载切换偶发 E03 故障',
          demand_summary: '排查 E03 触发阈值与采样滤波条件',
          recommended_repo_ids: ['repo-ups', 'repo-wt'],
          recommendation_reason: '明确提到 6-10k UPS 机型',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    analyzeHandler: async ({ repoPath, prompt }) => {
      assert.ok(repoPath.includes('repo-ups'), `Expected ups snapshot path, got ${repoPath}`);
      assert.ok(prompt.includes('Owner focus hint:\nE03报错'));
      assert.ok(prompt.includes('Owner notes:\n重点检查继电器切换时序'));
      assert.equal(
        prompt.includes('Owner notes:\nE03报错'),
        false,
        'focusHint must not be duplicated into Owner notes'
      );
      return {
        conversationId: 'conv_qa_lookup_1',
        structured: {
          internal_analysis: '确认 `UPS_6_10K` 分支下母线过压计数为 3 次',
          evidence_files: ['src/protect.c:100-140'],
          external_reply_draft: '张工你好，代码核查是满载切换瞬间母线电压波动触发 3 次连续过压保护。',
          needs_more_info: false,
          followup_questions: [],
          confidence: 'HIGH',
          checked_macros: ['UPS_6_10K', 'USE_RELAY_FAST_SWITCH'],
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    await h.orchestrator.handleMessage({
      message_id: 'om_dm_lookup_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@张三 E03报错',
      create_time: String(nowMs),
    });

    assert.equal(dwCalls, 2, 'Should elastically fetch page 2 when NEED_MORE_HISTORY is returned');
    const c1 = h.db.listRecentCases(5)[0];
    assert.equal(c1.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(c1.payload.recommendedRepoId, 'repo-ups');

    const approvalPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '聊天诉求已提取 · 请确认仓库与分支'
    );
    assert.ok(approvalPatch, 'Should show buildDemandApprovalCard');
    assert.ok(JSON.stringify(approvalPatch.card).includes('6-10k-ups-hv-single'));

    // Test LOAD_MORE_HISTORY reuses cached timeline + fetches page 3
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.LOAD_MORE_HISTORY, caseId: c1.case_id }),
    });
    assert.equal(dwCalls, 3);
    assert.equal(h.db.getCase(c1.case_id).payload.lookupTimeline.length, 4);

    // Approve recommended repo via form submit with extra_guidance
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', extra_guidance: '重点检查继电器切换时序' }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.db.getCase(c1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
    const reviewPatch = h.patchedCards.at(-1);
    assert.ok(JSON.stringify(reviewPatch.card).includes('UPS_6_10K'));
    assert.ok(JSON.stringify(reviewPatch.card).includes('高把握'));
    assert.equal(JSON.stringify(reviewPatch.card).includes('`HIGH`'), false);

    // Non-destructive copy reply -> clipboard only (no automatic plain text); opt-in SEND_PLAIN_TEXT_REPLY sends mobile plain text
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(h.clipboardWrites.length, 1);
    assert.equal(h.sentPlainTexts.length, 0);
    assert.equal(h.db.getCase(c1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY,
        caseId: c1.case_id,
        mode: 'reply',
      }),
    });
    assert.equal(h.sentPlainTexts.length, 1);
    assert.equal(h.sentPlainTexts[0].userId, OWNER_ID);
    assert.ok(h.sentPlainTexts[0].text.includes('满载切换瞬间母线电压波动'));
  } finally {
    await h.cleanup();
  }
});

test('DM Lookup Ambiguous -> PICK_LOOKUP_TARGET -> CONVERT_TO_CODE_QA / CONVERT_TO_TASK, date normalization, RECHECK_AUTH, and Flag Debounce Clustering', async () => {
  const nowMs = Date.now();
  let taskFailOnce = true;

  const h = createHarness({
    extraConfig: {
      flagPoller: { flagDebounceMs: 25 },
    },
    searchUsersHandler: async ({ query }) => {
      if (query === '王') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              users: [
                { open_id: 'ou_w1', name: '王一', p2p_chat_id: 'oc_p2p_w1' },
                { open_id: 'ou_w2', name: '王二', p2p_chat_id: 'oc_p2p_w2' },
              ],
            },
          },
        };
      }
      if (query === '无私聊') {
        return {
          ok: true,
          data: { ok: true, data: { users: [{ open_id: 'ou_nop2p', name: '无私聊' }] } },
        };
      }
      return { ok: true, data: { ok: true, data: { users: [] } } };
    },
    searchChatsHandler: async () => ({
      ok: true,
      data: { ok: true, data: { items: [] } },
    }),
    listChatHandler: async ({ chatId }) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: `om_msg_${chatId}`,
              sender_id: 'ou_w2',
              sender_name: '王二',
              message_type: 'text',
              content: '周五前把测试报告整理给我',
              create_time: String(nowMs - 30000),
            },
          ],
          has_more: false,
          page_token: '',
        },
      },
    }),
    extractDemandWindowHandler: async () => ({
      conversationId: 'conv_dw_task',
      structured: {
        decision: INTENTS.READY_TASK,
        start_message_id: 'om_msg_oc_p2p_w2',
        end_message_id: 'om_msg_oc_p2p_w2',
        time_range_label: '刚刚',
        problem_summary: '王二请求整理测试报告',
        demand_summary: '周五前整理测试报告',
        recommended_repo_ids: [],
        recommendation_reason: '',
        missing_info: [],
        suggested_followup_reply: '',
        task_draft: {
          summary: '整理测试报告',
          description: '发送测试报告给王二',
          due_iso: '2026-12-01',
        },
        confidence: 'HIGH',
      },
    }),
    createTaskHandler: async (opts) => {
      if (taskFailOnce) {
        taskFailOnce = false;
        return {
          ok: true,
          data: { ok: true, data: { error: { message: 'tasklist permission denied' } } },
        };
      }
      return {
        ok: true,
        data: { ok: true, data: { task: { guid: 'task_norm_1', summary: opts.summary } } },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Ambiguous lookup -> PENDING_TARGET_PICK -> PICK_LOOKUP_TARGET -> READY_TASK -> CONVERT_TO_CODE_QA -> CONVERT_TO_TASK
    await h.orchestrator.handleMessage({
      message_id: 'om_ambig_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@王',
    });

    const ambigCase = h.db.listRecentCases(5)[0];
    assert.equal(ambigCase.state, CASE_STATES.PENDING_TARGET_PICK);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.PICK_LOOKUP_TARGET,
        caseId: ambigCase.case_id,
        candidateIndex: 1,
      }),
    });
    assert.equal(h.db.getCase(ambigCase.case_id).state, CASE_STATES.PENDING_TASK_CONFIRM);

    // Convert task -> code QA -> back to task
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.CONVERT_TO_CODE_QA,
        caseId: ambigCase.case_id,
      }),
    });
    assert.equal(h.db.getCase(ambigCase.case_id).state, CASE_STATES.PENDING_APPROVAL);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.CONVERT_TO_TASK,
        caseId: ambigCase.case_id,
      }),
    });
    assert.equal(h.db.getCase(ambigCase.case_id).state, CASE_STATES.PENDING_TASK_CONFIRM);

    // 2. Task creation checks nested data.data.error and normalizes Card 2.0 'YYYY-MM-DD +0800' due date
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(ambigCase.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({
        summary: '整理测试报告',
        description: '详细说明',
        due: '2026-12-10 +0800',
      }),
    });
    assert.equal(h.createdTasks[0].due, '2026-12-10');
    assert.equal(h.db.getCase(ambigCase.case_id).state, CASE_STATES.ERROR);

    // 3. not_found and no_p2p lookup outcomes
    await h.orchestrator.handleMessage({
      message_id: 'om_nop2p_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@无私聊',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_notfound_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@不存在的人',
    });
    const recentAfterLookup = h.db.listRecentCases(5);
    assert.equal(recentAfterLookup[0].state, CASE_STATES.IGNORED);
    assert.equal(recentAfterLookup[1].state, CASE_STATES.IGNORED);

    // 4. Standalone RECHECK_AUTH card action without caseId patches original card in-place
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_standalone_auth_card',
      action_value: JSON.stringify({ action: CARD_ACTIONS.RECHECK_AUTH }),
    });
    const authCard = h.patchedCards.find(
      (c) =>
        c.messageId === 'om_standalone_auth_card' &&
        c.card.header.title.content.includes('飞书授权')
    );
    assert.ok(authCard, 'RECHECK_AUTH should patch auth status card in-place without requiring a caseId');

    // 5. Flag Debounce Clustering merges adjacent flags from same chat + sender into 1 case
    await h.orchestrator.handleFlagMessage({
      message_id: 'om_flag_cluster_1',
      chat_id: 'oc_flag_cluster',
      sender_id: COLLEAGUE_ID,
      message_type: 'text',
      content: '请看这个报警表格',
    });
    await h.orchestrator.handleFlagMessage({
      message_id: 'om_flag_cluster_2',
      chat_id: 'oc_flag_cluster',
      sender_id: COLLEAGUE_ID,
      message_type: 'file',
      content: 'fault_table.xlsx',
      resources: [],
    });

    await sleep(60);
    const clusteredCases = h.db
      .listRecentCases(10)
      .filter((c) => c.source_chat_id === 'oc_flag_cluster');
    assert.equal(clusteredCases.length, 1, 'Adjacent flagged messages from same chat+sender must cluster');
    assert.equal(clusteredCases[0].payload.messages.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('Fixes P1/P2: auth needs_refresh, REANALYZE failed lookup/LOAD_MORE_HISTORY, allTimeline #61..#75, @Bob group gate, >900 task desc merge, focusHint dedup', async () => {
  const nowMs = Date.now();

  // 1. checkAuthStatus: needs_refresh with valid refreshExpiresAt is OK without alerting;
  //    needs_refresh with expiring refreshExpiresAt still alerts
  {
    let mode = 'needs_refresh_ok';
    const h = createHarness({
      authStatusHandler: async () => {
        if (mode === 'needs_refresh_ok') {
          return {
            ok: true,
            data: {
              identities: {
                bot: { available: true, verified: true, status: 'ready', appName: 'Joey' },
                user: {
                  available: true,
                  verified: true,
                  status: 'ready',
                  tokenStatus: 'needs_refresh',
                  refreshExpiresAt: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString(),
                },
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            identities: {
              bot: { available: true, verified: true, status: 'ready', appName: 'Joey' },
              user: {
                available: true,
                verified: true,
                status: 'ready',
                tokenStatus: 'needs_refresh',
                refreshExpiresAt: new Date(Date.now() + 2 * 3600 * 1000).toISOString(),
              },
            },
          },
        };
      },
    });
    try {
      const okCheck = await h.orchestrator.checkAuthStatus({ alertOnFailure: true });
      assert.equal(okCheck.ok, true);
      assert.equal(okCheck.reason, '');
      assert.equal(h.sentCards.length, 0, 'needs_refresh with valid refreshExpiresAt must not alert');

      mode = 'needs_refresh_expiring';
      const warnCheck = await h.orchestrator.checkAuthStatus({ alertOnFailure: true });
      assert.equal(warnCheck.ok, false);
      assert.equal(h.sentCards.length, 1, 'Expiring refreshExpiresAt must still alert');
    } finally {
      await h.cleanup();
    }
  }

  // 2. REANALYZE retries failed resolveLookupTarget AND failed LOAD_MORE_HISTORY
  {
    let searchFailOnce = true;
    let page3FailOnce = true;
    const h = createHarness({
      searchUsersHandler: async () => {
        if (searchFailOnce) {
          searchFailOnce = false;
          return { ok: false, error: { message: 'transient search timeout' } };
        }
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              users: [{ open_id: 'ou_lisi', name: '李四', p2p_chat_id: 'oc_p2p_lisi' }],
            },
          },
        };
      },
      listChatHandler: async ({ pageToken }) => {
        if (!pageToken) {
          return {
            ok: true,
            data: {
              ok: true,
              data: {
                messages: [
                  {
                    message_id: 'om_ls_1',
                    sender_id: 'ou_lisi',
                    sender_name: '李四',
                    message_type: 'text',
                    content: 'CAN 帧丢包怎么排查',
                    create_time: String(nowMs - 60000),
                  },
                ],
                has_more: true,
                page_token: 'pt_ls_2',
              },
            },
          };
        }
        if (pageToken === 'pt_ls_2' && page3FailOnce) {
          page3FailOnce = false;
          return { ok: false, error: { message: 'transient history fetch failure' } };
        }
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'om_ls_0',
                  sender_id: 'ou_lisi',
                  sender_name: '李四',
                  message_type: 'text',
                  content: '更早的 CAN 波特率配置说明',
                  create_time: String(nowMs - 120000),
                },
              ],
              has_more: false,
              page_token: '',
            },
          },
        };
      },
    });

    try {
      h.orchestrator.start();
      await h.orchestrator.handleMessage({
        message_id: 'om_lookup_retry_1',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        sender_id: OWNER_ID,
        sender_type: 'user',
        message_type: 'text',
        content: '@李四 CAN丢包',
        create_time: String(nowMs),
      });

      const failedLookupCase = h.db.listRecentCases(5)[0];
      assert.equal(failedLookupCase.state, CASE_STATES.ERROR);
      assert.equal(failedLookupCase.payload.lookupTarget, undefined);

      // REANALYZE recovers from resolveLookupTarget failure
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({
          action: CARD_ACTIONS.REANALYZE,
          caseId: failedLookupCase.case_id,
        }),
      });
      const recovered1 = h.db.getCase(failedLookupCase.case_id);
      assert.equal(recovered1.state, CASE_STATES.PENDING_APPROVAL);
      assert.equal(recovered1.payload.lookupTarget.chatId, 'oc_p2p_lisi');
      assert.ok(recovered1.payload.demand, 'Demand must be populated');

      // LOAD_MORE_HISTORY fails on page 2 -> ERROR -> REANALYZE recovers even though payload.demand already exists
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({
          action: CARD_ACTIONS.LOAD_MORE_HISTORY,
          caseId: failedLookupCase.case_id,
        }),
      });
      assert.equal(h.db.getCase(failedLookupCase.case_id).state, CASE_STATES.ERROR);

      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({
          action: CARD_ACTIONS.REANALYZE,
          caseId: failedLookupCase.case_id,
        }),
      });
      assert.equal(h.db.getCase(failedLookupCase.case_id).state, CASE_STATES.PENDING_APPROVAL);
    } finally {
      await h.cleanup();
    }
  }

  // 3. allTimeline preserves msgs #61..#75 across Page 3 -> LOAD_MORE_HISTORY (no truncation gap)
  {
    const makePage = (startNum, count, nextToken) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: Array.from({ length: count }, (_, idx) => {
            const num = startNum + idx;
            return {
              message_id: `om_seq_${num}`,
              sender_id: 'ou_wangwu',
              sender_name: '王五',
              message_type: 'text',
              content: `消息编号_${num}`,
              create_time: String(nowMs - num * 1000),
            };
          }),
          has_more: Boolean(nextToken),
          page_token: nextToken,
        },
      },
    });

    let dwTurn = 0;
    const h = createHarness({
      searchUsersHandler: async () => ({
        ok: true,
        data: {
          ok: true,
          data: {
            users: [{ open_id: 'ou_wangwu', name: '王五', p2p_chat_id: 'oc_p2p_wangwu' }],
          },
        },
      }),
      listChatHandler: async ({ pageToken }) => {
        if (!pageToken) return makePage(1, 25, 'pt_2');
        if (pageToken === 'pt_2') return makePage(26, 25, 'pt_3');
        if (pageToken === 'pt_3') return makePage(51, 25, 'pt_4');
        if (pageToken === 'pt_4') return makePage(76, 25, '');
        return makePage(101, 0, '');
      },
      extractDemandWindowHandler: async (prompt) => {
        dwTurn += 1;
        if (dwTurn <= 2) {
          return {
            conversationId: `conv_seq_${dwTurn}`,
            structured: {
              decision: INTENTS.NEED_MORE_HISTORY,
              start_message_id: '',
              end_message_id: '',
              time_range_label: '',
              problem_summary: '',
              demand_summary: '',
              recommended_repo_ids: [],
              recommendation_reason: '',
              missing_info: [],
              suggested_followup_reply: '',
              task_draft: { summary: '', description: '', due_iso: '' },
              confidence: 'LOW',
            },
          };
        }
        return {
          conversationId: `conv_seq_${dwTurn}`,
          structured: {
            decision: INTENTS.READY_CODE_QA,
            start_message_id: 'om_seq_1',
            end_message_id: 'om_seq_2',
            time_range_label: '刚刚',
            problem_summary: '连续消息窗口',
            demand_summary: '测试 61-75 不丢失',
            recommended_repo_ids: ['repo-ups'],
            recommendation_reason: '匹配',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'HIGH',
          },
        };
      },
    });

    try {
      h.orchestrator.start();
      await h.orchestrator.handleMessage({
        message_id: 'om_lookup_seq_1',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        sender_id: OWNER_ID,
        sender_type: 'user',
        message_type: 'text',
        content: '@王五',
        create_time: String(nowMs),
      });

      const c = h.db.listRecentCases(5)[0];
      assert.equal(c.payload.lookupTimeline.length, 75, 'Page 1-3 must preserve all 75 messages');

      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({
          action: CARD_ACTIONS.LOAD_MORE_HISTORY,
          caseId: c.case_id,
        }),
      });

      const afterMore = h.db.getCase(c.case_id);
      assert.equal(afterMore.payload.lookupTimeline.length, 100);
      const lastPrompt = h.demandWindowCalls.at(-1);
      assert.ok(lastPrompt.includes('消息编号_61'), 'Message #61 must not be dropped');
      assert.ok(lastPrompt.includes('消息编号_75'), 'Message #75 must not be dropped');
      assert.ok(lastPrompt.includes('消息编号_76'), 'Message #76 from page 4 must be included');
      assert.ok(lastPrompt.includes('消息编号_80'), 'Message #80 within targetMaxMessages must be included');
    } finally {
      await h.cleanup();
    }
  }

  // 4. Group gate ignores @Bob (without @Joey) & accepts configured botOpenId;
  //    CONFIRM_CREATE_TASK >900-char description merges supplemental note;
  //    buildCodeQaPrompt does not duplicate focusHint when ownerNotes is empty
  {
    const longTaskDesc = '长任务描述正文：请逐项核对继电器保护定值。'.repeat(50);
    assert.ok(longTaskDesc.length > 900);

    const h = createHarness({
      extraConfig: { botOpenId: 'ou_bot_joey_exact' },
      searchUsersHandler: async () => ({
        ok: true,
        data: {
          ok: true,
          data: { users: [{ open_id: 'ou_zhao', name: '赵六', p2p_chat_id: 'oc_p2p_zhao' }] },
        },
      }),
      listChatHandler: async () => ({
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_zhao_1',
                sender_id: 'ou_zhao',
                sender_name: '赵六',
                message_type: 'text',
                content: '母线欠压告警排查',
                create_time: String(nowMs - 30000),
              },
            ],
            has_more: false,
            page_token: '',
          },
        },
      }),
      analyzeHandler: async ({ prompt }) => {
        const matches = prompt.match(/母线欠压/g) || [];
        assert.equal(matches.length, 1, 'focusHint must appear only once in buildCodeQaPrompt');
        return {
          conversationId: 'conv_zhao_qa',
          structured: {
            internal_analysis: '分析完成',
            evidence_files: [],
            external_reply_draft: '已排查完成',
            needs_more_info: false,
            followup_questions: [],
          },
        };
      },
    });

    try {
      h.orchestrator.start();

      // Mentioning @Bob must be ignored
      await h.orchestrator.handleMessage({
        message_id: 'om_grp_at_bob',
        chat_id: 'oc_grp_mentions',
        chat_type: 'group',
        sender_id: COLLEAGUE_ID,
        sender_type: 'user',
        message_type: 'text',
        content: '@_user_1 帮我确认一下这个参数',
        mentions: [{ id: { open_id: 'ou_colleague_bob' }, name: 'Bob', key: '@_user_1' }],
        create_time: String(nowMs),
      });
      await sleep(50);
      assert.equal(h.db.isMessageSeen('om_grp_at_bob'), false);
      assert.equal(h.triageCalls.length, 0);

      // Mentioning configured botOpenId (even without literal @Joey text) is accepted
      await h.orchestrator.handleMessage({
        message_id: 'om_grp_at_bot_id',
        chat_id: 'oc_grp_mentions',
        chat_type: 'group',
        sender_id: COLLEAGUE_ID,
        sender_type: 'user',
        message_type: 'text',
        content: '@_user_1 看下这台机器',
        mentions: [{ id: { open_id: 'ou_bot_joey_exact' }, name: 'CopilotBot', key: '@_user_1' }],
        create_time: String(nowMs + 1000),
      });
      await sleep(50);
      assert.equal(h.db.isMessageSeen('om_grp_at_bot_id'), true);
      assert.equal(h.triageCalls.length, 1);

      // CONFIRM_CREATE_TASK >900-char description merges supplemental note
      const overflowTaskCase = h.db.createCase({
        state: CASE_STATES.PENDING_TASK_CONFIRM,
        source_chat_id: 'oc_dm_owner',
        source_msg_id: 'om_overflow_task_merge',
        inbox_card_msg_id: 'om_card_overflow_task_merge',
        triage_json: {
          intent: INTENTS.READY_TASK,
          task_draft: {
            summary: '核对保护定值',
            description: longTaskDesc,
            due_iso: '2026-12-12',
          },
        },
      });

      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        message_id: overflowTaskCase.inbox_card_msg_id,
        action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
        form_value: JSON.stringify({
          summary: '核对保护定值',
          description: '优先级高，周五前完成',
          due: '2026-12-12',
        }),
      });
      assert.equal(h.createdTasks.length, 1);
      assert.equal(
        h.createdTasks[0].description,
        `${longTaskDesc}\n\n补充说明：优先级高，周五前完成`
      );

      // Lookup with focusHint and empty ownerNotes does not duplicate focusHint in buildCodeQaPrompt
      await h.orchestrator.handleMessage({
        message_id: 'om_lookup_dedup',
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        sender_id: OWNER_ID,
        sender_type: 'user',
        message_type: 'text',
        content: '@赵六 母线欠压',
        create_time: String(nowMs + 2000),
      });
      const zhaoCase = h.db.listRecentCases(5).find((x) => x.source_msg_id === 'om_lookup_dedup');
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        message_id: zhaoCase.inbox_card_msg_id,
        action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        form_value: JSON.stringify({ branch_select: 'refs/heads/main', extra_guidance: '' }),
      });
      assert.equal(h.analyzeCalls.length, 1);
    } finally {
      await h.cleanup();
    }
  }
});

test('Fix 2 & Fix 3: post DM slash/lookup routing (media post excluded), NO_ACTIVE_DEMAND tag/sourceLabel, and Flag READY_CODE_QA sourceLabel', async () => {
  const nowMs = Date.now();
  let dwMode = 'no_active_demand';

  const h = createHarness({
    searchUsersHandler: async ({ query }) => {
      assert.equal(query, '张峰');
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            users: [{ open_id: 'ou_zhangfeng', name: '张峰', p2p_chat_id: 'oc_p2p_zf' }],
          },
        },
      };
    },
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_zf_2',
              sender_id: 'ou_zhangfeng',
              sender_name: '张峰',
              message_type: 'text',
              content: '好的收到，回头聊',
              create_time: '2026-11-24 10:51',
            },
            {
              message_id: 'om_zf_1',
              sender_id: OWNER_ID,
              sender_name: 'Joey',
              message_type: 'text',
              content: '中午一起吃饭吗',
              create_time: '2026-11-24 10:49',
            },
          ],
          has_more: false,
          page_token: '',
        },
      },
    }),
    extractDemandWindowHandler: async () => {
      if (dwMode === 'no_active_demand') {
        return {
          conversationId: 'conv_dw_nodemand',
          structured: {
            decision: INTENTS.NO_ACTIVE_DEMAND,
            start_message_id: '',
            end_message_id: '',
            time_range_label: '2026-11-24 10:49 ~ 10:51',
            problem_summary: '双方仅闲聊约饭，无待处理技术问题或任务。',
            demand_summary: '',
            recommended_repo_ids: [],
            recommendation_reason: '',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'HIGH',
          },
        };
      }
      return {
        conversationId: 'conv_dw_nodemand_fallback',
        structured: {
          decision: INTENTS.NO_ACTIVE_DEMAND,
          start_message_id: '',
          end_message_id: '',
          time_range_label: '',
          problem_summary: '无有效需求',
          demand_summary: '',
          recommended_repo_ids: [],
          recommendation_reason: '',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. DM /status sent as message_type: 'post' invokes _handleSlashCommand directly without agyRunner.triage
    await h.orchestrator.handleMessage({
      message_id: 'om_post_status',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '/status',
      create_time: String(nowMs),
    });
    assert.equal(h.triageCalls.length, 0);
    assert.equal(h.sentCards.length, 1);
    assert.equal(h.sentCards[0].card.header.title.content, 'Joey Copilot 运行状态');

    // 2. DM lookup "@张峰" sent as message_type: 'post' triggers handleLookupQuery & NO_ACTIVE_DEMAND card
    await h.orchestrator.handleMessage({
      message_id: 'om_post_lookup',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '@张峰',
      create_time: String(nowMs + 100),
    });
    assert.equal(h.triageCalls.length, 0);
    assert.equal(h.demandWindowCalls.length, 1);

    const noDemandPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '未发现待处理的有效需求'
    );
    assert.ok(noDemandPatch, 'Should patch NO_ACTIVE_DEMAND card');
    assert.equal(noDemandPatch.card.header.template, 'orange');
    assert.equal(noDemandPatch.card.header.text_tag_list[0].text.content, '无结果');
    assert.equal(
      noDemandPatch.card.header.subtitle.content,
      '查找：张峰（2026-11-24 10:49 ~ 10:51）'
    );

    // 3. post containing "[image]" or resources must NOT hijack to lookup; enters debouncer -> triage
    await h.orchestrator.handleMessage({
      message_id: 'om_post_with_img_tag',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '张峰 [image]',
      create_time: String(nowMs + 200),
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_post_with_resources',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '张峰',
      resources: [{ message_id: 'om_post_with_resources', key: 'img_k1', type: 'image' }],
      create_time: String(nowMs + 300),
    });
    await sleep(60);
    assert.equal(h.demandWindowCalls.length, 1, 'Media post must not trigger lookup');
    assert.equal(h.triageCalls.length, 1, 'Media post should go through normal debouncer -> triage');

    // 4. Flag READY_CODE_QA repo picker card includes 来源：收藏 Flag：...
    await h.orchestrator.handleFlagMessage({
      message_id: 'om_flag_prov_1',
      chat_id: 'oc_grp_flag_prov',
      chat_type: 'group',
      sender: { id: COLLEAGUE_ID, name: '陈工' },
      message_type: 'text',
      content: '请帮忙排查这个 CAN 报文异常',
      create_time: '2026-11-24 11:05',
    });
    await sleep(30);

    const flagApprovalCard =
      h.sentCards
        .slice()
        .reverse()
        .find((c) => c.card.header.title.content === '请确认目标仓库与分支') ||
      h.patchedCards
        .slice()
        .reverse()
        .find((p) => p.card.header.title.content === '请确认目标仓库与分支');
    assert.ok(flagApprovalCard, 'Flagged message should produce unified repo+branch approval card');
    assert.equal(
      flagApprovalCard.card.header.subtitle.content,
      '收藏 Flag：陈工（2026-11-24 11:05）'
    );

    // 5. NO_ACTIVE_DEMAND falls back to formatTimelineForPrompt timeRangeLabel when demand.time_range_label is empty
    dwMode = 'fallback_time_range';
    await h.orchestrator.handleMessage({
      message_id: 'om_post_lookup_fallback',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '@张峰',
      create_time: String(nowMs + 400),
    });
    const fallbackNoDemandPatch = h.patchedCards
      .slice()
      .reverse()
      .find((p) => p.card.header.title.content === '未发现待处理的有效需求');
    assert.ok(fallbackNoDemandPatch);
    assert.equal(
      fallbackNoDemandPatch.card.header.subtitle.content,
      '查找：张峰（2026-11-24 10:49 ~ 2026-11-24 10:51）'
    );
  } finally {
    await h.cleanup();
  }
});

test('Provenance coverage across post slash with media, group @Joey, p2p merge_forward, lookup empty/not_found/no_p2p, REANALYZE, CONFIRM_CREATE_TASK, IGNORE, and hydrated flag', async () => {
  let searchUserMode = 'normal';
  let listChatEmpty = false;
  let triageMode = 'code_qa';

  const h = createHarness({
    searchUsersHandler: async ({ query }) => {
      if (searchUserMode === 'not_found') {
        return { ok: true, data: { ok: true, data: { users: [] } } };
      }
      if (searchUserMode === 'ambiguous_no_p2p') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              users: [
                { open_id: 'ou_n1', name: '李无私聊' },
                { open_id: 'ou_n2', name: '李有私聊', p2p_chat_id: 'oc_p2p_n2' },
              ],
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          ok: true,
          data: { users: [{ open_id: 'ou_empty', name: query, p2p_chat_id: 'oc_p2p_empty' }] },
        },
      };
    },
    searchChatsHandler: async () => ({
      ok: true,
      data: { ok: true, data: { items: [] } },
    }),
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: listChatEmpty ? [] : [],
          has_more: false,
          page_token: '',
        },
      },
    }),
    mgetHandler: async ({ messageIds }) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: messageIds[0],
              msg_type: messageIds[0] === 'om_flag_hydr' ? 'file' : 'merge_forward',
              sender: { id: COLLEAGUE_ID, name: '周工' },
              create_time: '2026-11-24 14:20',
              content: '报文异常请排查',
            },
          ],
        },
      },
    }),
    triageHandler: async () => {
      if (triageMode === 'task') {
        return {
          conversationId: 'conv_prov_task',
          structured: {
            intent: INTENTS.READY_TASK,
            summary: '跟进固件发版',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '发版确认', description: '确认版本号', due_iso: '2026-12-10' },
            confidence: 'HIGH',
          },
        };
      }
      if (triageMode === 'error_once') {
        triageMode = 'code_qa';
        throw new Error('transient triage failure');
      }
      return {
        conversationId: 'conv_prov_qa',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: 'E03 保护排查',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. post /help triggers slash command directly; post /status with [file] goes to debouncer -> triage
    await h.orchestrator.handleMessage({
      message_id: 'om_post_help',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '/help',
    });
    assert.equal(h.sentCards.at(-1).card.header.title.content, 'Joey Copilot 使用帮助');
    assert.equal(h.triageCalls.length, 0);

    await h.orchestrator.handleMessage({
      message_id: 'om_post_slash_file',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '/status [file]',
    });
    await sleep(45);
    assert.equal(h.triageCalls.length, 1);

    // 2. p2p merge_forward -> progress, repo picker, CONFIRM_COPY_REPLY all carry 私聊合并转发
    await h.orchestrator.handleMessage({
      message_id: 'om_mf_prov',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'merge_forward',
      content: '[Merge Forward]',
      create_time: '1000',
    });
    await sleep(60);
    const mfCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_mf_prov');
    const mfCardJsons = [
      ...h.sentCards.map((c) => JSON.stringify(c.card)),
      ...h.patchedCards.filter((p) => p.messageId === mfCase.inbox_card_msg_id).map((p) => JSON.stringify(p.card)),
    ];
    assert.ok(mfCardJsons.some((j) => j.includes('私聊合并转发')));

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.SELECT_REPO, caseId: mfCase.case_id, repoId: 'repo-ups' }),
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: mfCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: mfCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '已排查' }),
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '私聊合并转发');

    // 3. group @Joey -> READY_TASK -> CONFIRM_CREATE_TASK includes 群聊 @Joey：...
    triageMode = 'task';
    await h.orchestrator.handleMessage({
      message_id: 'om_grp_prov_task',
      chat_id: 'oc_grp_prov_1',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_name: '林工',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 确认下发版版本号',
      create_time: '2000',
    });
    await sleep(45);
    const grpTaskCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_grp_prov_task');
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: grpTaskCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({ summary: '发版确认', description: '确认版本号', due: '2026-12-10' }),
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '群聊 @Joey：林工');

    // 4. Error -> REANALYZE -> IGNORE preserve sourceLabel (私聊转发)
    triageMode = 'error_once';
    await h.orchestrator.handleMessage({
      message_id: 'om_reanalyze_prov',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '帮忙看看这段报错文档 https://corp.feishu.cn/docx/ReanalyzeDoc1 进入正常分拣流程',
      create_time: '3000',
    });
    await sleep(45);
    const errCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_reanalyze_prov');
    assert.equal(errCase.state, CASE_STATES.ERROR);
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '私聊转发');

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: errCase.case_id }),
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '私聊转发');

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: errCase.case_id }),
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '私聊转发');

    // 5. lookup_not_found, lookup_empty_timeline, and PICK_LOOKUP_TARGET lookup_no_p2p
    searchUserMode = 'not_found';
    await h.orchestrator.handleMessage({
      message_id: 'om_lk_nf',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@查无此人',
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '查找：查无此人');

    searchUserMode = 'normal';
    listChatEmpty = true;
    await h.orchestrator.handleMessage({
      message_id: 'om_lk_empty',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@空会话对象',
    });
    assert.equal(h.patchedCards.at(-1).card.header.subtitle.content, '查找：空会话对象');

    searchUserMode = 'ambiguous_no_p2p';
    await h.orchestrator.handleMessage({
      message_id: 'om_lk_pick_nop2p',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@李',
    });
    const pickCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_lk_pick_nop2p');
    const noP2pIdx = (pickCase.payload?.lookupCandidates || []).findIndex((c) => !c.chatId);
    assert.ok(noP2pIdx >= 0, 'Expected a no-p2p candidate in ambiguous lookup');
    const pickRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.PICK_LOOKUP_TARGET,
        caseId: pickCase.case_id,
        candidateIndex: noP2pIdx,
      }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getCase(pickCase.case_id).state, CASE_STATES.PENDING_TARGET_PICK);
    assert.equal(pickRes?.toast?.type, 'warning');
    assert.ok(JSON.stringify(pickRes?.card || h.patchedCards.at(-1).card).includes('李无私聊'));

    // 6. Flag hydrated via enrichIncomingBatch mgetMessages resolves sender.name & create_time (quiet passive ingress sends final card directly)
    await h.orchestrator.handleFlagMessage({
      message_id: 'om_flag_hydr',
      chat_id: 'oc_grp_flag_hydr',
      message_type: 'file',
      content: 'fault.bin',
      resources: [],
    });
    await sleep(45);
    assert.equal(
      h.sentCards.at(-1).card.header.subtitle.content,
      '收藏 Flag：周工（2026-11-24 14:20）'
    );
  } finally {
    await h.cleanup();
  }
});

test('Phase B-1: 5-platform recommendation + branch hints on Triage -> auto-preselect -> 1-click snapshot analysis', async () => {
  const fiveRepos = [
    { id: 'repo-ups', label: '6-10k-ups-hv-single', path: 'C:\\repos\\ups', hint: '6-10k UPS 单相高压' },
    { id: 'repo-wt', label: 'vmh_ct3k_wt', path: 'C:\\repos\\wt', hint: 'WT 三相微逆' },
    { id: 'repo-3ph', label: 'hybrid-15k-3ph', path: 'C:\\repos\\3ph', hint: '15k 三相储能' },
    { id: 'repo-ess', label: 'ess-lv-pack', path: 'C:\\repos\\ess', hint: '低压储能电池' },
    { id: 'repo-bms', label: 'bms-master-can', path: 'C:\\repos\\bms', hint: 'BMS 主控通信' },
  ];

  const h = createHarness({
    repos: fiveRepos,
    triageHandler: async (prompt) => {
      for (const r of fiveRepos) {
        assert.ok(prompt.includes(r.id), `Triage prompt must list repo ${r.id}`);
      }
      return {
        conversationId: 'conv_triage_5p',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: '天科纳能 V156 定制版 E03 故障排查',
          recommended_repo_ids: ['repo-ups', 'repo-ess'],
          recommendation_reason: '匹配 6-10k UPS 机型及天科纳能定制需求',
          branch_hints: ['天科纳能'],
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    h.eventBus.emit('message', {
      message_id: 'om_5p_grp_1',
      chat_id: 'oc_grp_5p',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_name: '林工',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 帮忙查一下天科纳能 V156 的 6-10k UPS 报 E03 原因',
      create_time: '1000',
    });
    await sleep(60);

    const c = h.db.listRecentCases(5)[0];
    assert.equal(c.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(c.payload.recommendedRepoId, 'repo-ups');
    assert.equal(c.payload.selectedRepoId, 'repo-ups');
    assert.equal(
      c.payload.selectedBranchRef,
      'refs/remotes/origin/Customization_天科纳能_V156'
    );

    const approvalPatch =
      h.sentCards.find((c) => c.card.header.title.content === '请确认目标仓库与分支') ||
      h.patchedCards.find((p) => p.card.header.title.content === '请确认目标仓库与分支');
    assert.ok(approvalPatch, 'Should render unified repo+branch approval card');
    const cardJson = JSON.stringify(approvalPatch.card);
    for (const r of fiveRepos) {
      assert.ok(cardJson.includes(r.label), `Card must include repo button ${r.label}`);
    }
    const selectEl = approvalPatch.card.body.elements.find((e) => e.name === 'branch_select');
    assert.ok(selectEl, 'Standalone branch_select must sit directly in card.body.elements');
    assert.equal(
      selectEl.initial_option,
      'refs/remotes/origin/Customization_天科纳能_V156',
      'Unique branch hint must auto-preselect dropdown option'
    );

    // 1-click submit using preselected option
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/remotes/origin/Customization_天科纳能_V156',
        branch_input: '',
        extra_guidance: '',
      }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.createdWorktrees.length, 1);
    assert.equal(h.removedWorktrees.length, 1);
    assert.ok(h.analyzeCalls[0].prompt.includes('origin/Customization_天科纳能_V156'));
    assert.equal(h.db.getCase(c.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    const reviewPatch = h.patchedCards.at(-1);
    assert.equal(reviewPatch.card.header.title.content, '分析完成 · 请确认回复');
    const reviewJson = JSON.stringify(reviewPatch.card);
    assert.ok(reviewJson.includes('origin/Customization_天科纳能_V156'));
    assert.ok(reviewJson.includes('333cccc'));
  } finally {
    await h.cleanup();
  }
});

test('Phase B-2: SELECT_REPO switches platform and refreshes branch dropdown WITHOUT calling analyzeCode', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_switch_p_1',
      inbox_card_msg_id: 'om_card_switch_p_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '排查 CAN 通信异常',
        recommended_repo_ids: ['repo-ups'],
        recommendation_reason: '默认推荐 UPS',
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: { combinedText: 'CAN 通信异常' },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: seeded.case_id,
        repoId: 'repo-wt',
      }),
    });

    assert.equal(h.analyzeCalls.length, 0, 'SELECT_REPO must never trigger analyzeCode');
    assert.equal(h.createdWorktrees.length, 0);
    const updated = h.db.getCase(seeded.case_id);
    assert.equal(updated.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(updated.repo_id, 'repo-wt');
    assert.equal(updated.payload.selectedRepoId, 'repo-wt');

    const patch = h.patchedCards.at(-1);
    const patchJson = JSON.stringify(patch.card);
    assert.ok(patchJson.includes('Debug_WT_CAN'), 'Dropdown must refresh to repo-wt branches');
    assert.ok(patchJson.includes('⚡ 快速查代码（~1-3分钟）：vmh_ct3k_wt'));
  } finally {
    await h.cleanup();
  }
});

test('Phase B-3: APPROVE_RECOMMENDED_REPO validation (empty branch, manual override exact/unique, ambiguous narrowing, invalid/not_found)', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_val_1',
      inbox_card_msg_id: 'om_card_val_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '参数确认',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        ownerNotes: '',
        enriched: { combinedText: '参数确认' },
      },
    });

    // 1. Both branch_select and branch_input empty -> stays in PENDING_APPROVAL, inline notice, preserves extra_guidance
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: '',
        branch_input: '',
        extra_guidance: '保留这条补充分析提示',
      }),
    });
    assert.equal(h.analyzeCalls.length, 0);
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(h.db.getCase(seeded.case_id).payload.ownerNotes, '保留这条补充分析提示');
    assert.ok(JSON.stringify(h.patchedCards.at(-1).card).includes('请先从下拉框选择目标分支'));

    // 2. Ambiguous manual input ('_' matches Dev_zy and Customization_天科纳能_V156) -> narrows dropdown
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/main',
        branch_input: '_',
        extra_guidance: '',
      }),
    });
    assert.equal(h.analyzeCalls.length, 0);
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_APPROVAL);
    const ambigCard = h.patchedCards.at(-1).card;
    assert.ok(JSON.stringify(ambigCard).includes('命中 2 个分支'));
    const ambigSelect = ambigCard.body.elements.find((e) => e.name === 'branch_select');
    assert.equal(ambigSelect.options.length, 2);

    // 3. Invalid manual input ('bad..ref') -> inline invalid notice, preserves branchInputDefault
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: '',
        branch_input: 'bad..ref',
        extra_guidance: '',
      }),
    });
    assert.equal(h.analyzeCalls.length, 0);
    const invalidCard = h.patchedCards.at(-1).card;
    assert.ok(JSON.stringify(invalidCard).includes('分支输入格式不合法'));
    const invalidInput = invalidCard.body.elements
      .find((e) => e.tag === 'form')
      .elements.find((e) => e.name === 'branch_input');
    assert.equal(invalidInput.default_value, 'bad..ref');

    // 4. Not-found manual input -> inline not-found notice
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/main',
        branch_input: 'nonexistent_branch_xyz',
        extra_guidance: '',
      }),
    });
    assert.equal(h.analyzeCalls.length, 0);
    assert.ok(JSON.stringify(h.patchedCards.at(-1).card).includes('未找到与 `nonexistent_branch_xyz` 匹配的分支'));

    // 5. Manual unique/exact input overrides branch_select ('Dev_zy' overrides 'refs/heads/main')
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/main',
        branch_input: 'Dev_zy',
        extra_guidance: '',
      }),
    });
    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.createdWorktrees[0].ref, 'refs/heads/Dev_zy');
    assert.ok(h.analyzeCalls[0].prompt.includes('Owner notes:\n保留这条补充分析提示'));
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
  } finally {
    await h.cleanup();
  }
});

test('Phase B-4: finally cleanup guarantee on analyzeCode failure + REANALYZE recovery on saved repo & branch', async () => {
  let failOnce = true;
  const h = createHarness({
    analyzeHandler: async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('simulated analyzeCode crash');
      }
      return {
        conversationId: 'conv_after_crash',
        structured: {
          internal_analysis: '恢复分析成功',
          evidence_files: ['src/app.c:10'],
          external_reply_draft: '已排查完成',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
  });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_finally_1',
      inbox_card_msg_id: 'om_card_finally_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '故障分析',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: { combinedText: '故障分析' },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/Dev_zy',
        branch_input: '',
        extra_guidance: '',
      }),
    });

    assert.equal(h.createdWorktrees.length, 1);
    assert.equal(
      h.removedWorktrees.length,
      1,
      'removeDetachedWorktree must run in finally even when analyzeCode throws'
    );
    assert.equal(h.removedWorktrees[0].worktreePath, h.createdWorktrees[0].worktreePath);

    const errored = h.db.getCase(seeded.case_id);
    assert.equal(errored.state, CASE_STATES.ERROR);
    assert.equal(errored.repo_id, 'repo-ups');
    assert.equal(errored.payload.selectedBranch?.ref, 'refs/heads/Dev_zy');

    // Click REANALYZE -> re-runs on saved repo_id + selectedBranch with fresh snapshot
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: seeded.case_id }),
    });

    assert.equal(h.analyzeCalls.length, 2);
    assert.equal(h.createdWorktrees.length, 2);
    assert.equal(h.removedWorktrees.length, 2);
    assert.equal(h.createdWorktrees[1].ref, 'refs/heads/Dev_zy');
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
  } finally {
    await h.cleanup();
  }
});

test('Phase B-5: Real temp git repo E2E (dirty worktree isolation, Chinese branch snapshot, cleanup, orphan cleanup)', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-e2e-git-'));
  const repoDir = path.join(tmpBase, 'real-repo');
  const ephemeralRoot = path.join(tmpBase, 'wt-root');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test User',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test User',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const runGit = (args) =>
    execFileSync('git', ['-C', repoDir, ...args], { env: gitEnv, encoding: 'utf8' }).trim();

  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv, encoding: 'utf8' });
  fs.writeFileSync(path.join(repoDir, 'src', 'protect.c'), '#define E03_LIMIT 400 // main_v1\n', 'utf8');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'init main']);

  runGit(['checkout', '-b', 'Customization_天科纳能_V156']);
  fs.writeFileSync(
    path.join(repoDir, 'src', 'protect.c'),
    '#define E03_LIMIT 450 // tianke_v156\n',
    'utf8'
  );
  runGit(['add', '.']);
  runGit(['commit', '-m', 'tianke customization']);
  const tiankeShortSha = runGit(['rev-parse', '--short=7', 'HEAD']);

  runGit(['checkout', 'main']);
  // Dirty edits and untracked file on primary repo must NEVER leak into snapshot or get wiped
  fs.writeFileSync(
    path.join(repoDir, 'src', 'protect.c'),
    '#define E03_LIMIT 999 // DIRTY_UNCOMMITTED_EDIT\n',
    'utf8'
  );
  fs.writeFileSync(path.join(repoDir, 'dirty.tmp'), 'keep me intact', 'utf8');

  // Seed an orphan directory inside ephemeralRoot to verify startup cleanup
  const orphanDir = path.join(ephemeralRoot, 'orphan-stale-wt');
  fs.mkdirSync(orphanDir, { recursive: true });
  fs.writeFileSync(path.join(orphanDir, 'junk.txt'), 'stale', 'utf8');

  const realGitManager = createGitBranchManager({ ephemeralRoot });
  const nowMs = Date.now();
  let capturedSnapshotPath = '';
  let capturedSnapshotContent = '';
  let capturedDirtyExistsInSnapshot = true;

  const h = createHarness({
    gitManager: realGitManager,
    repos: [{ id: 'repo-real', label: 'RealRepo', path: repoDir, hint: 'Real temp git repo' }],
    searchUsersHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: { users: [{ open_id: 'ou_tk', name: '天科同事', p2p_chat_id: 'oc_p2p_tk' }] },
      },
    }),
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_tk_1',
              sender_id: 'ou_tk',
              sender_name: '天科同事',
              message_type: 'text',
              content: '天科纳能 V156 的 E03 阈值是多少？',
              create_time: String(nowMs - 10000),
            },
          ],
          has_more: false,
          page_token: '',
        },
      },
    }),
    extractDemandWindowHandler: async () => ({
      conversationId: 'conv_dw_real',
      structured: {
        decision: INTENTS.READY_CODE_QA,
        start_message_id: 'om_tk_1',
        end_message_id: 'om_tk_1',
        time_range_label: '刚刚',
        problem_summary: '天科纳能 V156 报 E03 阈值确认',
        demand_summary: '核对 Customization_天科纳能_V156 分支保护阈值',
        recommended_repo_ids: ['repo-real'],
        recommendation_reason: '唯一配置仓库',
        branch_hints: ['天科纳能'],
        missing_info: [],
        suggested_followup_reply: '',
        task_draft: { summary: '', description: '', due_iso: '' },
        confidence: 'HIGH',
      },
    }),
    analyzeHandler: async ({ repoPath, prompt }) => {
      capturedSnapshotPath = repoPath;
      assert.notEqual(path.resolve(repoPath), path.resolve(repoDir));
      assert.ok(path.resolve(repoPath).startsWith(path.resolve(ephemeralRoot)));
      assert.ok(fs.existsSync(repoPath), 'Snapshot worktree must exist during analyzeCode');
      capturedSnapshotContent = fs.readFileSync(path.join(repoPath, 'src', 'protect.c'), 'utf8');
      capturedDirtyExistsInSnapshot = fs.existsSync(path.join(repoPath, 'dirty.tmp'));
      assert.ok(prompt.includes('Customization_天科纳能_V156'));
      return {
        conversationId: 'conv_real_qa',
        structured: {
          internal_analysis: '实测分支阈值为 450',
          evidence_files: ['src/protect.c:1'],
          external_reply_draft: '天科纳能 V156 分支中 E03 保护阈值为 450。',
          needs_more_info: false,
          followup_questions: [],
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();
    // Wait briefly for non-blocking startup orphan cleanup
    await sleep(80);
    assert.equal(fs.existsSync(orphanDir), false, 'Startup cleanupOrphanWorktrees must remove orphan dir');

    await h.orchestrator.handleMessage({
      message_id: 'om_real_lookup_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@天科同事 E03',
      create_time: String(nowMs),
    });

    const c = h.db.listRecentCases(5)[0];
    assert.equal(c.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(c.payload.selectedBranchRef, 'refs/heads/Customization_天科纳能_V156');

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/Customization_天科纳能_V156',
        branch_input: '',
        extra_guidance: '',
      }),
    });

    assert.ok(capturedSnapshotContent.includes('tianke_v156'));
    assert.equal(capturedSnapshotContent.includes('DIRTY_UNCOMMITTED_EDIT'), false);
    assert.equal(capturedDirtyExistsInSnapshot, false);

    // After completion: ephemeral snapshot removed, primary dirty files untouched
    assert.equal(fs.existsSync(capturedSnapshotPath), false, 'Detached worktree must be removed after analysis');
    assert.ok(
      fs.readFileSync(path.join(repoDir, 'src', 'protect.c'), 'utf8').includes('DIRTY_UNCOMMITTED_EDIT'),
      'Primary repo dirty edits must remain untouched'
    );
    assert.equal(fs.readFileSync(path.join(repoDir, 'dirty.tmp'), 'utf8'), 'keep me intact');

    const reviewCardJson = JSON.stringify(h.patchedCards.at(-1).card);
    assert.ok(reviewCardJson.includes('Customization_天科纳能_V156'));
    assert.ok(reviewCardJson.includes(tiankeShortSha));
  } finally {
    await h.cleanup();
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('L2-1: formatAttachmentsSummary hides img_v3_* hashes into count while keeping xlsx preview and doc excerpt', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_att_1',
      inbox_card_msg_id: 'om_card_att_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '带图片与表格的故障排查',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: {
          combinedText: '现场截图和参数表如下',
          attachmentPreviews: [
            { type: 'image', name: 'img_v3_02a1b2c3.jpg', status: 'image', previewText: '' },
            { type: 'image', key: 'img_v3_02d4e5f6', previewText: '' },
            { status: 'image', name: 'img_v3_02g7h8i9.png' },
            { name: 'img_v3_02j0k1l2.webp' },
            { type: 'file', name: '保护参数表.xlsx', previewText: 'Sheet1: E03_LIMIT=450' },
          ],
          docExcerpts: [
            { title: '逆变器故障码规格书', url: 'https://example.feishu.cn/docx/doc1' },
          ],
        },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: seeded.case_id,
        repoId: 'repo-ups',
      }),
    });

    const cardJson = JSON.stringify(h.patchedCards.at(-1).card);
    assert.ok(
      cardJson.includes('共 4 张（代码分析时将一并读取）'),
      'Card must aggregate opaque image attachments into a count'
    );
    assert.ok(cardJson.includes('保护参数表.xlsx'));
    assert.ok(cardJson.includes('Sheet1: E03_LIMIT=450'));
    assert.ok(cardJson.includes('逆变器故障码规格书'));
    assert.equal(cardJson.includes('img_v3_'), false, 'Card must never expose raw img_v3_ hashes');
  } finally {
    await h.cleanup();
  }
});

test('L2-2: Compact default branch dropdown (6 options) + non-blocking prewarmRepoBranches for other platforms', async () => {
  const threeRepos = [
    { id: 'repo-ups', label: '6-10k-ups-hv-single', path: 'C:\\repos\\ups', hint: 'UPS' },
    { id: 'repo-wt', label: 'vmh_ct3k_wt', path: 'C:\\repos\\wt', hint: 'WT' },
    { id: 'repo-3ph', label: 'hybrid-15k-3ph', path: 'C:\\repos\\3ph', hint: '3PH' },
  ];

  const manyBranches = [
    {
      ref: 'refs/heads/main',
      shortName: 'main',
      refShort: 'main',
      shortSha: 'aaa0001',
      fullSha: 'aaa0001000000000000000000000000000000000',
      committerUnix: 1732400000,
      committerDate: '2026-11-24',
      source: 'local+origin',
      hasDivergedPeer: false,
      isCheckedOut: true,
    },
    {
      ref: 'refs/heads/Feature_E03_Hotfix',
      shortName: 'Feature_E03_Hotfix',
      refShort: 'Feature_E03_Hotfix',
      shortSha: 'bbb0002',
      fullSha: 'bbb0002000000000000000000000000000000000',
      committerUnix: 1732390000,
      committerDate: '2026-11-24',
      source: 'local',
      hasDivergedPeer: false,
      isCheckedOut: false,
    },
  ];
  for (let i = 1; i <= 16; i += 1) {
    const idxStr = String(i).padStart(2, '0');
    manyBranches.push({
      ref: `refs/heads/branch_${idxStr}`,
      shortName: `branch_${idxStr}`,
      refShort: `branch_${idxStr}`,
      shortSha: `ccc00${idxStr}`,
      fullSha: `ccc00${idxStr}000000000000000000000000000000000`,
      committerUnix: 1732380000 - i * 1000,
      committerDate: '2026-11-23',
      source: 'local',
      hasDivergedPeer: false,
      isCheckedOut: false,
    });
  }

  const prewarmCalls = [];
  const customGitManager = {
    formatBranchOptionLabel,
    rankBranchCandidates,
    resolveManualBranchInput,
    async listRepoBranches() {
      return [...manyBranches];
    },
    async prewarmRepoBranches(otherRepos) {
      prewarmCalls.push(otherRepos.map((r) => r.id));
      return { warmed: otherRepos.length, failed: 0 };
    },
    async createDetachedWorktree({ repoPath, branchRef }) {
      const matched = manyBranches.find((b) => b.ref === branchRef) || manyBranches[0];
      return {
        worktreePath: path.join(os.tmpdir(), 'feishu-agy-wt-l2', matched.shortName),
        repoPath,
        ref: branchRef,
        commitSha: matched.fullSha,
        shortSha: matched.shortSha,
      };
    },
    async removeDetachedWorktree() {},
    async cleanupOrphanWorktrees() {
      return { removedEntries: [], prunedRepos: [], errors: [] };
    },
  };

  const h = createHarness({
    repos: threeRepos,
    gitManager: customGitManager,
    triageHandler: async () => ({
      conversationId: 'conv_l2_2',
      structured: {
        intent: INTENTS.READY_CODE_QA,
        summary: 'E03 故障排查',
        recommended_repo_ids: ['repo-ups'],
        recommendation_reason: '匹配 UPS',
        branch_hints: ['Feature_E03_Hotfix'],
        missing_info: [],
        suggested_followup_reply: '',
        task_draft: { summary: '', description: '', due_iso: '' },
        confidence: 'HIGH',
      },
    }),
  });

  try {
    h.orchestrator.start();
    h.eventBus.emit('message', {
      message_id: 'om_l2_2_1',
      chat_id: 'oc_grp_l2_2',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_name: '张工',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 查一下 Feature_E03_Hotfix',
      create_time: '1000',
    });
    await sleep(60);

    const approvalCard = (
      h.sentCards.find((c) => c.card.header.title.content === '请确认目标仓库与分支') ||
      h.patchedCards.find((p) => p.card.header.title.content === '请确认目标仓库与分支')
    )?.card;
    assert.ok(approvalCard);

    const selectEl = approvalCard.body.elements.find((e) => e.name === 'branch_select');
    assert.equal(selectEl.options.length, 6, 'Default dropdown must cap to 6 concise options');
    assert.equal(selectEl.options[0].value, 'refs/heads/Feature_E03_Hotfix');
    assert.equal(selectEl.options[1].value, 'refs/heads/main');

    assert.equal(prewarmCalls.length, 1, 'prewarmRepoBranches must be triggered once');
    assert.deepEqual(prewarmCalls[0], ['repo-wt', 'repo-3ph']);

    // Branches outside the 6-item dropdown remain searchable via manual branch_input
    const c = h.db.listRecentCases(5)[0];
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: '',
        branch_input: 'branch_16',
        extra_guidance: '',
      }),
    });
    assert.equal(h.analyzeCalls.length, 1);
    assert.ok(h.analyzeCalls[0].prompt.includes('branch_16'));
  } finally {
    await h.cleanup();
  }
});

test('L2-3: SELECT_REPO latest-wins coalescing skips intermediate platform and lands on latest click', async () => {
  const threeRepos = [
    { id: 'repo-a', label: 'Repo A', path: 'C:\\repos\\a', hint: 'A' },
    { id: 'repo-b', label: 'Repo B', path: 'C:\\repos\\b', hint: 'B' },
    { id: 'repo-c', label: 'Repo C', path: 'C:\\repos\\c', hint: 'C' },
  ];
  const h = createHarness({ repos: threeRepos });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_coal_1',
      inbox_card_msg_id: 'om_card_coal_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '并发切换平台测试',
        recommended_repo_ids: ['repo-a'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-a',
        selectedRepoId: 'repo-a',
        enriched: { combinedText: '并发切换测试' },
      },
    });

    let releaseFirstPatch;
    const firstPatchStarted = new Promise((resolveStart) => {
      const origPatch = h.orchestrator.larkCli.patchInteractiveCard.bind(h.orchestrator.larkCli);
      let callCount = 0;
      h.orchestrator.larkCli.patchInteractiveCard = async (opts) => {
        callCount += 1;
        if (callCount === 1) {
          resolveStart();
          await new Promise((resolvePause) => {
            releaseFirstPatch = resolvePause;
          });
        }
        return origPatch(opts);
      };
    });

    const p1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: seeded.case_id,
        repoId: 'repo-a',
      }),
    });
    await firstPatchStarted;

    // Rapidly click repo-b then repo-c while repo-a card render is in-flight
    const p2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: seeded.case_id,
        repoId: 'repo-b',
      }),
    });
    const p3 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: seeded.case_id,
        repoId: 'repo-c',
      }),
    });

    releaseFirstPatch();
    await Promise.all([p1, p2, p3]);

    const finalCase = h.db.getCase(seeded.case_id);
    assert.equal(finalCase.payload.selectedRepoId, 'repo-c');
    assert.equal(finalCase.repo_id, 'repo-c');
    assert.equal(h.analyzeCalls.length, 0);

    const listedRepoPaths = h.branchCalls.map((c) => c.repoPath);
    assert.equal(
      listedRepoPaths.some((p) => p.endsWith('\\b')),
      false,
      'Coalesced intermediate repo-b must be skipped'
    );
    assert.ok(listedRepoPaths.some((p) => p.endsWith('\\a')));
    assert.ok(listedRepoPaths.some((p) => p.endsWith('\\c')));
  } finally {
    await h.cleanup();
  }
});

test('L2-4: Concurrent duplicate side-effect actions (APPROVE, CREATE_TASK, COPY_REPLY) remain strictly blocked', async () => {
  let resolveAnalyzeEntered;
  const analyzeStarted = new Promise((r) => {
    resolveAnalyzeEntered = r;
  });
  let finishAnalyze;

  let resolveTaskEntered;
  const taskStarted = new Promise((r) => {
    resolveTaskEntered = r;
  });
  let finishTask;

  let resolveReplyEntered;
  const replyStarted = new Promise((r) => {
    resolveReplyEntered = r;
  });
  let finishReply;

  const h = createHarness({
    analyzeHandler: async () => {
      resolveAnalyzeEntered();
      await new Promise((r) => {
        finishAnalyze = r;
      });
      return {
        conversationId: 'conv_dup_1',
        structured: {
          internal_analysis: '分析结果',
          evidence_files: ['src/app.c:1'],
          external_reply_draft: '建议核查',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
    createTaskHandler: async (opts) => {
      resolveTaskEntered();
      await new Promise((r) => {
        finishTask = r;
      });
      return {
        ok: true,
        data: {
          ok: true,
          data: { task: { guid: 'task_dup_1', summary: opts.summary, url: 'https://feishu.cn/task/1' } },
        },
      };
    },
    sendPlainTextHandler: async () => {
      resolveReplyEntered();
      await new Promise((r) => {
        finishReply = r;
      });
      return { ok: true, data: { ok: true, data: { message_id: 'om_sent_dup_1' } } };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Concurrent APPROVE_RECOMMENDED_REPO
    const approveCase = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_dup_app_1',
      inbox_card_msg_id: 'om_card_dup_app_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '并发审批测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });
    const a1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: approveCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    await analyzeStarted;
    const a2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: approveCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });
    finishAnalyze();
    await Promise.all([a1, a2]);
    assert.equal(h.analyzeCalls.length, 1, 'Duplicate APPROVE_RECOMMENDED_REPO must invoke analyzeCode strictly once');

    // 2. Concurrent CONFIRM_CREATE_TASK
    const taskCase = h.db.createCase({
      state: CASE_STATES.PENDING_TASK_CONFIRM,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_dup_task_1',
      inbox_card_msg_id: 'om_card_dup_task_1',
      triage_json: {
        intent: INTENTS.CREATE_TASK,
        summary: '并发建单',
        task_draft: { summary: '跟进逆变器测试', description: '详情', due_iso: '' },
      },
      payload: { trigger: 'message', enriched: { combinedText: '并发建单' } },
    });
    const t1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: taskCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({ task_summary: '跟进逆变器测试', task_description: '详情', task_due: '' }),
    });
    await taskStarted;
    const t2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: taskCase.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
      form_value: JSON.stringify({ task_summary: '跟进逆变器测试', task_description: '详情', task_due: '' }),
    });
    finishTask();
    await Promise.all([t1, t2]);
    assert.equal(h.createdTasks.length, 1, 'Duplicate CONFIRM_CREATE_TASK must create strictly 1 task');

    // 3. Concurrent SEND_PLAIN_TEXT_REPLY (blocked strictly to 1 concurrent send)
    const replyCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_colleague',
      source_msg_id: 'om_dup_rep_1',
      inbox_card_msg_id: 'om_card_dup_rep_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '并发回复' },
      analysis_json: { external_reply_draft: '已排查完成' },
      payload: {
        trigger: 'message',
        enriched: { combinedText: '并发回复' },
      },
    });
    const r1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: replyCase.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY,
        caseId: replyCase.case_id,
        mode: 'reply',
      }),
    });
    await replyStarted;
    const r2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: replyCase.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY,
        caseId: replyCase.case_id,
        mode: 'reply',
      }),
    });
    finishReply();
    await Promise.all([r1, r2]);
    assert.equal(h.sentPlainTexts.length, 1, 'Duplicate SEND_PLAIN_TEXT_REPLY must send strictly 1 reply');
  } finally {
    await h.cleanup();
  }
});

test('L2-5: APPROVE_RECOMMENDED_REPO cache-miss refresh fallback retries with bypassCache=true before failing', async () => {
  const cachedBranches = [
    {
      ref: 'refs/heads/main',
      shortName: 'main',
      refShort: 'main',
      shortSha: '111aaaa',
      fullSha: '111aaaa000000000000000000000000000000000',
      committerUnix: 1732400000,
      committerDate: '2026-11-24',
      source: 'local+origin',
      hasDivergedPeer: false,
      isCheckedOut: true,
    },
  ];
  const freshBranches = [
    ...cachedBranches,
    {
      ref: 'refs/heads/Dev_hotfix_new',
      shortName: 'Dev_hotfix_new',
      refShort: 'Dev_hotfix_new',
      shortSha: '999ffff',
      fullSha: '999ffff000000000000000000000000000000000',
      committerUnix: 1732450000,
      committerDate: '2026-11-24',
      source: 'local',
      hasDivergedPeer: false,
      isCheckedOut: false,
    },
  ];

  const listCalls = [];
  const customGitManager = {
    formatBranchOptionLabel,
    rankBranchCandidates,
    resolveManualBranchInput,
    async listRepoBranches(repoPath, opts = {}) {
      listCalls.push({ repoPath, bypassCache: Boolean(opts?.bypassCache) });
      return opts?.bypassCache ? [...freshBranches] : [...cachedBranches];
    },
    async createDetachedWorktree({ repoPath, branchRef }) {
      const matched = freshBranches.find((b) => b.ref === branchRef) || freshBranches[0];
      return {
        worktreePath: path.join(os.tmpdir(), 'feishu-agy-wt-miss', matched.shortName),
        repoPath,
        ref: branchRef,
        commitSha: matched.fullSha,
        shortSha: matched.shortSha,
      };
    },
    async removeDetachedWorktree() {},
    async cleanupOrphanWorktrees() {
      return { removedEntries: [], prunedRepos: [], errors: [] };
    },
  };

  const h = createHarness({ gitManager: customGitManager });
  try {
    h.orchestrator.start();

    // 1. Manual branch_input cache-miss -> bypassCache refresh finds Dev_hotfix_new
    const case1 = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_miss_1',
      inbox_card_msg_id: 'om_card_miss_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '新分支缓存刷新测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: case1.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/main',
        branch_input: 'Dev_hotfix_new',
        extra_guidance: '',
      }),
    });

    assert.equal(listCalls.length, 2);
    assert.equal(listCalls[0].bypassCache, false);
    assert.equal(listCalls[1].bypassCache, true);
    assert.equal(h.analyzeCalls.length, 1);
    assert.ok(h.analyzeCalls[0].prompt.includes('Dev_hotfix_new'));
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 2. branch_select missing from stale cache -> bypassCache refresh finds Dev_hotfix_new
    listCalls.length = 0;
    const case2 = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_miss_2',
      inbox_card_msg_id: 'om_card_miss_2',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '下拉分支缓存刷新测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: case2.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/Dev_hotfix_new',
        branch_input: '',
        extra_guidance: '',
      }),
    });

    assert.equal(listCalls.length, 2);
    assert.equal(listCalls[0].bypassCache, false);
    assert.equal(listCalls[1].bypassCache, true);
    assert.equal(h.analyzeCalls.length, 2);
    assert.equal(h.db.getCase(case2.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
  } finally {
    await h.cleanup();
  }
});

test('GATE-2 & GATE-4: _analyzeCaseRepo passes extraAddDirs only when attachments exist, and _runDemandWindowPipeline keeps pos 1104->1105->1106 order', async () => {
  const h = createHarness({
    searchUsersHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          users: [
            {
              open_id: COLLEAGUE_ID,
              p2p_chat_id: 'oc_p2p_colleague',
              localized_name: '张三',
            },
          ],
        },
      },
    }),
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          has_more: false,
          page_token: '',
          messages: [
            {
              message_id: 'om_1106',
              chat_id: 'oc_p2p_colleague',
              create_time: '2026-11-24 16:15',
              message_position: 1106,
              sender: { id: COLLEAGUE_ID, name: '张三' },
              msg_type: 'text',
              content: '软启时间是多少来着',
            },
            {
              message_id: 'om_1105',
              chat_id: 'oc_p2p_colleague',
              create_time: '2026-11-24 16:15',
              message_position: 1105,
              sender: { id: COLLEAGUE_ID, name: '张三' },
              msg_type: 'image',
              content: '',
            },
            {
              message_id: 'om_1104',
              chat_id: 'oc_p2p_colleague',
              create_time: '2026-11-24 16:15',
              message_position: 1104,
              sender: { id: COLLEAGUE_ID, name: '张三' },
              msg_type: 'text',
              content: '没事 不用了',
            },
          ],
        },
      },
    }),
    extractDemandWindowHandler: async () => ({
      conversationId: 'conv_dw_order',
      structured: {
        decision: INTENTS.READY_CODE_QA,
        start_message_id: 'om_1104',
        end_message_id: 'om_1106',
        time_range_label: '2026-11-24 16:15',
        problem_summary: '询问软启时间',
        demand_summary: '查询固件软启时间',
        recommended_repo_ids: ['repo-ups'],
        recommendation_reason: '匹配 UPS 固件',
        missing_info: [],
        suggested_followup_reply: '',
        task_draft: { summary: '', description: '', due_iso: '' },
        confidence: 'HIGH',
      },
    }),
  });

  try {
    h.orchestrator.start();

    // 1. Verify _analyzeCaseRepo passes extraAddDirs: [resourceDir] when local attachment exists, and [] when empty
    const caseWithAttachment = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_att_1',
      inbox_card_msg_id: 'om_card_att_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '带附件排查', recommended_repo_ids: ['repo-ups'] },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: {
          combinedText: '见日志附件',
          attachments: [{ message_id: 'om_att_1', key: 'k1', type: 'file', local_path: path.join(h.orchestrator.resourceDir, 'a.log') }],
        },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: caseWithAttachment.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.deepEqual(h.analyzeCalls[0].extraAddDirs, [h.orchestrator.resourceDir]);

    const caseWithoutAttachment = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_no_att_1',
      inbox_card_msg_id: 'om_card_no_att_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '无附件排查', recommended_repo_ids: ['repo-ups'] },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: { combinedText: '纯文本问题', attachments: [] },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: caseWithoutAttachment.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    assert.equal(h.analyzeCalls.length, 2);
    assert.deepEqual(h.analyzeCalls[1].extraAddDirs, []);

    // 2. Verify _runDemandWindowPipeline preserves pos 1104 -> 1105 -> 1106 order in extractDemandWindow prompt and materialized window
    h.eventBus.emit('message', {
      message_id: 'om_lookup_order_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@张三',
      create_time: '5000',
    });

    await sleep(90);

    assert.equal(h.demandWindowCalls.length, 1);
    const prompt = h.demandWindowCalls[0];
    const idx1104 = prompt.indexOf('[id:om_1104]');
    const idx1105 = prompt.indexOf('[id:om_1105]');
    const idx1106 = prompt.indexOf('[id:om_1106]');
    assert.ok(idx1104 !== -1 && idx1105 !== -1 && idx1106 !== -1);
    assert.ok(idx1104 < idx1105 && idx1105 < idx1106, 'Prompt timeline must be in 1104 -> 1105 -> 1106 order');

    const lookupCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_lookup_order_1');
    assert.ok(lookupCase);
    assert.deepEqual(
      lookupCase.payload.enriched.rawMessages.map((m) => m.message_id),
      ['om_1104', 'om_1105', 'om_1106']
    );
  } finally {
    await h.cleanup();
  }
});

test('Stage2-1: Same-branch HEAD match routes directly to projectSubdir with sameBranchMcp=true and skips detached worktree', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-same-branch-'));
  const repoDir = path.join(tempRoot, 'vmhct6ku');
  const projectSubdir = path.join(repoDir, 'InvertProject');
  fs.mkdirSync(path.join(projectSubdir, '.codegraph'), { recursive: true });
  fs.writeFileSync(path.join(projectSubdir, 'main.c'), 'void main(void) {}\n', 'utf8');

  const headSha = '111aaaa000000000000000000000000000000000';
  const branch = {
    ref: 'refs/heads/main',
    shortName: 'main',
    refShort: 'main',
    shortSha: '111aaaa',
    fullSha: headSha,
    committerUnix: 1732400000,
    committerDate: '2026-11-24',
    source: 'local+origin',
    hasDivergedPeer: false,
    isCheckedOut: true,
  };
  const createdWorktrees = [];
  const customGitManager = {
    formatBranchOptionLabel,
    rankBranchCandidates,
    resolveManualBranchInput,
    async listRepoBranches() {
      return [branch];
    },
    async getHeadCommitSha() {
      return { ok: true, commitSha: headSha };
    },
    async createDetachedWorktree(opts) {
      createdWorktrees.push(opts);
      throw new Error('createDetachedWorktree should not be called on same-branch match');
    },
    async removeDetachedWorktree() {},
    async cleanupOrphanWorktrees() {
      return { removedEntries: [], prunedRepos: [], errors: [] };
    },
  };

  const h = createHarness({
    repos: [
      { id: 'INV6KU', label: 'INV6KU', path: repoDir, projectSubdir: 'InvertProject', hint: '6KU' },
    ],
    gitManager: customGitManager,
  });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_same_1',
      inbox_card_msg_id: 'om_card_same_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '同分支测试', recommended_repo_ids: ['INV6KU'] },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'INV6KU',
        selectedRepoId: 'INV6KU',
        enriched: { combinedText: '母线过压保护怎么触发的' },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    assert.equal(createdWorktrees.length, 0);
    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.analyzeCalls[0].sameBranchMcp, true);
    assert.equal(h.analyzeCalls[0].repoPath, path.resolve(projectSubdir));
    assert.equal(h.analyzeCalls[0].cancelKey, seeded.case_id);
    assert.ok(h.analyzeCalls[0].prompt.includes('codegraph_explore'));
    assert.equal(h.analyzeCalls[0].prompt.includes('<repo_readonly_index>\n'), false);

    const updated = h.db.getCase(seeded.case_id);
    assert.equal(updated.state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(updated.payload.lastAnalyzedSameBranch, true);
    assert.equal(updated.payload.lastAnalyzedCommitSha, headSha);
  } finally {
    await h.cleanup();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Stage2-2: Cross-branch HEAD mismatch creates detached worktree with sameBranchMcp=false and builds repoIndex with demand/problem summary', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-cross-branch-'));
  const repoDir = path.join(tempRoot, 'repo');
  fs.mkdirSync(path.join(repoDir, 'App'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main', repoDir], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { windowsHide: true });
  fs.writeFileSync(
    path.join(repoDir, 'App', 'softstart.c'),
    'void SoftStartCheck(void) {\n  int SoftStartDelayMs = 500;\n}\n',
    'utf8'
  );
  execFileSync('git', ['-C', repoDir, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init'], { windowsHide: true });
  const mainSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();

  // Create second commit on Dev_zy so HEAD on main != Dev_zy
  execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'Dev_zy'], { windowsHide: true });
  fs.writeFileSync(
    path.join(repoDir, 'App', 'softstart.c'),
    'void SoftStartCheck(void) {\n  int SoftStartDelayMs = 800;\n}\n',
    'utf8'
  );
  execFileSync('git', ['-C', repoDir, 'add', '.'], { windowsHide: true });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'dev_zy'], { windowsHide: true });
  const devSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  execFileSync('git', ['-C', repoDir, 'checkout', 'main'], { windowsHide: true });

  const realHead = await getHeadCommitSha(repoDir);
  assert.equal(realHead.ok, true);
  assert.equal(realHead.commitSha, mainSha);

  const realGitManager = createGitBranchManager({
    ephemeralRoot: path.join(tempRoot, 'wt-ephemeral'),
  });

  const h = createHarness({
    repos: [{ id: 'repo-ups', label: 'UPS', path: repoDir, hint: 'UPS firmware' }],
    gitManager: realGitManager,
  });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_cross_1',
      inbox_card_msg_id: 'om_card_cross_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '分支不一致测试',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'lookup',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        demand: {
          problem_summary: '逆变器启动异常',
          demand_summary: '核对软启时间参数',
        },
        enriched: { combinedText: '麻烦帮忙看一下这个现象' },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/Dev_zy', branch_input: '', extra_guidance: '' }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.analyzeCalls[0].sameBranchMcp, false);
    assert.notEqual(h.analyzeCalls[0].repoPath, repoDir);
    assert.ok(h.analyzeCalls[0].prompt.includes('<repo_readonly_index>\n'));
    assert.ok(h.analyzeCalls[0].prompt.includes('SoftStartDelayMs = 800'));

    const updated = h.db.getCase(seeded.case_id);
    assert.equal(updated.state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(updated.payload.lastAnalyzedSameBranch, false);
    assert.equal(updated.payload.lastAnalyzedCommitSha, devSha);
  } finally {
    await h.cleanup();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('Stage2-3: Streaming onProgress throttles duplicate stages, patches distinct stages, and awaits in-flight patch before final reply card', async () => {
  let releaseDelayedProgress;
  let delayedProgressStartedResolve;
  const delayedProgressStarted = new Promise((r) => {
    delayedProgressStartedResolve = r;
  });

  const h = createHarness({
    extraConfig: { codeQa: { progressMinIntervalMs: 0 } },
    analyzeHandler: async (opts) => {
      assert.equal(typeof opts.onProgress, 'function');
      // First stage -> should patch immediately
      opts.onProgress({
        stage: 'tool_call',
        toolName: 'read_file',
        target: '/repo/App/fault.c',
        stepCount: 1,
        elapsedMs: 1100,
      });
      await sleep(10);

      // Same stage within 12s -> throttled
      opts.onProgress({
        stage: 'tool_call',
        toolName: 'read_file',
        target: '/repo/App/other.c',
        stepCount: 2,
        elapsedMs: 1500,
      });

      // Distinct stage while patch is delayed -> starts in-flight patch that overlaps completion
      opts.onProgress({
        stage: 'mcp_call',
        toolName: 'codegraph_explore',
        target: 'FaultCheck',
        stepCount: 3,
        elapsedMs: 3200,
      });
      await delayedProgressStarted;

      // Another event while progressPatchInFlight is true -> skipped
      opts.onProgress({
        stage: 'third_stage',
        toolName: 'read_file',
        target: '/repo/App/skip.c',
        stepCount: 4,
        elapsedMs: 3300,
      });

      // Release delayed progress patch shortly after analyzeCode finishes
      setTimeout(() => releaseDelayedProgress?.(), 25);
      return {
        conversationId: 'conv_stream_1',
        structured: {
          internal_analysis: '流式分析完成',
          evidence_files: ['App/fault.c:10'],
          external_reply_draft: '已排查完成',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
  });

  const origPatch = h.orchestrator.larkCli.patchInteractiveCard.bind(h.orchestrator.larkCli);
  h.orchestrator.larkCli.patchInteractiveCard = async (args) => {
    const json = JSON.stringify(args.card);
    if (json.includes('正在检索代码调用链')) {
      delayedProgressStartedResolve();
      await new Promise((r) => {
        releaseDelayedProgress = r;
      });
    }
    return origPatch(args);
  };

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_prog_1',
      inbox_card_msg_id: 'om_card_prog_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '流式进度测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    const progressPatches = h.patchedCards.filter(
      (p) => p.card.header.title.content === '正在快速排查代码'
    );
    assert.equal(progressPatches.length, 2, 'Expected 2 progress patches (throttling same-stage & in-flight overlap)');
    assert.ok(JSON.stringify(progressPatches[0].card).includes('正在精读源码 fault.c'));
    assert.ok(JSON.stringify(progressPatches[1].card).includes('正在检索代码调用链（FaultCheck）'));
    assert.equal(JSON.stringify(progressPatches).includes('other.c'), false);
    assert.equal(JSON.stringify(progressPatches).includes('skip.c'), false);

    // Final card must NOT be overwritten by delayed progress patch
    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '分析完成 · 请确认回复');
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
  } finally {
    await h.cleanup();
  }
});

test('Stage2-4: HANDOFF_DEEP_QA resolves repo/branch, creates handoff file, writes clipboard, and completes card', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_handoff_1',
      inbox_card_msg_id: 'om_card_handoff_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '复杂多模块问题',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'lookup',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        demand: {
          problem_summary: '并机均流震荡',
          demand_summary: '追踪并机 CAN 与锁相环耦合逻辑',
        },
        enriched: { combinedText: '并机时偶发震荡' },
      },
    });

    // Missing branch triggers shared _resolveApprovalRepoAndBranch validation notice
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.HANDOFF_DEEP_QA,
      form_value: JSON.stringify({ branch_select: '', branch_input: '', extra_guidance: '' }),
    });
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_APPROVAL);
    assert.ok(JSON.stringify(h.patchedCards.at(-1).card).includes('请先从下拉框选择目标分支'));

    // Valid branch executes deep handoff
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.HANDOFF_DEEP_QA,
      form_value: JSON.stringify({
        branch_select: 'refs/heads/Dev_zy',
        branch_input: '',
        extra_guidance: '重点查母线电容与并机同步脚',
      }),
    });

    assert.equal(h.analyzeCalls.length, 0, 'HANDOFF_DEEP_QA must not invoke headless analyzeCode');
    assert.equal(h.clipboardWrites.length, 1);

    const completed = h.db.getCase(seeded.case_id);
    assert.equal(completed.state, CASE_STATES.COMPLETED);
    assert.equal(completed.repo_id, 'repo-ups');
    assert.equal(completed.payload.selectedBranchRef, 'refs/heads/Dev_zy');

    const deepHandoff = completed.payload.deepHandoff;
    assert.ok(deepHandoff);
    assert.equal(deepHandoff.mode, 'clipboard_file');
    assert.equal(deepHandoff.copiedToClipboard, true);
    assert.equal(fs.existsSync(deepHandoff.filePath), true);

    const fileContent = fs.readFileSync(deepHandoff.filePath, 'utf8');
    assert.ok(fileContent.includes('Dev_zy'));
    assert.ok(fileContent.includes('重点查母线电容与并机同步脚'));
    assert.ok(fileContent.includes('并机均流震荡'));

    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '🚀 已转交 Antigravity 深度排查');
    const lastJson = JSON.stringify(lastPatch.card);
    assert.ok(lastJson.includes('clipboard_file'));
    assert.ok(lastJson.includes('Dev_zy'));
    assert.ok(lastJson.includes('agy'));
  } finally {
    await h.cleanup();
  }
});

test('Stage2-5: Preemptive IGNORE during in-flight ANALYZING_CODE cancels agyRunner and is never overwritten', async () => {
  let rejectAnalyze;
  let analyzeEnteredResolve;
  const analyzeEntered = new Promise((r) => {
    analyzeEnteredResolve = r;
  });
  let savedOnProgress = null;

  const h = createHarness({
    analyzeHandler: async (opts) => {
      savedOnProgress = opts.onProgress;
      analyzeEnteredResolve();
      return await new Promise((_, reject) => {
        rejectAnalyze = reject;
      });
    },
  });

  h.agyRunner.setCancelByKeyHandler(() => {
    const err = new Error('cancelled by ignore');
    err.isCancelled = true;
    rejectAnalyze?.(err);
    return true;
  });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_ignore_inflight_1',
      inbox_card_msg_id: 'om_card_ignore_inflight_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '抢占取消测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });

    const approvePromise = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    await analyzeEntered;
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.ANALYZING_CODE);

    // Preemptive IGNORE while APPROVE_RECOMMENDED_REPO is in-flight
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded.case_id }),
    });

    await approvePromise;

    // Late onProgress callback after IGNORE must be ignored cleanly
    savedOnProgress?.({
      stage: 'late_stage',
      toolName: 'read_file',
      target: '/repo/App/late.c',
      stepCount: 9,
      elapsedMs: 9900,
    });
    await sleep(20);

    assert.deepEqual(h.cancelCalls, [seeded.case_id]);
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.IGNORED);
    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '已忽略');
    assert.equal(
      h.patchedCards.some((p) => p.card.header.title.content === '操作执行失败'),
      false,
      'Cancelled analyzeCode must never overwrite IGNORED card with error card'
    );

    // Also verify when analyzeCode resolves normally after IGNORE, reply card never overwrites IGNORED
    let resolveLateAnalyze;
    let lateEnteredResolve;
    const lateEntered = new Promise((r) => {
      lateEnteredResolve = r;
    });
    const h2 = createHarness({
      analyzeHandler: async () => {
        lateEnteredResolve();
        return await new Promise((resolve) => {
          resolveLateAnalyze = resolve;
        });
      },
    });
    try {
      h2.orchestrator.start();
      const seeded2 = h2.db.createCase({
        state: CASE_STATES.PENDING_APPROVAL,
        source_chat_id: 'oc_dm_owner',
        source_msg_id: 'om_ignore_settle_1',
        inbox_card_msg_id: 'om_card_ignore_settle_1',
        triage_json: { intent: INTENTS.READY_CODE_QA, summary: '抢占完成覆盖测试', recommended_repo_ids: ['repo-ups'] },
        payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
      });
      const p2 = h2.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        message_id: seeded2.inbox_card_msg_id,
        action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
      });
      await lateEntered;
      await h2.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded2.case_id }),
      });
      resolveLateAnalyze?.({
        conversationId: 'conv_late_1',
        structured: {
          internal_analysis: '迟到结果',
          evidence_files: ['a.c:1'],
          external_reply_draft: '迟到草稿',
          needs_more_info: false,
          followup_questions: [],
        },
      });
      await p2;
      assert.equal(h2.db.getCase(seeded2.case_id).state, CASE_STATES.IGNORED);
      assert.equal(h2.patchedCards.at(-1).card.header.title.content, '已忽略');
    } finally {
      await h2.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

test('Stage2-6: IGNORE serializes behind in-flight progress patch and cancels pending HANDOFF_DEEP_QA branch lookup', async () => {
  let releaseInFlightProgress;
  let inFlightPatchStartedResolve;
  const inFlightPatchStarted = new Promise((r) => {
    inFlightPatchStartedResolve = r;
  });

  const h = createHarness({
    analyzeHandler: async (opts) => {
      opts.onProgress({
        stage: 'tool_call',
        toolName: 'read_file',
        target: '/repo/App/slow.c',
        stepCount: 1,
        elapsedMs: 1000,
      });
      await inFlightPatchStarted;
      return await new Promise((resolve) => {
        setTimeout(() => resolve({ conversationId: 'conv_never', structured: {} }), 500);
      });
    },
  });

  const origPatch = h.orchestrator.larkCli.patchInteractiveCard.bind(h.orchestrator.larkCli);
  h.orchestrator.larkCli.patchInteractiveCard = async (args) => {
    if (JSON.stringify(args.card).includes('slow.c')) {
      inFlightPatchStartedResolve();
      await new Promise((r) => {
        releaseInFlightProgress = r;
      });
    }
    return origPatch(args);
  };

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_race_1',
      inbox_card_msg_id: 'om_card_race_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '并发队列测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });

    const pAnalyze = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    await inFlightPatchStarted;

    // Click IGNORE while progress patch is still in-flight on the network
    const pIgnore = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded.case_id }),
    });
    await sleep(15);
    releaseInFlightProgress?.();
    await Promise.all([pIgnore, pAnalyze]);

    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.IGNORED);
    assert.equal(h.patchedCards.at(-1).card.header.title.content, '已忽略');

    // Case B: IGNORE clicked while HANDOFF_DEEP_QA awaits listRepoBranches -> handoff must not run or overwrite
    let releaseBranches;
    let branchesStartedResolve;
    const branchesStarted = new Promise((r) => {
      branchesStartedResolve = r;
    });
    const h2 = createHarness({
      gitManager: {
        listRepoBranches: async () => {
          branchesStartedResolve();
          return await new Promise((resolve) => {
            releaseBranches = () =>
              resolve([
                {
                  ref: 'refs/heads/main',
                  shortName: 'main',
                  refShort: 'main',
                  shortSha: '111aaaa',
                  fullSha: '111aaaa000000000000000000000000000000000',
                  committerUnix: 1732400000,
                  committerDate: '2026-11-24',
                  source: 'local',
                  hasDivergedPeer: false,
                  isCheckedOut: true,
                },
              ]);
          });
        },
        rankBranchCandidates: () => ({ options: [], ranked: [], autoSelectedRef: '', autoSelectedBranch: null, matchedCount: 0 }),
        resolveManualBranchInput: (_b, q) => ({
          status: 'exact',
          branch: { ref: 'refs/heads/main', shortName: 'main', refShort: 'main', shortSha: '111aaaa' },
          query: q,
        }),
        createDetachedWorktree: async () => ({ worktreePath: 'C:\\wt\\unused', commitSha: '111', shortSha: '111' }),
        removeDetachedWorktree: async () => {},
      },
    });
    try {
      h2.orchestrator.start();
      const seeded2 = h2.db.createCase({
        state: CASE_STATES.PENDING_APPROVAL,
        source_chat_id: 'oc_dm_owner',
        source_msg_id: 'om_race_2',
        inbox_card_msg_id: 'om_card_race_2',
        triage_json: { intent: INTENTS.READY_CODE_QA, summary: 'Handoff 竞态测试', recommended_repo_ids: ['repo-ups'] },
        payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
      });

      const pHandoff = h2.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        message_id: seeded2.inbox_card_msg_id,
        action_name: CARD_ACTIONS.HANDOFF_DEEP_QA,
        form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
      });

      await branchesStarted;
      await h2.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded2.case_id }),
      });
      releaseBranches?.();
      await pHandoff;

      assert.equal(h2.db.getCase(seeded2.case_id).state, CASE_STATES.IGNORED);
      assert.equal(h2.clipboardWrites.length, 0);
      assert.equal(h2.patchedCards.at(-1).card.header.title.content, '已忽略');
    } finally {
      await h2.cleanup();
    }
  } finally {
    await h.cleanup();
  }
});

test('Stage3-1: handleCardActionSync IGNORE transitions to IGNORED, returns sync card+toast, and sends 0 async PATCHes when idle', async () => {
  const h = createHarness();
  let registeredSyncHandler = null;
  h.eventBus.setCardActionHandler = (fn) => {
    registeredSyncHandler = fn;
  };

  try {
    h.orchestrator.start();
    assert.equal(typeof registeredSyncHandler, 'function', 'start() must register sync card action handler');

    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_sync_ignore_1',
      inbox_card_msg_id: 'om_card_sync_ignore_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '同步忽略测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });

    const syncRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded.case_id }),
    });

    assert.ok(syncRes && syncRes.card, 'Should return synchronous card response');
    assert.equal(validateCard2Schema(syncRes.card), true);
    assert.equal(syncRes.card.header.title.content, '已忽略');
    assert.deepEqual(syncRes.toast, { type: 'info', content: '已忽略，可随时撤销' });
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.IGNORED);
    assert.deepEqual(h.cancelCalls, [seeded.case_id]);

    await sleep(20);
    assert.equal(h.patchedCards.length, 0, 'Idle queue must send 0 async patchInteractiveCard calls');

    await h.orchestrator.stop();
    assert.equal(registeredSyncHandler, null, 'stop() must clear sync card action handler');
  } finally {
    await h.cleanup();
  }
});

test('Stage3-2: handleCardActionSync IGNORE returns immediately and queues safety PATCH behind in-flight onProgress PATCH', async () => {
  let releaseInFlightProgress;
  let inFlightPatchStartedResolve;
  const inFlightPatchStarted = new Promise((r) => {
    inFlightPatchStartedResolve = r;
  });

  const h = createHarness({
    analyzeHandler: async (opts) => {
      opts.onProgress({
        stage: 'tool_call',
        toolName: 'read_file',
        target: '/repo/App/slow_sync.c',
        stepCount: 1,
        elapsedMs: 1000,
      });
      await inFlightPatchStarted;
      return await new Promise((resolve) => {
        setTimeout(() => resolve({ conversationId: 'conv_never', structured: {} }), 500);
      });
    },
  });

  const origPatch = h.orchestrator.larkCli.patchInteractiveCard.bind(h.orchestrator.larkCli);
  h.orchestrator.larkCli.patchInteractiveCard = async (args) => {
    if (JSON.stringify(args.card).includes('slow_sync.c')) {
      inFlightPatchStartedResolve();
      await new Promise((r) => {
        releaseInFlightProgress = r;
      });
    }
    return origPatch(args);
  };

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_sync_race_1',
      inbox_card_msg_id: 'om_card_sync_race_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '同步抢占队列测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: '测试' } },
    });

    const pAnalyze = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    await inFlightPatchStarted;
    assert.equal(h.orchestrator._cardPatchQueues.has(seeded.case_id), true);

    const syncRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: seeded.case_id }),
    });

    // Resolved synchronously BEFORE releasing the in-flight progress PATCH
    assert.ok(syncRes && syncRes.card);
    assert.equal(syncRes.card.header.title.content, '已忽略');
    assert.deepEqual(syncRes.toast, { type: 'info', content: '已忽略，可随时撤销' });
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.IGNORED);

    releaseInFlightProgress?.();
    await pAnalyze;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.IGNORED);
    assert.equal(h.patchedCards.at(-1).card.header.title.content, '已忽略');
  } finally {
    await h.cleanup();
  }
});

test('Stage3-3: handleCardActionSync APPROVE_RECOMMENDED_REPO returns initial progress card synchronously and patches reply review asynchronously', async () => {
  let resolveAnalyze;
  let analyzeEnteredResolve;
  const analyzeEntered = new Promise((r) => {
    analyzeEnteredResolve = r;
  });

  const h = createHarness({
    analyzeHandler: async () => {
      analyzeEnteredResolve();
      return await new Promise((resolve) => {
        resolveAnalyze = resolve;
      });
    },
  });

  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_sync_analyze_1',
      inbox_card_msg_id: 'om_card_sync_analyze_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '同步分析流测试', recommended_repo_ids: ['repo-ups'] },
      payload: { trigger: 'message', recommendedRepoId: 'repo-ups', selectedRepoId: 'repo-ups', enriched: { combinedText: 'E03 故障排查' } },
    });

    const syncRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({ branch_select: 'refs/heads/main', branch_input: '', extra_guidance: '' }),
    });

    await analyzeEntered;

    assert.ok(syncRes && syncRes.card, 'Should synchronously return initial progress card');
    assert.equal(validateCard2Schema(syncRes.card), true);
    assert.equal(syncRes.card.header.title.content, '正在分析代码');
    assert.equal(h.patchedCards.length, 0, 'Initial progress card must not call patchInteractiveCard');
    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.ANALYZING_CODE);

    resolveAnalyze?.({
      conversationId: 'conv_sync_qa_1',
      structured: {
        internal_analysis: '母线过压阈值触发',
        evidence_files: ['src/fault.c:42'],
        external_reply_draft: '请核查母线采样电阻分压比。',
        needs_more_info: false,
        followup_questions: [],
      },
    });

    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    assert.equal(h.db.getCase(seeded.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(h.patchedCards.length, 1);
    assert.equal(h.patchedCards[0].card.header.title.content, '分析完成 · 请确认回复');
  } finally {
    await h.cleanup();
  }
});

test('Stage3-4: buildDemandApprovalCard keeps first screen form-free with shared Quick QA & IDE Handoff callbacks and expands form on demand', () => {
  const repos = [
    { id: 'repo-ups', label: '6-10k-ups-hv-single' },
    { id: 'repo-wt', label: 'vmh_ct3k_wt' },
  ];
  const card = buildDemandApprovalCard({
    caseId: 'case_layout_1',
    demandSummary: '排查过流保护',
    recommendedRepo: repos[0],
    allRepos: repos,
    branchOptions: [
      { text: 'main (2026-11-24)', value: 'refs/heads/main' },
      { text: 'Dev_zy (2026-11-23)', value: 'refs/heads/Dev_zy' },
    ],
    selectedBranchRef: 'refs/heads/Dev_zy',
  });
  assert.equal(validateCard2Schema(card), true);

  const elements = card.body.elements;
  const selectIdx = elements.findIndex((e) => e.tag === 'select_static' && e.name === 'branch_select');
  const quickIdx = elements.findIndex(
    (e) =>
      e.tag === 'button' &&
      e.behaviors?.[0]?.type === 'callback' &&
      e.behaviors?.[0]?.value?.action === CARD_ACTIONS.APPROVE_RECOMMENDED_REPO
  );
  const handoffIdx = elements.findIndex(
    (e) =>
      e.tag === 'button' &&
      e.behaviors?.[0]?.type === 'callback' &&
      e.behaviors?.[0]?.value?.action === CARD_ACTIONS.HANDOFF_DEEP_QA
  );

  assert.equal(elements.some((e) => e.tag === 'form'), false, 'Default first screen hides advanced form');
  assert.ok(selectIdx >= 0 && quickIdx > selectIdx && handoffIdx > quickIdx);
  const selectEl = elements[selectIdx];
  assert.equal(selectEl.initial_option, 'refs/heads/Dev_zy');
  assert.deepEqual(selectEl.behaviors, [
    {
      type: 'callback',
      value: {
        action: CARD_ACTIONS.SELECT_BRANCH,
        caseId: 'case_layout_1',
        repoId: 'repo-ups',
      },
    },
  ]);

  const handoffBtn = elements[handoffIdx];
  assert.equal(handoffBtn.width, 'fill');
  assert.equal(handoffBtn.type, 'default');
  assert.equal(handoffBtn.text.content, '🚀 转本机 IDE 深度排查：6-10k-ups-hv-single');
  assert.deepEqual(handoffBtn.behaviors[0].value, {
    action: CARD_ACTIONS.HANDOFF_DEEP_QA,
    caseId: 'case_layout_1',
    repoId: 'repo-ups',
  });

  // Expanded mode renders form_demand_approval with single submit APPLY_APPROVAL_OPTIONS
  const expanded = buildDemandApprovalCard({
    caseId: 'case_layout_1',
    demandSummary: '排查过流保护',
    recommendedRepo: repos[0],
    allRepos: repos,
    showAdvancedOptions: true,
  });
  assert.equal(validateCard2Schema(expanded), true);
  const formEl = expanded.body.elements.find((e) => e.tag === 'form' && e.name === 'form_demand_approval');
  assert.ok(formEl);
  const submitBtns = formEl.elements.filter((e) => e.tag === 'button' && e.form_action_type === 'submit');
  assert.equal(submitBtns.length, 1);
  assert.equal(submitBtns[0].name, CARD_ACTIONS.APPLY_APPROVAL_OPTIONS);
  assert.equal(formEl.elements.some((e) => e.tag === 'select_static'), false);

  const noRepoCard = buildDemandApprovalCard({
    caseId: 'case_layout_2',
    demandSummary: '待选平台',
    allRepos: repos,
  });
  assert.equal(validateCard2Schema(noRepoCard), true);
  assert.equal(noRepoCard.body.elements.some((e) => e.tag === 'form'), false);
});

test('Stage3-5: SELECT_BRANCH persists branch, returns sync success toast without overwriting card, and enables standalone HANDOFF_DEEP_QA and Track A submit', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();
    const seeded = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_sel_br_1',
      inbox_card_msg_id: 'om_card_sel_br_1',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '分支回调测试',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        demand: { problem_summary: '过流保护', demand_summary: '核对门限' },
        enriched: { combinedText: '核对过流门限' },
      },
    });

    // 1. Missing branch on standalone HANDOFF_DEEP_QA -> sync card with branchNotice + warning toast
    const missingSync = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: seeded.case_id,
        repoId: 'repo-ups',
      }),
      form_value: '',
    });
    assert.ok(missingSync?.card);
    assert.equal(validateCard2Schema(missingSync.card), true);
    assert.ok(JSON.stringify(missingSync.card).includes('请先从下拉框选择目标分支'));
    assert.equal(missingSync.toast?.type, 'warning');
    assert.equal(h.patchedCards.length, 0);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    // 2. SELECT_BRANCH persists selectedBranchRef + snapshot and returns sync success toast without card replacement
    const selectRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_tag: 'select_static',
      option: 'refs/heads/Dev_zy',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_BRANCH,
        caseId: seeded.case_id,
        repoId: 'repo-ups',
      }),
    });
    assert.equal(selectRes?.card, null);
    assert.equal(selectRes?.toast?.type, 'success');
    assert.ok(selectRes?.toast?.content.includes('Dev_zy'));
    assert.equal(h.patchedCards.length, 0);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    const afterSelect = h.db.getCase(seeded.case_id);
    assert.equal(afterSelect.payload.selectedBranchRef, 'refs/heads/Dev_zy');
    assert.equal(afterSelect.payload.selectedBranch?.ref, 'refs/heads/Dev_zy');

    // 3. Standalone HANDOFF_DEEP_QA callback (empty form_value) returns completed card directly in WS sync on fast clipboard_file path (0 progress/PATCH race)
    const handoffSync = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: seeded.case_id,
        repoId: 'repo-ups',
      }),
      form_value: '',
    });
    assert.ok(handoffSync?.card);
    assert.equal(handoffSync.card.header.title.content, '🚀 已转交 Antigravity 深度排查');
    assert.deepEqual(handoffSync.toast, { type: 'success', content: '已转交深度排查' });

    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    const completed = h.db.getCase(seeded.case_id);
    assert.equal(completed.state, CASE_STATES.COMPLETED);
    assert.equal(completed.payload.selectedBranchRef, 'refs/heads/Dev_zy');
    assert.equal(h.clipboardWrites.length, 1);
    assert.equal(fs.existsSync(completed.payload.deepHandoff.filePath), true);
    assert.equal(h.patchedCards.length, 0, 'Fast handoff returns completed card synchronously with 0 redundant PATCH');

    // 4. Track A APPROVE_RECOMMENDED_REPO submit with extra_guidance and absent form_value.branch_select
    const seeded2 = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_sel_br_2',
      inbox_card_msg_id: 'om_card_sel_br_2',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: 'Track A 持久化分支测试',
        recommended_repo_ids: ['repo-ups'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        selectedBranchRef: 'refs/heads/Dev_zy',
        enriched: { combinedText: '排查母线采样' },
      },
    });
    const approveSync = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded2.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
      form_value: JSON.stringify({
        branch_input: '',
        extra_guidance: '重点查过流保护',
      }),
    });
    assert.ok(approveSync?.card);
    assert.equal(approveSync.card.header.title.content, '正在分析代码');

    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.createdWorktrees[0].ref, 'refs/heads/Dev_zy');
    assert.ok(h.analyzeCalls[0].prompt.includes('重点查过流保护'));
    assert.equal(h.db.getCase(seeded2.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 5. Empty/unknown action warns + returns sync warning toast
    const unknownRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: seeded2.inbox_card_msg_id,
      action_tag: 'button',
      action_name: '',
      action_value: '',
      form_value: JSON.stringify({ secret_user_text: 'should_not_crash' }),
    });
    assert.equal(unknownRes?.card, null);
    assert.deepEqual(unknownRes?.toast, { type: 'warning', content: '未能识别卡片操作，请重试' });
  } finally {
    await h.cleanup();
  }
});

test('Stage3-6: SELECT_BRANCH guards stale repo, serializes rapid clicks/HANDOFF_DEEP_QA, and defers slow progressCard safely', async () => {
  // Part A: Rapid SELECT_BRANCH -> immediate HANDOFF_DEEP_QA while listRepoBranches is slow + stale repo guard
  let resolveFirstBranches;
  let firstBranchesStartedResolve;
  const firstBranchesStarted = new Promise((r) => {
    firstBranchesStartedResolve = r;
  });
  let listCalls = 0;
  let clipboardDelayMs = 0;

  const h = createHarness({
    gitManager: {
      listRepoBranches: async (repoPath) => {
        listCalls += 1;
        if (listCalls === 1) {
          firstBranchesStartedResolve();
          await new Promise((r) => {
            resolveFirstBranches = r;
          });
        }
        if (repoPath.includes('wt')) {
          return [{ ref: 'refs/heads/main', shortName: 'main', refShort: 'main', shortSha: '999bbbb' }];
        }
        return [
          { ref: 'refs/heads/main', shortName: 'main', refShort: 'main', shortSha: '111aaaa' },
          { ref: 'refs/heads/Dev_zy', shortName: 'Dev_zy', refShort: 'Dev_zy', shortSha: '222cccc' },
        ];
      },
      rankBranchCandidates: (branches) => ({
        options: branches.map((b) => ({ text: b.shortName, value: b.ref })),
        ranked: branches,
        autoSelectedRef: '',
        autoSelectedBranch: null,
        matchedCount: branches.length,
      }),
      resolveManualBranchInput: () => ({ status: 'not_found' }),
      createDetachedWorktree: async () => ({ worktreePath: 'C:\\wt\\unused', commitSha: '111', shortSha: '111' }),
      removeDetachedWorktree: async () => {},
    },
    writeClipboard: async () => {
      if (clipboardDelayMs > 0) {
        await sleep(clipboardDelayMs);
      }
    },
  });

  try {
    h.orchestrator.start();
    const c1 = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_p1_race_1',
      inbox_card_msg_id: 'om_card_p1_race_1',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '竞态门禁', recommended_repo_ids: ['repo-ups'] },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        enriched: { combinedText: '测试' },
      },
    });

    // 1. Stale SELECT_BRANCH from another repo (repo-wt when selectedRepoId=repo-ups) is ignored
    const staleRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_tag: 'select_static',
      option: 'refs/heads/Dev_zy',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_BRANCH,
        caseId: c1.case_id,
        repoId: 'repo-wt',
      }),
    });
    assert.deepEqual(staleRes?.toast, { type: 'info', content: '当前仓库已切换，请查看最新卡片' });
    assert.equal(h.db.getCase(c1.case_id).payload.selectedBranchRef || '', '');

    // 2. Start slow SELECT_BRANCH on repo-ups (listCalls === 1)
    listCalls = 0;
    const pSelect = h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_tag: 'select_static',
      option: 'refs/heads/Dev_zy',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_BRANCH,
        caseId: c1.case_id,
        repoId: 'repo-ups',
      }),
    });
    await firstBranchesStarted;

    // Immediately click HANDOFF_DEEP_QA while SELECT_BRANCH is still awaiting listRepoBranches
    const pHandoff = h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: c1.case_id,
        repoId: 'repo-ups',
      }),
    });
    await sleep(25);
    resolveFirstBranches?.();

    const [selSync, handoffSync] = await Promise.all([pSelect, pHandoff]);
    assert.equal(selSync?.toast?.type, 'success');
    assert.equal(handoffSync?.card?.header?.title?.content, '🚀 已转交 Antigravity 深度排查');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    const finalCase = h.db.getCase(c1.case_id);
    assert.equal(finalCase.state, CASE_STATES.COMPLETED);
    assert.equal(finalCase.payload.selectedBranchRef, 'refs/heads/Dev_zy');

    // 3. Slow HANDOFF_DEEP_QA (>1300ms) emits sync progressCard, waits safe gap, then patches completedCard
    const c2 = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_p1_race_2',
      inbox_card_msg_id: 'om_card_p1_race_2',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '慢交接测试', recommended_repo_ids: ['repo-ups'] },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-ups',
        selectedRepoId: 'repo-ups',
        selectedBranchRef: 'refs/heads/main',
        enriched: { combinedText: '测试' },
      },
    });
    h.orchestrator.writeClipboard = async () => {
      await sleep(1500);
    };
    const slowSync = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: c2.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: c2.case_id,
        repoId: 'repo-ups',
      }),
    });
    assert.equal(slowSync?.card?.header?.title?.content, '正在生成深度排查交接');
    assert.equal(slowSync?.toast?.type, 'info');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getCase(c2.case_id).state, CASE_STATES.COMPLETED);
    assert.equal(h.patchedCards.at(-1).card.header.title.content, '🚀 已转交 Antigravity 深度排查');
  } finally {
    await h.cleanup();
  }
});

test('AC-01..06: DM direct chat (short/long/multiline), strict media/link boundary, thinking reaction add+cleanup on success/error, and /new + /status + /help', async () => {
  let failDirectChatOnce = false;
  let failReactionOnce = false;

  const h = createHarness({
    addReactionHandler: async (opts) => {
      if (failReactionOnce) {
        failReactionOnce = false;
        throw new Error('transient reaction failure');
      }
      return { ok: true, reactionId: `r_${opts.messageId}` };
    },
    directChatHandler: async (prompt, { turn }) => {
      if (failDirectChatOnce) {
        failDirectChatOnce = false;
        const err = new Error('direct chat timeout');
        err.isTimeout = true;
        throw err;
      }
      return {
        conversationId: 'conv_chat_ac',
        reply: `Joey纯文本回答#${turn}`,
        turns: turn,
        maxTurns: 10,
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Short unprefixed text -> Direct Chat plain text (NO card, NO triage, NO debounce)
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '张三',
    });
    assert.equal(h.directChatCalls.length, 1);
    assert.equal(h.directChatCalls[0].isFirstTurn, true);
    assert.ok(h.directChatCalls[0].prompt.includes('repo-ups | 6-10k-ups-hv-single'));
    assert.equal(h.sentCards.length, 0, 'Direct chat must never wrap reply in Card 2.0');
    assert.equal(h.triageCalls.length, 0);
    assert.equal(h.sentPlainTexts.length, 1);
    assert.equal(h.sentPlainTexts[0].text, 'Joey纯文本回答#1');
    assert.deepEqual(h.reactionsAdded[0], { messageId: 'om_dc_1', emojiType: 'THINKING' });
    assert.deepEqual(h.reactionsDeleted[0], { messageId: 'om_dc_1', reactionId: 'r_om_dc_1' });

    // 2. Long multi-line unprefixed text WITHOUT Feishu doc links -> STILL Direct Chat (Turn 2)
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_2',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '这是一段很长的多行纯文本说明，超过五十个字也不应该进入原分拣流。\n请顺便总结下重点。',
    });
    assert.equal(h.directChatCalls.length, 2);
    assert.equal(h.directChatCalls[1].isFirstTurn, false);
    assert.equal(h.sentPlainTexts[1].text, 'Joey纯文本回答#2');

    // 3. Direct chat timeout STILL deletes thinking reaction in finally and sends friendly fallback plain text
    failDirectChatOnce = true;
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_err',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '这条会触发超时',
    });
    assert.equal(h.reactionsAdded.at(-1).messageId, 'om_dc_err');
    assert.equal(h.reactionsDeleted.at(-1).reactionId, 'r_om_dc_err');
    assert.ok(h.sentPlainTexts.at(-1).text.includes('超时'));

    // 4. Reaction API failure is strictly non-fatal and chat reply still succeeds
    failReactionOnce = true;
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_noreact',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '表情失败也要正常回复',
    });
    assert.ok(h.sentPlainTexts.at(-1).text.startsWith('Joey纯文本回答#'));

    // 5. /status shows direct chat status; /new resets direct chat slot; /help shows new symbol guide
    await h.orchestrator.handleMessage({
      message_id: 'om_slash_status_ac',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/status',
    });
    assert.ok(JSON.stringify(h.sentCards.at(-1).card).includes('直聊记忆'));

    await h.orchestrator.handleMessage({
      message_id: 'om_slash_new_ac',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/new',
    });
    assert.equal(h.directChatResets, 1);
    assert.ok(h.sentPlainTexts.at(-1).text.includes('新对话'));

    await h.orchestrator.handleMessage({
      message_id: 'om_slash_help_ac',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/help',
    });
    const helpJson = JSON.stringify(h.sentCards.at(-1).card);
    assert.ok(helpJson.includes('/new'));
    assert.ok(helpJson.includes('#仓库名 问题'));
    assert.ok(helpJson.includes('!事项'));
    assert.ok(helpJson.includes('~仓库名 问题'));
    assert.equal(helpJson.includes('仓名'), false);

    // 6. Media & Feishu link boundary -> enters debouncer -> triage (NEVER direct chat)
    const directCountBeforeMedia = h.directChatCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_doc_boundary',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '看下这个飞书文档 https://corp.feishu.cn/docx/BoundaryDoc1',
      create_time: '1000',
    });
    await sleep(60);
    assert.equal(h.directChatCalls.length, directCountBeforeMedia);
    assert.equal(h.triageCalls.length, 1);

    await h.orchestrator.handleMessage({
      message_id: 'om_img_boundary',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_b1' }),
      create_time: '2000',
    });
    await sleep(60);
    assert.equal(h.directChatCalls.length, directCountBeforeMedia);
    assert.equal(h.triageCalls.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('AC-07..09: @ / ＠ empty picker card, SQLite recent contacts, quick-pick callback, card search box, and duplicate click guard', async () => {
  const nowMs = Date.now();
  let dwCalls = 0;

  const h = createHarness({
    searchUsersHandler: async ({ query }) => {
      if (query === '陈工') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              users: [
                {
                  open_id: 'ou_chengong',
                  p2p_chat_id: 'oc_p2p_chen',
                  localized_name: '陈工',
                  department: '硬件部',
                },
              ],
            },
          },
        };
      }
      return { ok: true, data: { ok: true, data: { users: [] } } };
    },
    searchChatsHandler: async ({ query }) => {
      if (query === '技术群') {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              items: [{ chat_id: 'oc_grp_tech', name: '技术群', chat_status: 'normal' }],
            },
          },
        };
      }
      return { ok: true, data: { ok: true, data: { items: [] } } };
    },
    listChatHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: 'om_cg_1',
              sender_id: 'ou_chengong',
              sender_name: '陈工',
              message_type: 'text',
              content: '请问 CT3K 欠压保护点是多少？',
              create_time: String(nowMs - 10000),
            },
          ],
          has_more: false,
          page_token: '',
        },
      },
    }),
    extractDemandWindowHandler: async () => {
      dwCalls += 1;
      return {
        conversationId: `conv_dw_at_${dwCalls}`,
        structured: {
          decision: INTENTS.READY_CODE_QA,
          start_message_id: 'om_cg_1',
          end_message_id: 'om_cg_1',
          time_range_label: '刚刚',
          problem_summary: 'CT3K 欠压保护点询问',
          demand_summary: '查询欠压保护阈值',
          recommended_repo_ids: ['repo-ups'],
          recommendation_reason: '匹配 UPS',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Fullwidth ＠陈工 triggers lookup AND records recent contact in SQLite
    await h.orchestrator.handleMessage({
      message_id: 'om_at_fw_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '＠陈工 欠压',
    });
    assert.equal(dwCalls, 1);
    const recents = h.db.listRecentContacts(6);
    assert.equal(recents.length, 1);
    assert.equal(recents[0].label, '陈工');
    assert.equal(recents[0].department, '硬件部');

    // 2. Fallback to group search when user search returns empty (@技术群)
    await h.orchestrator.handleMessage({
      message_id: 'om_at_grp_fb',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@技术群',
    });
    assert.equal(dwCalls, 2);
    assert.equal(h.db.listRecentContacts(6).length, 2);

    // 3. Empty '@' opens Colleague Quick-Picker Card containing the recent contacts + search form
    await h.orchestrator.handleMessage({
      message_id: 'om_at_empty',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@',
    });
    const pickerCard = h.sentCards.at(-1);
    assert.equal(pickerCard.card.header.title.content, '🔍 找同事 / 查群');
    assert.ok(JSON.stringify(pickerCard.card).includes('陈工'));
    assert.ok(JSON.stringify(pickerCard.card).includes('[群] 技术群'));

    // 4. Clicking QUICK_PICK_RECENT_CONTACT via sync callback updates card and runs demand window
    const syncPick = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: pickerCard.messageId,
      chat_id: 'oc_dm_owner',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT,
        kind: 'p2p',
        chatId: 'oc_p2p_chen',
        userId: 'ou_chengong',
        label: '陈工',
        department: '硬件部',
      }),
    });
    assert.equal(syncPick?.card?.header?.title?.content, '正在拉取聊天记录');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(dwCalls, 3);
    assert.equal(h.db.listRecentContacts(6).find((c) => c.label === '陈工').hitCount, 2);

    // 5. Duplicate click on the already-consumed quick-picker card is safely deduplicated
    const dupPick = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: pickerCard.messageId,
      chat_id: 'oc_dm_owner',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT,
        kind: 'p2p',
        chatId: 'oc_p2p_chen',
        userId: 'ou_chengong',
        label: '陈工',
      }),
    });
    assert.equal(dupPick?.toast?.content, '正在处理中，请稍候');
    assert.equal(dwCalls, 3);

    // 6. Submitting search form on a fresh quick-picker card (first invalid -> warning, then valid -> resolves)
    await h.orchestrator.handleMessage({
      message_id: 'om_at_empty_2',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '＠',
    });
    const pickerCard2 = h.sentCards.at(-1);

    const invalidSubmit = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: pickerCard2.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_LOOKUP,
      form_value: JSON.stringify({ lookup_query: '   ' }),
    });
    assert.equal(invalidSubmit?.toast?.type, 'warning');

    const validSubmit = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: pickerCard2.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_LOOKUP,
      form_value: JSON.stringify({ lookup_query: '陈工 E03' }),
    });
    assert.equal(validSubmit?.card?.header?.title?.content, '正在查找会话对象');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(dwCalls, 4);
  } finally {
    await h.cleanup();
  }
});

test('AC-10..15: # Code QA (direct & auto & panel), ! Quick Task (extract, fallback, empty panel), and ~ IDE Handoff (direct & panel)', async () => {
  let triageMode = 'recommend';
  const h = createHarness({
    triageHandler: async () => {
      if (triageMode === 'task_fail') {
        throw new Error('transient task extract failure');
      }
      if (triageMode === 'task_ok') {
        return {
          conversationId: 'conv_quick_task',
          structured: {
            intent: INTENTS.READY_TASK,
            summary: '整理 CT3K 过压测试报告',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: {
              summary: '整理 CT3K 过压测试报告',
              description: '本周五前整理完发给硬件组',
              due_iso: '2026-11-27',
            },
            confidence: 'HIGH',
            recommended_repo_ids: [],
            recommendation_reason: '',
            branch_hints: [],
          },
        };
      }
      return {
        conversationId: 'conv_hash_auto',
        structured: {
          intent: INTENTS.IGNORE, // Even if triage says IGNORE, explicit # must still open approval card!
          summary: '排查过压保护点',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
          recommended_repo_ids: ['repo-ups'],
          recommendation_reason: '匹配 UPS 固件',
          branch_hints: ['Dev_zy'],
        },
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. #repo-ups question (unique repo match) -> bypasses approval card, runs analyzeCode directly -> PENDING_REPLY_REVIEW
    await h.orchestrator.handleMessage({
      message_id: 'om_hash_direct',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '＃repo-ups E03 保护阈值是多少？',
    });
    assert.equal(h.analyzeCalls.length, 1);
    const directQaCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_hash_direct');
    assert.equal(directQaCase.state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(directQaCase.repo_id, 'repo-ups');

    // 2. #question (no unique leading repo) -> auto-recommends and lands on PENDING_APPROVAL
    triageMode = 'recommend';
    await h.orchestrator.handleMessage({
      message_id: 'om_hash_auto',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#E03 母线过压怎么触发的？',
    });
    const autoQaCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_hash_auto');
    assert.equal(autoQaCase.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(autoQaCase.payload.recommendedRepoId, 'repo-ups');

    // 3. Empty '#' -> buildQuickCodeQaCard; submitting with repo-wt runs direct Code QA
    await h.orchestrator.handleMessage({
      message_id: 'om_hash_panel',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#',
    });
    const qaPanel = h.sentCards.at(-1);
    assert.equal(qaPanel.card.header.title.content, '💻 快速查代码');

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: qaPanel.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_CODE_QA,
      form_value: JSON.stringify({
        repo_id: 'repo-wt',
        branch_hint: 'Debug_WT_CAN',
        question: '核对 CAN 丢包重发计数',
      }),
    });
    assert.equal(h.analyzeCalls.length, 2);
    assert.ok(h.analyzeCalls[1].repoPath.includes('repo-wt'));

    // 4. !事项 (fullwidth ！) -> extracts task draft -> PENDING_TASK_CONFIRM -> CONFIRM_CREATE_TASK
    triageMode = 'task_ok';
    await h.orchestrator.handleMessage({
      message_id: 'om_bang_ok',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '！本周五前整理 CT3K 过压测试报告',
    });
    const bangCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_bang_ok');
    assert.equal(bangCase.state, CASE_STATES.PENDING_TASK_CONFIRM);
    assert.equal(bangCase.triage.task_draft.due_iso, '2026-11-27');

    // 5. !事项 when LLM fails -> gracefully falls back to literal text confirmation card
    triageMode = 'task_fail';
    await h.orchestrator.handleMessage({
      message_id: 'om_bang_fb',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '!回电话给硬件组确认散热方案',
    });
    const bangFbCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_bang_fb');
    assert.equal(bangFbCase.state, CASE_STATES.PENDING_TASK_CONFIRM);
    assert.equal(bangFbCase.triage.task_draft.summary, '回电话给硬件组确认散热方案');

    // 6. Empty '!' -> stateless quick task card (does NOT pollute DB cases until submitted)
    const casesBeforeBlankBang = h.db.listRecentCases(50).length;
    await h.orchestrator.handleMessage({
      message_id: 'om_bang_empty',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '!',
    });
    assert.equal(h.db.listRecentCases(50).length, casesBeforeBlankBang, 'Empty ! panel must stay stateless before submit');
    assert.equal(h.sentCards.at(-1).card.header.title.content, '📝 快速新建飞书任务');

    // 7. ~repo-ups question -> immediate IDE Handoff (file + clipboard + COMPLETED card)
    await h.orchestrator.handleMessage({
      message_id: 'om_tilde_direct',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '～repo-ups 深度追踪满载切换继电器时序',
    });
    const handoffCase = h.db.listRecentCases(5).find((c) => c.source_msg_id === 'om_tilde_direct');
    assert.equal(handoffCase.state, CASE_STATES.COMPLETED);
    assert.ok(fs.existsSync(handoffCase.payload.deepHandoff.filePath));
    assert.equal(h.clipboardWrites.length, 1);
    assert.equal(h.sentCards.at(-1).card.header.title.content, '🚀 已转交 Antigravity 深度排查');

    // 8. ~question without repo -> Quick Handoff Card with prefilled question; submit executes handoff
    await h.orchestrator.handleMessage({
      message_id: 'om_tilde_panel',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '~深入排查并机环流问题',
    });
    const handoffPanel = h.sentCards.at(-1);
    assert.equal(handoffPanel.card.header.title.content, '🚀 转交本机 IDE 深度排查');
    assert.ok(JSON.stringify(handoffPanel.card).includes('深入排查并机环流问题'));

    const syncHandoff = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: handoffPanel.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({
        repo_id: 'repo-wt',
        branch_hint: '',
        question: '深入排查并机环流问题',
      }),
    });
    assert.equal(syncHandoff?.card?.header?.title?.content, '🚀 已转交 Antigravity 深度排查');
    assert.equal(h.clipboardWrites.length, 2);
  } finally {
    await h.cleanup();
  }
});

test('AC-16 & AC-17: Quoted reply continuation (case cards + direct chat cache/mget) and 3-column bot_menu dispatch + auth + dedup', async () => {
  const h = createHarness({
    mgetHandler: async ({ messageIds }) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: [
            {
              message_id: messageIds[0],
              msg_type: 'text',
              content: '从飞书拉回的旧消息：母线采样比例是 1:200',
            },
          ],
        },
      },
    }),
    directChatHandler: async (prompt, { turn }) => ({
      conversationId: 'conv_quote',
      reply: `引用直聊回答#${turn}`,
      turns: turn,
      maxTurns: 10,
    }),
  });

  try {
    h.orchestrator.start();

    // 1. Quoted reply on PENDING_CLARIFY card -> appends ownerNotes and auto-reruns triage
    const clarifyCase = h.db.createCase({
      state: CASE_STATES.PENDING_CLARIFY,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_clarify_src',
      inbox_card_msg_id: 'om_card_clarify_q',
      payload: { trigger: 'message', ownerNotes: '', enriched: { combinedText: '客户报E03', attachments: [] } },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_clarify',
      parent_id: 'om_card_clarify_q',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '补充：是 6K 机型，固件 V156',
    });
    assert.equal(h.triageCalls.length, 1);
    assert.ok(h.triageCalls[0].includes('6K 机型'));
    assert.equal(h.db.getCase(clarifyCase.case_id).state, CASE_STATES.PENDING_APPROVAL);

    // 2. Quoted reply on PENDING_REPLY_REVIEW card -> re-runs Code QA on same repo & branch
    const reviewCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_rev_src',
      inbox_card_msg_id: 'om_card_rev_q',
      repo_id: 'repo-ups',
      payload: {
        trigger: 'message',
        selectedRepoId: 'repo-ups',
        selectedBranch: { ref: 'refs/heads/main', shortName: 'main', shortSha: '111aaaa' },
        ownerNotes: '',
        enriched: { combinedText: 'E03 排查', attachments: [] },
      },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_review',
      parent_id: 'om_card_rev_q',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '顺便看下恢复滞环电压是多少？',
    });
    assert.equal(h.analyzeCalls.length, 1);
    assert.ok(h.analyzeCalls[0].prompt.includes('恢复滞环电压'));
    assert.equal(h.db.getCase(reviewCase.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 3. Quoted reply on COMPLETED Code QA card -> spawns linked quoted_followup case without mutating terminal row
    const completedCase = h.db.createCase({
      state: CASE_STATES.COMPLETED,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_comp_src',
      inbox_card_msg_id: 'om_card_comp_q',
      repo_id: 'repo-ups',
      analysis_json: { internal_analysis: '原结论：过压点 450V' },
      payload: {
        trigger: 'message',
        selectedRepoId: 'repo-ups',
        selectedBranch: { ref: 'refs/heads/main', shortName: 'main', shortSha: '111aaaa' },
        enriched: { combinedText: '原问题', attachments: [] },
      },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_completed',
      parent_id: 'om_card_comp_q',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '那低温补偿系数在哪里定义？',
    });
    assert.equal(h.db.getCase(completedCase.case_id).state, CASE_STATES.COMPLETED);
    assert.equal(h.analyzeCalls.length, 2);
    assert.ok(h.analyzeCalls[1].prompt.includes('过压点 450V'));
    assert.ok(h.analyzeCalls[1].prompt.includes('低温补偿系数'));

    // 4. Quoted reply on PENDING_TASK_CONFIRM card -> updates task description
    const taskCase = h.db.createCase({
      state: CASE_STATES.PENDING_TASK_CONFIRM,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_task_q_src',
      inbox_card_msg_id: 'om_card_task_q',
      triage_json: { intent: INTENTS.READY_TASK, task_draft: { summary: '发版核对', description: '检查版本', due_iso: '' } },
      payload: { trigger: 'bang_task', ownerNotes: '' },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_task',
      parent_id: 'om_card_task_q',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '记得加上客户测试序列号',
    });
    assert.ok(h.db.getCase(taskCase.case_id).triage.task_draft.description.includes('客户测试序列号'));

    // 5. Quoted reply on direct chat message (cached) + uncached message (mget fallback)
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_base',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '讲一下逆变器孤岛保护',
    });
    // Bot reply cached as om_txt_1
    await h.orchestrator.handleMessage({
      message_id: 'om_dc_quote_cached',
      parent_id: 'om_txt_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '展开说下第二点',
    });
    assert.ok(h.directChatCalls.at(-1).prompt.includes('<quoted_message>\n引用直聊回答#1\n</quoted_message>'));

    await h.orchestrator.handleMessage({
      message_id: 'om_dc_quote_mget',
      parent_id: 'om_old_uncached_msg',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '这个比例怎么换算成电压？',
    });
    assert.ok(h.directChatCalls.at(-1).prompt.includes('母线采样比例是 1:200'));

    // 6. Custom bot_menu: unauthorized rejected, event_id deduped, all 9 menu keys dispatched
    const cardsBeforeMenu = h.sentCards.length;
    const resetsBeforeMenu = h.directChatResets;
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_unauth_menu',
      event_key: BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
      operator_id: STRANGER_ID,
    });
    assert.equal(h.sentCards.length, cardsBeforeMenu);

    const allMenuKeys = Object.values(BOT_MENU_KEYS);
    for (let i = 0; i < allMenuKeys.length; i += 1) {
      h.eventBus.emit('bot_menu', {
        event_id: `ev_menu_all_${i}`,
        event_key: allMenuKeys[i],
        operator_id: OWNER_ID,
      });
    }
    // Replay first menu event_id -> must be deduplicated
    h.eventBus.emit('bot_menu', {
      event_id: 'ev_menu_all_0',
      event_key: BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
      operator_id: OWNER_ID,
    });
    await sleep(30);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    // menu_new_chat with active turns opens a confirmation card instead of blindly wiping memory
    const menuCardTitles = h.sentCards.slice(cardsBeforeMenu).map((c) => c.card.header.title.content);
    assert.equal(menuCardTitles.filter((t) => t === '🔍 找同事 / 查群').length, 1, 'Duplicate event_id must be deduped');
    assert.ok(menuCardTitles.includes('💻 快速查代码'));
    assert.ok(menuCardTitles.includes('📝 快速新建飞书任务'));
    assert.ok(menuCardTitles.includes('🚀 转交本机 IDE 深度排查'));
    assert.ok(menuCardTitles.includes('确认开启新对话'));
    assert.ok(menuCardTitles.includes('Joey Copilot 运行状态'));
    assert.ok(menuCardTitles.includes('已加载仓库（2）'));
    assert.ok(menuCardTitles.some((t) => t.includes('飞书授权')));
    assert.ok(menuCardTitles.includes('Joey Copilot 使用帮助'));

    // Confirming CONFIRM_NEW_CHAT resets direct chat
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_confirm_new_chat_card',
      action_value: JSON.stringify({ action: CARD_ACTIONS.CONFIRM_NEW_CHAT }),
    });
    assert.equal(h.directChatResets, resetsBeforeMenu + 1, 'CONFIRM_NEW_CHAT must reset direct chat');

    // 7. Regression: >900-char ~question overflow draft survives validation error (missing repo) and succeeds on retry
    const longHandoffQ = '深度排查母线过压保护和并机环流耦合异常。'.repeat(55);
    assert.ok(longHandoffQ.length > 900);
    await h.orchestrator.handleMessage({
      message_id: 'om_tilde_overflow_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: `~${longHandoffQ}`,
    });
    const ovCard = h.sentCards.at(-1);
    const badSubmit = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: ovCard.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({ repo_id: '', branch_hint: '', question: '' }),
    });
    assert.equal(badSubmit?.toast?.type, 'warning');
    const retrySubmit = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: ovCard.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({ repo_id: 'repo-ups', branch_hint: '', question: '' }),
    });
    assert.equal(retrySubmit?.card?.header?.title?.content, '🚀 已转交 Antigravity 深度排查');
    assert.ok(h.clipboardWrites.at(-1).includes(longHandoffQ));

    // 8. Regression: thread reply via root_id to PENDING_CLARIFY with Feishu doc URL enriches docExcerpts
    const clarifyDocCase = h.db.createCase({
      state: CASE_STATES.PENDING_CLARIFY,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_clarify_doc_src',
      inbox_card_msg_id: 'om_card_clarify_doc',
      payload: { trigger: 'message', ownerNotes: '', enriched: { combinedText: '缺文档', attachments: [], docExcerpts: [] } },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_root_doc',
      parent_id: 'om_some_intermediate_reply',
      root_id: 'om_card_clarify_doc',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '规格书见 https://corp.feishu.cn/docx/ClarifySpec1',
    });
    const updatedClarifyDoc = h.db.getCase(clarifyDocCase.case_id);
    assert.equal(updatedClarifyDoc.payload.enriched.docExcerpts.length, 1);
    assert.equal(updatedClarifyDoc.payload.enriched.docExcerpts[0].url, 'https://corp.feishu.cn/docx/ClarifySpec1');
  } finally {
    await h.cleanup();
  }
});

test('Adversarial regression suite: quoted error recovery, quick-panel async double-click lock, >900-char handoff retry, media debounce merge, quoted media/card-summary, post.files, ~branch_hint fallback, and @群 hint', async () => {
  let failTriage = false;
  let failAnalyze = false;
  let releaseSlowDoc;
  let slowDocStarted;
  let holdDocFetch = false;

  const h = createHarness({
    triageHandler: async (prompt) => {
      if (failTriage) {
        throw new Error('triage boom');
      }
      return {
        conversationId: 'conv_adv_triage',
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: `分拣摘要:${prompt.slice(0, 40)}`,
          recommended_repo_ids: ['repo-ups'],
          recommendation_reason: '匹配',
          branch_hints: [],
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '整理待办', description: '详情', due_iso: '' },
          confidence: 'HIGH',
        },
      };
    },
    analyzeHandler: async () => {
      if (failAnalyze) {
        const err = new Error('analyze timeout');
        err.isTimeout = true;
        throw err;
      }
      return {
        conversationId: 'conv_adv_qa',
        structured: {
          internal_analysis: '排查根因：母线电压采样滤波过慢',
          evidence_files: ['src/bus.c:10-40'],
          external_reply_draft: '已定位为母线电压采样滤波偏慢导致。',
          needs_more_info: false,
          followup_questions: [],
        },
      };
    },
    mgetHandler: async ({ messageIds }) => ({
      ok: true,
      data: {
        ok: true,
        data: {
          messages: messageIds.map((id) => ({
            message_id: id,
            msg_type: 'image',
            content: '![Image](img_wave_1)',
            resources: [
              {
                message_id: id,
                key: 'img_wave_1',
                type: 'image',
                name: 'waveform.png',
                local_path: 'waveform.png',
                size_bytes: 512,
              },
            ],
          })),
        },
      },
    }),
    searchUsersHandler: async () => ({
      ok: true,
      data: {
        ok: true,
        data: {
          users: [{ open_id: 'ou_nop2p_hint', localized_name: '钱七' }],
        },
      },
    }),
  });

  // Instrument fetchDoc to allow holding async I/O before createCase on SUBMIT_QUICK_CODE_QA
  const origFetchDoc = h.orchestrator.larkCli.fetchDoc;
  h.orchestrator.larkCli.fetchDoc = async (opts) => {
    if (holdDocFetch) {
      slowDocStarted?.();
      await new Promise((r) => {
        releaseSlowDoc = r;
      });
    }
    return origFetchDoc(opts);
  };

  try {
    h.orchestrator.start();

    // Bug #1: Quoted reply failures on PENDING_CLARIFY, PENDING_REPLY_REVIEW, WAITING_MORE, COMPLETED transition to ERROR + ErrorCard (NEVER stuck in IN_FLIGHT)
    failTriage = true;
    const clarifyFailCase = h.db.createCase({
      state: CASE_STATES.PENDING_CLARIFY,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_cf_src',
      inbox_card_msg_id: 'om_card_cf',
      payload: { trigger: 'message', ownerNotes: '', enriched: { combinedText: '原问题', attachments: [] } },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_cf_fail',
      parent_id: 'om_card_cf',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '补充型号 CT3K',
    });
    assert.equal(h.db.getCase(clarifyFailCase.case_id).state, CASE_STATES.ERROR);
    assert.equal(h.patchedCards.at(-1).card.header.title.content, '引用补充重跑失败');

    const waitingFailCase = h.db.createCase({
      state: CASE_STATES.WAITING_MORE,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_wf_src',
      inbox_card_msg_id: 'om_card_wf',
      payload: { trigger: 'message', ownerNotes: '', enriched: { combinedText: '前半段', attachments: [] } },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_wf_fail',
      parent_id: 'om_card_wf',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '后半段补充',
    });
    assert.equal(h.db.getCase(waitingFailCase.case_id).state, CASE_STATES.ERROR);
    failTriage = false;

    failAnalyze = true;
    const reviewFailCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_rf_src',
      inbox_card_msg_id: 'om_card_rf',
      repo_id: 'repo-ups',
      payload: {
        trigger: 'message',
        selectedRepoId: 'repo-ups',
        selectedBranch: { ref: 'refs/heads/main', shortName: 'main', shortSha: '111aaaa' },
        ownerNotes: '',
        enriched: { combinedText: 'E03', attachments: [] },
      },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_rf_fail',
      parent_id: 'om_card_rf',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '顺便看下恢复滞环',
    });
    assert.equal(h.db.getCase(reviewFailCase.case_id).state, CASE_STATES.ERROR);
    assert.equal(h.patchedCards.at(-1).card.header.title.content, '引用追问分析失败');

    const compFailCase = h.db.createCase({
      state: CASE_STATES.COMPLETED,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_compf_src',
      inbox_card_msg_id: 'om_card_compf',
      repo_id: 'repo-ups',
      analysis_json: { internal_analysis: '旧结论' },
      payload: {
        trigger: 'message',
        selectedRepoId: 'repo-ups',
        selectedBranch: { ref: 'refs/heads/main', shortName: 'main', shortSha: '111aaaa' },
        enriched: { combinedText: '旧问题', attachments: [] },
      },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_q_compf_fail',
      parent_id: 'om_card_compf',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '再查一下开机时序',
    });
    assert.equal(h.db.getCase(compFailCase.case_id).state, CASE_STATES.COMPLETED);
    const spawnedErrCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_q_compf_fail');
    assert.equal(spawnedErrCase.state, CASE_STATES.ERROR);
    failAnalyze = false;

    // Bug #2: Concurrent double-click on SUBMIT_QUICK_CODE_QA while fetchDoc is in-flight deduplicates cleanly
    const analyzeBeforeRace = h.analyzeCalls.length;
    holdDocFetch = true;
    const docStartedP = new Promise((r) => {
      slowDocStarted = r;
    });
    const click1P = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_quick_race_card_1',
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_CODE_QA,
      form_value: JSON.stringify({
        repo_id: 'repo-ups',
        branch_hint: '',
        question: '核对文档 https://corp.feishu.cn/docx/RaceDoc1',
      }),
    });
    await docStartedP;
    const click2Res = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_quick_race_card_1',
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_CODE_QA,
      form_value: JSON.stringify({
        repo_id: 'repo-ups',
        branch_hint: '',
        question: '核对文档 https://corp.feishu.cn/docx/RaceDoc1',
      }),
    });
    assert.equal(click2Res?.toast?.content, '正在处理中，请稍候');
    holdDocFetch = false;
    releaseSlowDoc?.();
    await click1P;
    assert.equal(h.analyzeCalls.length, analyzeBeforeRace + 1, 'Double click must only trigger one Code QA');

    // Bug #3: Typing >900-char question + branch_hint directly in ~ card survives validation retry
    await h.orchestrator.handleMessage({
      message_id: 'om_tilde_empty_for_950',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '~',
    });
    const emptyHandoffCard = h.sentCards.at(-1);
    const typed950 = '深度排查母线过压保护和并机环流耦合问题。'.repeat(48);
    assert.ok(typed950.length > 900 && typed950.length <= 1000);

    const failVal = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: emptyHandoffCard.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({ repo_id: '', branch_hint: 'Dev_zy', question: typed950 }),
    });
    assert.equal(failVal?.toast?.type, 'warning');
    const retryBranchInput = failVal?.card?.body?.elements
      ?.find((e) => e.tag === 'form')
      ?.elements?.find((e) => e.name === 'branch_hint');
    assert.equal(retryBranchInput?.default_value, 'Dev_zy');

    const okRetry = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: emptyHandoffCard.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({ repo_id: 'repo-ups', branch_hint: 'Dev_zy', question: '' }),
    });
    assert.equal(okRetry?.card?.header?.title?.content, '🚀 已转交 Antigravity 深度排查');
    assert.ok(h.clipboardWrites.at(-1).includes(typed950));

    // Bug #4a: Unprefixed plain text arriving right after an image in DM merges into active debounce bucket (NOT stolen by directChat)
    const directBeforeMerge = h.directChatCalls.length;
    const triageBeforeMerge = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_dm_img_first',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_merge_1' }),
      create_time: '5000',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_dm_txt_followup',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '这是张三发来的母线波形图，请帮忙排查',
      create_time: '5100',
    });
    await sleep(60);
    assert.equal(h.directChatCalls.length, directBeforeMerge, 'Follow-up text in active media window must not leak to directChat');
    assert.equal(h.triageCalls.length, triageBeforeMerge + 1, 'Image + follow-up text must merge into single triage batch');
    assert.ok(h.triageCalls.at(-1).includes('这是张三发来的母线波形图'));

    // Bug #4b: Quoting PENDING_CLARIFY card with an image attachment enriches & attaches to the existing Case
    const clarifyMediaCase = h.db.createCase({
      state: CASE_STATES.PENDING_CLARIFY,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_cm_src',
      inbox_card_msg_id: 'om_card_cm',
      payload: { trigger: 'message', ownerNotes: '', enriched: { combinedText: '缺波形截图', attachments: [] } },
    });
    const triageBeforeQuotedImg = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_q_img_reply',
      parent_id: 'om_card_cm',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      content: JSON.stringify({ image_key: 'img_wave_1' }),
      create_time: '6000',
    });
    const updatedCmCase = h.db.getCase(clarifyMediaCase.case_id);
    assert.equal(h.triageCalls.length, triageBeforeQuotedImg + 1);
    assert.equal(updatedCmCase.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(updatedCmCase.payload.enriched.attachments.length, 1);
    assert.equal(updatedCmCase.payload.enriched.attachments[0].name, 'waveform.png');

    // Bug #5: post with raw_content files or markdown image tag goes to triage, NOT directChat
    const directBeforePostFiles = h.directChatCalls.length;
    const triageBeforePostFiles = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_post_raw_files',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '请帮我分析一下这个文件',
      raw_content: JSON.stringify({
        zh_cn: {
          content: [[{ tag: 'text', text: '请帮我分析一下这个文件' }]],
          files: [{ file_key: 'fk_post_1', file_name: 'can.log' }],
        },
      }),
      create_time: '7000',
    });
    await sleep(60);
    assert.equal(h.directChatCalls.length, directBeforePostFiles);
    assert.equal(h.triageCalls.length, triageBeforePostFiles + 1);

    // Bug #6: Quoting a Case Card with ! shortcut uses clean Case summary (NOT raw mget JSON)
    const caseForBangQuote = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_bq_src',
      inbox_card_msg_id: 'om_card_for_bang',
      repo_id: 'repo-ups',
      analysis_json: { external_reply_draft: '已确认母线过压阈值为 450V，需要升级固件。' },
      payload: { trigger: 'hash_qa' },
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_bang_quote_card',
      parent_id: caseForBangQuote.inbox_card_msg_id,
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '!周五前安排固件升级',
    });
    assert.ok(h.triageCalls.at(-1).includes('已确认母线过压阈值为 450V'));

    // Bug #7: ~ Quick Handoff Card with explicit nonexistent branch_hint falls back to branch approval card instead of silently using wrong branch
    const clipBeforeBadBranch = h.clipboardWrites.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_tilde_bad_branch_panel',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '~',
    });
    const badBranchCard = h.sentCards.at(-1);
    const badBranchRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: badBranchCard.messageId,
      chat_id: 'oc_dm_owner',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_HANDOFF,
      form_value: JSON.stringify({
        repo_id: 'repo-ups',
        branch_hint: 'nonexistent_branch_xyz',
        question: '深查过压逻辑',
      }),
    });
    assert.equal(h.clipboardWrites.length, clipBeforeBadBranch, 'Invalid explicit branch_hint must not silently handoff wrong branch');
    assert.equal(badBranchRes?.toast?.type, 'warning');
    assert.ok(JSON.stringify(badBranchRes?.card).includes('nonexistent_branch_xyz'));

    // Bug #8a: lookup_no_p2p card instructs user to type @群:xxx (with leading @)
    await h.orchestrator.handleMessage({
      message_id: 'om_nop2p_hint_check',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@钱七',
    });
    const noP2pJson = JSON.stringify(h.patchedCards.at(-1).card);
    assert.ok(noP2pJson.includes('@群:钱七'), 'no_p2p hint must include leading @ prefix');
  } finally {
    await h.cleanup();
  }
});

test('DM anti-false-trigger E2E: Markdown headings and repeated punctuation route to directChat while bare symbols & valid # Code QA still trigger panels/analysis', async () => {
  const h = createHarness();
  try {
    h.orchestrator.start();

    const falseTriggerSamples = [
      '# 今日评审记录\n1. 确认并机方案\n2. 核对测试清单',
      '# repo-ups 架构评审\n1. 确认过压阈值\n2. 核对保护滤波',
      '## 二级标题',
      '### 三级标题',
      '## repo-ups 架构评审',
      '!!!',
      '！！',
      '~~~',
      '～～',
      '###',
      '@@@',
    ];

    const cardsBefore = h.sentCards.length;
    const triageBefore = h.triageCalls.length;
    const analyzeBefore = h.analyzeCalls.length;

    for (let i = 0; i < falseTriggerSamples.length; i += 1) {
      const sample = falseTriggerSamples[i];
      const chatBefore = h.directChatCalls.length;
      await h.orchestrator.handleMessage({
        message_id: `om_aft_${i}`,
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        sender_id: OWNER_ID,
        sender_type: 'user',
        message_type: 'text',
        content: sample,
      });
      assert.equal(
        h.directChatCalls.length,
        chatBefore + 1,
        `Expected directChat for sample: ${JSON.stringify(sample)}`
      );
    }

    assert.equal(h.sentCards.length, cardsBefore, 'Anti-false-trigger samples must not open any card');
    assert.equal(h.triageCalls.length, triageBefore, 'Anti-false-trigger samples must not trigger triage');
    assert.equal(h.analyzeCalls.length, analyzeBefore, 'Anti-false-trigger samples must not trigger Code QA');

    // Multi-line Markdown heading containing a Feishu doc link still enters triage (NOT directChat)
    const chatBeforeDocMd = h.directChatCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_aft_md_doc',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '# 今日评审记录\n详见 https://corp.feishu.cn/docx/DocMd1',
      create_time: '8000',
    });
    await sleep(60);
    assert.equal(h.directChatCalls.length, chatBeforeDocMd);
    assert.equal(h.triageCalls.length, triageBefore + 1);

    // Single bare symbols still open their quick panels
    for (const [idx, sym, expectedTitle] of [
      [0, '@', '找同事 / 查群'],
      [1, '#', '快速查代码'],
      [2, '!', '快速新建飞书任务'],
      [3, '~', '转交本机 IDE 深度排查'],
    ]) {
      const prevCards = h.sentCards.length;
      await h.orchestrator.handleMessage({
        message_id: `om_bare_sym_${idx}`,
        chat_id: 'oc_dm_owner',
        chat_type: 'p2p',
        sender_id: OWNER_ID,
        sender_type: 'user',
        message_type: 'text',
        content: sym,
      });
      assert.equal(h.sentCards.length, prevCards + 1);
      assert.ok(
        h.sentCards.at(-1).card.header.title.content.includes(expectedTitle),
        `Expected panel "${expectedTitle}" for bare symbol "${sym}"`
      );
    }

    // Single-line #question still triggers auto Code QA (triage -> approval) and #repo question triggers direct Code QA
    const triageBeforeAutoQa = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_valid_hash_auto',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#E03 告警触发阈值是多少？',
    });
    assert.equal(h.triageCalls.length, triageBeforeAutoQa + 1);

    const analyzeBeforeDirectQa = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_valid_hash_direct',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#repo-ups：软启时间是多少？',
    });
    assert.equal(h.analyzeCalls.length, analyzeBeforeDirectQa + 1);

    // Quoting an active Case card with repeated punctuation or multi-line Markdown heading still binds to the Case card
    const pendingCase = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_case_aft_src',
      inbox_card_msg_id: 'om_card_aft_quote',
      repo_id: 'repo-ups',
      triage_json: { intent: INTENTS.READY_CODE_QA, summary: '排查告警' },
      payload: { trigger: 'dm', ownerNotes: '' },
    });
    const chatBeforeQuotedMd = h.directChatCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_aft_quote_md',
      parent_id: pendingCase.inbox_card_msg_id,
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '# 补充说明\n1. 客户反馈满载复现',
    });
    assert.equal(h.directChatCalls.length, chatBeforeQuotedMd);
    assert.ok(h.db.getCase(pendingCase.case_id).payload.ownerNotes.includes('客户反馈满载复现'));
  } finally {
    await h.cleanup();
  }
});

test('Batch 1 P0 UX E2E: workspace default branch, shared approval options, reply-review IDE handoff, undo ignore, cancel rerun, quiet passive IGNORE, single-card auth alert, and stateless quick task', async () => {
  let failClipboardOnce = false;
  let resolveSlowAnalyze;
  let slowAnalyzeStarted;
  let analyzeCount = 0;

  const h = createHarness({
    triageHandler: async (prompt) => {
      if (prompt.includes('群里随便发个收到')) {
        return {
          structured: {
            intent: INTENTS.IGNORE,
            summary: '闲聊确认',
            missing_info: [],
            suggested_followup_reply: '',
            task_draft: { summary: '', description: '', due_iso: '' },
            confidence: 'HIGH',
            recommended_repo_ids: [],
            recommendation_reason: '',
            branch_hints: [],
          },
        };
      }
      return {
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: '母线过压排查',
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
          recommended_repo_ids: ['repo-ups'],
          recommendation_reason: 'UPS 平台',
          branch_hints: [],
        },
      };
    },
    analyzeHandler: async () => {
      analyzeCount += 1;
      if (analyzeCount === 2) {
        slowAnalyzeStarted?.();
        await new Promise((r) => {
          resolveSlowAnalyze = r;
        });
      }
      return {
        conversationId: `conv_b1_${analyzeCount}`,
        structured: {
          internal_analysis: `第${analyzeCount}版技术分析：OVP 阈值 600V`,
          evidence_files: ['src/ovp.c:12-30'],
          checked_macros: ['OVP_600V'],
          external_reply_draft: `第${analyzeCount}版对外回复：请检查母线电压。`,
          needs_more_info: false,
          followup_questions: [],
          confidence: 'HIGH',
        },
      };
    },
  });

  const origClip = h.orchestrator.writeClipboard;
  h.orchestrator.writeClipboard = async (text) => {
    if (failClipboardOnce) {
      failClipboardOnce = false;
      throw new Error('powershell Set-Clipboard failed with exit code 1: busy');
    }
    return origClip(text);
  };

  try {
    h.orchestrator.start();

    // 1. Quiet passive group @Joey -> IGNORE sends ZERO cards/messages to owner
    const sentBeforeQuiet = h.sentCards.length;
    h.eventBus.emit('message', {
      message_id: 'om_b1_quiet_ignore',
      chat_id: 'oc_grp_quiet',
      chat_type: 'group',
      sender_id: COLLEAGUE_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 群里随便发个收到',
      create_time: '1000',
    });
    await sleep(60);
    assert.equal(h.sentCards.length, sentBeforeQuiet, 'Passive IGNORE must produce zero interruptions');
    assert.equal(h.db.getCaseBySourceMsgId('om_b1_quiet_ignore').state, CASE_STATES.IGNORED);

    // 2. Approval card preselects checked-out workspace branch (main) automatically even without branch hints
    await h.orchestrator.handleMessage({
      message_id: 'om_b1_dm_doc',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '请分析文档 https://corp.feishu.cn/docx/B1DocTest 母线过压',
      create_time: '2000',
    });
    await sleep(60);
    const b1Case = h.db.getCaseBySourceMsgId('om_b1_dm_doc');
    assert.equal(b1Case.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(b1Case.payload.selectedBranchRef, 'refs/heads/main', 'Must preselect checked-out workspace branch');

    // 3. Expand advanced options, save branch + guidance via APPLY_APPROVAL_OPTIONS -> shared with Quick QA & IDE Handoff
    const toggleRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.TOGGLE_APPROVAL_ADVANCED,
        caseId: b1Case.case_id,
        expanded: true,
      }),
    });
    assert.ok(toggleRes?.card?.body.elements.some((e) => e.tag === 'form'));
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    const applyRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_name: CARD_ACTIONS.APPLY_APPROVAL_OPTIONS,
      form_value: JSON.stringify({ branch_input: 'Dev_zy', extra_guidance: '重点查采样电阻' }),
    });
    assert.equal(applyRes?.toast?.type, 'success');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getCase(b1Case.case_id).payload.selectedBranchRef, 'refs/heads/Dev_zy');
    assert.equal(h.db.getCase(b1Case.case_id).payload.ownerNotes, '重点查采样电阻');

    // 4. IGNORE -> UNDO_IGNORE restores PENDING_APPROVAL cleanly
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({ action: CARD_ACTIONS.IGNORE, caseId: b1Case.case_id }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.IGNORED);

    const undoRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({ action: CARD_ACTIONS.UNDO_IGNORE, caseId: b1Case.case_id }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(undoRes?.toast?.type, 'success');

    // 5. Run Quick QA -> Reply Review -> Clipboard failure falls back to plain text gracefully
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        caseId: b1Case.case_id,
        repoId: 'repo-ups',
      }),
    });
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    failClipboardOnce = true;
    const fbCopyRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(fbCopyRes?.toast?.type, 'warning');
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.sentPlainTexts.length, 1, 'Clipboard failure must degrade to sending plain text');
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 6. REANALYZE snapshots v1 -> CANCEL_RERUN restores v1 analysis cleanly
    const waitSlowStart = new Promise((r) => {
      slowAnalyzeStarted = r;
    });
    const rerunPromise = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: b1Case.case_id }),
    });
    await waitSlowStart;
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.ANALYZING_CODE);

    const cancelRerunRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({ action: CARD_ACTIONS.CANCEL_RERUN, caseId: b1Case.case_id }),
    });
    assert.equal(cancelRerunRes?.toast?.type, 'info');
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.ok(h.db.getCase(b1Case.case_id).analysis.internal_analysis.includes('第1版技术分析'));
    resolveSlowAnalyze?.();
    await rerunPromise;

    // 7. HANDOFF_DEEP_QA directly from PENDING_REPLY_REVIEW succeeds & carries preliminary clues
    const rrHandoffRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: b1Case.inbox_card_msg_id,
      action_value: JSON.stringify({ action: CARD_ACTIONS.HANDOFF_DEEP_QA, caseId: b1Case.case_id }),
    });
    assert.equal(rrHandoffRes?.toast?.type, 'success');
    assert.equal(h.db.getCase(b1Case.case_id).state, CASE_STATES.COMPLETED);
    const handoffFile = fs.readFileSync(h.db.getCase(b1Case.case_id).payload.deepHandoff.filePath, 'utf8');
    assert.ok(handoffFile.includes('第1版技术分析'));

    // 8. /new with 0 turns does NOT call resetDirectChat
    const resetsAtZero = h.directChatResets;
    await h.orchestrator.handleMessage({
      message_id: 'om_b1_new_zero',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/new',
    });
    assert.equal(h.directChatResets, resetsAtZero, '/new at 0 turns must not reset');
    assert.ok(h.sentPlainTexts.at(-1).text.includes('无需清空'));

    // 9. Stateless ! quick task submit creates task & renders 查看飞书任务 primary button
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_quick_task_card_1',
      action_name: CARD_ACTIONS.SUBMIT_QUICK_TASK,
      form_value: JSON.stringify({ summary: '周五前发固件包', description: '含校验码', due: '2026-12-04 +0800' }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.createdTasks.length, 1);
    assert.equal(h.createdTasks[0].due, '2026-12-04');

    // 10. Expired/unknown card action returns sync warning toast
    const expiredRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_unknown_expired_card',
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: 'non-existent-case' }),
    });
    assert.equal(expiredRes?.toast?.type, 'warning');
  } finally {
    await h.cleanup();
  }
});

test('Batch 2 P1 UX E2E: knowledge_base QA, group debounce passthrough, in-flight quote queue, image+text binding, media post prefix, direct-chat upgrade/reset notice, /clear & unknown slash, and cross-branch handoff warning', async () => {
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-b2-kb-'));
  fs.writeFileSync(path.join(kbDir, '售后手册.md'), '# E03 故障\n阈值 480V\n', 'utf8');

  let triageGateResolve = null;
  let blockNextTriage = false;
  let directChatAutoReset = 'idle_timeout';

  const h = createHarness({
    repos: [
      { id: 'repo-a', label: '6-10k-ups-hv-single', path: 'C:\\repo\\a', hint: '6-10k UPS' },
      { id: 'kb-docs', label: '产品知识库', path: kbDir, hint: '售后手册与参数表', kind: 'knowledge_base' },
    ],
    extraConfig: {
      debounce: { textMs: 40, mediaMs: 50, maxWaitMs: 120 },
    },
    triageHandler: async () => {
      if (blockNextTriage) {
        blockNextTriage = false;
        await new Promise((r) => {
          triageGateResolve = r;
        });
      }
      return {
        structured: {
          intent: INTENTS.READY_CODE_QA,
          summary: 'E03 告警排查',
          recommended_repo_ids: ['repo-a'],
          recommendation_reason: '匹配 repo-a',
          branch_hints: [],
          missing_info: [],
          suggested_followup_reply: '',
          task_draft: { summary: '', description: '', due_iso: '' },
          confidence: 'HIGH',
        },
        conversationId: 't_b2',
      };
    },
    analyzeHandler: async () => ({
      structured: {
        internal_analysis: '结论：E03 阈值 480V\n依据：售后手册.md\n边界：仅核对文档',
        evidence_files: ['售后手册.md'],
        external_reply_draft: '按售后手册，E03 对应母线过压 480V，可先复测母线采样。',
        needs_more_info: false,
        followup_questions: [],
        confidence: 'HIGH',
        checked_macros: [],
      },
      conversationId: 'qa_b2',
    }),
    directChatHandler: async () => {
      const reason = directChatAutoReset;
      directChatAutoReset = '';
      return { reply: '可以，我帮你先梳理一下思路。', turns: 1, maxTurns: 10, autoResetReason: reason };
    },
  });

  // Override gitManager.getHeadCommitSha to simulate main workspace on different SHA than target branch
  h.orchestrator.gitManager.getHeadCommitSha = async () => ({
    ok: true,
    commitSha: '9'.repeat(40),
  });

  try {
    // 1. KnowledgeBase repo QA runs without Git branches/worktrees & hides IDE handoff button
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_kb_qa',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#kb-docs E03 阈值是多少？',
    });
    assert.equal(h.analyzeCalls.length, 1);
    assert.ok(h.analyzeCalls[0].prompt.includes('knowledge_readonly_index'));
    assert.ok(h.analyzeCalls[0].prompt.includes('售后手册.md'));
    const kbReviewCardJson = JSON.stringify(h.patchedCards.at(-1)?.card || h.sentCards.at(-1)?.card);
    assert.equal(kbReviewCardJson.includes('转本机 IDE 深查'), false, 'KB review card must hide IDE handoff');

    // 2. /repos shows [知识库] badge & /status is humanized (no raw inFlight/flagQueue)
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_repos',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/repos',
    });
    assert.ok(JSON.stringify(h.sentCards.at(-1).card).includes('[知识库]'));

    await h.orchestrator.handleMessage({
      message_id: 'om_b2_status',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/status',
    });
    const statusJson = JSON.stringify(h.sentCards.at(-1).card);
    assert.equal(statusJson.includes('inFlight'), false);
    assert.equal(statusJson.includes('flagQueue'), false);
    assert.ok(statusJson.includes('当前忙碌') || statusJson.includes('正在处理'));

    // 3. Unknown slash command gives friendly hint instead of direct chat; /clear maps to /new
    const directBeforeUnknown = h.directChatCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_unknown_slash',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/foobar',
    });
    assert.equal(h.directChatCalls.length, directBeforeUnknown);
    assert.ok(h.sentPlainTexts.at(-1).text.includes('未识别指令 /foobar'));

    // 4. Direct chat auto-reset notice + strong-intent quick upgrade card + UPGRADE_DIRECT_CHAT
    const cardsBeforeUpgrade = h.sentCards.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_direct_upgrade',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: 'repo-a 报 E03 故障阈值在代码里是怎么实现的？',
    });
    assert.ok(h.sentPlainTexts.at(-1).text.includes('已自动开启新对话'));
    assert.equal(h.sentCards.length, cardsBeforeUpgrade + 1, 'strong code QA intent sends quick upgrade card');
    assert.ok(JSON.stringify(h.sentCards.at(-1).card).includes(CARD_ACTIONS.UPGRADE_DIRECT_CHAT));

    // /clear alias works
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_clear',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '/clear',
    });
    assert.ok(h.sentPlainTexts.at(-1).text.includes('新对话'));

    // 5. Group @Joey debounce follow-up passthrough (second message from same sender without @Joey merges into same batch)
    const triageBeforeGroup = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_grp_1',
      chat_id: 'oc_grp_b2',
      chat_type: 'group',
      sender_id: 'ou_colleague_b2',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 机器报 E03',
      mentions: [{ name: 'Joey' }],
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_grp_2',
      chat_id: 'oc_grp_b2',
      chat_type: 'group',
      sender_id: 'ou_colleague_b2',
      sender_type: 'user',
      message_type: 'text',
      content: '补充一下母线电压 485V',
      mentions: [],
    });
    await sleep(160);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.triageCalls.length, triageBeforeGroup + 1);
    const lastGroupPrompt =
      typeof h.triageCalls.at(-1) === 'string'
        ? h.triageCalls.at(-1)
        : h.triageCalls.at(-1)?.prompt || '';
    assert.ok(lastGroupPrompt.includes('母线电压 485V'));

    // 6. Pure-image DM followed within 30s by referential text binds into triage (not direct chat)
    const directBeforeImg = h.directChatCalls.length;
    const triageBeforeImg = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_dm_img_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      content: '[image]',
    });
    await sleep(160);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    const triageAfterImgFlush = h.triageCalls.length;
    assert.equal(triageAfterImgFlush, triageBeforeImg + 1);
    // Send referential follow-up text within 30s
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_dm_img_followup',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '帮我看看这张图报错是什么原因',
    });
    await sleep(160);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.directChatCalls.length, directBeforeImg, 'referential text after image must not go to direct chat');
    assert.equal(h.triageCalls.length, triageAfterImgFlush + 1);
    const lastImgPrompt =
      typeof h.triageCalls.at(-1) === 'string'
        ? h.triageCalls.at(-1)
        : h.triageCalls.at(-1)?.prompt || '';
    assert.ok(lastImgPrompt.includes('帮我看看这张图报错是什么原因'));

    // 7. Media `post` with explicit # prefix respects # shortcut directly
    const analyzeBeforePost = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_media_post_hash',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '#kb-docs 查一下附件图里的 E03 说明 [image]',
    });
    assert.equal(h.analyzeCalls.length, analyzeBeforePost + 1, 'media post with # prefix should route directly to # QA');

    // 8. In-flight quoted reply queues on payload and surfaces 1-click bring-in action when step finishes
    blockNextTriage = true;
    const flushPromise = h.orchestrator.handleDebouncedFlush({
      key: 'b2_inflight_quote',
      messages: [
        {
          message_id: 'om_b2_inflight_src',
          chat_id: 'oc_dm_owner',
          chat_type: 'p2p',
          sender_id: OWNER_ID,
          message_type: 'merge_forward',
          content: '请帮我排查下告警',
        },
      ],
    });
    await sleep(30);
    const inFlightCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_b2_inflight_src');
    assert.ok(inFlightCase && inFlightCase.inbox_card_msg_id);
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_inflight_qreply',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      parent_id: inFlightCase.inbox_card_msg_id,
      content: '补充：客户是天科纳能机型',
    });
    assert.ok(h.sentPlainTexts.at(-1).text.includes('已暂存'));
    triageGateResolve?.();
    await flushPromise;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    const afterFinishCardJson = JSON.stringify(h.patchedCards.at(-1)?.card || {});
    assert.ok(
      afterFinishCardJson.includes(CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS),
      'finished card must surface 1-click bring-in button for queued in-flight followups'
    );
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS,
        caseId: inFlightCase.case_id,
      }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    const drainedCase = h.db.getCase(inFlightCase.case_id);
    assert.ok(
      String(drainedCase.payload?.ownerNotes || '').includes('天科纳能机型'),
      '1-click APPLY_PENDING_FOLLOWUPS must merge queued reply into ownerNotes'
    );
    assert.equal((drainedCase.payload?.queuedQuotedReplies || []).length, 0);

    // 9. Cross-branch IDE handoff detects main workspace HEAD mismatch and warns with git switch
    const handoffRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: drainedCase.case_id,
        repoId: 'repo-a',
      }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    const handoffCardJson = JSON.stringify(handoffRes?.card || h.patchedCards.at(-1).card);
    assert.ok(handoffCardJson.includes('HEAD') && handoffCardJson.includes('不一致'));
    assert.ok(handoffCardJson.includes('git switch') || handoffCardJson.includes('git checkout'));

    // 10. Direction B: referential direct-chat text followed within 30s by pure image DM auto-links text into triage
    const triageBeforeRefImg = h.triageCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_ref_text_first',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '下面这张截图帮我看下报错原因',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_b2_pure_img_after_text',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      content: '[image]',
    });
    await sleep(160);
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.triageCalls.length, triageBeforeRefImg + 1);
    const lastRefImgPrompt =
      typeof h.triageCalls.at(-1) === 'string'
        ? h.triageCalls.at(-1)
        : h.triageCalls.at(-1)?.prompt || '';
    assert.ok(
      lastRefImgPrompt.includes('下面这张截图帮我看下报错原因'),
      'pure media DM must auto-link recent referential direct-chat text'
    );

    // 11. Clicking UPGRADE_DIRECT_CHAT card button launches direct code QA
    const analyzeBeforeUpgradeClick = h.analyzeCalls.length;
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_upgrade_btn_card_1',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.UPGRADE_DIRECT_CHAT,
        upgradeKind: 'code_qa',
        repoId: 'kb-docs',
        question: 'E03 阈值是多少',
      }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.analyzeCalls.length, analyzeBeforeUpgradeClick + 1);

    // 12. Delayed startup auth check fires cleanly and cancels cleanly on stop
    let startupAuthCalls = 0;
    const hAuth = createHarness({
      extraConfig: { authCheckIntervalMs: 600000, startupAuthCheckDelayMs: 25 },
    });
    const origCheck = hAuth.orchestrator.checkAuthStatus.bind(hAuth.orchestrator);
    hAuth.orchestrator.checkAuthStatus = async (...args) => {
      startupAuthCalls += 1;
      return origCheck(...args);
    };
    try {
      hAuth.orchestrator.start();
      assert.equal(startupAuthCalls, 0, 'startup auth check must be delayed, not synchronous');
      await sleep(70);
      assert.equal(startupAuthCalls, 1, 'delayed startup auth check should run once');
    } finally {
      await hAuth.cleanup();
    }
  } finally {
    await h.cleanup();
    fs.rmSync(kbDir, { recursive: true, force: true });
  }
});

test('Batch 2 regression: knowledge-base reanalyze/quoted followups, mixed text+media in-flight queue drain, media post ~/doc dedupe, and CJK shortcut branch resolution', async () => {
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-kb-reg-'));
  fs.writeFileSync(path.join(kbDir, '售后手册.md'), '# 售后说明\nE03 过压阈值 480V\n', 'utf8');

  let fetchDocCalls = 0;
  let blockAnalyze = false;
  let releaseAnalyze = null;

  const h = createHarness({
    repos: [
      { id: 'repo-a', label: 'INV3KU', path: 'C:\\repos\\inv3ku', hint: '离网逆变器' },
      { id: 'kb-docs', label: '售后知识库', path: kbDir, kind: 'knowledge', hint: '文档与参数表' },
    ],
    analyzeHandler: async (opts) => {
      if (blockAnalyze) {
        blockAnalyze = false;
        await new Promise((r) => {
          releaseAnalyze = r;
        });
      }
      return {
        structured: {
          internal_analysis: '结论：已核对。依据：文档或源码。边界：无。',
          evidence_files: ['售后手册.md'],
          external_reply_draft: '已核对，阈值 480V。',
          needs_more_info: false,
          followup_questions: [],
          confidence: 'HIGH',
          checked_macros: [],
        },
        conversationId: 'conv_reg',
        prompt: opts.prompt,
      };
    },
  });

  // Mock fetchDoc & mgetMessages for media post and queued media tests
  h.orchestrator.larkCli.fetchDoc = async ({ url }) => {
    fetchDocCalls += 1;
    return { ok: true, data: { document: { document_id: 'doc_1', content: `doc body for ${url}` } } };
  };
  h.orchestrator.larkCli.mgetMessages = async ({ messageIds }) => ({
    ok: true,
    data: {
      messages: messageIds.map((id) => ({
        message_id: id,
        message_type: 'image',
        content: `[image:${id}]`,
        resources: [
          {
            type: 'image',
            key: `img_${id}`,
            name: `${id}.png`,
            local_path: path.join(kbDir, `${id}.png`),
          },
        ],
      })),
    },
  });

  try {
    // 1. Knowledge-base review card supports REANALYZE, quoted reply on PENDING_REPLY_REVIEW, and quoted reply on COMPLETED without demanding a branch
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_kb_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#kb-docs E03 阈值是多少',
    });
    const kbCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_reg_kb_1');
    assert.equal(kbCase.state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.equal(kbCase.payload.selectedBranch, null);

    // 1a. REANALYZE directly reruns knowledge base instead of bouncing back to PENDING_APPROVAL
    const analyzeBeforeRe = h.analyzeCalls.length;
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: kbCase.case_id }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.analyzeCalls.length, analyzeBeforeRe + 1, 'knowledge base REANALYZE must rerun directly');
    assert.equal(h.db.getCase(kbCase.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 1b. Quoted reply on knowledge-base PENDING_REPLY_REVIEW directly reruns knowledge base
    const analyzeBeforeQuoteReview = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_kb_quote_review',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      parent_id: kbCase.inbox_card_msg_id,
      content: '顺便看下恢复阈值',
    });
    assert.equal(
      h.analyzeCalls.length,
      analyzeBeforeQuoteReview + 1,
      'quoting knowledge-base review card must rerun directly without asking for a branch'
    );
    assert.equal(h.db.getCase(kbCase.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // 1c. Quoted reply on knowledge-base COMPLETED spawns linked follow-up case and analyzes branchlessly
    h.db.updateCase(kbCase.case_id, { state: CASE_STATES.COMPLETED });
    const analyzeBeforeQuoteDone = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_kb_quote_done',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      parent_id: kbCase.inbox_card_msg_id,
      content: '再核对一下恢复延时',
    });
    assert.equal(
      h.analyzeCalls.length,
      analyzeBeforeQuoteDone + 1,
      'quoting COMPLETED knowledge-base card must spawn linked follow-up analysis'
    );
    assert.equal(h.db.getCase(kbCase.case_id).state, CASE_STATES.COMPLETED, 'terminal case stays immutable');

    // 2. Mixed text-first + image-second queued quoted replies during ANALYZING_CODE preserve BOTH text & image when drained
    blockAnalyze = true;
    const inflightPromise = h.orchestrator.handleMessage({
      message_id: 'om_reg_kb_inflight',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#kb-docs 查一下过压保护',
    });
    await sleep(30);
    const runningCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_reg_kb_inflight');
    assert.equal(runningCase.state, CASE_STATES.ANALYZING_CODE);

    // Queue item 1: text-only; Queue item 2: image media
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_q_txt',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      parent_id: runningCase.inbox_card_msg_id,
      content: '重点核对480V那条',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_q_img',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'image',
      parent_id: runningCase.inbox_card_msg_id,
      content: '[image]',
    });

    releaseAnalyze?.();
    await inflightPromise;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);

    const beforeDrainAnalyze = h.analyzeCalls.length;
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS,
        caseId: runningCase.case_id,
      }),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.analyzeCalls.length, beforeDrainAnalyze + 1);
    const drainedAfter = h.db.getCase(runningCase.case_id);
    assert.ok(String(drainedAfter.payload?.ownerNotes || '').includes('重点核对480V那条'));
    assert.ok(
      (drainedAfter.payload?.enriched?.attachments || []).some((a) => a.key === 'img_om_reg_q_img'),
      'draining text-first + image-second queued replies must preserve the queued image attachment'
    );

    // 3. Media `post` with ~repo preserves attachments in IDE handoff prompt, and #repo post deduplicates docExcerpts
    const clipBeforeTilde = h.clipboardWrites.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_post_tilde',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '~repo-a 请结合截图深查母线保护 [image]',
    });
    assert.equal(h.clipboardWrites.length, clipBeforeTilde + 1);
    const tildePrompt = String(h.clipboardWrites.at(-1) || '');
    assert.ok(
      tildePrompt.includes('om_reg_post_tilde.png'),
      '~repo media post must include downloaded attachment path in IDE handoff prompt'
    );

    fetchDocCalls = 0;
    const analyzeBeforeDocPost = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_post_hash_doc',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'post',
      content: '#kb-docs 看下 https://corp.feishu.cn/docx/DedupDoc1 里的说明 [image]',
    });
    assert.equal(h.analyzeCalls.length, analyzeBeforeDocPost + 1);
    const docPostCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_reg_post_hash_doc');
    assert.equal(
      (docPostCase.payload?.enriched?.docExcerpts || []).length,
      1,
      '#repo media post must deduplicate docExcerpts by URL'
    );

    // 4. #repo 天科纳能 PAYGO shortcut resolves CJK customer branch Customization_天科纳能_V156
    const analyzeBeforeCjkShortcut = h.analyzeCalls.length;
    await h.orchestrator.handleMessage({
      message_id: 'om_reg_cjk_branch',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '#repo-a 天科纳能 PAYGO 逻辑怎么触发',
    });
    assert.equal(h.analyzeCalls.length, analyzeBeforeCjkShortcut + 1);
    const cjkCase = h.db.listRecentCases(10).find((c) => c.source_msg_id === 'om_reg_cjk_branch');
    assert.equal(
      cjkCase.payload?.selectedBranch?.shortName,
      'Customization_天科纳能_V156',
      '#repo with Chinese customer name must match CJK branch in shortcut resolution'
    );
  } finally {
    await h.cleanup();
    fs.rmSync(kbDir, { recursive: true, force: true });
  }
});

test('Adversarial review regressions: out-of-top-N branch search persistence, CANCEL_RERUN pre-analyze race, and COPY_FOLLOWUP >900-char overflow', async () => {
  // 1. Out-of-top-N searched branch must appear in branch_select options and survive subsequent approval card refreshes
  const manyBranches = Array.from({ length: 12 }, (_, idx) => ({
    ref: `refs/heads/${idx === 0 ? 'main' : idx === 11 ? 'Dev_Old_Rare_Branch' : `Dev_Recent_${idx}`}`,
    shortName: idx === 0 ? 'main' : idx === 11 ? 'Dev_Old_Rare_Branch' : `Dev_Recent_${idx}`,
    refShort: idx === 0 ? 'main' : idx === 11 ? 'Dev_Old_Rare_Branch' : `Dev_Recent_${idx}`,
    shortSha: String(1000000 + idx),
    fullSha: `${String(1000000 + idx)}${'0'.repeat(33)}`,
    committerUnix: 1700000000 - idx * 3600,
    committerDate: '2026-11-01',
    source: 'local',
    hasDivergedPeer: false,
    isCheckedOut: idx === 0,
  }));

  let blockWorktree = false;
  let rejectWorktree = null;
  let worktreeStarted = null;

  const h = createHarness({
    repos: [{ id: 'repo-a', label: 'INV3KU', path: 'C:\\repos\\inv3ku', hint: '离网逆变器' }],
    triageHandler: async () => ({
      structured: {
        intent: INTENTS.READY_CODE_QA,
        summary: 'E03 排查',
        recommended_repo_ids: ['repo-a'],
        recommendation_reason: '匹配 INV3KU',
        branch_hints: [],
        confidence: 'HIGH',
      },
    }),
    analyzeHandler: async () => ({
      conversationId: 'conv-v2',
      structured: {
        internal_analysis: '新版分析结论',
        evidence_files: ['src/ovp.c:10'],
        external_reply_draft: '新版回复草稿',
        needs_more_info: false,
        followup_questions: [],
        confidence: 'HIGH',
        checked_macros: [],
      },
    }),
  });

  // Override gitManager to return 12 branches and controllable detached worktree
  const origGit = h.orchestrator.gitManager;
  h.orchestrator.gitManager = {
    ...origGit,
    listRepoBranches: async () => manyBranches,
    getHeadCommitSha: async () => ({ ok: true, commitSha: manyBranches[0].fullSha }),
    createDetachedWorktree: async (opts) => {
      if (blockWorktree) {
        blockWorktree = false;
        if (worktreeStarted) worktreeStarted();
        return await new Promise((_, reject) => {
          rejectWorktree = reject;
        });
      }
      return await origGit.createDetachedWorktree(opts);
    },
  };

  try {
    const branchCase = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_rare_branch',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_rare_branch',
      repo_id: 'repo-a',
      payload: {
        trigger: 'hash_qa',
        recommendedRepoId: 'repo-a',
        selectedRepoId: 'repo-a',
        ownerNotes: '已有重点提示',
        enriched: { combinedText: '查老客户分支 E03', attachments: [] },
      },
    });

    // Search for branch #12 (outside top 6 ranked options) WITHOUT sending extra_guidance field
    const applyRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_rare_branch',
      action_name: CARD_ACTIONS.APPLY_APPROVAL_OPTIONS,
      form_value: JSON.stringify({ branch_input: 'Dev_Old_Rare_Branch' }),
    });
    assert.ok(applyRes?.card, 'APPLY_APPROVAL_OPTIONS must return updated card');
    const selectEl = applyRes.card.body.elements.find((e) => e.tag === 'select_static');
    assert.equal(selectEl?.initial_option, 'refs/heads/Dev_Old_Rare_Branch');
    assert.ok(
      selectEl?.options?.some((o) => o.value === 'refs/heads/Dev_Old_Rare_Branch'),
      'searched branch outside top-N must be injected into branch_select options'
    );
    assert.equal(
      h.db.getCase(branchCase.case_id).payload?.ownerNotes,
      '已有重点提示',
      'omitted extra_guidance field must not erase existing ownerNotes'
    );

    // Let previous sync card action's finally block release _activeCaseActions before next user click
    await new Promise((r) => setTimeout(r, 10));

    // Subsequent card refresh (toggle advanced options) must preserve the searched branch
    const toggleRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_rare_branch',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.TOGGLE_APPROVAL_ADVANCED,
        caseId: branchCase.case_id,
        expanded: true,
      }),
    });
    const refreshedSelect = toggleRes?.card?.body?.elements?.find((e) => e.tag === 'select_static');
    assert.equal(
      refreshedSelect?.initial_option,
      'refs/heads/Dev_Old_Rare_Branch',
      'searched out-of-top-N branch must survive approval card re-renders'
    );
    assert.equal(
      h.db.getCase(branchCase.case_id).payload?.selectedBranchRef,
      'refs/heads/Dev_Old_Rare_Branch'
    );

    // 2. CANCEL_RERUN triggered while createDetachedWorktree is still pending (before analyzeCode)
    const rerunCase = h.db.createCase({
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_cancel_race',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_cancel_race',
      repo_id: 'repo-a',
      analysis_json: {
        internal_analysis: '上一版分析结论',
        evidence_files: ['src/old.c:1'],
        external_reply_draft: '上一版回复草稿',
        needs_more_info: false,
        followup_questions: [],
        confidence: 'HIGH',
        checked_macros: [],
      },
      payload: {
        trigger: 'hash_qa',
        selectedRepoId: 'repo-a',
        selectedBranchRef: manyBranches[11].ref,
        selectedBranch: manyBranches[11],
        enriched: { combinedText: '查 E03', attachments: [] },
      },
    });

    blockWorktree = true;
    const worktreeReady = new Promise((resolve) => {
      worktreeStarted = resolve;
    });
    const analyzeBeforeCancel = h.analyzeCalls.length;
    const reanalyzePromise = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_card_cancel_race',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.REANALYZE,
        caseId: rerunCase.case_id,
      }),
    });
    await worktreeReady;

    // Cancel rerun BEFORE analyzeCode is invoked
    const cancelRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_cancel_race',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.CANCEL_RERUN,
        caseId: rerunCase.case_id,
      }),
    });
    assert.equal(cancelRes?.toast?.type, 'info');
    assert.equal(h.db.getCase(rerunCase.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // Simulate worktree failing AFTER cancel already restored PENDING_REPLY_REVIEW
    rejectWorktree(new Error('worktree aborted after cancel'));
    await reanalyzePromise;

    assert.equal(
      h.analyzeCalls.length,
      analyzeBeforeCancel,
      'cancelled rerun must never launch agyRunner.analyzeCode'
    );
    const postCancelRow = h.db.getCase(rerunCase.case_id);
    assert.equal(
      postCancelRow.state,
      CASE_STATES.PENDING_REPLY_REVIEW,
      'worktree failure after CANCEL_RERUN must not overwrite restored PENDING_REPLY_REVIEW with ERROR'
    );
    assert.equal(postCancelRow.analysis?.external_reply_draft, '上一版回复草稿');

    // 3. COPY_FOLLOWUP on >900-char suggested_followup_reply appends addendum instead of dropping original text
    const longFollowup = `请帮忙核对以下排查信息：${'甲'.repeat(920)}`;
    const clarifyCase = h.db.createCase({
      state: CASE_STATES.PENDING_CLARIFY,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_long_clarify',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_long_clarify',
      triage_json: {
        intent: INTENTS.NEED_CLARIFICATION,
        summary: '缺少铭牌信息',
        missing_info: ['铭牌'],
        suggested_followup_reply: longFollowup,
      },
      payload: {
        trigger: 'message',
        enriched: { combinedText: '机器报警', attachments: [] },
      },
    });
    const clipBeforeFollowup = h.clipboardWrites.length;
    await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_long_clarify',
      action_name: CARD_ACTIONS.COPY_FOLLOWUP,
      form_value: JSON.stringify({ followup_reply: '顺便拍下铭牌照片' }),
    });
    assert.equal(h.clipboardWrites.length, clipBeforeFollowup + 1);
    const copiedFollowup = String(h.clipboardWrites.at(-1) || '');
    assert.ok(
      copiedFollowup.startsWith(longFollowup),
      'COPY_FOLLOWUP overflow must preserve the full >900-char original followup'
    );
    assert.ok(
      copiedFollowup.includes('顺便拍下铭牌照片'),
      'COPY_FOLLOWUP overflow must append the user addendum'
    );
  } finally {
    await h.cleanup();
  }
});

test('Audit-Fix2: buildErrorCard exposes IDE handoff for failed code repos, executes HANDOFF_DEEP_QA from ERROR preserving repo/branch, and blocks KB handoff', async () => {
  const kbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'joey-err-handoff-kb-'));
  fs.writeFileSync(path.join(kbDir, 'spec.md'), '# 规格说明\n过压保护 600V\n', 'utf8');

  const branchSnapshot = {
    ref: 'refs/heads/release/v2',
    shortName: 'release/v2',
    refShort: 'release/v2',
    shortSha: 'abc1234',
    fullSha: 'abc1234000000000000000000000000000000000',
    committerUnix: 1732500000,
    committerDate: '2026-11-26',
    source: 'local',
    hasDivergedPeer: false,
    isCheckedOut: true,
  };

  let failAnalyzeWithTimeout = true;
  const h = createHarness({
    repos: [
      { id: 'repo-code', label: '6-10k-ups', kind: 'code', path: process.cwd(), aliases: ['ups'] },
      { id: 'kb-docs', label: '研发知识库', kind: 'knowledge_base', path: kbDir, aliases: ['知识库'] },
    ],
    gitManager: {
      listRepoBranches: async () => [branchSnapshot],
      rankBranchCandidates: () => ({
        options: [{ value: branchSnapshot.ref, text: 'release/v2', branch: branchSnapshot }],
        ranked: [branchSnapshot],
        autoSelectedRef: branchSnapshot.ref,
        autoSelectedBranch: branchSnapshot,
        matchedCount: 1,
      }),
      resolveManualBranchInput: () => ({ status: 'exact', branch: branchSnapshot, query: 'release/v2' }),
      createDetachedWorktree: async () => ({
        worktreePath: process.cwd(),
        commitSha: branchSnapshot.fullSha,
        shortSha: branchSnapshot.shortSha,
      }),
      removeDetachedWorktree: async () => {},
      getHeadCommitSha: async () => ({ ok: true, commitSha: branchSnapshot.fullSha }),
    },
    analyzeHandler: async () => {
      if (failAnalyzeWithTimeout) {
        const err = new Error('agy code qa timed out after 120s');
        err.isTimeout = true;
        throw err;
      }
      return {
        structured: {
          internal_analysis: 'ok',
          evidence_files: [],
          external_reply_draft: 'ok',
          needs_more_info: false,
          followup_questions: [],
          confidence: 'HIGH',
          checked_macros: [],
        },
        conversationId: null,
      };
    },
  });

  try {
    h.orchestrator.start();

    // 1. Code repo analysis times out -> error card must show 🚀 转本机 IDE 深查
    const codeCase = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_err_handoff_code',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_err_handoff_code',
      repo_id: 'repo-code',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: 'E03 过压故障排查',
        recommended_repo_ids: ['repo-code'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'repo-code',
        selectedRepoId: 'repo-code',
        selectedBranchRef: branchSnapshot.ref,
        selectedBranch: branchSnapshot,
        ownerNotes: '重点看 OVP 阈值',
        enriched: { combinedText: 'E03 过压保护阈值在哪里配置？', attachments: [] },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_handoff_code',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        caseId: codeCase.case_id,
      }),
    });

    const failedCodeRow = h.db.getCase(codeCase.case_id);
    assert.equal(failedCodeRow.state, CASE_STATES.ERROR);
    const errCard = h.patchedCards.at(-1)?.card;
    assert.ok(errCard, 'expected error card patch after timeout');
    assert.equal(validateCard2Schema(errCard), true);
    const errCardJson = JSON.stringify(errCard);
    assert.ok(errCardJson.includes('转本机 IDE 深查'), 'error card for code repo must include IDE handoff button');
    assert.ok(errCardJson.includes(`"action":"${CARD_ACTIONS.HANDOFF_DEEP_QA}"`));

    // 2. Clicking HANDOFF_DEEP_QA from CASE_STATES.ERROR preserves repo & branch and completes handoff
    const clipBefore = h.clipboardWrites.length;
    const handoffRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_handoff_code',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: codeCase.case_id,
      }),
    });
    const completedRow = h.db.getCase(codeCase.case_id);
    assert.equal(completedRow.state, CASE_STATES.COMPLETED);
    assert.equal(completedRow.repo_id, 'repo-code');
    assert.equal(completedRow.payload?.selectedBranchRef, branchSnapshot.ref);
    assert.ok(completedRow.payload?.deepHandoff?.filePath, 'deep handoff filePath must be recorded');
    assert.equal(h.clipboardWrites.length, clipBefore + 1, 'deep handoff prompt should be copied to clipboard');
    const handoffCard = handoffRes?.card || h.patchedCards.at(-1)?.card;
    assert.ok(handoffCard, 'expected deep handoff completion card');
    const handoffJson = JSON.stringify(handoffCard);
    assert.ok(handoffJson.includes('已转交 Antigravity 深度排查'));
    assert.ok(handoffJson.includes('release/v2'));

    // 3. Knowledge base analysis failure -> error card must NOT show IDE handoff button, and direct HANDOFF_DEEP_QA is rejected
    const kbCase = h.db.createCase({
      state: CASE_STATES.PENDING_APPROVAL,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_err_handoff_kb',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_err_handoff_kb',
      repo_id: 'kb-docs',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '查知识库过压规格',
        recommended_repo_ids: ['kb-docs'],
      },
      payload: {
        trigger: 'message',
        recommendedRepoId: 'kb-docs',
        selectedRepoId: 'kb-docs',
        enriched: { combinedText: '规格文档里的过压阈值是多少', attachments: [] },
      },
    });

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_handoff_kb',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        caseId: kbCase.case_id,
      }),
    });

    assert.equal(h.db.getCase(kbCase.case_id).state, CASE_STATES.ERROR);
    const kbErrCard = h.patchedCards.at(-1)?.card;
    assert.ok(kbErrCard);
    assert.equal(validateCard2Schema(kbErrCard), true);
    const kbErrJson = JSON.stringify(kbErrCard);
    assert.equal(
      kbErrJson.includes(`"action":"${CARD_ACTIONS.HANDOFF_DEEP_QA}"`),
      false,
      'knowledge_base error card must NOT render IDE handoff button'
    );
    assert.equal(
      kbErrJson.includes('转本机 IDE 深查'),
      false,
      'knowledge_base error card prose must NOT promise an IDE handoff button that does not exist'
    );

    const kbHandoffRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_handoff_kb',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: kbCase.case_id,
      }),
    });
    assert.equal(h.db.getCase(kbCase.case_id).state, CASE_STATES.ERROR, 'KB case must remain in ERROR');
    assert.ok(
      String(kbHandoffRes?.toast?.content || '').includes('知识库暂不支持转交 IDE'),
      'KB HANDOFF_DEEP_QA from ERROR must return friendly unsupported toast'
    );
  } finally {
    await h.cleanup();
    fs.rmSync(kbDir, { recursive: true, force: true });
  }
});

test('Adversarial review: ERROR-state IDE handoff resolves triage.recommended_repo_ids[0], preserves selectedBranchRef over checked-out branch, and falls back gracefully on empty branches', async () => {
  const mainBranch = {
    ref: 'refs/heads/main',
    shortName: 'main',
    refShort: 'main',
    shortSha: '1111111',
    fullSha: '1111111000000000000000000000000000000000',
    committerUnix: 1732400000,
    committerDate: '2026-11-25',
    source: 'local',
    hasDivergedPeer: false,
    isCheckedOut: true,
  };
  const releaseBranch = {
    ref: 'refs/heads/release/v2',
    shortName: 'release/v2',
    refShort: 'release/v2',
    shortSha: '2222222',
    fullSha: '2222222000000000000000000000000000000000',
    committerUnix: 1732500000,
    committerDate: '2026-11-26',
    source: 'local',
    hasDivergedPeer: false,
    isCheckedOut: false,
  };

  let branchList = [mainBranch, releaseBranch];
  const h = createHarness({
    repos: [
      { id: 'repo-code', label: '6-10k-ups', kind: 'code', path: process.cwd(), aliases: ['ups'] },
    ],
    gitManager: {
      listRepoBranches: async () => branchList,
      rankBranchCandidates: (branches) => ({
        options: branches.map((b) => ({ value: b.ref, text: b.shortName, branch: b })),
        ranked: branches,
        autoSelectedRef: branches[0]?.ref || '',
        autoSelectedBranch: branches[0] || null,
        matchedCount: branches.length,
      }),
      resolveManualBranchInput: () => ({ status: 'not_found', matches: [], totalMatches: 0 }),
      getHeadCommitSha: async () => ({ ok: true, commitSha: mainBranch.fullSha }),
    },
  });

  try {
    // 1. ERROR case with ONLY triage.recommended_repo_ids[0] and selectedBranchRef (no repo_id, no selectedBranch object)
    const triageOnlyCase = h.db.createCase({
      state: CASE_STATES.ERROR,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_err_triage_only',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_err_triage_only',
      repo_id: null,
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: 'E03 故障分支保留验证',
        recommended_repo_ids: ['repo-code'],
      },
      payload: {
        trigger: 'message',
        selectedBranchRef: releaseBranch.ref,
        selectedBranch: null,
        enriched: { combinedText: '请查 release/v2 的 E03 触发条件', attachments: [] },
      },
    });

    assert.equal(
      h.orchestrator._canOfferHandoffForCase(triageOnlyCase),
      true,
      '_canOfferHandoffForCase must resolve triage.recommended_repo_ids[0]'
    );

    const handoffRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_triage_only',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: triageOnlyCase.case_id,
      }),
    });

    const completed = h.db.getCase(triageOnlyCase.case_id);
    assert.equal(completed.state, CASE_STATES.COMPLETED);
    assert.equal(completed.repo_id, 'repo-code');
    assert.equal(
      completed.payload?.selectedBranchRef,
      releaseBranch.ref,
      'HANDOFF_DEEP_QA must preserve selectedBranchRef instead of silently picking checked-out main'
    );
    const handoffCardJson = JSON.stringify(handoffRes?.card || h.patchedCards.at(-1)?.card);
    assert.ok(handoffCardJson.includes('release/v2'));

    // 2. ERROR case with missing selectedBranch AND empty listRepoBranches -> falls back to PENDING_APPROVAL branch picker
    branchList = [];
    const emptyBranchCase = h.db.createCase({
      state: CASE_STATES.ERROR,
      source_chat_id: 'oc_dm_owner',
      source_msg_id: 'om_err_empty_branch',
      source_sender_open_id: OWNER_ID,
      inbox_card_msg_id: 'om_card_err_empty_branch',
      repo_id: 'repo-code',
      triage_json: {
        intent: INTENTS.READY_CODE_QA,
        summary: '空分支列表兜底验证',
        recommended_repo_ids: ['repo-code'],
      },
      payload: {
        trigger: 'message',
        enriched: { combinedText: '查 E05 保护', attachments: [] },
      },
    });

    const fallbackRes = await h.orchestrator.handleCardActionSync({
      operator_id: OWNER_ID,
      message_id: 'om_card_err_empty_branch',
      action_value: JSON.stringify({
        action: CARD_ACTIONS.HANDOFF_DEEP_QA,
        caseId: emptyBranchCase.case_id,
      }),
    });

    assert.equal(
      h.db.getCase(emptyBranchCase.case_id).state,
      CASE_STATES.PENDING_APPROVAL,
      'empty branch list must fall back to PENDING_APPROVAL rather than crashing'
    );
    assert.ok(
      String(fallbackRes?.toast?.content || '').includes('请先选择或输入目标分支'),
      'empty branch fallback must guide owner to select or input a branch'
    );
  } finally {
    await h.cleanup();
  }
});
