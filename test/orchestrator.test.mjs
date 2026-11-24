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

function createTempConfigFile(repos) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-orch-'));
  const filePath = path.join(dir, 'repos.json');
  const payload = {
    ownerOpenId: OWNER_ID,
    appId: 'cli_test_app',
    defaultTasklistGuid: 'tl_default_1',
    flagPoller: { enabled: true, intervalMs: 60000 },
    debounce: { textMs: 15, mediaMs: 25, maxWaitMs: 60 },
    triage: { mode: 'stream', model: 'gemini-3.8-flash-low', timeoutMs: 5000, recycleAfterTurns: 10 },
    codeQa: { model: 'claude-sonnet-5-5-medium', timeoutMs: 5000 },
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
  analyzeHandler,
  mgetHandler,
  listChatHandler,
  listFlagsHandler,
  authStatusHandler,
  createTaskHandler,
  repos,
  withRealFlagPoller = false,
} = {}) {
  const { dir, filePath, config } = createTempConfigFile(repos);
  const db = new CopilotDb(':memory:');
  const uatQueue = new SingleFlightQueue();
  const eventBus = new EventEmitter();
  eventBus.start = () => {};
  eventBus.stop = async () => {};

  const sentCards = [];
  const patchedCards = [];
  const createdTasks = [];
  const clipboardWrites = [];
  const triageCalls = [];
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
    createdTasks,
    clipboardWrites,
    triageCalls,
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
        // SWITCH_REPO -> SELECT_REPO repo-wt
        assert.equal(repoPath, 'C:\\repos\\wt');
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

    // 3. Overflow CONFIRM_COPY_REPLY: empty reply_draft copies full draft; non-empty combines note
    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
      action_name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
      form_value: JSON.stringify({ reply_draft: '' }),
    });
    assert.equal(h.clipboardWrites[0], longReply);

    await h.orchestrator.handleCardAction({
      operator_id: OWNER_ID,
      message_id: h.db.getCase(case1.case_id).inbox_card_msg_id,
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
