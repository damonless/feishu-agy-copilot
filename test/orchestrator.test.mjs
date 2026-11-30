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
    ...(extraConfig.maintenance ? { maintenance: extraConfig.maintenance } : {}),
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
    resourceDir: path.join(dir, 'resources'),
    logger: { info() {}, warn() {}, error() {} },
  });

  const cleanup = async () => {
    await orchestrator.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };

  return {
    dir,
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

test('Auth false-positive: checkAuthStatus re-queries once on needs_refresh and avoids false alert while still alerting on real failures', async () => {
  // 1. First call returns needs_refresh after auto-refresh; second call returns ready -> ok:true, 0 alert cards
  let callCount1 = 0;
  const h1 = createHarness({
    authStatusHandler: async () => {
      callCount1 += 1;
      if (callCount1 === 1) {
        return {
          ok: true,
          data: {
            identities: {
              bot: { available: true, verified: true, status: 'ready' },
              user: {
                available: true,
                verified: true,
                status: 'needs_refresh',
                tokenStatus: 'needs_refresh',
                message: 'server verification succeeded after refresh',
                refreshExpiresAt: new Date(Date.now() + 20 * 86400_000).toISOString(),
              },
            },
          },
        };
      }
      return {
        ok: true,
        data: {
          identities: {
            bot: { available: true, verified: true, status: 'ready' },
            user: {
              available: true,
              verified: true,
              status: 'ready',
              tokenStatus: 'valid',
              refreshExpiresAt: new Date(Date.now() + 20 * 86400_000).toISOString(),
            },
          },
        },
      };
    },
  });
  try {
    const res1 = await h1.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res1.ok, true);
    assert.equal(callCount1, 2);
    assert.equal(h1.sentCards.length, 0, 'Must NOT send red auth alert card after auto-refresh succeeds');
  } finally {
    await h1.cleanup();
  }

  // 2. Second call still reports needs_refresh with verified:true -> accepted cleanly, 0 alert cards
  let callCount2 = 0;
  const h2 = createHarness({
    authStatusHandler: async () => {
      callCount2 += 1;
      return {
        ok: true,
        data: {
          identities: {
            bot: { available: true, verified: true, status: 'ready' },
            user: {
              available: true,
              verified: true,
              status: 'needs_refresh',
              tokenStatus: 'needs_refresh',
              message: 'server verification succeeded after refresh',
            },
          },
        },
      };
    },
  });
  try {
    const res2 = await h2.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res2.ok, true);
    assert.equal(callCount2, 2);
    assert.equal(h2.sentCards.length, 0);
  } finally {
    await h2.cleanup();
  }

  // 3. Real failure: needs_refresh with verified:false on both calls -> ok:false and alert card sent
  let callCount3 = 0;
  const h3 = createHarness({
    authStatusHandler: async () => {
      callCount3 += 1;
      return {
        ok: true,
        data: {
          identities: {
            bot: { available: true, verified: true, status: 'ready' },
            user: {
              available: true,
              verified: false,
              status: 'needs_refresh',
              tokenStatus: 'needs_refresh',
              message: 'refresh token rejected by server',
            },
          },
        },
      };
    },
  });
  try {
    const res3 = await h3.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res3.ok, false);
    assert.equal(callCount3, 2);
    assert.match(res3.reason, /refresh token rejected/);
    assert.equal(h3.sentCards.length, 1, 'Real auth failure must send alert card');
  } finally {
    await h3.cleanup();
  }

  // 4. Unavailable user with needs_refresh does NOT retry and alerts immediately
  let callCount4 = 0;
  const h4 = createHarness({
    authStatusHandler: async () => {
      callCount4 += 1;
      return {
        ok: true,
        data: {
          identities: {
            bot: { available: true, verified: true, status: 'ready' },
            user: {
              available: false,
              verified: false,
              status: 'needs_refresh',
              message: 'user token missing',
            },
          },
        },
      };
    },
  });
  try {
    const res4 = await h4.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res4.ok, false);
    assert.equal(callCount4, 1);
    assert.equal(h4.sentCards.length, 1);
  } finally {
    await h4.cleanup();
  }

  // 5. Expiring refreshExpiresAt still alerts even after retry becomes ready
  const h5 = createHarness({
    authStatusHandler: async () => ({
      ok: true,
      data: {
        identities: {
          bot: { available: true, verified: true, status: 'ready' },
          user: {
            available: true,
            verified: true,
            status: 'ready',
            tokenStatus: 'valid',
            refreshExpiresAt: new Date(Date.now() + 2 * 3600_000).toISOString(),
          },
        },
      },
    }),
  });
  try {
    const res5 = await h5.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res5.ok, false);
    assert.match(res5.reason, /刷新令牌即将过期/);
    assert.equal(h5.sentCards.length, 1);
  } finally {
    await h5.cleanup();
  }

  // 6. Second authStatus() throws after needs_refresh -> converted into failed result and sends alert card cleanly
  let callCount6 = 0;
  const h6 = createHarness({
    authStatusHandler: async () => {
      callCount6 += 1;
      if (callCount6 === 1) {
        return {
          ok: true,
          data: {
            identities: {
              bot: { available: true, verified: true, status: 'ready' },
              user: { available: true, verified: true, status: 'needs_refresh' },
            },
          },
        };
      }
      throw new Error('lark-cli transient spawn error');
    },
  });
  try {
    const res6 = await h6.orchestrator.checkAuthStatus({ alertOnFailure: true });
    assert.equal(res6.ok, false);
    assert.equal(callCount6, 2);
    assert.match(res6.reason, /transient spawn error/);
    assert.equal(h6.sentCards.length, 1);
  } finally {
    await h6.cleanup();
  }
});

