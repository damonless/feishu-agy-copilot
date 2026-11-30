import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import { CopilotOrchestrator } from '../src/core/orchestrator.mjs';
import { buildCodeQaPrompt, buildDirectChatPrompt } from '../src/agy/prompts.mjs';
import { formatUserError } from '../src/core/user-errors.mjs';
import { buildKnowledgeBaseQaPrompt } from '../src/core/source-adapter.mjs';
import { normalizeSdkBotMenuEvent } from '../src/lark/event-bus.mjs';
import {
  buildClarifyCard,
  buildColleagueQuickPickerCard,
  buildDemandApprovalCard,
  buildQuickCodeQaCard,
  buildQuickHandoffCard,
  buildReplyReviewCard,
  buildSupersededCard,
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
      return { ok: true, data: { data: { message_id: messageId } }, message_id: messageId };
    },
    async patchInteractiveCard({ messageId, card }) {
      patchedCards.push({ messageId, card });
      return { ok: true, data: { data: { message_id: messageId } }, message_id: messageId };
    },
    async sendPlainText({ text }) {
      const messageId = `om_txt_${msgSeq++}`;
      plainTexts.push({ messageId, text });
      return { ok: true, data: { data: { message_id: messageId } }, message_id: messageId };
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
    resourceDir: path.join(dir, 'resources'),
    handoffDir: path.join(dir, 'handoffs'),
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
    // 1. Symbol-prefixed text DMs go purely to Direct Chat (zero cards, zero UPGRADE_DIRECT_CHAT);
    //    unquoted pure-media DMs (image/file/media/merge_forward) return direct guidance with zero LLM calls.
    const dmInputs = [
      { message_id: 'm1', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '@张三 E03' },
      { message_id: 'm2', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '#UPS1-3K 查一下母线过压' },
      { message_id: 'm3', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '!周五前发固件包' },
      { message_id: 'm4', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'text', content: '~UPS1-3K 深查' },
    ];
    for (const msg of dmInputs) {
      await h.orchestrator.handleMessage(msg);
    }
    assert.equal(h.directChatCalls.length, 4);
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
    assert.equal(h.directChatCalls.length, 4);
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
    assert.equal(h.directChatCalls.length, 4, 'Quoted case reply must NOT route to direct chat');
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

  // Card with verified draft: no commitSha, no evidence/macros collapsible_panel, no form, no blue copy button, uses standalone editable multiline input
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
  assert.equal(reviewJson.includes('📋 获取可复制回复'), false);
  assert.equal(reviewJson.includes(CARD_ACTIONS.CONFIRM_COPY_REPLY), false);
  const reviewInput = reviewCard.body.elements.find(
    (e) => e.tag === 'input' && e.name === 'reply_draft'
  );
  assert.ok(reviewInput);
  assert.equal(reviewInput.input_type, 'multiline_text');
  assert.equal(reviewInput.label.content, '拟对外回复草稿（可直接编辑后复制）');
  assert.equal(reviewInput.default_value, '经核查，过压保护阈值为 600V。');
  assert.equal(Object.prototype.hasOwnProperty.call(reviewInput, 'required'), false);

  // Card with empty draft: hides draft & input, promotes IDE handoff to primary_filled
  const emptyDraftCard = buildReplyReviewCard({
    caseId: 'c_2',
    repoLabel: 'UPS1-3K',
    internalAnalysis: '未能核实飞行时间。',
    externalReplyDraft: '',
    showHandoffButton: true,
  });
  assert.equal(validateCard2Schema(emptyDraftCard), true);
  assert.equal(emptyDraftCard.body.elements.some((e) => e.tag === 'input'), false);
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

test('P0-2: Code QA prompt and JSON schema agree on plain-spoken Chinese internal_analysis without file/symbol citations', () => {
  const codePrompt = buildCodeQaPrompt({
    combinedText: 'E03 故障保护阈值',
    repo: { id: 'repo-a', label: 'UPS1-3K', path: 'D:\\repo-a' },
  });
  assert.equal(codePrompt.includes('with file/line evidence'), false);
  assert.ok(codePrompt.includes('100% plain-spoken Chinese'));
  assert.ok(codePrompt.includes('evidence_files'));

  const schemaPath = path.resolve('schemas/code-qa.schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  const desc = String(schema?.properties?.internal_analysis?.description || '');
  assert.equal(desc.includes('citing files, symbols'), false);
  assert.ok(desc.includes('plain-spoken Chinese'));
  assert.ok(desc.includes('evidence_files'));
});

test('P0-3: formatUserError aligns copy with bottom menu and unified copy CTA', () => {
  const chatTimeout = formatUserError(new Error('Request timed out'), { context: 'direct_chat' });
  assert.ok(chatTimeout.includes('点击底部菜单「新对话」'));
  assert.equal(chatTimeout.includes('/new'), false);

  const authErr = formatUserError(new Error('token expired 99991663'));
  assert.ok(authErr.includes('点击底部菜单「授权检查」'));
  assert.equal(authErr.includes('/auth'), false);

  const clipErr = formatUserError(new Error('Set-Clipboard failed: OpenClipboard denied'));
  assert.ok(clipErr.includes('卡片编辑框'));
  assert.equal(clipErr.includes('获取可复制'), false);
  assert.equal(clipErr.includes('发纯文本'), false);
});

test('P0-4: Unquoted pure-media DM replies with concise Chinese guidance (0 LLM calls), while text+image post and quoted card media still work', async () => {
  const h = createHarness();
  try {
    const pureMediaMsgs = [
      { message_id: 'pm_img', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'image', content: '{"image_key":"img_v3_1"}' },
      { message_id: 'pm_file', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'file', content: '{"file_key":"file_v3_1","file_name":"log.txt"}' },
      { message_id: 'pm_media', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'media', content: '{"file_key":"file_v3_2"}' },
      { message_id: 'pm_mf', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'merge_forward', content: '[merge_forward]' },
      { message_id: 'pm_post', chat_id: 'oc_dm', chat_type: 'p2p', sender_id: 'ou_owner', sender_type: 'user', message_type: 'post', content: '[image]\n[file:a.xlsx]' },
    ];
    for (const m of pureMediaMsgs) {
      await h.orchestrator.handleMessage(m);
    }
    assert.equal(h.directChatCalls.length, 0, 'Unquoted pure-media DMs must NOT invoke directChat LLM');
    assert.equal(h.sentCards.length, 0);
    assert.equal(h.plainTexts.length, pureMediaMsgs.length);
    for (const sent of h.plainTexts) {
      assert.ok(sent.text.includes('纯文本'));
      assert.ok(sent.text.includes('底部菜单'));
      assert.ok(sent.text.includes('引用'));
    }

    // A post message with meaningful text + image still routes to direct chat
    await h.orchestrator.handleMessage({
      message_id: 'pm_post_text',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      sender_id: 'ou_owner',
      sender_type: 'user',
      message_type: 'post',
      content: '顺便问一下这个告警概念\n[image]',
    });
    assert.equal(h.directChatCalls.length, 1);

    // Quoted image reply to an existing Case card still binds to the Case (not guidance, not directChat)
    h.db.createCase({
      case_id: 'case_quoted_media',
      state: CASE_STATES.PENDING_TASK_CONFIRM,
      source_chat_id: 'oc_dm',
      source_chat_type: 'p2p',
      source_sender_open_id: 'ou_owner',
      inbox_card_msg_id: 'om_card_media',
      triage_json: { task_draft: { summary: '任务', description: '原描述', due_iso: '' } },
    });
    const prevPlainCount = h.plainTexts.length;
    await h.orchestrator.handleMessage({
      message_id: 'pm_quoted_img',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      sender_id: 'ou_owner',
      sender_type: 'user',
      message_type: 'image',
      parent_id: 'om_card_media',
      content: '{"image_key":"img_v3_quoted"}',
    });
    assert.equal(h.directChatCalls.length, 1);
    assert.equal(
      h.plainTexts.slice(prevPlainCount).some((p) => p.text.includes('仅支持纯文本')),
      false,
      'Quoted media on an existing Case card must not be intercepted as unquoted pure-media DM'
    );
  } finally {
    h.cleanup();
  }
});

test('UX-2026-11-30 G-1 & G-2: Unified editable copy boxes without required/blue buttons and clean colleague picker placeholder', async () => {
  // 1. Clarify card: standalone editable multiline_text input without required, zero blue copy button
  const clarify = buildClarifyCard({
    caseId: 'c_cl_new',
    summary: '缺版本号和现场电压',
    missingInfo: ['固件版本号', '故障时母线电压'],
    suggestedFollowup: '麻烦确认一下机器固件版本和报 E03 时的母线电压？',
  });
  assert.equal(validateCard2Schema(clarify), true);
  assert.equal(clarify.body.elements.some((e) => e.tag === 'form'), false);
  const clInput = clarify.body.elements.find((e) => e.tag === 'input' && e.name === 'followup_reply');
  assert.ok(clInput);
  assert.equal(clInput.input_type, 'multiline_text');
  assert.equal(clInput.label.content, '建议追问话术（可直接编辑后复制）');
  assert.equal(clInput.default_value, '麻烦确认一下机器固件版本和报 E03 时的母线电压？');
  assert.equal(Object.prototype.hasOwnProperty.call(clInput, 'required'), false);
  assert.equal(JSON.stringify(clarify).includes('获取可复制追问'), false);
  assert.equal(JSON.stringify(clarify).includes(CARD_ACTIONS.COPY_FOLLOWUP), false);

  // 2. ReplyReview card: standalone editable multiline_text input without required, zero blue copy button
  const review = buildReplyReviewCard({
    caseId: 'c_rv_new',
    repoLabel: 'UPS1-3K',
    branchLabel: 'main',
    internalAnalysis: '结论：E03 为母线过压保护。',
    externalReplyDraft: '您好，E03 属于母线过压保护，建议先核对采样电阻和母线电压。',
  });
  assert.equal(validateCard2Schema(review), true);
  assert.equal(review.body.elements.some((e) => e.tag === 'form'), false);
  const rvInput = review.body.elements.find((e) => e.tag === 'input' && e.name === 'reply_draft');
  assert.ok(rvInput);
  assert.equal(rvInput.input_type, 'multiline_text');
  assert.equal(rvInput.label.content, '拟对外回复草稿（可直接编辑后复制）');
  assert.equal(rvInput.default_value, '您好，E03 属于母线过压保护，建议先核对采样电阻和母线电压。');
  assert.equal(Object.prototype.hasOwnProperty.call(rvInput, 'required'), false);
  assert.equal(JSON.stringify(review).includes('获取可复制回复'), false);
  assert.equal(JSON.stringify(review).includes(CARD_ACTIONS.CONFIRM_COPY_REPLY), false);

  // 3. >900-char drafts on both cards preserve full text in markdown above without silent truncation
  const longText = '请补充具体故障现象、版本号与母线电压采样波形记录。'.repeat(50);
  assert.ok(longText.length > 900);
  for (const [card, inputName] of [
    [buildClarifyCard({ caseId: 'c_cl_ov', summary: '长追问', suggestedFollowup: longText }), 'followup_reply'],
    [
      buildReplyReviewCard({
        caseId: 'c_rv_ov',
        repoLabel: 'UPS1-3K',
        internalAnalysis: '结论',
        externalReplyDraft: longText,
      }),
      'reply_draft',
    ],
  ]) {
    assert.equal(validateCard2Schema(card), true);
    assert.ok(card.body.elements.some((e) => e.tag === 'markdown' && e.content.includes(longText)));
    const inp = card.body.elements.find((e) => e.tag === 'input' && e.name === inputName);
    assert.ok(inp);
    assert.equal(inp.default_value, '');
    assert.equal(Object.prototype.hasOwnProperty.call(inp, 'required'), false);
  }

  // 4. Colleague quick picker card has clean concise placeholder with no "例如" / "张三"
  const picker = buildColleagueQuickPickerCard({ recentContacts: [] });
  assert.equal(validateCard2Schema(picker), true);
  const form = picker.body.elements.find((e) => e.tag === 'form');
  const lookupInput = form.elements.find((e) => e.name === 'lookup_query');
  assert.equal(lookupInput.placeholder.content, '输入同事姓名或群名称');
  assert.equal(JSON.stringify(picker).includes('例如'), false);
  assert.equal(JSON.stringify(picker).includes('张三'), false);

  // 5. Superseded card schema is grey, non-interactive (0 buttons/inputs/forms), and valid Card 2.0
  const supCard = buildSupersededCard({ title: '找同事 / 查群 · 已失效', reason: '已打开新面板' });
  assert.equal(validateCard2Schema(supCard), true);
  assert.equal(supCard.header.template, 'grey');
  assert.equal(supCard.header.text_tag_list[0].text.content, '已失效');
  const supJson = JSON.stringify(supCard);
  assert.equal(supJson.includes('"tag":"button"'), false);
  assert.equal(supJson.includes('"tag":"input"'), false);
  assert.equal(supJson.includes('"tag":"form"'), false);
});

test('UX-2026-11-30 G-3: Startup branch prewarm for code repos and fast (<50ms) SELECT_REPO with immediate sync toast', async () => {
  const dir = makeTempDir();
  const db = new CopilotDb(path.join(dir, 'copilot.db'));
  const prewarmedBatches = [];
  const listedPaths = [];

  const mockBranchList = [
    {
      ref: 'refs/heads/main',
      shortName: 'main',
      refShort: 'main',
      shortSha: '1111111',
      fullSha: '1'.repeat(40),
      committerUnix: 1700000100,
      committerDate: '2026-11-30',
      source: 'local+origin',
      hasDivergedPeer: false,
      isCheckedOut: true,
    },
  ];
  const branchCache = new Map();
  const gitManager = {
    async prewarmRepoBranches(reposList = []) {
      prewarmedBatches.push(reposList.map((r) => r.id));
      for (const r of reposList) {
        branchCache.set(r.path, [...mockBranchList]);
      }
      return { warmed: reposList.length, failed: 0 };
    },
    async listRepoBranches(repoPath) {
      listedPaths.push(repoPath);
      if (branchCache.has(repoPath)) {
        return [...branchCache.get(repoPath)];
      }
      // Simulate slow cold git scan if not prewarmed
      await new Promise((r) => setTimeout(r, 200));
      return [...mockBranchList];
    },
    rankBranchCandidates(branches) {
      return {
        options: branches.map((b) => ({ value: b.ref, text: b.shortName, branch: b })),
        defaultSelectedRef: branches[0]?.ref || '',
        autoSelectedRef: '',
      };
    },
    cleanupOrphanWorktrees: async () => ({ removedEntries: [], prunedRepos: [], errors: [] }),
  };

  const config = {
    ownerOpenId: 'ou_owner',
    botOpenId: 'ou_bot',
    appId: 'cli_test',
    appSecret: 'sec_test',
    authCheckIntervalMs: 0,
    maintenance: { intervalMs: 0 },
    flagPoller: { enabled: false },
    repos: [
      { id: 'repo-code-1', label: 'UPS1-3K', kind: 'code', path: path.join(dir, 'r1') },
      { id: 'repo-code-2', label: 'INV3KU', kind: 'code', path: path.join(dir, 'r2') },
      { id: 'repo-kb-1', label: '产品知识库', kind: 'knowledge', path: path.join(dir, 'kb1') },
    ],
  };

  const orchestrator = new CopilotOrchestrator({
    config,
    configPath: path.join(dir, 'nonexistent-repos.json'),
    db,
    larkCli: {
      sendInteractiveCard: async () => ({ ok: true, messageId: 'om_1' }),
      patchInteractiveCard: async () => ({ ok: true }),
    },
    agyRunner: { dispose() {} },
    gitManager,
    logger: { info() {}, warn() {}, error() {} },
  });

  try {
    orchestrator.start();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(prewarmedBatches, [['repo-code-1', 'repo-code-2']], 'start() must prewarm code repos and skip knowledge repos');

    const c = db.createCase({
      case_id: 'case_fast_switch',
      state: CASE_STATES.PENDING_APPROVAL,
      inbox_card_msg_id: 'om_app_1',
      payload: {
        selectedRepoId: 'repo-code-1',
        enriched: { combinedText: '查过压阈值' },
      },
    });
    assert.ok(c);

    const t0 = Date.now();
    const syncRes = await orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: 'om_app_1',
      action_value: { action: CARD_ACTIONS.SELECT_REPO, caseId: 'case_fast_switch', repoId: 'repo-code-2' },
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(syncRes && syncRes.card, 'SELECT_REPO must return sync card');
    assert.equal(validateCard2Schema(syncRes.card), true);
    assert.deepEqual(syncRes.toast, { type: 'success', content: '已切换仓库：INV3KU' });
    assert.ok(elapsedMs < 50, `Warm-cache SELECT_REPO should finish in <50ms, got ${elapsedMs}ms`);
  } finally {
    await orchestrator.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('UX-2026-11-30 G-4: Quick-panel auto-supersede & stale click rejection + Business Case same-case lock vs independent cases', async () => {
  const h = createHarness();
  let resetCalls = 0;
  h.orchestrator.agyRunner.getDirectChatStatus = () => ({ active: true, turns: 3, maxTurns: 10 });
  h.orchestrator.agyRunner.resetDirectChat = () => {
    resetCalls += 1;
  };

  try {
    // --- Part A: Quick-action panels ---
    // 1. Open two colleague_picker panels -> 1st is auto-patched to non-interactive grey 已失效 card
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_cp_1',
      event_key: BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const cpMsg1 = h.sentCards[0].messageId;
    assert.equal(h.db.getKv('active_panel_msg_id:colleague_picker'), cpMsg1);

    // Open a DIFFERENT panel type (quick_code_qa) -> must NOT supersede colleague_picker
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_qa_1',
      event_key: BOT_MENU_KEYS.CODE_QA,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const qaMsg1 = h.sentCards[1].messageId;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.patchedCards.length, 0, 'Different panel type must NOT supersede colleague_picker');
    assert.equal(h.db.getKv('active_panel_msg_id:quick_code_qa'), qaMsg1);

    // Open 2nd colleague_picker -> supersedes cpMsg1 asynchronously
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_cp_2',
      event_key: BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const cpMsg2 = h.sentCards[2].messageId;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(h.db.getKv('active_panel_msg_id:colleague_picker'), cpMsg2);
    const supersededPatch1 = h.patchedCards.find((p) => p.messageId === cpMsg1);
    assert.ok(supersededPatch1, 'Previous colleague_picker must be patched to superseded grey card');
    assert.equal(validateCard2Schema(supersededPatch1.card), true);
    assert.equal(supersededPatch1.card.header.template, 'grey');
    assert.equal(supersededPatch1.card.header.text_tag_list[0].text.content, '已失效');
    assert.equal(JSON.stringify(supersededPatch1.card).includes('"tag":"button"'), false);
    assert.equal(JSON.stringify(supersededPatch1.card).includes('"tag":"input"'), false);

    // 2. Clicking stale cpMsg1 is rejected with sync grey superseded card + warning toast (0 cases created)
    const casesBeforeStaleClick = h.db.listRecentCases(20).length;
    const staleQuickRes = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: cpMsg1,
      action_value: {
        action: CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT,
        kind: 'p2p',
        chatId: 'oc_colleague_a',
        userId: 'ou_colleague_a',
        label: '同事A',
      },
    });
    assert.ok(staleQuickRes && staleQuickRes.card);
    assert.equal(staleQuickRes.card.header.template, 'grey');
    assert.equal(staleQuickRes.card.header.text_tag_list[0].text.content, '已失效');
    assert.deepEqual(staleQuickRes.toast, { type: 'warning', content: '该面板已失效，请使用最新卡片' });
    assert.equal(h.db.listRecentCases(20).length, casesBeforeStaleClick, 'Stale quick panel click must NOT create any case');

    // 3. confirm_new_chat panel: opening 2nd supersedes 1st; clicking stale 1st rejects without resetting chat; clicking latest 2nd resets chat; opening 3rd does NOT overwrite completed 2nd
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_new_1',
      event_key: BOT_MENU_KEYS.NEW_CHAT,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const newMsg1 = h.sentCards[h.sentCards.length - 1].messageId;
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_new_2',
      event_key: BOT_MENU_KEYS.NEW_CHAT,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    const newMsg2 = h.sentCards[h.sentCards.length - 1].messageId;
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.ok(
      h.patchedCards.some((p) => p.messageId === newMsg1 && p.card.header.template === 'grey'),
      '1st confirm_new_chat must be superseded'
    );

    const staleNewRes = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: newMsg1,
      action_value: { action: CARD_ACTIONS.CONFIRM_NEW_CHAT },
    });
    assert.equal(resetCalls, 0, 'Stale confirm_new_chat click must NOT reset chat');
    assert.deepEqual(staleNewRes.toast, { type: 'warning', content: '该面板已失效，请使用最新卡片' });

    const validNewRes = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: newMsg2,
      action_value: { action: CARD_ACTIONS.CONFIRM_NEW_CHAT },
    });
    assert.equal(resetCalls, 1);
    assert.deepEqual(validNewRes.toast, { type: 'success', content: '已开启新对话' });

    // Opening 3rd confirm_new_chat must NOT overwrite completed newMsg2
    const patchCountBeforeNew3 = h.patchedCards.length;
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_new_3',
      event_key: BOT_MENU_KEYS.NEW_CHAT,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(
      h.patchedCards.slice(patchCountBeforeNew3).some((p) => p.messageId === newMsg2),
      false,
      'Completed confirm_new_chat card must NOT be overwritten when opening a new panel later'
    );

    // 4. Quick panel already consumed into a Case is NOT overwritten when opening a new panel of the same type
    h.db.createCase({
      case_id: 'case_from_cp2',
      state: CASE_STATES.PENDING_APPROVAL,
      inbox_card_msg_id: cpMsg2,
      payload: { selectedRepoId: 'repo-a' },
    });
    const patchCountBeforeCp3 = h.patchedCards.length;
    await h.orchestrator.handleBotMenu({
      event_id: 'ev_cp_3',
      event_key: BOT_MENU_KEYS.LOOKUP_COLLEAGUE,
      operator_id: 'ou_owner',
      timestamp: String(Date.now()),
    });
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.equal(
      h.patchedCards.slice(patchCountBeforeCp3).some((p) => p.messageId === cpMsg2),
      false,
      'Quick panel converted into an active Business Case card must NOT be overwritten'
    );

    // 4b. Verify quick_code_qa, quick_task, and quick_handoff each track kv_state and supersede prior panels of same type
    for (const [menuKey, panelType, staleAction] of [
      [BOT_MENU_KEYS.CODE_QA, 'quick_code_qa', CARD_ACTIONS.SUBMIT_QUICK_CODE_QA],
      [BOT_MENU_KEYS.CREATE_TASK, 'quick_task', CARD_ACTIONS.SUBMIT_QUICK_TASK],
      [BOT_MENU_KEYS.IDE_HANDOFF, 'quick_handoff', CARD_ACTIONS.SUBMIT_QUICK_HANDOFF],
    ]) {
      await h.orchestrator.handleBotMenu({
        event_id: `ev_${panelType}_a`,
        event_key: menuKey,
        operator_id: 'ou_owner',
        timestamp: String(Date.now()),
      });
      const firstId = h.sentCards[h.sentCards.length - 1].messageId;
      assert.equal(h.db.getKv(`active_panel_msg_id:${panelType}`), firstId);

      await h.orchestrator.handleBotMenu({
        event_id: `ev_${panelType}_b`,
        event_key: menuKey,
        operator_id: 'ou_owner',
        timestamp: String(Date.now()),
      });
      const secondId = h.sentCards[h.sentCards.length - 1].messageId;
      await Promise.allSettled([...h.orchestrator._inFlightTasks]);
      assert.equal(h.db.getKv(`active_panel_msg_id:${panelType}`), secondId);
      assert.ok(
        h.patchedCards.some((p) => p.messageId === firstId && p.card.header.template === 'grey'),
        `${panelType}: first panel must be auto-superseded by second panel`
      );

      const staleRes = await h.orchestrator.handleCardActionSync({
        operator_id: 'ou_owner',
        message_id: firstId,
        action_name: staleAction,
        form_value: { repo_id: 'repo-a', question: '测试', summary: '测试' },
      });
      assert.ok(staleRes && staleRes.card && staleRes.card.header.template === 'grey');
      assert.deepEqual(staleRes.toast, { type: 'warning', content: '该面板已失效，请使用最新卡片' });
    }

    // --- Part B: Business Case cards ---
    // 5. Independent cases (Colleague A vs Colleague B) remain independently interactive
    h.db.createCase({
      case_id: 'case_colleague_a',
      state: CASE_STATES.PENDING_APPROVAL,
      inbox_card_msg_id: 'om_case_a_v1',
      payload: { selectedRepoId: 'repo-a' },
    });
    h.db.createCase({
      case_id: 'case_colleague_b',
      state: CASE_STATES.PENDING_APPROVAL,
      inbox_card_msg_id: 'om_case_b_v1',
      payload: { selectedRepoId: 'repo-b' },
    });

    const resA = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: 'om_case_a_v1',
      action_value: { action: CARD_ACTIONS.IGNORE, caseId: 'case_colleague_a' },
    });
    assert.equal(h.db.getCase('case_colleague_a').state, CASE_STATES.IGNORED);
    assert.equal(h.db.getCase('case_colleague_b').state, CASE_STATES.PENDING_APPROVAL);
    assert.ok(resA && resA.card);

    // Case B is still independently interactive
    const resB = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: 'om_case_b_v1',
      action_value: { action: CARD_ACTIONS.IGNORE, caseId: 'case_colleague_b' },
    });
    assert.equal(h.db.getCase('case_colleague_b').state, CASE_STATES.IGNORED);
    assert.ok(resB && resB.card);

    // 6. Same Case: when _sendOrPatchCaseCard falls back to sending a new card replacing old inbox_card_msg_id,
    //    the old message_id is automatically patched to superseded grey state
    const caseReplace = h.db.createCase({
      case_id: 'case_replace_card',
      state: CASE_STATES.PENDING_APPROVAL,
      inbox_card_msg_id: 'om_old_case_msg',
      payload: { selectedRepoId: 'repo-a' },
    });
    const origPatch = h.orchestrator.larkCli.patchInteractiveCard;
    let firstPatchFail = true;
    h.orchestrator.larkCli.patchInteractiveCard = async (args) => {
      if (firstPatchFail && args.messageId === 'om_old_case_msg') {
        firstPatchFail = false;
        return { ok: false, error: { message: 'transient patch fail' } };
      }
      return origPatch(args);
    };

    const newCaseMsgId = await h.orchestrator._sendOrPatchCaseCard(
      caseReplace,
      buildDemandApprovalCard({ caseId: 'case_replace_card', demandSummary: '新卡片' })
    );
    await Promise.allSettled([...h.orchestrator._inFlightTasks]);
    assert.ok(newCaseMsgId && newCaseMsgId !== 'om_old_case_msg');
    assert.equal(h.db.getCase('case_replace_card').inbox_card_msg_id, newCaseMsgId);
    assert.ok(
      h.patchedCards.some(
        (p) =>
          p.messageId === 'om_old_case_msg' &&
          p.card.header.template === 'grey' &&
          p.card.header.text_tag_list[0].text.content === '已失效'
      ),
      'Old card message_id replaced by a new card for the same case must be auto-patched to grey 已失效'
    );

    // 7. Clicking the old card message_id for the same case is rejected without mutating case state
    const staleCaseClickRes = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: 'om_old_case_msg',
      action_value: { action: CARD_ACTIONS.IGNORE, caseId: 'case_replace_card' },
    });
    assert.equal(
      h.db.getCase('case_replace_card').state,
      CASE_STATES.PENDING_APPROVAL,
      'Stale case card click must NOT mutate case state'
    );
    assert.ok(staleCaseClickRes && staleCaseClickRes.card);
    assert.equal(staleCaseClickRes.card.header.template, 'grey');
    assert.deepEqual(staleCaseClickRes.toast, { type: 'warning', content: '请使用该事项的最新卡片' });

    // Clicking the latest card message_id for that same case works normally
    const freshCaseClickRes = await h.orchestrator.handleCardActionSync({
      operator_id: 'ou_owner',
      message_id: newCaseMsgId,
      action_value: { action: CARD_ACTIONS.IGNORE, caseId: 'case_replace_card' },
    });
    assert.equal(h.db.getCase('case_replace_card').state, CASE_STATES.IGNORED);
    assert.ok(freshCaseClickRes && freshCaseClickRes.card);
  } finally {
    h.cleanup();
  }
});
