import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CASE_STATES, CARD_ACTIONS, INTENTS } from '../src/types.mjs';
import { CopilotDb } from '../src/store/db.mjs';
import { SingleFlightQueue } from '../src/core/locks.mjs';
import { FlagPoller } from '../src/lark/flag-poller.mjs';
import { validateCard2Schema } from '../src/lark/cards.mjs';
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
    codeQa: { model: 'claude-sonnet-5-5-medium', timeoutMs: 5000 },
    lookup: {
      pageSize: 25,
      maxPages: 3,
      maxMessages: 60,
      expandStep: 20,
      maxLookbackDays: 7,
      maxAttachmentBytes: 15728640,
      ...(extraConfig.lookup || {}),
    },
    authCheckIntervalMs: 0,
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
  extractDemandWindowHandler,
  analyzeHandler,
  mgetHandler,
  listChatHandler,
  listFlagsHandler,
  searchUsersHandler,
  searchChatsHandler,
  sendPlainTextHandler,
  authStatusHandler,
  createTaskHandler,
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
  const createdTasks = [];
  const clipboardWrites = [];
  const triageCalls = [];
  const demandWindowCalls = [];
  const analyzeCalls = [];
  let cardSeq = 0;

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

  const agyRunner = {
    disposed: false,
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
    createdTasks,
    clipboardWrites,
    triageCalls,
    demandWindowCalls,
    analyzeCalls,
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

    const repoPickerPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '请选择目标代码仓库'
    );
    assert.ok(repoPickerPatch, 'Should patch card to repo picker');

    const cases = h.db.listRecentCases(5);
    assert.equal(cases.length, 1);
    const caseId = cases[0].case_id;
    assert.equal(cases[0].state, CASE_STATES.PENDING_REPO_SELECT);

    // Click SELECT_REPO
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId,
        repoId: 'repo-ups',
      }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.analyzeCalls[0].repoPath, 'C:\\repos\\ups');

    const analyzingPatch = h.patchedCards.find((p) =>
      JSON.stringify(p.card).includes('⏳ 正在只读分析仓库 6-10k-ups-hv-single...')
    );
    assert.ok(analyzingPatch, 'Should patch card with analyzing progress message');

    const reviewPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '代码分析完成 · 请确认回复'
    );
    assert.ok(reviewPatch, 'Should patch card to reply review card');
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_REPLY_REVIEW);

    // Submit form via action_name (real Feishu Card 2.0 form submit shape without action_value)
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({
        reply_draft: '您好，E03 故障请先检查母线采样电阻分压比。',
      }),
    });

    assert.deepEqual(h.clipboardWrites, ['您好，E03 故障请先检查母线采样电阻分压比。']);
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.COMPLETED);
    const lastPatch = h.patchedCards.at(-1);
    assert.equal(lastPatch.card.header.title.content, '✅ 已复制到剪贴板');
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

    const clarifyPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '需要补充信息'
    );
    assert.ok(clarifyPatch);
    const caseId = h.db.listRecentCases(1)[0].case_id;
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_CLARIFY);

    // Test RERUN_WITH_CONTEXT first
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.sentCards[0].messageId,
      action_name: CARD_ACTIONS.RERUN_WITH_CONTEXT,
      form_value: JSON.stringify({ extra_context: '型号是 VMH CT3K' }),
    });
    assert.equal(h.db.getCase(caseId).state, CASE_STATES.PENDING_REPO_SELECT);

    // Also test COPY_FOLLOWUP on another clarify case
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
    assert.equal(h.db.getCase(case2.case_id).state, CASE_STATES.COMPLETED);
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

    const previewPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '待办任务预览'
    );
    assert.ok(previewPatch);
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
    assert.equal(cases[0].state, CASE_STATES.PENDING_REPO_SELECT);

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
    assert.equal(h.sentCards[1].card.header.title.content, '已加载代码仓库（2）');
    assert.equal(h.sentCards[2].card.header.title.content, '飞书鉴权状态');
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
    assert.equal(cases[0].state, CASE_STATES.PENDING_REPO_SELECT);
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
      if (analyzeCount === 1) {
        assert.equal(repoPath, 'C:\\repos\\ups');
        assert.equal(conversationId, undefined);
      } else if (analyzeCount === 2) {
        // REANALYZE should reuse conversationId
        assert.equal(repoPath, 'C:\\repos\\ups');
        assert.equal(conversationId, 'conv_qa_1');
      } else if (analyzeCount === 3) {
        // SWITCH_REPO -> SELECT_REPO repo-wt must clear agy_conversation_id
        assert.equal(repoPath, 'C:\\repos\\wt');
        assert.equal(conversationId, undefined);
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
      content: '帮我排查下 E03 母线过压故障',
      create_time: '1000',
    });
    await sleep(60);

    const case1 = h.db.listRecentCases(5)[0];
    assert.equal(case1.state, CASE_STATES.ERROR);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({ action: CARD_ACTIONS.REANALYZE, caseId: case1.case_id }),
    });
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_REPO_SELECT);

    // 2. SELECT_REPO -> REANALYZE (reuses conversationId & includes followup_questions) -> SWITCH_REPO -> SELECT_REPO
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: case1.case_id,
        repoId: 'repo-ups',
      }),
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
    assert.equal(h.db.getCase(case1.case_id).state, CASE_STATES.PENDING_REPO_SELECT);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: case1.case_id,
        repoId: 'repo-wt',
      }),
    });
    assert.equal(h.analyzeCalls.length, 3);

    // 3. Overflow CONFIRM_COPY_REPLY: empty reply_draft copies full draft; terminal COMPLETED blocks replay; non-empty note on fresh case combines note
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(h.clipboardWrites[0], longReply);

    // Replaying CONFIRM_COPY_REPLY on COMPLETED case1 must be ignored (no second clipboard write)
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: 'should not replay' }),
    });
    assert.equal(h.clipboardWrites.length, 1);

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
    assert.equal(h.clipboardWrites[1], `${longReply}\n\n补充备注：另请附带固件版本号`);

    // 4. INTENTS.IGNORE triage intent & CARD_ACTIONS.IGNORE button
    await h.orchestrator.handleMessage({
      message_id: 'om_ignore_triage',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '收到谢谢',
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
    assert.equal(flagCase.state, CASE_STATES.PENDING_REPO_SELECT);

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
    const p1 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: flagCase.case_id,
        repoId: 'repo-ups',
      }),
    });
    await sleep(10);
    const p2 = h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      action_value: JSON.stringify({
        action: CARD_ACTIONS.SELECT_REPO,
        caseId: flagCase.case_id,
        repoId: 'repo-ups',
      }),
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
      assert.equal(repoPath, 'C:\\repos\\ups');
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
      content: '张三 E03报错',
      create_time: String(nowMs),
    });

    assert.equal(dwCalls, 2, 'Should elastically fetch page 2 when NEED_MORE_HISTORY is returned');
    const c1 = h.db.listRecentCases(5)[0];
    assert.equal(c1.state, CASE_STATES.PENDING_APPROVAL);
    assert.equal(c1.payload.recommendedRepoId, 'repo-ups');

    const approvalPatch = h.patchedCards.find(
      (p) => p.card.header.title.content === '聊天诉求已提取 · 请确认仓库'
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
      form_value: JSON.stringify({ extra_guidance: '重点检查继电器切换时序' }),
    });

    assert.equal(h.analyzeCalls.length, 1);
    assert.equal(h.db.getCase(c1.case_id).state, CASE_STATES.PENDING_REPLY_REVIEW);
    const reviewPatch = h.patchedCards.at(-1);
    assert.ok(JSON.stringify(reviewPatch.card).includes('UPS_6_10K'));
    assert.ok(JSON.stringify(reviewPatch.card).includes('HIGH'));

    // Confirm copy reply -> clipboard + mobile plain text copy
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: c1.inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(h.clipboardWrites.length, 1);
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
      content: '王',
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
    assert.equal(h.db.getCase(ambigCase.case_id).state, CASE_STATES.PENDING_REPO_SELECT);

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
      content: '无私聊',
    });
    await h.orchestrator.handleMessage({
      message_id: 'om_notfound_1',
      chat_id: 'oc_dm_owner',
      chat_type: 'p2p',
      sender_id: OWNER_ID,
      sender_type: 'user',
      message_type: 'text',
      content: '不存在的人',
    });
    const recentAfterLookup = h.db.listRecentCases(5);
    assert.equal(recentAfterLookup[0].state, CASE_STATES.IGNORED);
    assert.equal(recentAfterLookup[1].state, CASE_STATES.IGNORED);

    // 4. Standalone RECHECK_AUTH card action without caseId works
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: 'om_standalone_auth_card',
      action_value: JSON.stringify({ action: CARD_ACTIONS.RECHECK_AUTH }),
    });
    const authCard = h.sentCards.find((c) => c.card.header.title.content === '飞书鉴权状态');
    assert.ok(authCard, 'RECHECK_AUTH should send auth status card without requiring a caseId');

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
        content: '李四 CAN丢包',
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
        content: '王五',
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
        content: '赵六 母线欠压',
        create_time: String(nowMs + 2000),
      });
      const zhaoCase = h.db.listRecentCases(5).find((x) => x.source_msg_id === 'om_lookup_dedup');
      await h.orchestrator.handleCardAction({
        operator_id: OWNER_ID,
        message_id: zhaoCase.inbox_card_msg_id,
        action_name: CARD_ACTIONS.APPROVE_RECOMMENDED_REPO,
        form_value: JSON.stringify({ extra_guidance: '' }),
      });
      assert.equal(h.analyzeCalls.length, 1);
    } finally {
      await h.cleanup();
    }
  }
});