test('P1-2: start() and runMaintenance() prune expired SQLite rows, checkpoint WAL(PASSIVE), clean expired resource/handoff files, and stop() clears timer', async () => {
  const h = createHarness({
    extraConfig: {
      maintenance: {
        intervalMs: 86400000,
        seenTtlDays: 30,
        caseTtlDays: 90,
        auditTtlDays: 90,
        resourceTtlDays: 14,
        handoffTtlDays: 30,
      },
    },
  });

  try {
    const now = Date.now();
    const oldSeenTs = now - 40 * 86400_000;
    const oldCaseTs = now - 100 * 86400_000;
    const oldResMtime = new Date(now - 20 * 86400_000);
    const freshResMtime = new Date(now - 2 * 86400_000);
    const oldHandoffMtime = new Date(now - 45 * 86400_000);
    const freshHandoffMtime = new Date(now - 5 * 86400_000);

    // Seed expired & fresh SQLite rows
    h.db.db
      .prepare('INSERT INTO seen_messages (message_id, chat_id, sender_id, received_at) VALUES (?, ?, ?, ?)')
      .run('om_old_seen', 'oc_1', 'ou_1', oldSeenTs);
    h.db.markMessageSeen('om_fresh_seen', 'oc_1', 'ou_1');

    h.db.createCase({ case_id: 'case_old_done', state: CASE_STATES.COMPLETED });
    h.db.db.prepare('UPDATE cases SET updated_at = ? WHERE case_id = ?').run(oldCaseTs, 'case_old_done');
    h.db.createCase({ case_id: 'case_fresh_done', state: CASE_STATES.COMPLETED });

    // Seed expired & fresh disk files in resourceDir/lark-im-resources and handoffDir
    const resSubDir = path.join(h.orchestrator.resourceDir, 'lark-im-resources');
    fs.mkdirSync(resSubDir, { recursive: true });
    const oldResFile = path.join(resSubDir, 'old.png');
    const freshResFile = path.join(resSubDir, 'fresh.png');
    fs.writeFileSync(oldResFile, 'old');
    fs.writeFileSync(freshResFile, 'fresh');
    fs.utimesSync(oldResFile, oldResMtime, oldResMtime);
    fs.utimesSync(freshResFile, freshResMtime, freshResMtime);

    const handoffDir = h.config.ideHandoff.handoffDir;
    fs.mkdirSync(handoffDir, { recursive: true });
    const oldHandoffFile = path.join(handoffDir, 'old_case.md');
    const freshHandoffFile = path.join(handoffDir, 'fresh_case.md');
    fs.writeFileSync(oldHandoffFile, '# old');
    fs.writeFileSync(freshHandoffFile, '# fresh');
    fs.utimesSync(oldHandoffFile, oldHandoffMtime, oldHandoffMtime);
    fs.utimesSync(freshHandoffFile, freshHandoffMtime, freshHandoffMtime);

    const checkpointModes = [];
    const origCheckpoint = h.db.checkpoint.bind(h.db);
    h.db.checkpoint = (mode) => {
      checkpointModes.push(mode);
      return origCheckpoint(mode);
    };

    h.orchestrator.start();

    assert.ok(checkpointModes.includes('PASSIVE'), 'start() must run db.checkpoint("PASSIVE")');
    assert.ok(h.orchestrator._maintenanceTimer, 'start() must arm daily maintenance timer');
    assert.equal(h.db.isMessageSeen('om_old_seen'), false);
    assert.equal(h.db.isMessageSeen('om_fresh_seen'), true);
    assert.equal(h.db.getCase('case_old_done'), null);
    assert.ok(h.db.getCase('case_fresh_done'));

    assert.equal(fs.existsSync(oldResFile), false, 'Expired resource file must be deleted');
    assert.equal(fs.existsSync(freshResFile), true, 'Fresh resource file must be kept');
    assert.equal(fs.existsSync(oldHandoffFile), false, 'Expired handoff file must be deleted');
    assert.equal(fs.existsSync(freshHandoffFile), true, 'Fresh handoff file must be kept');

    await h.orchestrator.stop();
    assert.equal(h.orchestrator._maintenanceTimer, null, 'stop() must clear maintenance timer');

    // Explicit constructor handoffDir override must take precedence over config.ideHandoff.handoffDir
    const overrideHandoffDir = path.join(h.dir, 'override-handoffs');
    fs.mkdirSync(overrideHandoffDir, { recursive: true });
    const expiredOverride = path.join(overrideHandoffDir, 'expired_override.md');
    const expiredConfigFile = path.join(handoffDir, 'config_only_expired.md');
    fs.writeFileSync(expiredOverride, '# override');
    fs.writeFileSync(expiredConfigFile, '# config');
    fs.utimesSync(expiredOverride, oldHandoffMtime, oldHandoffMtime);
    fs.utimesSync(expiredConfigFile, oldHandoffMtime, oldHandoffMtime);

    const overrideOrch = new CopilotOrchestrator({
      config: h.config,
      configPath: h.configPath,
      db: h.db,
      larkCli: h.orchestrator.larkCli,
      agyRunner: h.orchestrator.agyRunner,
      resourceDir: h.orchestrator.resourceDir,
      handoffDir: overrideHandoffDir,
      logger: { info() {}, warn() {}, error() {} },
    });
    overrideOrch.runMaintenance();
    assert.equal(fs.existsSync(expiredOverride), false, 'Explicit handoffDir override must be pruned');
    assert.equal(
      fs.existsSync(expiredConfigFile),
      true,
      'config.ideHandoff.handoffDir must NOT be pruned when explicit handoffDir override is supplied'
    );
  } finally {
    await h.cleanup();
  }
});
