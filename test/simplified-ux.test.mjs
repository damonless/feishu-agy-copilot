import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import { CopilotOrchestrator } from '../src/core/orchestrator.mjs';
import { buildCodeQaPrompt, buildDirectChatPrompt } from '../src/agy/prompts.mjs';
import { buildKnowledgeBaseQaPrompt } from '../src/core/source-adapter.mjs';
import { normalizeSdkBotMenuEvent } from '../src/lark/event-bus.mjs';
import {
  buildClarifyCard,
  buildDemandApprovalCard,
  buildQuickCodeQaCard,
  buildQuickHandoffCard,
  buildReplyReviewCard,
  validateCard2Schema,
} from '../src/lark/cards.mjs';
import { BOT_MENU_KEYS, CARD_ACTIONS, CASE_STATES } from '../src/types.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'joey-simplified-ux-'));
}

function createHarness() {
  const dir = makeTempDir();
  const dbPath = path.join(dir, 'copilot.db');
  const db = new CopilotDb(dbPath);

  const sentCards = [];
  const patchedCards = [];
  const plainTexts = [];
  const clipboardWrites = [];
  const directChatCalls = [];
  const warnLogs = [];

  const config = {
    ownerOpenId: 'ou_owner',
    botOpenId: 'ou_bot',
    appId: 'cli_test',
    appSecret: 'sec_test',
    flagPoller: { enabled: false, intervalMs: 60000, flagDebounceMs: 4000 },
    debounce: { textMs: 50, mediaMs: 50, maxWaitMs: 200 },
    directChat: { mode: 'stream', model: 'm', timeoutMs: 5000, maxTurns: 10, idleTimeoutMs: 1800000, thinkingEmoji: '' },
    repos: [
      { id: 'repo-a', label: 'UPS1-3K', path: path.join(dir, 'repo-a'), hint: '很长的一段仓库说明文字用于测试截断' },
      { id: 'repo-b', label: 'INV3KU', path: path.join(dir, 'repo-b'), hint: '离网逆变器 3KU 平台长说明' },
    ],
  };

  let msgSeq = 1;
  const larkCli = {
    async sendInteractiveCard({ card }) {
      const messageId = `om_card_${msgSeq++}`;
      sentCards.push({ messageId, card });
      return { ok: true, messageId };
    },
    async patchInteractiveCard({ messageId, card }) {
      patchedCards.push({ messageId, card });
      return { ok: true, messageId };
    },
    async sendPlainText({ text }) {
      const messageId = `om_txt_${msgSeq++}`;
      plainTexts.push({ messageId, text });
      return { ok: true, messageId };
    },
    async addMessageReaction() {
      return { ok: true, reactionId: 'r_1' };
    },
    async deleteMessageReaction() {
      return { ok: true };
    },
  };

  const agyRunner = {
    async directChat(promptFn) {
      const prompt = promptFn({ isFirstTurn: true });
      directChatCalls.push(prompt);
      return { reply: '好的，这是纯直聊回复。', turns: directChatCalls.length };
    },
    async analyzeCode() {
      return {
        internal_analysis: '结论：过压保护阈值为 600V。',
        evidence_files: ['src/ovp.c:80-110'],
        checked_macros: ['ENABLE_OVP_600V'],
        external_reply_draft: '经核查，过压保护阈值为 600V。',
        confidence: 'HIGH',
        needs_more_info: false,
        followup_questions: [],
      };
    },
    getDirectChatStatus() {
      return { active: false, turns: 0, maxTurns: 10 };
    },
    resetDirectChat() {},
  };

  const orchestrator = new CopilotOrchestrator({
    config,
    configPath: path.join(dir, 'nonexistent-repos.json'),
    db,
    larkCli,
    agyRunner,
    writeClipboard: async (text) => {
      clipboardWrites.push(text);
    },
    logger: {
      info() {},
      warn: (...args) => warnLogs.push(args.map(String).join(' ')),
      error() {},
    },
  });

  return {
    dir,
    db,
    orchestrator,
    sentCards,
    patchedCards,
    plainTexts,
    clipboardWrites,
    directChatCalls,
    warnLogs,
    cleanup() {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('G-1: Ultra-clean entry boundary (flagPoller default false, all unquoted DM -> Direct Chat, group ignored, quoted Case reply kept)', async () => {
  const dir = makeTempDir();
  const cfgPath = path.join(dir, 'repos.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ownerOpenId: 'ou_1', appId: 'cli_1', repos: [] }));
  const loaded = loadConfig(cfgPath);
  assert.equal(loaded.flagPoller.enabled, false);
  fs.rmSync(dir, { recursive: true, force: true });

  const h = createHarness();
  try {
    // 1. Symbol-prefixed DMs, slash, merge_forward, and image all go purely to Direct Chat (zero cards, zero UPGRADE_DIRECT_CHAT)
    const dmInputs = [
      { message_id: 'm1', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '@张三 E03' },
      { message_id: 'm2', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '#UPS1-3K 查一下母线过压' },
      { message_id: 'm3', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '!周五前发固件包' },
      { message_id: 'm4', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '~UPS1-3K 深查' },
      { message_id: 'm5', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'merge_forward', content: '[merge_forward]' },
    ];
    for (const msg of dmInputs) {
      await h.orchestrator.handleMessage(msg);
    }
    assert.equal(h.directChatCalls.length, 5);
    assert.equal(h.sentCards.length, 0, 'No structured or upgrade cards should be sent from DM chat box');

    // 2. Group @Joey is completely ignored
    await h.orchestrator.handleMessage({
      message_id: 'm_grp_1',
      chat_id: 'oc_grp',
      chat_type: 'group',
      sender_id: 'ou_colleague',
      sender_type: 'user',
      message_type: 'text',
      content: '@Joey 帮查一下 E03',
      mentions: [{ id: { open_id: 'ou_bot' }, name: 'Joey' }],
    });
    assert.equal(h.directChatCalls.length, 5);
    assert.equal(h.sentCards.length, 0);

    // 3. Quoted reply on Joey's existing Case card STILL binds to that Case
    const c = h.db.createCase({
      case_id: 'case_quoted_1',
      state: CASE_STATES.PENDING_TASK_CONFIRM,
      source_chat_id: 'oc_dm',
      source_chat_type: 'p2p',
      source_sender_open_id: 'ou_owner',
      inbox_card_msg_id: 'om_existing_card',
      triage_json: { task_draft: { summary: '原任务', description: '原描述', due_iso: '' } },
    });
    assert.ok(c);
    await h.orchestrator.handleMessage({
      message_id: 'm_quote_1',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      sender_id: 'ou_owner',
      sender_type: 'user',
      message_type: 'text',
      parent_id: 'om_existing_card',
      content: '补充：顺便核对一下高低温记录',
    });
    assert.equal(h.directChatCalls.length, 5, 'Quoted case reply must NOT route to direct chat');
    const updated = h.db.getCase('case_quoted_1');
    assert.ok(String(updated.triage?.task_draft?.description || '').includes('高低温记录'));
  } finally {
    h.cleanup();
  }
});

test('G-2 & G-3: Plain-spoken prompts, clean ReplyReview/Clarify cards, empty draft boundary, and unified clipboard + plain-text copy', async () => {
  const codePrompt = buildCodeQaPrompt({
    combinedText: '飞行时间怎么算',
    repo: { id: 'repo-a', label: 'UPS1-3K', path: 'D:\\repo-a' },
  });
  assert.ok(codePrompt.includes('100% plain-spoken Chinese'));
  assert.ok(codePrompt.includes('NEVER write "代码库没找到..."'));

  const kbPrompt = buildKnowledgeBaseQaPrompt({
    combinedText: '查手册',
    repo: { id: 'kb-1', label: 'KB', path: 'D:\\kb' },
  });
  assert.ok(kbPrompt.includes('100% plain-spoken Chinese'));
  assert.ok(kbPrompt.includes('NEVER write "没找到..."'));

  const chatPrompt = buildDirectChatPrompt({ userText: '你好', isFirstTurn: true });
  assert.ok(chatPrompt.includes('bottom menu bar'));

  // Card with verified draft: no commitSha, no evidence/macros collapsible_panel, no form, no SEND_PLAIN_TEXT_REPLY
  const reviewCard = buildReplyReviewCard({
    caseId: 'c_1',
    repoLabel: 'UPS1-3K',
    branchLabel: 'main',
    commitSha: 'abcdef123456',
    internalAnalysis: '结论：过压保护阈值为 600V。',
    evidenceFiles: ['src/ovp.c:10-20'],
    checkedMacros: ['ENABLE_OVP'],
    externalReplyDraft: '经核查，过压保护阈值为 600V。',
  });
  assert.equal(validateCard2Schema(reviewCard), true);
  const reviewJson = JSON.stringify(reviewCard);
  assert.equal(reviewJson.includes('abcdef1'), false);
  assert.equal(reviewJson.includes('src/ovp.c'), false);
  assert.equal(reviewJson.includes('ENABLE_OVP'), false);
  assert.equal(reviewJson.includes('collapsible_panel'), false);
  assert.equal(reviewCard.body.elements.some((e) => e.tag === 'form'), false);
  assert.equal(reviewJson.includes(CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY), false);
  assert.ok(reviewJson.includes('📋 获取可复制回复'));

  // Card with empty draft: hides draft & copy button, promotes IDE handoff to primary_filled
  const emptyDraftCard = buildReplyReviewCard({
    caseId: 'c_2',
    repoLabel: 'UPS1-3K',
    internalAnalysis: '未能核实飞行时间。',
    externalReplyDraft: '',
    showHandoffButton: true,
  });
  assert.equal(validateCard2Schema(emptyDraftCard), true);
  const emptyJson = JSON.stringify(emptyDraftCard);
  assert.equal(emptyJson.includes('拟对外回复草稿'), false);
  assert.equal(emptyJson.includes(CARD_ACTIONS.CONFIRM_COPY_REPLY), false);
  const handoffBtn = emptyDraftCard.body.elements.find(
    (e) => e.tag === 'button' && e.behaviors?.[0]?.value?.action === CARD_ACTIONS.HANDOFF_DEEP_QA
  );
  assert.ok(handoffBtn);
  assert.equal(handoffBtn.type, 'primary_filled');

  // Unified copy action writes clipboard AND sends 1 clean plain-text bubble while keeping card open
  const h = createHarness();
  try {
    h.db.createCase({
      case_id: 'c_copy',
      state: CASE_STATES.PENDING_REPLY_REVIEW,
      repo_id: 'repo-a',
      inbox_card_msg_id: 'om_rev_1',
      analysis_json: {
        internal_analysis: '结论：已核实。',
        evidence_files: ['src/ovp.c:10-20'],
        external_reply_draft: '经核查，阈值为 600V。',
      },
    });
    await h.orchestrator.handleCardAction({
      operator_id: 'ou_owner',
      message_id: 'om_rev_1',
      action_value: { action: CARD_ACTIONS.CONFIRM_COPY_REPLY, caseId: 'c_copy' },
    });
    assert.deepEqual(h.clipboardWrites, ['经核查，阈值为 600V。']);
    assert.equal(h.plainTexts.length, 1);
    assert.equal(h.plainTexts[0].text, '经核查，阈值为 600V。');
    assert.equal(h.db.getCase('c_copy').state, CASE_STATES.PENDING_REPLY_REVIEW);
    assert.deepEqual(h.db.getCase('c_copy').analysis.evidence_files, ['src/ovp.c:10-20']);

    // Clarify unified copy
    h.db.createCase({
      case_id: 'c_clarify',
      state: CASE_STATES.PENDING_CLARIFY,
      inbox_card_msg_id: 'om_cl_1',
      triage_json: {
        summary: '缺少版本号',
        missing_info: ['版本号'],
        suggested_followup_reply: '麻烦发一下固件版本号？',
      },
    });
    await h.orchestrator.handleCardAction({
      operator_id: 'ou_owner',
      message_id: 'om_cl_1',
      action_value: { action: CARD_ACTIONS.COPY_FOLLOWUP, caseId: 'c_clarify' },
    });
    assert.equal(h.clipboardWrites[1], '麻烦发一下固件版本号？');
    assert.equal(h.plainTexts.length, 2);
    assert.equal(h.plainTexts[1].text, '麻烦发一下固件版本号？');
    assert.equal(h.db.getCase('c_clarify').state, CASE_STATES.PENDING_CLARIFY);
  } finally {
    h.cleanup();
  }
});

test('G-4: Clean short repo names, no auto-recommend, and kv_state remembers last-used repo', async () => {
  const h = createHarness();
  try {
    // Open quick code QA before any selection -> preselects first repo (repo-a), clean labels only
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_fresh_1',
      event_key: BOT_MENU_KEYS.CODE_QA,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    assert.equal(h.sentCards.length, 1);
    const select1 = h.sentCards[0].card.body.elements
      .find((e) => e.tag === 'form')
      .elements.find((e) => e.tag === 'select_static');
    assert.deepEqual(
      select1.options.map((o) => ({ label: o.text.content, value: o.value })),
      [
        { label: 'UPS1-3K', value: 'repo-a' },
        { label: 'INV3KU', value: 'repo-b' },
      ]
    );
    assert.equal(select1.initial_option, 'repo-a');

    // Persist last-selected repo-b in kv_state and re-open -> preselects repo-b
    h.orchestrator._setLastSelectedRepoId('repo-b');
    assert.equal(h.db.getKv('last_selected_repo_id'), 'repo-b');

    await h.orchestrator.handleBotMenu({
      event_id: 'ev_fresh_2',
      event_key: BOT_MENU_KEYS.CODE_QA,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const select2 = h.sentCards[1].card.body.elements
      .find((e) => e.tag === 'form')
      .elements.find((e) => e.tag === 'select_static');
    assert.equal(select2.initial_option, 'repo-b');

    // DemandApprovalCard has no AI recommendation copy
    const approvalCard = buildDemandApprovalCard({
      caseId: 'c_app',
      demandSummary: '核查过压阈值',
      recommendedRepo: { id: 'repo-a', label: 'UPS1-3K' },
      recommendationReason: 'AI 推荐理由',
      allRepos: [
        { id: 'repo-a', label: 'UPS1-3K' },
        { id: 'repo-b', label: 'INV3KU' },
      ],
    });
    const appJson = JSON.stringify(approvalCard);
    assert.equal(appJson.includes('推荐仓库'), false);
    assert.equal(appJson.includes('[推荐]'), false);
    assert.equal(appJson.includes('AI 推荐理由'), false);
  } finally {
    h.cleanup();
  }
});

test('G-5: Stale replayed bot_menu events (>60s) are dropped, marked seen, logged, and send 0 cards', async () => {
  // normalizeSdkBotMenuEvent handles 10-digit seconds and 13-digit ms
  const secEvent = normalizeSdkBotMenuEvent({
    event_id: 'ev_sec',
    event_key: BOT_MENU_KEYS.CODE_QA,
    operator: { operator_id: { open_id: 'ou_owner' } },
    timestamp: '1700000000',
  });
  assert.equal(secEvent.timestamp, '1700000000000');

  const headerEvent = normalizeSdkBotMenuEvent({
    header: { event_id: 'ev_hdr', create_time: '1700000000123' },
    event_key: BOT_MENU_KEYS.HELP,
    operator: { open_id: 'ou_owner' },
  });
  assert.equal(headerEvent.timestamp, '1700000000123');

  const h = createHarness();
  try {
    const staleTs = String(Date.now() - 120_000);
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_stale_1',
      event_key: BOT_MENU_KEYS.CODE_QA,
      operator_id: 'ou_owner',
      timestamp: staleTs,
    });
    assert.equal(h.sentCards.length, 0, 'Stale bot_menu must send 0 cards');
    assert.equal(h.db.isMessageSeen('menu:ev_stale_1'), true, 'Stale bot_menu must be marked seen');
    assert.ok(
      h.warnLogs.some((l) => l.includes('[Orchestrator] Dropped stale replayed bot_menu event')),
      'Must log stale replayed bot_menu drop'
    );
  } finally {
    h.cleanup();
  }
});
