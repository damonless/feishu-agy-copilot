import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CopilotDb } from '../src/store/db.mjs';
import { SingleFlightQueue } from '../src/core/locks.mjs';
import {
  LarkCli,
  DEFAULT_LARK_CLI_EXE,
  resolveLarkCliBin,
} from '../src/lark/cli.mjs';
import { FeishuFastPatcher } from '../src/lark/fast-patch.mjs';
import {
  LarkEventBus,
  parseNdjsonLine,
  normalizeSdkMessageEvent,
  normalizeSdkCardActionEvent,
  normalizeSdkBotMenuEvent,
} from '../src/lark/event-bus.mjs';
import {
  extractFeishuDocUrls,
  buildSourceAppLink,
  enrichIncomingBatch,
  getMessagePosition,
  sortMessagesChronologically,
} from '../src/lark/enricher.mjs';
import { FlagPoller } from '../src/lark/flag-poller.mjs';
import {
  buildProgressCard,
  buildTargetPickerCard,
  buildDemandApprovalCard,
  buildClarifyCard,
  buildReplyReviewCard,
  buildTaskPreviewCard,
  buildCompletedCard,
  buildErrorCard,
  buildAuthAlertCard,
  buildColleagueQuickPickerCard,
  buildQuickCodeQaCard,
  buildQuickHandoffCard,
  validateCard2Schema,
  ensureCardWithinSizeLimit,
} from '../src/lark/cards.mjs';
import { CARD_ACTIONS } from '../src/types.mjs';
import { buildTaskIdempotencyKey, createFeishuTask } from '../src/actions/task-writer.mjs';

function createMockDb() {
  const kv = new Map();
  const seen = new Map();
  return {
    kv,
    seen,
    getKv(key) {
      return kv.has(key) ? kv.get(key) : null;
    },
    setKv(key, val) {
      kv.set(key, String(val));
    },
    isMessageSeen(id) {
      return seen.has(id);
    },
    markMessageSeen(id, source = 'test') {
      const isNew = !seen.has(id);
      if (isNew) seen.set(id, source);
      return isNew;
    },
  };
}

function createPassthroughUatQueue() {
  const calls = [];
  return {
    calls,
    async run(fn) {
      calls.push(Date.now());
      return fn();
    },
  };
}

function createFakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.stdinEnded = false;
  const origEnd = child.stdin.end.bind(child.stdin);
  child.stdin.end = (...args) => {
    child.stdinEnded = true;
    return origEnd(...args);
  };
  child.kill = () => {
    child.killed = true;
    queueMicrotask(() => child.emit('close', null, 'SIGTERM'));
    return true;
  };
  return child;
}

// ---------------------------------------------------------------------------
// 1. Cards & Card 2.0 Schema Validation
// ---------------------------------------------------------------------------

test('All 8 card builders pass validateCard2Schema', () => {
  const cards = [
    buildProgressCard({ title: '分析中', stageText: '正在检索仓库...', caseId: 'case_1' }),
    buildClarifyCard({
      caseId: 'case_2',
      summary: '逆变器报故障码 E03',
      missingInfo: ['固件版本', '故障时母线电压'],
      suggestedFollowup: '您好，方便提供下固件版本号和报 E03 时的母线电压吗？',
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_123',
    }),
    buildReplyReviewCard({
      caseId: 'case_4',
      repoLabel: '6-10k-ups-hv-single',
      internalAnalysis: '根因在 `src/fault.c:120` 阈值比较错误。',
      evidenceFiles: ['src/fault.c:110-135', 'include/config.h:42'],
      externalReplyDraft: '您好，经核查代码，E03 故障通常由母线过压保护触发，请检查采样电阻。',
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_123',
    }),
    buildTaskPreviewCard({
      caseId: 'case_5',
      taskDraft: {
        summary: '修复 E03 母线采样滤波阈值',
        description: '核对 ADC 采样分压比并更新阈值',
        due_iso: '2026-11-30',
      },
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_123',
    }),
    buildCompletedCard({
      title: '任务已创建',
      detailMarkdown: '任务编号：T-1001',
      copyableText: '请检查母线电压采样电阻。',
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_123',
    }),
    buildErrorCard({
      caseId: 'case_6',
      title: '分析超时',
      errorMessage: 'agy 执行超过 180 秒',
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_123',
    }),
    buildAuthAlertCard({ message: 'User token expired' }),
  ];

  for (const card of cards) {
    assert.equal(validateCard2Schema(card), true);
    assert.equal(card.schema, '2.0');
  }
});

test('buildReplyReviewCard renders long >900 char externalReplyDraft with full overflow markdown + standalone editable box without copy button', () => {
  const longDraft = '这是一个很长的回复草稿内容。'.repeat(80); // > 900 chars
  assert.ok(longDraft.length > 900);

  const card = buildReplyReviewCard({
    caseId: 'case_overflow',
    repoLabel: 'vmhct6ku',
    internalAnalysis: '内部技术分析',
    evidenceFiles: ['main.c:1-50'],
    externalReplyDraft: longDraft,
    sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_1',
  });

  assert.equal(validateCard2Schema(card), true);
  assert.equal(card.body.elements.some((el) => el.tag === 'form'), false);

  const draftMd = card.body.elements.find(
    (el) => el.tag === 'markdown' && el.content.includes(longDraft)
  );
  assert.ok(draftMd, 'full draft must be rendered in readable markdown block without silent truncation');

  const inputEl = card.body.elements.find((el) => el.tag === 'input' && el.name === 'reply_draft');
  assert.ok(inputEl, 'standalone multiline input must be present');
  assert.equal(inputEl.input_type, 'multiline_text');
  assert.equal(inputEl.default_value, '');
  assert.equal(Object.prototype.hasOwnProperty.call(inputEl, 'required'), false);

  const copyBtn = card.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.CONFIRM_COPY_REPLY
  );
  assert.equal(copyBtn, undefined, 'blue copy button must be removed');
});

test('validateCard2Schema rejects invalid Card 2.0 structures', () => {
  assert.equal(validateCard2Schema(null), false);
  assert.equal(validateCard2Schema({ schema: '1.0', body: { elements: [] } }), false);

  // Nested form inside column_set must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'column_set',
            columns: [
              {
                tag: 'column',
                elements: [
                  {
                    tag: 'form',
                    name: 'bad_nested_form',
                    elements: [],
                  },
                ],
              },
            ],
          },
        ],
      },
    }),
    false
  );

  // Button with behaviors inside form must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'form_with_behaviors',
            elements: [
              {
                tag: 'button',
                name: 'submit_btn',
                form_action_type: 'submit',
                behaviors: [{ type: 'callback', value: { a: 1 } }],
              },
            ],
          },
        ],
      },
    }),
    false
  );

  // Input exceeding 1000 chars default_value must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'form_long_input',
            elements: [
              {
                tag: 'input',
                name: 'inp',
                default_value: 'x'.repeat(1001),
              },
            ],
          },
        ],
      },
    }),
    false
  );
});

// ---------------------------------------------------------------------------
// 2. FlagPoller
// ---------------------------------------------------------------------------

test('FlagPoller cold start fast-forwards and emits nothing, then subsequent tick emits only new unseen flags', async () => {
  const db = createMockDb();
  const uatQueue = createPassthroughUatQueue();
  let callIdx = 0;
  const mockLarkCli = {
    async listFlags({ pageToken }) {
      callIdx += 1;
      if (callIdx === 1) {
        assert.equal(pageToken, undefined);
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              flag_items: [{ item_id: 'om_old_1' }, { item_id: 'om_old_2' }],
              has_more: true,
              page_token: 'tok_page_2',
            },
          },
        };
      }
      if (callIdx === 2) {
        assert.equal(pageToken, 'tok_page_2');
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              flag_items: [{ item_id: 'om_old_3' }],
              has_more: false,
              page_token: 'tok_end_cold',
            },
          },
        };
      }
      assert.equal(pageToken, 'tok_end_cold');
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            flag_items: [{ item_id: 'om_old_3' }, { item_id: 'om_new_4', chat_id: 'oc_9' }],
            messages: [{ message_id: 'om_new_4', chat_id: 'oc_9', content: '请帮忙看看' }],
            has_more: false,
            page_token: 'tok_next',
          },
        },
      };
    },
  };

  const poller = new FlagPoller({ larkCli: mockLarkCli, uatQueue, db });
  const emitted = [];
  poller.on('flag_message', (ev) => emitted.push(ev));

  // Cold start tick
  await poller.tick();
  assert.equal(emitted.length, 0);
  assert.equal(db.getKv('flag_initialized'), '1');
  assert.equal(db.getKv('flag_page_token'), 'tok_end_cold');
  assert.equal(db.isMessageSeen('om_old_1'), true);
  assert.equal(db.isMessageSeen('om_old_2'), true);
  assert.equal(db.isMessageSeen('om_old_3'), true);

  // Subsequent incremental tick
  await poller.tick();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message_id, 'om_new_4');
  assert.equal(emitted[0].chat_id, 'oc_9');
  assert.equal(emitted[0].content, '请帮忙看看');
  assert.equal(db.getKv('flag_page_token'), 'tok_next');
  assert.equal(uatQueue.calls.length, 2);
});

test('FlagPoller handles cold start with zero flags and empty page_token cleanly', async () => {
  const db = createMockDb();
  const uatQueue = createPassthroughUatQueue();
  let tickCount = 0;
  const mockLarkCli = {
    async listFlags() {
      tickCount += 1;
      if (tickCount === 1) {
        return {
          ok: true,
          data: { ok: true, data: { flag_items: [], has_more: false, page_token: '' } },
        };
      }
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            flag_items: [{ item_id: 'om_first_real', chat_id: 'oc_1' }],
            has_more: false,
            page_token: 'tok_1',
          },
        },
      };
    },
  };

  const poller = new FlagPoller({ larkCli: mockLarkCli, uatQueue, db });
  const emitted = [];
  poller.on('flag_message', (ev) => emitted.push(ev));

  await poller.tick();
  assert.equal(emitted.length, 0);
  assert.equal(db.getKv('flag_initialized'), '1');

  await poller.tick();
  assert.equal(emitted.length, 1);
  assert.equal(emitted[0].message_id, 'om_first_real');
});

// ---------------------------------------------------------------------------
// 3. Enricher utilities & enrichIncomingBatch
// ---------------------------------------------------------------------------

test('extractFeishuDocUrls extracts and dedupes /docx/ and /wiki/ URLs', () => {
  const text = `
    请看这个文档：https://company.feishu.cn/docx/Abc123XYZ?from=copy，
    还有知识库（https://company.feishu.cn/wiki/WikiToken99#share-1）。
    重复一次：https://company.feishu.cn/docx/Abc123XYZ?from=copy!
    以及这个非文档链接 https://example.com/foo/bar。
  `;
  const urls = extractFeishuDocUrls(text);
  assert.deepEqual(urls, [
    'https://company.feishu.cn/docx/Abc123XYZ?from=copy',
    'https://company.feishu.cn/wiki/WikiToken99#share-1',
  ]);
  assert.deepEqual(extractFeishuDocUrls(''), []);
  assert.deepEqual(extractFeishuDocUrls(null), []);
});

test('buildSourceAppLink builds p2p and group applinks properly', () => {
  assert.equal(
    buildSourceAppLink({ chatId: 'oc_1', chatType: 'p2p', senderOpenId: 'ou_abc' }),
    'https://applink.feishu.cn/client/chat/open?openId=ou_abc'
  );
  assert.equal(
    buildSourceAppLink({ chatId: 'oc_grp', chatType: 'group', senderOpenId: 'ou_abc' }),
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_grp'
  );
  assert.equal(
    buildSourceAppLink({ chatId: 'oc_fallback', chatType: 'p2p' }),
    'https://applink.feishu.cn/client/chat/open?openChatId=oc_fallback'
  );
  assert.equal(buildSourceAppLink({}), '');
});

test('enrichIncomingBatch unfolds merge_forward, backfills group trailing messages, and truncates doc excerpts', async () => {
  const uatQueue = createPassthroughUatQueue();
  const mgetCalls = [];
  const docCalls = [];

  const mockLarkCli = {
    async mgetMessages(opts) {
      mgetCalls.push(opts);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: opts.messageIds[0],
                msg_type: 'merge_forward',
                content:
                  '合并转发内容：报错日志在 https://x.feishu.cn/docx/Doc1 以及 https://x.feishu.cn/wiki/Doc2 和 https://x.feishu.cn/docx/Doc3',
                resources: [
                  {
                    message_id: opts.messageIds[0],
                    key: 'img_in_mf',
                    type: 'image',
                    local_path: 'lark-im-resources/img_in_mf.png',
                    size_bytes: 2048,
                  },
                ],
              },
            ],
          },
        },
      };
    },
    async listChatMessages({ chatId, pageSize, as }) {
      assert.equal(chatId, 'oc_group_1');
      assert.equal(pageSize, 20);
      assert.equal(as, 'user');
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              // Trailing message from same sender after @Joey
              {
                message_id: 'om_trail_1',
                create_time: '2000',
                sender: { id: 'ou_colleague' },
                msg_type: 'text',
                content: '补充一句：机型是 10kW 高压单相',
              },
              // Different sender -> should be ignored
              {
                message_id: 'om_other_user',
                create_time: '2500',
                sender: { id: 'ou_someone_else' },
                msg_type: 'text',
                content: '无关群聊消息',
              },
              // Earlier message before @Joey -> should be ignored
              {
                message_id: 'om_earlier',
                create_time: '500',
                sender: { id: 'ou_colleague' },
                msg_type: 'text',
                content: '早先的无关消息',
              },
            ],
          },
        },
      };
    },
    async fetchDoc({ url }) {
      docCalls.push(url);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            document: {
              document_id: url.split('/').pop(),
              content: 'A'.repeat(4500),
            },
          },
        },
      };
    },
  };

  const resourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-res-'));
  try {
    const result = await enrichIncomingBatch({
      batch: [
        {
          message_id: 'om_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          sender_id: 'ou_colleague',
          message_type: 'text',
          create_time: '1000',
          content: '@Joey 帮忙看下下面合并转发',
        },
        {
          message_id: 'om_mf_1',
          chat_id: 'oc_group_1',
          chat_type: 'group',
          sender_id: 'ou_colleague',
          message_type: 'merge_forward',
          create_time: '1500',
          content: '[Merge Forward]',
        },
      ],
      larkCli: mockLarkCli,
      uatQueue,
      resourceDir,
    });

    assert.equal(mgetCalls.length, 1);
    assert.deepEqual(mgetCalls[0], {
      messageIds: ['om_mf_1'],
      as: 'bot',
      downloadResources: true,
      cwd: resourceDir,
      maxAttachmentBytes: 15 * 1024 * 1024,
    });

    assert.ok(result.combinedText.includes('@Joey 帮忙看下下面合并转发'));
    assert.ok(result.combinedText.includes('合并转发内容'));
    assert.ok(result.combinedText.includes('补充一句：机型是 10kW 高压单相'));
    assert.ok(result.combinedText.includes('早先的无关消息'));
    assert.equal(result.combinedText.includes('无关群聊消息'), false);
    assert.ok(result.backfilledMessageIds.includes('om_earlier'));
    assert.ok(result.backfilledMessageIds.includes('om_trail_1'));

    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].key, 'img_in_mf');
    assert.equal(
      result.attachments[0].local_path,
      path.resolve(resourceDir, 'lark-im-resources/img_in_mf.png')
    );

    // Max 2 docs, each capped at 4000 chars
    assert.equal(docCalls.length, 2);
    assert.equal(result.docExcerpts.length, 2);
    assert.equal(result.docExcerpts[0].excerpt.length, 4000);
    assert.equal(result.docExcerpts[0].truncated, true);

    assert.equal(
      result.sourceAppLink,
      'https://applink.feishu.cn/client/chat/open?openChatId=oc_group_1'
    );
    assert.equal(result.originalSenderOpenId, 'ou_colleague');
  } finally {
    fs.rmSync(resourceDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. EventBus & parseNdjsonLine
// ---------------------------------------------------------------------------

test('parseNdjsonLine safely parses valid JSON lines and returns null on blank/invalid lines', () => {
  assert.deepEqual(parseNdjsonLine('{"type":"im.message.receive_v1","id":"om_1"}\r\n'), {
    type: 'im.message.receive_v1',
    id: 'om_1',
  });
  assert.equal(parseNdjsonLine(''), null);
  assert.equal(parseNdjsonLine('   \n'), null);
  assert.equal(parseNdjsonLine('{invalid json'), null);
  assert.equal(parseNdjsonLine(null), null);
});

test('LarkEventBus keeps stdin open while running, parses split NDJSON chunks, restarts on crash, and closes stdin on stop()', async () => {
  const spawned = [];
  const spawnFn = (bin, args, opts) => {
    const child = createFakeChild();
    spawned.push({ bin, args, opts, child });
    return child;
  };

  const noopLogger = { info() {}, warn() {}, error() {} };
  const bus = new LarkEventBus({
    binPath: 'mock-lark-cli.exe',
    spawnFn,
    logger: noopLogger,
    backoffMs: [20, 40],
  });

  const messages = [];
  const cardActions = [];
  const readyEvents = [];
  bus.on('message', (m) => messages.push(m));
  bus.on('card_action', (a) => cardActions.push(a));
  bus.on('ready', (r) => readyEvents.push(r));

  bus.start();
  assert.equal(spawned.length, 2);
  assert.deepEqual(spawned[0].args, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot']);
  assert.deepEqual(spawned[1].args, ['event', 'consume', 'card.action.trigger', '--as', 'bot']);

  // CRITICAL INVARIANT: stdin must remain open while running
  assert.equal(spawned[0].child.stdinEnded, false);
  assert.equal(spawned[1].child.stdinEnded, false);
  assert.deepEqual(spawned[0].opts.stdio, ['pipe', 'pipe', 'pipe']);

  spawned[0].child.stderr.write('[event] ready event_key=im.message.receive_v1\n');
  spawned[1].child.stderr.write('[event] ready event_key=card.action.trigger\n');

  // Split JSON line across two chunks
  spawned[0].child.stdout.write('{"message_id":"om_1",');
  spawned[0].child.stdout.write('"content":"hi"}\n');
  spawned[1].child.stdout.write('{"action_tag":"button","message_id":"om_card"}\n');

  await new Promise((r) => setTimeout(r, 15));
  assert.equal(readyEvents.length, 2);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].message_id, 'om_1');
  assert.equal(cardActions.length, 1);
  assert.equal(cardActions[0].action_tag, 'button');

  // Simulate unexpected exit on first consumer -> triggers backoff restart
  spawned[0].child.emit('close', 1, null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawned.length, 3);
  assert.deepEqual(spawned[2].args, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot']);

  // Graceful stop closes stdin on active children
  const stopPromise = bus.stop();
  assert.equal(spawned[1].child.stdinEnded, true);
  assert.equal(spawned[2].child.stdinEnded, true);
  spawned[1].child.emit('close', 0, null);
  spawned[2].child.emit('close', 0, null);
  await stopPromise;
});

// ---------------------------------------------------------------------------
// 5. LarkCli
// ---------------------------------------------------------------------------

test('resolveLarkCliBin resolves Windows binary cleanly', () => {
  assert.equal(resolveLarkCliBin('C:\\custom\\lark-cli.exe'), 'C:\\custom\\lark-cli.exe');
  if (process.platform === 'win32' && fs.existsSync(DEFAULT_LARK_CLI_EXE)) {
    assert.equal(resolveLarkCliBin(), DEFAULT_LARK_CLI_EXE);
  }
});

test('LarkCli builds expected arguments, writes stdin, and parses stdout JSON / non-zero exit', async () => {
  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = createFakeChild();
    const record = { bin, args, opts, stdinData: '' };
    calls.push(record);
    child.stdin.on('data', (chunk) => {
      record.stdinData += chunk.toString('utf8');
    });
    queueMicrotask(() => {
      if (args[0] === 'fail') {
        child.stderr.write('boom');
        child.emit('close', 2, null);
      } else {
        child.stdout.write(JSON.stringify({ ok: true, args }));
        child.emit('close', 0, null);
      }
    });
    return child;
  };

  const cli = new LarkCli({ binPath: 'lark-cli.exe', spawnFn, cwd: 'C:\\proj' });

  const card = { schema: '2.0', body: { elements: [] } };
  const sendRes = await cli.sendInteractiveCard({
    userId: 'ou_owner',
    card,
    idempotencyKey: 'k'.repeat(70),
  });
  assert.equal(sendRes.ok, true);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].stdinData, JSON.stringify(card));
  assert.equal(calls[0].args[calls[0].args.indexOf('--idempotency-key') + 1].length, 50);

  await cli.patchInteractiveCard({ messageId: 'om_card', card });
  assert.equal(calls[1].stdinData, JSON.stringify({ content: JSON.stringify(card) }));

  await cli.mgetMessages({ messageIds: ['om_1'], as: 'bot', downloadResources: true, cwd: 'C:\\res' });
  assert.equal(calls[2].opts.cwd, 'C:\\res');
  assert.ok(calls[2].args.includes('--download-resources'));
  assert.ok(calls[2].args.includes('--no-reactions'));

  await cli.listChatMessages({ chatId: 'oc_1', pageSize: 20, as: 'user' });
  assert.ok(calls[3].args.includes('--order'));
  assert.ok(calls[3].args.includes('desc'));

  await cli.listFlags({ pageToken: 'pt_1', pageSize: 50 });
  assert.ok(calls[4].args.includes('+flag-list'));

  await cli.fetchDoc({ url: 'https://x.feishu.cn/docx/D1' });
  assert.ok(calls[5].args.includes('--doc-format'));

  await cli.createTask({
    assignee: 'ou_owner',
    summary: 'Test task',
    description: 'Desc',
    due: '2026-12-01',
    idempotencyKey: 'task_1',
  });
  assert.ok(calls[6].args.includes('task'));
  assert.ok(calls[6].args.includes('+create'));

  await cli.authStatus();
  assert.deepEqual(calls[7].args, ['auth', 'status', '--json', '--verify']);

  const failRes = await cli.exec(['fail']);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.exitCode, 2);
  assert.equal(failRes.stderr, 'boom');
  assert.ok(failRes.error);
});

// ---------------------------------------------------------------------------
// 6. Edge-Case & Integration Regression Tests
// ---------------------------------------------------------------------------

test('buildTaskPreviewCard aligns form names with task-writer and validateCard2Schema catches stricter form rules', () => {
  const card = buildTaskPreviewCard({
    caseId: 'case_task',
    taskDraft: {
      summary: '修复采样异常',
      description: '详细描述'.repeat(300),
      due: '2026-12-01',
    },
  });
  assert.equal(validateCard2Schema(card), true);
  const form = card.body.elements.find((el) => el.tag === 'form');
  const names = form.elements.map((el) => el.name);
  assert.ok(names.includes('summary'));
  assert.ok(names.includes('description'));
  assert.ok(names.includes('due'));

  // Completed card safely fences triple backticks
  const completed = buildCompletedCard({
    title: '完成',
    copyableText: '请运行:\n```c\nint x = 1;\n```',
  });
  assert.equal(validateCard2Schema(completed), true);
  const md = completed.body.elements.find((el) => el.content.includes('可复制文本'));
  assert.ok(md.content.includes('````text'));

  // Form button without form_action_type must fail validation
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'f_missing_action',
            elements: [{ tag: 'button', name: 'btn_1' }],
          },
        ],
      },
    }),
    false
  );

  // Duplicate form component names must fail validation
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'f_dup',
            elements: [
              { tag: 'input', name: 'dup_name' },
              { tag: 'button', name: 'dup_name', form_action_type: 'submit' },
            ],
          },
        ],
      },
    }),
    false
  );
});

test('FlagPoller integrates with CopilotDb & SingleFlightQueue, skips oc_ chat flags, and preserves page_token', async () => {
  const db = new CopilotDb(':memory:');
  const uatQueue = new SingleFlightQueue();
  let call = 0;
  try {
    const mockLarkCli = {
      async listFlags({ pageToken }) {
        call += 1;
        if (call === 1) {
          return {
            ok: true,
            data: {
              ok: true,
              data: {
                flag_items: [{ item_id: 'oc_chat_flag', item_type: '1', flag_type: '1' }],
                has_more: false,
                page_token: 'tok_saved',
              },
            },
          };
        }
        assert.equal(pageToken, 'tok_saved');
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              flag_items: [
                { item_id: 'oc_chat_flag_2', item_type: '1', flag_type: '1' },
                {
                  item_id: 'omt_thread_1',
                  item_type: '11',
                  flag_type: '1',
                  message: { message_id: 'om_from_thread', chat_id: 'oc_g1', content: 'hi' },
                },
              ],
              has_more: false,
              page_token: '',
            },
          },
        };
      },
    };

    const poller = new FlagPoller({ larkCli: mockLarkCli, uatQueue, db });
    const emitted = [];
    poller.on('flag_message', (ev) => emitted.push(ev));

    await poller.tick();
    assert.equal(emitted.length, 0);
    assert.equal(db.getKv('flag_page_token'), 'tok_saved');

    await poller.tick();
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].message_id, 'om_from_thread');
    assert.equal(emitted[0].chat_id, 'oc_g1');
    // Empty page_token in response must not wipe out tok_saved
    assert.equal(db.getKv('flag_page_token'), 'tok_saved');
  } finally {
    db.close();
  }
});

test('extractFeishuDocUrls strips backticks and enrichIncomingBatch handles minute-truncated listChatMessages timestamps', async () => {
  const urls = extractFeishuDocUrls('请查看 `https://x.feishu.cn/docx/BacktickDoc1`');
  assert.deepEqual(urls, ['https://x.feishu.cn/docx/BacktickDoc1']);

  const atJoeyMs = new Date(2026, 10, 11, 10, 50, 45, 123).getTime();
  const mockLarkCli = {
    async listChatMessages() {
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            // --order desc: newest first, all in minute "2026-11-11 10:50"
            messages: [
              {
                message_id: 'om_same_min_after',
                create_time: '2026-11-11 10:50',
                sender: { id: 'ou_colleague' },
                msg_type: 'text',
                content: '补充日志截图说明',
              },
              {
                message_id: 'om_at_joey',
                create_time: '2026-11-11 10:50',
                sender: { id: 'ou_colleague' },
                msg_type: 'text',
                content: '@Joey 看下这个问题',
              },
              {
                message_id: 'om_same_min_before',
                create_time: '2026-11-11 10:50',
                sender: { id: 'ou_colleague_b' },
                msg_type: 'text',
                content: '10分钟内前序上下文',
              },
              {
                message_id: 'om_too_old_before',
                create_time: '2026-11-11 10:35',
                sender: { id: 'ou_colleague' },
                msg_type: 'text',
                content: '超过10分钟的旧消息',
              },
            ],
          },
        },
      };
    },
    async fetchDoc() {
      // JSON envelope without document.content should NOT fall back to raw JSON stdout
      return {
        ok: true,
        stdout: '{"ok":true,"data":{}}',
        data: { ok: true, data: {} },
      };
    },
  };

  const result = await enrichIncomingBatch({
    batch: [
      {
        message_id: 'om_at_joey',
        chat_id: 'oc_grp',
        chat_type: 'group',
        sender_id: 'ou_colleague',
        message_type: 'text',
        create_time: String(atJoeyMs),
        content: '@Joey 看下这个问题 https://x.feishu.cn/docx/EmptyDoc',
      },
    ],
    larkCli: mockLarkCli,
  });

  assert.ok(result.combinedText.includes('补充日志截图说明'));
  assert.ok(result.combinedText.includes('10分钟内前序上下文'));
  assert.equal(result.combinedText.includes('超过10分钟的旧消息'), false);
  assert.equal(result.docExcerpts.length, 0);
});

test('LarkEventBus handles split multi-byte UTF-8 chunks and stop()+start() overlap safely', async () => {
  const spawned = [];
  const spawnFn = (bin, args, opts) => {
    const child = createFakeChild();
    spawned.push({ bin, args, opts, child });
    return child;
  };
  const bus = new LarkEventBus({
    binPath: 'mock.exe',
    spawnFn,
    logger: { info() {}, warn() {}, error() {} },
    backoffMs: [10, 20],
  });

  const messages = [];
  bus.on('message', (m) => messages.push(m));
  bus.start();

  // Split a 3-byte Chinese UTF-8 character across two stdout Buffer chunks
  const fullBuf = Buffer.from('{"message_id":"om_utf8","content":"你好世界"}\n', 'utf8');
  const splitPoint = fullBuf.indexOf('好') + 1;
  spawned[0].child.stdout.write(fullBuf.subarray(0, splitPoint));
  spawned[0].child.stdout.write(fullBuf.subarray(splitPoint));

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, '你好世界');

  // Stop and immediately restart before old children close -> old child close must not schedule extra restart
  const stopPromise = bus.stop();
  bus.start();
  assert.equal(spawned.length, 4);
  spawned[0].child.emit('close', 0, null);
  spawned[1].child.emit('close', 0, null);
  await stopPromise;

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(spawned.length, 4);

  const finalStop = bus.stop();
  spawned[2].child.emit('close', 0, null);
  spawned[3].child.emit('close', 0, null);
  await finalStop;
});

// ---------------------------------------------------------------------------
// 7. New Cards, Size Enforcement, LarkCli Lookup/PlainText, Enricher Fallback,
//    FlagPoller Page Cap, and TaskWriter Error Checks
// ---------------------------------------------------------------------------

test('New and upgraded Card 2.0 builders pass validateCard2Schema and enforce size limits', () => {
  const targetCard = buildTargetPickerCard({
    caseId: 'case_pick',
    query: '张三',
    candidates: [
      { kind: 'p2p', chatId: 'oc_1', userId: 'ou_1', label: '张三', department: '研发一部' },
      { kind: 'group', chatId: 'oc_2', label: '张三测试群' },
    ],
  });
  assert.equal(validateCard2Schema(targetCard), true);
  assert.ok(
    JSON.stringify(targetCard).includes(CARD_ACTIONS.PICK_LOOKUP_TARGET || 'pick_lookup_target')
  );

  const demandCard = buildDemandApprovalCard({
    caseId: 'case_demand',
    targetLabel: '张三',
    targetKind: 'p2p',
    timeRangeLabel: '2026-11-24 10:00 ~ 10:15',
    messageCount: 6,
    problemSummary: 'E03 告警复现',
    demandSummary: '核查母线过压阈值',
    attachmentsSummary: 'fault.log (已预览)',
    warnings: ['存在大型附件已跳过'],
    recommendedRepo: { id: 'repo-a', label: '6-10k-ups-hv-single' },
    alternativeRepos: [{ id: 'repo-b', label: 'vmhct6ku' }],
    recommendationReason: '提及 10kW 高压单相',
    sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openId=ou_1',
    canLoadMore: true,
  });
  assert.equal(validateCard2Schema(demandCard), true);
  // First screen hides dual inputs by default; both Quick QA and IDE Handoff are shared form-free callbacks
  assert.equal(demandCard.body.elements.some((el) => el.tag === 'form'), false);
  const approveBtn = demandCard.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.APPROVE_RECOMMENDED_REPO
  );
  assert.ok(approveBtn);
  const demandJson = JSON.stringify(demandCard);
  assert.ok(demandJson.includes(CARD_ACTIONS.TOGGLE_APPROVAL_ADVANCED));
  assert.ok(demandJson.includes(CARD_ACTIONS.LOAD_MORE_HISTORY || 'load_more_history'));
  assert.ok(demandJson.includes(CARD_ACTIONS.CONVERT_TO_TASK || 'convert_to_task'));

  // Expanded advanced options renders form_demand_approval with APPLY_APPROVAL_OPTIONS submit
  const demandExpanded = buildDemandApprovalCard({
    caseId: 'case_demand',
    targetLabel: '张三',
    recommendedRepo: { id: 'repo-a', label: '6-10k-ups-hv-single' },
    showAdvancedOptions: true,
  });
  assert.equal(validateCard2Schema(demandExpanded), true);
  const demandForm = demandExpanded.body.elements.find((el) => el.tag === 'form');
  assert.ok(demandForm);
  assert.ok(demandForm.elements.some((el) => el.name === 'extra_guidance'));
  assert.ok(
    demandForm.elements.some(
      (el) =>
        el.tag === 'button' &&
        el.form_action_type === 'submit' &&
        el.name === CARD_ACTIONS.APPLY_APPROVAL_OPTIONS
    )
  );

  // Without recommendedRepo -> no form, still valid Card 2.0
  const demandNoRec = buildDemandApprovalCard({
    caseId: 'case_demand_norec',
    targetLabel: '研发群',
    targetKind: 'group',
    messageCount: 3,
    allRepos: [{ id: 'repo-a', label: '6-10k-ups-hv-single' }],
    canLoadMore: false,
  });
  assert.equal(validateCard2Schema(demandNoRec), true);
  assert.equal(
    demandNoRec.body.elements.some((el) => el.tag === 'form'),
    false
  );

  // TargetPicker (无私聊记录) marking
  const noP2pPicker = buildTargetPickerCard({
    caseId: 'case_nop2p',
    query: '李',
    candidates: [
      { kind: 'p2p', chatId: '', userId: 'ou_1', label: '李无私聊' },
      { kind: 'p2p', chatId: 'oc_2', userId: 'ou_2', label: '李有私聊' },
    ],
    notice: '⚠️ 该同事暂无私聊记录',
  });
  assert.equal(validateCard2Schema(noP2pPicker), true);
  assert.ok(JSON.stringify(noP2pPicker).includes('(无私聊记录)'));
  assert.ok(JSON.stringify(noP2pPicker).includes('该同事暂无私聊记录'));

  // ReplyReview with confidence, checkedMacros, needsMoreInfo, followupQuestions
  const reviewCard = buildReplyReviewCard({
    caseId: 'case_rr',
    repoLabel: 'r1',
    internalAnalysis: '详细分析',
    confidence: 'HIGH',
    checkedMacros: ['ENABLE_OVP_FILTER=1'],
    needsMoreInfo: true,
    followupQuestions: ['请确认主板版本号'],
    externalReplyDraft: '建议检查滤波参数',
  });
  assert.equal(validateCard2Schema(reviewCard), true);
  const rrJson = JSON.stringify(reviewCard);
  assert.ok(rrJson.includes('高把握'));
  assert.equal(rrJson.includes('`HIGH`'), false);
  assert.equal(rrJson.includes('ENABLE_OVP_FILTER=1'), false);
  assert.equal(rrJson.includes('collapsible_panel'), false);
  assert.ok(rrJson.includes('请确认主板版本号'));

  // TaskPreview uses native date_picker + CONVERT_TO_CODE_QA
  const taskCard = buildTaskPreviewCard({
    caseId: 'case_tp',
    taskDraft: { summary: '排查任务', due_iso: '2026-12-15' },
  });
  assert.equal(validateCard2Schema(taskCard), true);
  const taskForm = taskCard.body.elements.find((el) => el.tag === 'form');
  const dueEl = taskForm.elements.find((el) => el.name === 'due');
  assert.equal(dueEl.tag, 'date_picker');
  assert.equal(dueEl.initial_date, '2026-12-15');
  assert.equal(dueEl.placeholder.content, '选择截止日期（可选）');
  assert.ok(JSON.stringify(taskCard).includes(CARD_ACTIONS.CONVERT_TO_CODE_QA || 'convert_to_code_qa'));

  // Clarify & AuthAlert buttons
  const clarify = buildClarifyCard({ caseId: 'case_cl', summary: '信息不足' });
  assert.equal(validateCard2Schema(clarify), true);
  assert.ok(JSON.stringify(clarify).includes(CARD_ACTIONS.CONVERT_TO_CODE_QA || 'convert_to_code_qa'));

  const authCard = buildAuthAlertCard({ message: 'expired' });
  assert.equal(validateCard2Schema(authCard), true);
  assert.ok(JSON.stringify(authCard).includes(CARD_ACTIONS.RECHECK_AUTH || 'recheck_auth'));

  // Card > 30720 bytes fails validateCard2Schema; ensureCardWithinSizeLimit shrinks cleanly
  const hugeCard = buildCompletedCard({
    title: '超大卡片',
    detailMarkdown: '超长正文内容。'.repeat(5000),
  });
  assert.equal(validateCard2Schema(hugeCard), false);
  const shrunk = ensureCardWithinSizeLimit(hugeCard, 29500);
  assert.ok(Buffer.byteLength(JSON.stringify(shrunk), 'utf8') <= 29500);
  assert.equal(validateCard2Schema(shrunk), true);
});

test('LarkCli supports LARK_CLI_BIN, nested data.data.error, searchUsers, searchChats, sendPlainText, and listChatMessages flags', async () => {
  const prevEnv = process.env.LARK_CLI_BIN;
  process.env.LARK_CLI_BIN = 'C:\\env\\lark-cli.exe';
  try {
    assert.equal(resolveLarkCliBin(), 'C:\\env\\lark-cli.exe');
    assert.equal(resolveLarkCliBin('C:\\arg\\lark-cli.exe'), 'C:\\arg\\lark-cli.exe');
  } finally {
    if (prevEnv === undefined) delete process.env.LARK_CLI_BIN;
    else process.env.LARK_CLI_BIN = prevEnv;
  }

  const calls = [];
  const spawnFn = (bin, args, opts) => {
    const child = createFakeChild();
    const rec = { bin, args, opts, stdinData: '' };
    calls.push(rec);
    child.stdin.on('data', (c) => {
      rec.stdinData += c.toString('utf8');
    });
    queueMicrotask(() => {
      if (args.includes('nested_err')) {
        child.stdout.write(JSON.stringify({ ok: true, data: { error: 'nested permission denied' } }));
        child.emit('close', 0, null);
      } else {
        child.stdout.write(JSON.stringify({ ok: true, data: {} }));
        child.emit('close', 0, null);
      }
    });
    return child;
  };

  const cli = new LarkCli({ binPath: 'lark-cli.exe', spawnFn });

  const nestedFail = await cli.exec(['nested_err']);
  assert.equal(nestedFail.ok, false);
  assert.equal(nestedFail.error.message, 'nested permission denied');

  await cli.searchUsers({ query: '张三', hasChatted: true, pageSize: 8 });
  assert.deepEqual(calls[1].args, [
    'contact',
    '+search-user',
    '--as',
    'user',
    '--query',
    '张三',
    '--has-chatted',
    '--page-size',
    '8',
    '--format',
    'json',
  ]);

  await cli.searchChats({ query: '售后群', disableSearchByUser: true, pageSize: 6 });
  assert.deepEqual(calls[2].args, [
    'im',
    '+chat-search',
    '--as',
    'user',
    '--query',
    '售后群',
    '--disable-search-by-user',
    '--search-types',
    'private,public_joined,external',
    '--page-size',
    '6',
    '--format',
    'json',
  ]);

  await cli.sendPlainText({ userId: 'ou_1', text: 'hello world', idempotencyKey: 'k1' });
  assert.equal(calls[3].args.includes('text'), true);
  assert.equal(calls[3].stdinData, JSON.stringify({ text: 'hello world' }));

  await cli.listChatMessages({
    userId: 'ou_col',
    pageToken: 'pt_2',
    noReactions: true,
    pageSize: 25,
    as: 'user',
  });
  assert.ok(calls[4].args.includes('--user-id'));
  assert.ok(calls[4].args.includes('ou_col'));
  assert.ok(calls[4].args.includes('--page-token'));
  assert.ok(calls[4].args.includes('pt_2'));
  assert.ok(calls[4].args.includes('--no-reactions'));
});

test('FlagPoller caps pagination at maxPagesPerTick=5 and unrefs timer', async () => {
  const db = createMockDb();
  const uatQueue = createPassthroughUatQueue();
  let calls = 0;
  const mockCli = {
    async listFlags({ pageToken }) {
      calls += 1;
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            flag_items: [{ item_id: `om_${calls}` }],
            has_more: true,
            page_token: `tok_${calls}`,
          },
        },
      };
    },
  };

  const poller = new FlagPoller({ larkCli: mockCli, uatQueue, db, intervalMs: 60000 });
  await poller.tick();
  assert.equal(calls, 5);
  assert.equal(db.getKv('flag_page_token'), 'tok_5');
  // Cold start did not finish all pages, so flag_initialized stays unset
  assert.equal(db.getKv('flag_initialized'), null);
});

test('enrichIncomingBatch restricts doc URLs, notes sheets/base warnings, chunks mget 50 with user fallback, and extracts file names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-enrich-'));
  try {
    const cFile = path.join(dir, 'sample.c');
    fs.writeFileSync(cFile, 'void init_ovp(void) {}\n', 'utf8');

    const mgetCalls = [];
    const docCalls = [];
    const uatQueue = createPassthroughUatQueue();

    const mockCli = {
      async mgetMessages(opts) {
        mgetCalls.push(opts);
        if (opts.as === 'bot') {
          return { ok: false, error: { message: 'bot not in chat' } };
        }
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: opts.messageIds.map((id, idx) => ({
                message_id: id,
                msg_type: 'file',
                content: idx === 0 ? '<file key="fk_0" name="sample.c"/>' : 'file',
                resources:
                  idx === 0
                    ? [
                        {
                          message_id: id,
                          key: 'fk_0',
                          type: 'file',
                          local_path: 'sample.c',
                        },
                      ]
                    : [],
              })),
            },
          },
        };
      },
      async fetchDoc({ url }) {
        docCalls.push(url);
        return {
          ok: true,
          data: { ok: true, data: { document: { document_id: 'D', content: 'Doc text' } } },
        };
      },
    };

    const batch = [
      {
        message_id: 'om_text',
        chat_id: 'oc_1',
        chat_type: 'p2p',
        sender_id: 'ou_1',
        message_type: 'text',
        create_time: '1000',
        message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_text&position=42',
        content:
          '非飞书 https://example.com/docx/FakeDoc ，表格 https://corp.feishu.cn/sheets/Sht1 ，有效文档 https://corp.feishu.cn/docx/RealDoc1',
      },
      ...Array.from({ length: 52 }, (_, i) => ({
        message_id: `om_f_${i}`,
        chat_id: 'oc_1',
        chat_type: 'p2p',
        sender_id: 'ou_1',
        message_type: 'file',
        create_time: String(2000 + i),
        content: `file ${i}`,
      })),
    ];

    const res = await enrichIncomingBatch({
      batch,
      larkCli: mockCli,
      uatQueue,
      resourceDir: dir,
    });

    // 52 media messages -> 2 chunks (50 + 2), each tried bot then user -> 4 mget calls
    assert.equal(mgetCalls.length, 4);
    assert.equal(mgetCalls[0].as, 'bot');
    assert.equal(mgetCalls[0].messageIds.length, 50);
    assert.equal(mgetCalls[1].as, 'user');
    assert.equal(mgetCalls[1].messageIds.length, 50);
    assert.equal(mgetCalls[2].messageIds.length, 2);
    assert.equal(mgetCalls[3].as, 'user');

    assert.deepEqual(docCalls, ['https://corp.feishu.cn/docx/RealDoc1']);
    assert.ok(res.warnings.some((w) => w.includes('sheets/Sht1')));
    assert.equal(
      res.sourceAppLink,
      'https://applink.feishu.cn/client/message/open?messageId=om_text&position=42'
    );
    assert.ok(
      res.attachmentPreviews.some(
        (p) => p.name === 'sample.c' && p.status === 'previewed' && p.previewText.includes('init_ovp')
      )
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('task-writer keeps 2-arg idempotency compatibility, supports caseId, and checks nested data.data.error', async () => {
  const k2a = buildTaskIdempotencyKey('oc_1', 'om_1');
  const k2b = buildTaskIdempotencyKey('oc_1', 'om_1', '');
  const k3 = buildTaskIdempotencyKey('oc_1', 'om_1', 'case_99');
  assert.equal(k2a, k2b);
  assert.notEqual(k2a, k3);

  const uatQueue = createPassthroughUatQueue();
  const res = await createFeishuTask({
    larkCli: {
      async createTask() {
        return {
          ok: true,
          data: { ok: true, data: { error: 'task quota exceeded' } },
        };
      },
    },
    uatQueue,
    ownerOpenId: 'ou_owner',
    caseData: { chatId: 'oc_1', rootMsgId: 'om_1', case_id: 'case_99' },
    formValues: { summary: '测试任务' },
  });

  assert.equal(res.ok, false);
  assert.equal(res.error.message, 'task quota exceeded');
});

test('LarkCli recovers JSON from noisy stdout with leading/trailing warning or notice lines', async () => {
  const spawnFn = (bin, args) => {
    const child = createFakeChild();
    queueMicrotask(() => {
      if (args.includes('single-line-noisy')) {
        child.stdout.write(
          '[notice] token refreshed silently\n' +
            '{"ok":true,"data":{"users":[{"open_id":"ou_recovered"}]}}\n' +
            '[warn] non-json trailing line\n'
        );
        child.emit('close', 0, null);
      } else if (args.includes('multiline-noisy')) {
        child.stdout.write(
          'Warning: cache miss\n' +
            '{\n' +
            '  "ok": true,\n' +
            '  "data": {\n' +
            '    "recovered": 42\n' +
            '  }\n' +
            '}\n' +
            'Notice: done\n'
        );
        child.emit('close', 0, null);
      } else {
        child.stderr.write('[warn] pre-error\n{"error":"rate limited"}\n');
        child.emit('close', 1, null);
      }
    });
    return child;
  };

  const cli = new LarkCli({ binPath: 'lark-cli.exe', spawnFn });

  const singleRes = await cli.exec(['single-line-noisy']);
  assert.equal(singleRes.ok, true);
  assert.equal(singleRes.data.data.users[0].open_id, 'ou_recovered');

  const multiRes = await cli.exec(['multiline-noisy']);
  assert.equal(multiRes.ok, true);
  assert.equal(multiRes.data.data.recovered, 42);

  const errRes = await cli.exec(['noisy-stderr']);
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error.message, 'rate limited');
});

test('enrichIncomingBatch skips mget pre-download when all message resources exceed maxAttachmentBytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-oversize-'));
  try {
    const smallFile = path.join(dir, 'notes.txt');
    fs.writeFileSync(smallFile, 'bus voltage ok\n', 'utf8');

    const mgetCalls = [];
    const mockCli = {
      async listChatMessages() {
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: [
                {
                  message_id: 'om_anchor',
                  create_time: '2000',
                  sender: { id: 'ou_1' },
                  msg_type: 'file',
                },
                {
                  message_id: 'om_backfill_big',
                  create_time: '1500',
                  sender: { id: 'ou_1' },
                  msg_type: 'file',
                  content: '<file key="fk_bf_big" name="huge.zip"/>',
                  resources: [
                    {
                      message_id: 'om_backfill_big',
                      key: 'fk_bf_big',
                      type: 'file',
                      name: 'huge.zip',
                      size_bytes: 4096,
                    },
                  ],
                },
              ],
            },
          },
        };
      },
      async mgetMessages(opts) {
        mgetCalls.push(opts);
        return {
          ok: true,
          data: {
            ok: true,
            data: {
              messages: opts.messageIds.map((id) => ({
                message_id: id,
                msg_type: 'file',
                content: '<file key="fk_small" name="notes.txt"/>',
                resources: [
                  {
                    message_id: id,
                    key: 'fk_small',
                    type: 'file',
                    local_path: 'notes.txt',
                    size_bytes: 128,
                  },
                ],
              })),
            },
          },
        };
      },
    };

    const res = await enrichIncomingBatch({
      batch: [
        {
          message_id: 'om_anchor',
          chat_id: 'oc_grp_oversize',
          chat_type: 'group',
          sender_id: 'ou_1',
          message_type: 'file',
          create_time: '2000',
          content: '<file key="fk_big" name="dump.bin"/>',
          resources: [
            {
              message_id: 'om_anchor',
              key: 'fk_big',
              type: 'file',
              name: 'dump.bin',
              size_bytes: 2048,
            },
          ],
        },
        {
          message_id: 'om_small',
          chat_id: 'oc_grp_oversize',
          chat_type: 'group',
          sender_id: 'ou_1',
          message_type: 'file',
          create_time: '2100',
          content: '<file key="fk_small" name="notes.txt"/>',
          resources: [
            {
              message_id: 'om_small',
              key: 'fk_small',
              type: 'file',
              name: 'notes.txt',
              size_bytes: 128,
            },
          ],
        },
      ],
      larkCli: mockCli,
      resourceDir: dir,
      maxAttachmentBytes: 1024,
    });

    assert.equal(mgetCalls.length, 1);
    assert.deepEqual(mgetCalls[0].messageIds, ['om_small']);

    const dumpPreview = res.attachmentPreviews.find((p) => p.name === 'dump.bin');
    const hugePreview = res.attachmentPreviews.find((p) => p.name === 'huge.zip');
    assert.equal(dumpPreview?.status, 'skipped_large');
    assert.equal(hugePreview?.status, 'skipped_large');
    assert.ok(
      res.attachmentPreviews.some((p) => p.name === 'notes.txt' && p.status === 'previewed')
    );
    assert.ok(res.warnings.some((w) => w.includes('dump.bin')));
    assert.ok(res.warnings.some((w) => w.includes('huge.zip')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FlagPoller.stop() clears timer and awaits in-flight tick() (bounded by timeout)', async () => {
  const db = createMockDb();
  db.setKv('flag_initialized', '1');
  db.setKv('flag_page_token', 'tok_prev');
  const uatQueue = createPassthroughUatQueue();

  let resolveListFlags;
  let tickEntered;
  const enteredPromise = new Promise((r) => {
    tickEntered = r;
  });

  const mockCli = {
    listFlags() {
      tickEntered();
      return new Promise((resolve) => {
        resolveListFlags = resolve;
      });
    },
  };

  const poller = new FlagPoller({ larkCli: mockCli, uatQueue, db, intervalMs: 60000 });
  const emitted = [];
  poller.on('flag_message', (ev) => emitted.push(ev));

  poller.start();
  await enteredPromise;

  let stopResolved = false;
  const stopPromise = poller.stop().then(() => {
    stopResolved = true;
  });

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(stopResolved, false, 'stop() must wait for in-flight tick()');

  resolveListFlags({
    ok: true,
    data: {
      ok: true,
      data: {
        flag_items: [{ item_id: 'om_inflight', chat_id: 'oc_1' }],
        has_more: false,
        page_token: 'tok_done',
      },
    },
  });

  await stopPromise;
  assert.equal(stopResolved, true);
  assert.equal(poller._tickPromise, null);
  assert.equal(poller._timer, null);
  assert.equal(emitted.length, 1);
  assert.equal(db.getKv('flag_page_token'), 'tok_done');

  // Verify bounded timeout when a tick hangs indefinitely
  const hangingCli = {
    listFlags() {
      return new Promise(() => {});
    },
  };
  const hangingPoller = new FlagPoller({
    larkCli: hangingCli,
    uatQueue: createPassthroughUatQueue(),
    db: createMockDb(),
    intervalMs: 60000,
  });
  hangingPoller.start();
  const t0 = Date.now();
  await hangingPoller.stop({ timeoutMs: 30 });
  assert.ok(Date.now() - t0 < 1000, 'stop() must bound wait by timeout');
});

test('Cards render sourceLabel provenance without 36-char Case UUID noise and enforce terminal colors', () => {
  const progressCard = buildProgressCard({
    title: '正在处理新消息',
    stageText: '⏳ 正在拉取消息上下文...',
    caseId: 'case_src_1',
    sourceLabel: '群聊 @Joey：张三',
  });
  assert.equal(validateCard2Schema(progressCard), true);
  assert.equal(progressCard.header.subtitle.content, '群聊 @Joey：张三');
  assert.equal(progressCard.body.elements[0].content, '⏳ 正在拉取消息上下文...');
  assert.equal(JSON.stringify(progressCard).includes('Case: case_src_1'), false);

  const errorCard = buildErrorCard({
    caseId: 'case_src_3',
    title: '分析失败',
    errorMessage: '处理超时',
    sourceLabel: '私聊合并转发',
  });
  assert.equal(validateCard2Schema(errorCard), true);
  assert.equal(errorCard.header.subtitle.content, '私聊合并转发');
  assert.ok(errorCard.body.elements[0].content.startsWith('**异常说明**'));
  assert.equal(JSON.stringify(errorCard).includes('Case: case_src_3'), false);

  const noDemandCard = buildCompletedCard({
    title: '未发现待处理的有效需求',
    detailMarkdown: '近期聊天仅日常寒暄。',
    sourceLabel: '查找：张峰（2026-11-24 10:49 ~ 10:51）',
    tagText: '无结果',
    template: 'orange',
  });
  assert.equal(validateCard2Schema(noDemandCard), true);
  assert.equal(noDemandCard.header.template, 'orange');
  assert.equal(noDemandCard.header.subtitle.content, '查找：张峰（2026-11-24 10:49 ~ 10:51）');
  assert.equal(noDemandCard.header.text_tag_list[0].text.content, '无结果');
  assert.equal(noDemandCard.body.elements[0].content, '近期聊天仅日常寒暄。');

  // Whitespace sourceLabel is ignored cleanly without dangling Case UUID
  const wsProgress = buildProgressCard({
    title: '处理中',
    stageText: '步骤 1',
    caseId: 'case_ws',
    sourceLabel: '   ',
  });
  assert.equal(validateCard2Schema(wsProgress), true);
  assert.equal(wsProgress.header.subtitle, undefined);
  assert.equal(wsProgress.body.elements[0].content, '步骤 1');

  const noCaseErr = buildErrorCard({
    title: '异常',
    errorMessage: '网络超时',
    sourceLabel: '   ',
  });
  assert.equal(validateCard2Schema(noCaseErr), true);
  assert.equal(noCaseErr.header.subtitle, undefined);
  assert.equal(noCaseErr.body.elements.length, 1);

  const sourceOnlyCompleted = buildCompletedCard({
    title: '完成',
    sourceLabel: '私聊转发',
    undoIgnoreCaseId: 'case_undo_1',
    tagText: '已忽略',
    template: 'grey',
  });
  assert.equal(validateCard2Schema(sourceOnlyCompleted), true);
  assert.equal(sourceOnlyCompleted.header.subtitle.content, '私聊转发');
  assert.equal(sourceOnlyCompleted.header.template, 'grey');
  assert.ok(JSON.stringify(sourceOnlyCompleted).includes(CARD_ACTIONS.UNDO_IGNORE));
});

test('validateCard2Schema validates select_static option uniqueness and initial_option matching', () => {
  const validSelectCard = {
    schema: '2.0',
    body: {
      elements: [
        {
          tag: 'form',
          name: 'f_select_ok',
          elements: [
            {
              tag: 'select_static',
              name: 'branch_select',
              initial_option: 'refs/remotes/origin/main',
              options: [
                { text: { tag: 'plain_text', content: 'origin/main' }, value: 'refs/remotes/origin/main' },
                { text: { tag: 'plain_text', content: 'origin/Dev_zy' }, value: 'refs/remotes/origin/Dev_zy' },
              ],
            },
            {
              tag: 'button',
              name: 'submit_ok',
              form_action_type: 'submit',
            },
          ],
        },
      ],
    },
  };
  assert.equal(validateCard2Schema(validSelectCard), true);

  // Duplicate option values must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'f_select_dup',
            elements: [
              {
                tag: 'select_static',
                name: 'branch_select',
                options: [
                  { text: { tag: 'plain_text', content: 'A' }, value: 'dup_val' },
                  { text: { tag: 'plain_text', content: 'B' }, value: 'dup_val' },
                ],
              },
            ],
          },
        ],
      },
    }),
    false
  );

  // initial_option not present in options must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'f_select_bad_init',
            elements: [
              {
                tag: 'select_static',
                name: 'branch_select',
                initial_option: 'refs/remotes/origin/missing',
                options: [
                  { text: { tag: 'plain_text', content: 'origin/main' }, value: 'refs/remotes/origin/main' },
                ],
              },
            ],
          },
        ],
      },
    }),
    false
  );

  // Empty option text or empty value must fail
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'form',
            name: 'f_select_empty_opt',
            elements: [
              {
                tag: 'select_static',
                name: 'branch_select',
                options: [{ text: { tag: 'plain_text', content: '' }, value: 'v1' }],
              },
            ],
          },
        ],
      },
    }),
    false
  );
});

test('buildDemandApprovalCard supports unified platform switcher, branch select/input, branchNotice, and Triage sourceLabel mode', () => {
  const repos = [
    { id: 'p1', label: 'Platform 1' },
    { id: 'p2', label: 'Platform 2' },
    { id: 'p3', label: 'Platform 3' },
    { id: 'p4', label: 'Platform 4' },
    { id: 'p5', label: 'Platform 5' },
  ];

  // 1. Preselected branch + 5 platforms + selectedRepo overriding recommendedRepo + branchNotice
  const preselected = buildDemandApprovalCard({
    caseId: 'case_u1',
    targetLabel: '张工',
    targetKind: 'p2p',
    messageCount: 4,
    problemSummary: 'E08 过压',
    demandSummary: '核查阈值',
    recommendedRepo: repos[0],
    selectedRepo: repos[1],
    recommendationReason: '初步匹配 Platform 1',
    allRepos: repos,
    branchOptions: [
      { text: 'origin/Dev_zy (2026-11-24)', value: 'refs/remotes/origin/Dev_zy' },
      { text: 'origin/main (2026-11-20)', value: 'refs/remotes/origin/main' },
    ],
    selectedBranchRef: 'refs/remotes/origin/Dev_zy',
    branchNotice: '⚠️ 未找到分支 `Dev_missing`，请重新选择。',
    canLoadMore: true,
  });
  assert.equal(validateCard2Schema(preselected), true);
  assert.equal(preselected.header.title.content, '聊天诉求已提取 · 请确认仓库与分支');

  const preJson = JSON.stringify(preselected);
  assert.equal(preJson.includes('[推荐]'), false);
  assert.equal(preJson.includes('推荐仓库'), false);
  assert.ok(preJson.includes('当前选中仓库'));
  assert.ok(preJson.includes('Platform 2'));

  const platformRow = preselected.body.elements.find(
    (el) =>
      el.tag === 'column_set' &&
      el.columns.some((c) => c.elements[0]?.behaviors?.[0]?.value?.action === CARD_ACTIONS.SELECT_REPO)
  );
  assert.equal(platformRow.columns.length, 5);
  assert.equal(platformRow.columns[0].elements[0].type, 'default');
  assert.equal(platformRow.columns[1].elements[0].type, 'primary_filled');

  const noticeIdx = preselected.body.elements.findIndex(
    (el) => el.tag === 'markdown' && el.content.includes('Dev_missing')
  );
  const selectIdx = preselected.body.elements.findIndex((el) => el.tag === 'select_static');
  assert.ok(noticeIdx > 0 && selectIdx > noticeIdx);

  const selectEl = preselected.body.elements[selectIdx];
  assert.ok(selectEl);
  assert.equal(selectEl.name, 'branch_select');
  assert.equal(selectEl.initial_option, 'refs/remotes/origin/Dev_zy');
  assert.equal(selectEl.behaviors?.[0]?.value?.action, CARD_ACTIONS.SELECT_BRANCH);
  assert.equal(selectEl.behaviors?.[0]?.value?.repoId, 'p2');

  // Collapsed by default: no form on initial screen; both Quick QA and IDE Handoff are form-free callbacks
  assert.equal(preselected.body.elements.some((el) => el.tag === 'form'), false);
  const quickQaBtn = preselected.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.APPROVE_RECOMMENDED_REPO
  );
  assert.ok(quickQaBtn);
  assert.equal(quickQaBtn.text.content, '⚡ 快速查代码（~1-3分钟）：Platform 2');
  assert.equal(quickQaBtn.behaviors?.[0]?.value?.repoId, 'p2');

  const handoffBtn = preselected.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.HANDOFF_DEEP_QA
  );
  assert.ok(handoffBtn);
  assert.equal(handoffBtn.tag, 'button');
  assert.equal(handoffBtn.text.content, '🚀 转本机 IDE 深度排查：Platform 2');
  assert.equal(handoffBtn.width, 'fill');
  assert.equal(handoffBtn.behaviors?.[0]?.type, 'callback');
  assert.equal(handoffBtn.behaviors?.[0]?.value?.repoId, 'p2');

  // Footer should not have standalone SWITCH_REPO button
  assert.equal(preJson.includes(`"action":"${CARD_ACTIONS.SWITCH_REPO}"`), false);

  // 2. Unselected branch + deduplicated & capped (>20) branchOptions + branchInputDefault auto-expands form
  const manyBranches = Array.from({ length: 25 }, (_, i) => ({
    label: `origin/br_${i}`,
    value: i === 2 ? 'refs/remotes/origin/br_0' : `refs/remotes/origin/br_${i}`,
  }));
  const unselected = buildDemandApprovalCard({
    caseId: 'case_u2',
    sourceLabel: '群聊 @Joey：李四',
    demandSummary: '排查天科纳能分支 MPPT 波动',
    recommendedRepo: repos[0],
    allRepos: repos,
    branchOptions: manyBranches,
    selectedBranchRef: 'refs/remotes/origin/not_in_top_20',
    branchInputDefault: '天科纳能',
  });
  assert.equal(validateCard2Schema(unselected), true);
  assert.equal(unselected.header.title.content, '请确认目标仓库与分支');
  assert.equal(unselected.header.subtitle.content, '群聊 @Joey：李四');
  // problemSummary === '' && demandSummary non-empty -> omits empty 问题背景 block
  assert.equal(
    unselected.body.elements.some((el) => el.tag === 'markdown' && el.content.includes('**问题背景**')),
    false
  );
  const unselForm = unselected.body.elements.find((el) => el.tag === 'form');
  assert.ok(unselForm);
  const unselSelect = unselected.body.elements.find((el) => el.tag === 'select_static');
  assert.equal(unselSelect.options.length, 20);
  assert.equal(unselSelect.initial_option, undefined);
  assert.equal(unselSelect.required, undefined);
  assert.equal(
    validateCard2Schema({
      schema: '2.0',
      body: {
        elements: [{ ...unselSelect, required: false }],
      },
    }),
    false
  );
  const unselInput = unselForm.elements.find((el) => el.name === 'branch_input');
  assert.equal(unselInput.default_value, '天科纳能');
  const submitButtons = unselForm.elements.filter((el) => el.tag === 'button' && el.form_action_type === 'submit');
  assert.equal(submitButtons.length, 1);
  assert.equal(submitButtons[0].name, CARD_ACTIONS.APPLY_APPROVAL_OPTIONS);

  // 3. No selected repo -> no form, prompt shown
  const noPlatform = buildDemandApprovalCard({
    caseId: 'case_u3',
    sourceLabel: '私聊转发',
    demandSummary: '需人工选仓库',
    allRepos: repos,
  });
  assert.equal(validateCard2Schema(noPlatform), true);
  assert.equal(
    noPlatform.body.elements.some((el) => el.tag === 'form'),
    false
  );
  assert.ok(JSON.stringify(noPlatform).includes('请先点击上方目标仓库按钮'));
});

test('buildReplyReviewCard omits commitSha, evidence/macros panel, blue copy button, uses standalone editable box, and handles empty draft boundary', () => {
  const card = buildReplyReviewCard({
    caseId: 'case_rr_branch',
    repoLabel: '6-10k-ups-hv-single',
    branchLabel: 'origin/Dev_zy',
    commitSha: '1234567890abcdef',
    confidence: 'HIGH',
    internalAnalysis: '过压保护阈值已核实为 600V。',
    evidenceFiles: ['src/ovp.c:80-110'],
    checkedMacros: ['ENABLE_OVP_600V'],
    externalReplyDraft: '经核查，该分支过压阈值为 600V。',
  });

  assert.equal(validateCard2Schema(card), true);
  assert.equal(
    card.body.elements[0].content,
    '**目标仓库**：`6-10k-ups-hv-single`  |  **分支**：`origin/Dev_zy`  |  **把握度**：`高把握`'
  );
  assert.equal(card.body.elements.some((el) => el.tag === 'collapsible_panel'), false);
  assert.equal(card.body.elements.some((el) => el.tag === 'form'), false);

  const replyInput = card.body.elements.find((el) => el.tag === 'input' && el.name === 'reply_draft');
  assert.ok(replyInput, 'must render standalone editable multiline input for non-empty draft');
  assert.equal(replyInput.input_type, 'multiline_text');
  assert.equal(replyInput.label.content, '拟对外回复草稿（可直接编辑后复制）');
  assert.equal(replyInput.default_value, '经核查，该分支过压阈值为 600V。');
  assert.equal(Object.prototype.hasOwnProperty.call(replyInput, 'required'), false);

  const json = JSON.stringify(card);
  assert.equal(json.includes('src/ovp.c:80-110'), false);
  assert.equal(json.includes('ENABLE_OVP_600V'), false);
  assert.equal(json.includes('1234567'), false);
  assert.equal(json.includes('📋 获取可复制回复'), false);
  assert.equal(json.includes(`"action":"${CARD_ACTIONS.CONFIRM_COPY_REPLY}"`), false);
  assert.ok(json.includes('切换仓库/分支'));
  assert.ok(json.includes(`"action":"${CARD_ACTIONS.SWITCH_REPO}"`));
  assert.ok(json.includes(`"action":"${CARD_ACTIONS.HANDOFF_DEEP_QA}"`));
  assert.equal(json.includes(`"action":"${CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY}"`), false);

  // Empty externalReplyDraft hides draft box + promotes IDE handoff to primary_filled
  const emptyDraftCard = buildReplyReviewCard({
    caseId: 'case_rr_empty',
    repoLabel: '6-10k-ups-hv-single',
    internalAnalysis: '快速查代码未能定位到飞行时间相关配置。',
    externalReplyDraft: '',
    showHandoffButton: true,
  });
  assert.equal(validateCard2Schema(emptyDraftCard), true);
  assert.equal(emptyDraftCard.body.elements.some((el) => el.tag === 'input'), false);
  const emptyJson = JSON.stringify(emptyDraftCard);
  assert.equal(emptyJson.includes('拟对外回复草稿'), false);
  assert.equal(emptyJson.includes(`"action":"${CARD_ACTIONS.CONFIRM_COPY_REPLY}"`), false);
  assert.ok(emptyJson.includes('快速查代码边界提示'));
  const primaryHandoff = emptyDraftCard.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.HANDOFF_DEEP_QA
  );
  assert.ok(primaryHandoff);
  assert.equal(primaryHandoff.type, 'primary_filled');
});

test('getMessagePosition and sortMessagesChronologically handle positions, indexOrderMap, auto order, and ties', () => {
  assert.equal(getMessagePosition({ message_position: 1106 }), 1106);
  assert.equal(getMessagePosition({ position: '0' }), 0);
  assert.equal(
    getMessagePosition({
      message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_1&position=42',
    }),
    42
  );
  assert.equal(getMessagePosition({ message_position: -1, position: 'abc' }), null);
  assert.equal(getMessagePosition(null), null);

  // Cross-chat messages with positions should NOT compare positions across different chat_ids
  const crossChat = [
    { message_id: 'b', chat_id: 'oc_2', message_position: 1, create_time: '2026-11-24 16:16' },
    { message_id: 'a', chat_id: 'oc_1', message_position: 99, create_time: '2026-11-24 16:15' },
  ];
  assert.deepEqual(
    sortMessagesChronologically(crossChat).map((m) => m.message_id),
    ['a', 'b']
  );

  // Same-chat positions break same-minute ties even without indexOrderMap
  const original = [
    { message_id: 'm3', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 3 },
    null,
    { message_id: 'm1', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 1 },
    { message_id: 'm2', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 2 },
  ];
  const sorted = sortMessagesChronologically(original, { sourceOrder: 'auto' });
  assert.deepEqual(
    sorted.map((m) => m.message_id),
    ['m1', 'm2', 'm3']
  );
  // Pure & non-mutating
  assert.equal(original.length, 4);
  assert.equal(original[0].message_id, 'm3');

  // Auto detects descending multi-minute list and flips same-minute ties via desc
  const autoDesc = [
    { message_id: 'late', create_time: '2026-11-24 16:20' },
    { message_id: 'same_b', create_time: '2026-11-24 16:15' },
    { message_id: 'same_a', create_time: '2026-11-24 16:15' },
    { message_id: 'early', create_time: '2026-11-24 16:10' },
  ];
  assert.deepEqual(
    sortMessagesChronologically(autoDesc, { sourceOrder: 'auto' }).map((m) => m.message_id),
    ['early', 'same_a', 'same_b', 'late']
  );

  // indexOrderMap takes precedence over timestamps
  const indexOrderMap = new Map([
    ['newest', 0],
    ['middle', 1],
    ['oldest', 2],
  ]);
  assert.deepEqual(
    sortMessagesChronologically(
      [
        { message_id: 'middle', create_time: '2026-11-24 16:15' },
        { message_id: 'newest', create_time: '2026-11-24 16:15' },
        { message_id: 'oldest', create_time: '2026-11-24 16:15' },
      ],
      { indexOrderMap }
    ).map((m) => m.message_id),
    ['oldest', 'middle', 'newest']
  );
});

test('enrichIncomingBatch sorts mixed ms-precision anchor + same-minute --order desc backfill strictly chronologically', async () => {
  const uatQueue = createPassthroughUatQueue();
  // Anchor arrives from event-bus at 2026-11-24 16:15:30 local/UTC ms
  const anchorMs = Date.parse('2026-11-24T16:15:30');
  const mockLarkCli = {
    async mgetMessages({ messageIds }) {
      // Simulate mgetMessages returning minute-precision timestamp without message_position
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: messageIds.map((id) => ({
              message_id: id,
              msg_type: 'image',
              create_time: '2026-11-24 16:15',
              content: id === 'om_prec_img' ? '[前置图片]' : '[后置图片]',
            })),
          },
        },
      };
    },
    async listChatMessages() {
      // Case A: listChatMessages returns minute-precision without message_position, --order desc
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_trail_text',
                create_time: '2026-11-24 16:15',
                sender: { id: 'ou_col' },
                msg_type: 'text',
                content: '软启时间是多少来着',
              },
              {
                message_id: 'om_anchor',
                create_time: '2026-11-24 16:15',
                sender: { id: 'ou_col' },
                msg_type: 'text',
                content: '@Joey 帮忙看下',
              },
              {
                message_id: 'om_prec_img',
                create_time: '2026-11-24 16:15',
                sender: { id: 'ou_col' },
                msg_type: 'image',
                content: '',
              },
              {
                message_id: 'om_prec_old',
                create_time: '2026-11-24 16:15',
                sender: { id: 'ou_other' },
                msg_type: 'text',
                content: '没事 不用了',
              },
            ],
          },
        },
      };
    },
  };

  const resWithoutPos = await enrichIncomingBatch({
    batch: [
      {
        message_id: 'om_anchor',
        chat_id: 'oc_grp_same_min',
        chat_type: 'group',
        sender_id: 'ou_col',
        message_type: 'text',
        create_time: String(anchorMs),
        content: '@Joey 帮忙看下',
      },
    ],
    larkCli: mockLarkCli,
    uatQueue,
  });

  assert.deepEqual(
    resWithoutPos.rawMessages.map((m) => m.message_id),
    ['om_prec_old', 'om_prec_img', 'om_anchor', 'om_trail_text']
  );

  // Case B: with message_position preserved across mgetMessages
  const mockLarkCliWithPos = {
    ...mockLarkCli,
    async listChatMessages() {
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_trail_text',
                chat_id: 'oc_grp_same_min',
                create_time: '2026-11-24 16:15',
                message_position: 1106,
                sender: { id: 'ou_col' },
                msg_type: 'text',
                content: '软启时间是多少来着',
              },
              {
                message_id: 'om_anchor',
                chat_id: 'oc_grp_same_min',
                create_time: '2026-11-24 16:15',
                message_position: 1105,
                sender: { id: 'ou_col' },
                msg_type: 'text',
                content: '@Joey 帮忙看下',
              },
              {
                message_id: 'om_prec_img',
                chat_id: 'oc_grp_same_min',
                create_time: '2026-11-24 16:15',
                message_position: 1104,
                sender: { id: 'ou_col' },
                msg_type: 'image',
                content: '',
              },
            ],
          },
        },
      };
    },
  };

  const resWithPos = await enrichIncomingBatch({
    batch: [
      {
        message_id: 'om_anchor',
        chat_id: 'oc_grp_same_min',
        chat_type: 'group',
        sender_id: 'ou_col',
        message_type: 'text',
        create_time: String(anchorMs),
        message_position: 1105,
        content: '@Joey 帮忙看下',
      },
    ],
    larkCli: mockLarkCliWithPos,
    uatQueue,
  });

  assert.deepEqual(
    resWithPos.rawMessages.map((m) => m.message_id),
    ['om_prec_img', 'om_anchor', 'om_trail_text']
  );
  assert.equal(resWithPos.rawMessages[0].message_position, 1104);
});

test('sortMessagesChronologically enforces strict weak ordering across mixed chat_ids and empty chat_id', () => {
  // 1. Same timestamp across two distinct chat_ids + empty chat_id, all with message_position
  const sameTimeMixedChats = [
    { message_id: 'oc2_p2', chat_id: 'oc_2', create_time: '2026-11-24 16:15', message_position: 2 },
    { message_id: 'empty_p99', chat_id: '', create_time: '2026-11-24 16:15', message_position: 99 },
    { message_id: 'oc1_p10', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 10 },
    { message_id: 'oc1_p5', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 5 },
    { message_id: 'oc2_p1', chat_id: 'oc_2', create_time: '2026-11-24 16:15', message_position: 1 },
  ];

  // Deterministic & permutation-invariant across all rotated/reversed/shuffled permutations
  const sameTimeExpected = ['empty_p99', 'oc1_p5', 'oc1_p10', 'oc2_p1', 'oc2_p2'];
  for (let shift = 0; shift < sameTimeMixedChats.length; shift += 1) {
    const rotated = [
      ...sameTimeMixedChats.slice(shift),
      ...sameTimeMixedChats.slice(0, shift),
    ];
    assert.deepEqual(
      sortMessagesChronologically(rotated).map((m) => m.message_id),
      sameTimeExpected
    );
    assert.deepEqual(
      sortMessagesChronologically([...rotated].reverse()).map((m) => m.message_id),
      sameTimeExpected
    );
  }

  // 2. Mixed timestamps + two distinct chat_ids + empty chat_id + message_position
  const mixedTimeAndChats = [
    { message_id: 't16_oc2_p1', chat_id: 'oc_2', create_time: '2026-11-24 16:16', message_position: 1 },
    { message_id: 't15_oc1_p20', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 20 },
    { message_id: 't15_empty_p1', chat_id: '', create_time: '2026-11-24 16:15', message_position: 1 },
    { message_id: 't15_oc1_p10', chat_id: 'oc_1', create_time: '2026-11-24 16:15', message_position: 10 },
    { message_id: 't14_oc2_p500', chat_id: 'oc_2', create_time: '2026-11-24 16:14', message_position: 500 },
  ];

  const mixedExpected = ['t14_oc2_p500', 't15_empty_p1', 't15_oc1_p10', 't15_oc1_p20', 't16_oc2_p1'];
  for (let shift = 0; shift < mixedTimeAndChats.length; shift += 1) {
    const rotated = [
      ...mixedTimeAndChats.slice(shift),
      ...mixedTimeAndChats.slice(0, shift),
    ];
    assert.deepEqual(
      sortMessagesChronologically(rotated, { sourceOrder: 'asc' }).map((m) => m.message_id),
      mixedExpected
    );
    assert.deepEqual(
      sortMessagesChronologically([...rotated].reverse(), { sourceOrder: 'desc' }).map((m) => m.message_id),
      mixedExpected
    );
    assert.deepEqual(
      sortMessagesChronologically(rotated, { sourceOrder: 'auto' }).map((m) => m.message_id),
      mixedExpected
    );
  }
});

// ---------------------------------------------------------------------------
// 8. FeishuFastPatcher, LarkCli fastPatch fallback, and Dual-Track / Cancel Cards
// ---------------------------------------------------------------------------

test('FeishuFastPatcher caches token, deduplicates concurrent refresh, retries once on 401/expired code, and never leaks secrets', async () => {
  const unconfigured = new FeishuFastPatcher({ appId: 'cli_only' });
  assert.equal(unconfigured.isEnabled(), false);
  const unconfRes = await unconfigured.patchInteractiveCard({ messageId: 'om_1', card: {} });
  assert.equal(unconfRes.ok, false);
  assert.equal(unconfRes.error.type, 'not_configured');

  const secret = 'sec_super_secret_987654';
  let tokenCalls = 0;
  let patchCalls = 0;
  const seenRequests = [];

  const patcher = new FeishuFastPatcher({
    appId: 'cli_app_1',
    appSecret: secret,
    baseUrl: 'https://open.feishu.cn/',
    fetchFn: async (url, init) => {
      seenRequests.push({ url, init });
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              code: 0,
              tenant_access_token: `t-tok-${tokenCalls}`,
              expire: 7200,
            };
          },
        };
      }
      patchCalls += 1;
      // First patch rejects with expired token code 99991663 -> should trigger single forceRefresh retry
      if (patchCalls === 1) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: 99991663, msg: 'token expired' };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: 0, msg: 'success', data: { message_id: 'om_a/b' } };
        },
      };
    },
  });

  assert.equal(patcher.isEnabled(), true);

  // Concurrent getTenantAccessToken shares single HTTP request
  const [t1, t2, t3] = await Promise.all([
    patcher.getTenantAccessToken(),
    patcher.getTenantAccessToken(),
    patcher.getTenantAccessToken(),
  ]);
  assert.equal(t1, 't-tok-1');
  assert.equal(t2, 't-tok-1');
  assert.equal(t3, 't-tok-1');
  assert.equal(tokenCalls, 1);

  // Cached token reused when not near expiry
  assert.equal(await patcher.getTenantAccessToken(), 't-tok-1');
  assert.equal(tokenCalls, 1);

  // Near-expiry (< 300s left) triggers refresh
  patcher._expiresAtMs = Date.now() + 250_000;
  assert.equal(await patcher.getTenantAccessToken(), 't-tok-2');
  assert.equal(tokenCalls, 2);

  // patchInteractiveCard retries once on 99991663 and encodes messageId
  const card = { schema: '2.0', body: { elements: [] } };
  const patchRes = await patcher.patchInteractiveCard({ messageId: 'om_a/b', card });
  assert.equal(patchRes.ok, true);
  assert.equal(patchRes.transport, 'fast_http');
  assert.equal(patchRes.exitCode, 0);
  assert.equal(tokenCalls, 3);
  assert.equal(patchCalls, 2);
  const lastReq = seenRequests[seenRequests.length - 1];
  assert.equal(lastReq.url, 'https://open.feishu.cn/open-apis/im/v1/messages/om_a%2Fb');
  assert.equal(lastReq.init.method, 'PATCH');
  assert.equal(lastReq.init.headers.Authorization, 'Bearer t-tok-3');
  assert.equal(lastReq.init.body, JSON.stringify({ content: JSON.stringify(card) }));

  // Verify 401 also retries at most ONCE and error never leaks secret or token
  let auth401PatchCount = 0;
  const failingPatcher = new FeishuFastPatcher({
    appId: 'cli_app_2',
    appSecret: secret,
    fetchFn: async (url) => {
      if (url.includes('tenant_access_token')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: 0, tenant_access_token: 't-secret-token-xyz', expire: 7200 };
          },
        };
      }
      auth401PatchCount += 1;
      return {
        ok: false,
        status: 401,
        async json() {
          return {
            code: 99991661,
            msg: `bad auth ${secret} with t-secret-token-xyz`,
          };
        },
      };
    },
  });
  const failRes = await failingPatcher.patchInteractiveCard({ messageId: 'om_fail', card });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 401);
  assert.equal(failRes.transport, 'fast_http');
  assert.equal(auth401PatchCount, 2);
  assert.equal(failRes.error.message.includes(secret), false);
  assert.equal(failRes.error.message.includes('t-secret-token-xyz'), false);
  assert.ok(failRes.error.message.includes('[REDACTED]'));
});

test('LarkCli.patchInteractiveCard uses fastPatcher first and falls back cleanly to lark-cli on failure', async () => {
  const secret = 'sec_cli_secret_123';
  const spawnedCalls = [];
  const warns = [];

  const spawnFn = (bin, args) => {
    const child = createFakeChild();
    const rec = { bin, args, stdinData: '' };
    spawnedCalls.push(rec);
    child.stdin.on('data', (c) => {
      rec.stdinData += c.toString('utf8');
    });
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ ok: true, fallback: true }));
      child.emit('close', 0, null);
    });
    return child;
  };

  let fastShouldSucceed = true;
  const mockFastPatcher = {
    isEnabled: () => true,
    async patchInteractiveCard() {
      if (fastShouldSucceed) {
        return { ok: true, status: 200, exitCode: 0, data: { code: 0 }, transport: 'fast_http' };
      }
      return {
        ok: false,
        status: 500,
        exitCode: 1,
        data: null,
        error: { type: 'http_error', message: 'upstream 500' },
        transport: 'fast_http',
      };
    },
  };

  const cli = new LarkCli({
    binPath: 'lark-cli.exe',
    spawnFn,
    appId: 'cli_id',
    appSecret: secret,
    fastPatcher: mockFastPatcher,
    logger: { warn: (msg) => warns.push(msg) },
  });

  const card = { schema: '2.0', body: { elements: [] } };
  const okFast = await cli.patchInteractiveCard({ messageId: 'om_fast', card });
  assert.equal(okFast.ok, true);
  assert.equal(okFast.transport, 'fast_http');
  assert.equal(spawnedCalls.length, 0);

  fastShouldSucceed = false;
  const fallbackRes = await cli.patchInteractiveCard({ messageId: 'om_fb', card });
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.data.fallback, true);
  assert.equal(spawnedCalls.length, 1);
  assert.equal(warns.length, 1);
  assert.equal(warns[0].includes(secret), false);
  assert.ok(warns[0].includes('upstream 500'));
});

test('buildProgressCard renders cancel button by default and respects showCancelButton=false; buildDemandApprovalCard renders dual-track buttons', () => {
  const progressWithCancel = buildProgressCard({
    title: '分析中',
    stageText: '正在读取源码',
    caseId: 'case_prog_1',
  });
  assert.equal(validateCard2Schema(progressWithCancel), true);
  assert.ok(JSON.stringify(progressWithCancel).includes(`"action":"${CARD_ACTIONS.IGNORE}"`));
  assert.ok(JSON.stringify(progressWithCancel).includes('"content":"停止"'));

  const progressNoCancel = buildProgressCard({
    title: '分析中',
    stageText: '正在读取源码',
    caseId: 'case_prog_2',
    showCancelButton: false,
  });
  assert.equal(validateCard2Schema(progressNoCancel), true);
  assert.equal(JSON.stringify(progressNoCancel).includes('"content":"停止"'), false);

  const demandCard = buildDemandApprovalCard({
    caseId: 'case_dual',
    recommendedRepo: { id: 'r1', label: '6-10k-ups' },
    allRepos: [{ id: 'r1', label: '6-10k-ups' }],
  });
  assert.equal(validateCard2Schema(demandCard), true);
  const quickBtn = demandCard.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.APPROVE_RECOMMENDED_REPO
  );
  assert.ok(quickBtn);
  assert.equal(quickBtn.text.content, '⚡ 快速查代码（~1-3分钟）：6-10k-ups');
  assert.equal(quickBtn.behaviors?.[0]?.value?.repoId, 'r1');
  const handoffBtn = demandCard.body.elements.find(
    (el) => el.tag === 'button' && el.behaviors?.[0]?.value?.action === CARD_ACTIONS.HANDOFF_DEEP_QA
  );
  assert.ok(handoffBtn);
  assert.equal(handoffBtn.text.content, '🚀 转本机 IDE 深度排查：6-10k-ups');
  assert.equal(handoffBtn.behaviors?.[0]?.value?.repoId, 'r1');
});

// ---------------------------------------------------------------------------
// 9. Fast HTTP Outbound Messaging, SDK Normalization, and Native WS EventBus
// ---------------------------------------------------------------------------

test('FeishuFastPatcher.sendInteractiveCard and sendPlainText support 50-char uuid cap, 401 retry, and secret redaction', async () => {
  const unconfigured = new FeishuFastPatcher({ appId: 'cli_only' });
  const unconfSend = await unconfigured.sendPlainText({ userId: 'ou_1', text: 'hi' });
  assert.equal(unconfSend.ok, false);
  assert.equal(unconfSend.error.type, 'not_configured');

  const secret = 'sec_outbound_999';
  let tokenCount = 0;
  let postCount = 0;
  const requests = [];

  const patcher = new FeishuFastPatcher({
    appId: 'cli_out_1',
    appSecret: secret,
    baseUrl: 'https://open.feishu.cn/',
    fetchFn: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCount += 1;
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: 0, tenant_access_token: `tok-${tokenCount}`, expire: 7200 };
          },
        };
      }
      postCount += 1;
      if (postCount === 1) {
        return {
          ok: false,
          status: 401,
          async json() {
            return { code: 99991661, msg: `unauthorized ${secret}` };
          },
        };
      }
      if (postCount === 4) {
        return {
          ok: false,
          status: 400,
          async json() {
            return { code: 230001, msg: `invalid target ${secret} tok-2` };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return { code: 0, msg: 'success', data: { message_id: `om_sent_${postCount}` } };
        },
      };
    },
  });

  const missingUser = await patcher.sendInteractiveCard({ userId: '   ', card: {} });
  assert.equal(missingUser.ok, false);
  assert.equal(missingUser.error.type, 'validation_error');

  const card = { schema: '2.0', body: { elements: [] } };
  const longKey = 'idem_' + 'x'.repeat(80);
  const cardRes = await patcher.sendInteractiveCard({
    userId: 'ou_target',
    card,
    idempotencyKey: longKey,
  });
  assert.equal(cardRes.ok, true);
  assert.equal(cardRes.transport, 'fast_http');
  assert.equal(cardRes.exitCode, 0);
  assert.equal(cardRes.data.data.message_id, 'om_sent_2');
  assert.equal(tokenCount, 2);
  assert.equal(postCount, 2);

  const cardReq = requests[requests.length - 1];
  assert.equal(cardReq.url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id');
  assert.equal(cardReq.init.method, 'POST');
  assert.equal(cardReq.init.headers.Authorization, 'Bearer tok-2');
  const parsedBody = JSON.parse(cardReq.init.body);
  assert.equal(parsedBody.receive_id, 'ou_target');
  assert.equal(parsedBody.msg_type, 'interactive');
  assert.equal(parsedBody.content, JSON.stringify(card));
  assert.equal(parsedBody.uuid.length, 50);
  assert.equal(parsedBody.uuid, longKey.slice(0, 50));

  const textRes = await patcher.sendPlainText({ userId: 'ou_target', text: 'hello feishu' });
  assert.equal(textRes.ok, true);
  assert.equal(textRes.data.data.message_id, 'om_sent_3');
  const textBody = JSON.parse(requests[requests.length - 1].init.body);
  assert.equal(textBody.msg_type, 'text');
  assert.equal(textBody.content, JSON.stringify({ text: 'hello feishu' }));
  assert.equal('uuid' in textBody, false);

  const failRes = await patcher.sendPlainText({ userId: 'ou_bad', text: 'oops' });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.status, 400);
  assert.equal(failRes.error.type, 'http_error');
  assert.equal(failRes.error.code, 230001);
  assert.equal(failRes.error.message.includes(secret), false);
  assert.equal(failRes.error.message.includes('tok-2'), false);
  assert.ok(failRes.error.message.includes('[REDACTED]'));
});

test('LarkCli.sendInteractiveCard and sendPlainText use fastPatcher first and fall back to lark-cli on failure', async () => {
  const secret = 'sec_cli_send_xyz';
  const spawnedCalls = [];
  const warns = [];

  const spawnFn = (bin, args) => {
    const child = createFakeChild();
    const rec = { bin, args, stdinData: '' };
    spawnedCalls.push(rec);
    child.stdin.on('data', (c) => {
      rec.stdinData += c.toString('utf8');
    });
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ ok: true, fallback: true }));
      child.emit('close', 0, null);
    });
    return child;
  };

  let mode = 'ok';
  const mockFastPatcher = {
    isEnabled: () => true,
    _sanitize: (msg) => String(msg ?? '').split(secret).join('[REDACTED]'),
    async sendInteractiveCard() {
      if (mode === 'ok') {
        return {
          ok: true,
          status: 200,
          exitCode: 0,
          data: { code: 0, data: { message_id: 'om_fast_card' } },
          transport: 'fast_http',
        };
      }
      if (mode === 'throw') {
        throw new Error(`network burst ${secret}`);
      }
      return {
        ok: false,
        status: 502,
        exitCode: 1,
        data: null,
        error: { type: 'http_error', message: 'bad gateway 502' },
        transport: 'fast_http',
      };
    },
    async sendPlainText() {
      if (mode === 'ok') {
        return {
          ok: true,
          status: 200,
          exitCode: 0,
          data: { code: 0, data: { message_id: 'om_fast_text' } },
          transport: 'fast_http',
        };
      }
      return {
        ok: false,
        status: 503,
        exitCode: 1,
        data: null,
        error: { type: 'http_error', message: 'service unavailable' },
        transport: 'fast_http',
      };
    },
  };

  const cli = new LarkCli({
    binPath: 'lark-cli.exe',
    spawnFn,
    fastPatcher: mockFastPatcher,
    logger: { warn: (msg) => warns.push(msg) },
  });

  const card = { schema: '2.0', body: { elements: [] } };
  const okCard = await cli.sendInteractiveCard({ userId: 'ou_1', card, idempotencyKey: 'k_card' });
  assert.equal(okCard.ok, true);
  assert.equal(okCard.transport, 'fast_http');
  assert.equal(spawnedCalls.length, 0);

  const okText = await cli.sendPlainText({ userId: 'ou_1', text: 'hi', idempotencyKey: 'k_text' });
  assert.equal(okText.ok, true);
  assert.equal(okText.transport, 'fast_http');
  assert.equal(spawnedCalls.length, 0);

  mode = 'fail';
  const fbCard = await cli.sendInteractiveCard({ userId: 'ou_1', card, idempotencyKey: 'k_card_2' });
  assert.equal(fbCard.ok, true);
  assert.equal(fbCard.data.fallback, true);
  assert.equal(spawnedCalls.length, 1);
  assert.ok(spawnedCalls[0].args.includes('interactive'));

  const fbText = await cli.sendPlainText({ userId: 'ou_1', text: 'fallback text', idempotencyKey: 'k_text_2' });
  assert.equal(fbText.ok, true);
  assert.equal(fbText.data.fallback, true);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1].args.includes('text'));

  mode = 'throw';
  const fbThrow = await cli.sendInteractiveCard({ userId: 'ou_1', card });
  assert.equal(fbThrow.ok, true);
  assert.equal(fbThrow.data.fallback, true);
  assert.equal(spawnedCalls.length, 3);

  assert.equal(warns.length, 3);
  assert.ok(warns[0].includes('bad gateway 502'));
  assert.ok(warns[1].includes('service unavailable'));
  assert.equal(warns[2].includes(secret), false);
  assert.ok(warns[2].includes('[REDACTED]'));
});

test('normalizeSdkMessageEvent unwraps text JSON, formats post rich text, and preserves raw_content for media', () => {
  const textEv = normalizeSdkMessageEvent({
    sender: { sender_id: { open_id: 'ou_sender_1' }, sender_type: 'user' },
    message: {
      message_id: 'om_txt_1',
      root_id: 'om_root',
      parent_id: 'om_parent',
      thread_id: 'omt_1',
      chat_id: 'oc_1',
      chat_type: 'group',
      message_type: 'text',
      create_time: '1700000000000',
      content: JSON.stringify({ text: '@_user_1 请排查 E03' }),
      mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Joey' }],
    },
  });
  assert.equal(textEv.message_id, 'om_txt_1');
  assert.equal(textEv.sender_id, 'ou_sender_1');
  assert.equal(textEv.content, '@_user_1 请排查 E03');
  assert.equal('raw_content' in textEv, false);
  assert.equal(textEv.mentions.length, 1);

  const postRaw = JSON.stringify({
    zh_cn: {
      title: '告警通知',
      content: [
        [
          { tag: 'at', user_name: 'Joey', user_id: 'ou_bot' },
          { tag: 'text', text: ' 请查看 ' },
          { tag: 'a', text: '日志文档', href: 'https://x.feishu.cn/docx/D1' },
        ],
        [{ tag: 'img', image_key: 'img_1' }, { tag: 'media', file_key: 'med_1' }],
      ],
    },
  });
  const postEv = normalizeSdkMessageEvent({
    sender: { sender_id: { open_id: 'ou_sender_2' } },
    message: {
      message_id: 'om_post_1',
      chat_id: 'oc_2',
      chat_type: 'p2p',
      message_type: 'post',
      create_time: '1700000001000',
      content: postRaw,
    },
  });
  assert.equal(
    postEv.content,
    '告警通知\n@Joey 请查看 [日志文档](https://x.feishu.cn/docx/D1)\n[image][media]'
  );
  assert.equal(postEv.raw_content, postRaw);

  const imgRaw = JSON.stringify({ image_key: 'img_v3_abc' });
  const imgEv = normalizeSdkMessageEvent({
    sender: { sender_id: { open_id: 'ou_sender_3' }, sender_type: 'user' },
    message: {
      message_id: 'om_img_1',
      chat_id: 'oc_3',
      chat_type: 'p2p',
      message_type: 'image',
      create_time: '1700000002000',
      content: imgRaw,
    },
  });
  assert.equal(imgEv.message_type, 'image');
  assert.equal(imgEv.content, imgRaw);
  assert.equal(imgEv.raw_content, imgRaw);
});

test('normalizeSdkCardActionEvent extracts v2 context, operator, and object action/form values', () => {
  const ev = normalizeSdkCardActionEvent({
    event_id: 'ev_123',
    create_time: '1700000009000',
    token: 'tok_cb_1',
    operator: { open_id: 'ou_owner' },
    context: { open_message_id: 'om_card_9', open_chat_id: 'oc_owner_p2p' },
    action: {
      tag: 'button',
      name: 'approve_recommended_repo',
      value: { action: 'approve_recommended_repo', case_id: 'case_1' },
      form_value: { branch_select: 'refs/remotes/origin/main', extra_guidance: '查阈值' },
      input_value: 'raw_input',
      option: 'opt_1',
      options: ['opt_1'],
      checked: true,
    },
  });

  assert.deepEqual(ev, {
    type: 'card.action.trigger',
    event_id: 'ev_123',
    timestamp: '1700000009000',
    operator_id: 'ou_owner',
    message_id: 'om_card_9',
    chat_id: 'oc_owner_p2p',
    token: 'tok_cb_1',
    action_tag: 'button',
    action_name: 'approve_recommended_repo',
    action_value: { action: 'approve_recommended_repo', case_id: 'case_1' },
    form_value: { branch_select: 'refs/remotes/origin/main', extra_guidance: '查阈值' },
    input_value: 'raw_input',
    option: 'opt_1',
    options: ['opt_1'],
    checked: true,
  });
});

test('LarkEventBus native WS mode handles sync Card 2.0 response, timeout fallback, message dispatch, and force close', async () => {
  let registeredHandlers = null;
  let wsInstance = null;
  let wsConfig = null;
  let startedWithDispatcher = null;
  const closeCalls = [];

  const mockSdk = {
    Domain: { Feishu: 0 },
    LoggerLevel: { warn: 2, error: 1 },
    EventDispatcher: class MockEventDispatcher {
      register(handlers) {
        registeredHandlers = handlers;
        return this;
      }
    },
    WSClient: class MockWSClient {
      constructor(cfg) {
        wsConfig = cfg;
        wsInstance = this;
      }
      async start({ eventDispatcher }) {
        startedWithDispatcher = eventDispatcher;
        wsConfig.onReady?.();
      }
      close(opts) {
        closeCalls.push(opts);
      }
    },
  };

  const bus = new LarkEventBus({
    appId: 'cli_ws_app',
    appSecret: 'sec_ws_app',
    sdkModule: mockSdk,
    syncCardTimeoutMs: 30,
    logger: { info() {}, warn() {}, error() {} },
  });

  assert.equal(bus.useNativeWs, true);
  assert.equal(bus.mode, 'native_ws');

  const readyEvents = [];
  const messages = [];
  const cardActions = [];
  bus.on('ready', (r) => readyEvents.push(r));
  bus.on('message', (m) => messages.push(m));
  bus.on('card_action', (a) => cardActions.push(a));

  bus.start();
  await new Promise((r) => setTimeout(r, 10));

  assert.ok(wsInstance);
  assert.ok(startedWithDispatcher);
  assert.equal(wsConfig.domain, 0);
  assert.equal(wsConfig.loggerLevel, 2);
  assert.deepEqual(readyEvents, [{ eventKey: 'native_ws' }]);

  // 1. im.message.receive_v1 normalizes and emits 'message'
  await registeredHandlers['im.message.receive_v1']({
    sender: { sender_id: { open_id: 'ou_user_1' } },
    message: {
      message_id: 'om_ws_1',
      chat_id: 'oc_ws_1',
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text: 'ws hello' }),
    },
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, 'ws hello');
  assert.equal(messages[0].sender_id, 'ou_user_1');

  // 2. card.action.trigger without handler emits 'card_action' and returns {}
  const baseCardPayload = {
    event_id: 'ev_ws_1',
    operator: { open_id: 'ou_owner' },
    context: { open_message_id: 'om_c1', open_chat_id: 'oc_c1' },
    action: { tag: 'button', name: 'btn', value: { action: 'test' } },
  };
  const noHandlerRes = await registeredHandlers['card.action.trigger'](baseCardPayload);
  assert.deepEqual(noHandlerRes, {});
  assert.equal(cardActions.length, 1);
  assert.equal(cardActions[0].message_id, 'om_c1');

  // 3. setCardActionHandler returning { card, toast } produces Card 2.0 sync raw response
  const syncCard = { schema: '2.0', body: { elements: [] } };
  const syncToast = { type: 'info', content: '已收到，正在处理' };
  bus.setCardActionHandler(async (ev) => {
    assert.equal(ev.action_name, 'btn');
    return { card: syncCard, toast: syncToast };
  });
  const syncRes = await registeredHandlers['card.action.trigger'](baseCardPayload);
  assert.deepEqual(syncRes, {
    toast: syncToast,
    card: { type: 'raw', data: syncCard },
  });

  // 4. Handler error is caught cleanly and returns {}
  bus.setCardActionHandler(async () => {
    throw new Error('handler boom');
  });
  const errRes = await registeredHandlers['card.action.trigger'](baseCardPayload);
  assert.deepEqual(errRes, {});

  // 5. Slow handler exceeding syncCardTimeoutMs falls back to {}
  bus.setCardActionHandler(
    () =>
      new Promise((resolve) => {
        const t = setTimeout(() => resolve({ card: syncCard }), 120);
        t.unref?.();
      })
  );
  const timeoutRes = await registeredHandlers['card.action.trigger'](baseCardPayload);
  assert.deepEqual(timeoutRes, {});

  // 6. stop() calls close({ force: true })
  await bus.stop();
  assert.deepEqual(closeCalls, [{ force: true }]);
  assert.equal(bus._wsClient, null);
});

// ---------------------------------------------------------------------------
// 10. Fast HTTP Bot mgetMessages, Resource Downloads, & LarkCli Fallback
// ---------------------------------------------------------------------------

test('FeishuFastPatcher.mgetMessages handles empty input, not_configured, multi-ID normalization, and merge_forward unfolding', async () => {
  const unconfigured = new FeishuFastPatcher({ appId: 'cli_only' });
  const emptyRes = await unconfigured.mgetMessages({ messageIds: [] });
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.transport, 'fast_http');
  assert.deepEqual(emptyRes.data, { ok: true, data: { messages: [] } });

  const unconfRes = await unconfigured.mgetMessages({ messageIds: ['om_1'] });
  assert.equal(unconfRes.ok, false);
  assert.equal(unconfRes.error.type, 'not_configured');

  const requests = [];
  const patcher = new FeishuFastPatcher({
    appId: 'cli_mget',
    appSecret: 'sec_mget_123',
    fetchFn: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return { code: 0, tenant_access_token: 'tok-mget-1', expire: 7200 };
          },
        };
      }
      if (url.includes('/open-apis/im/v1/messages/mget?')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_txt',
                    msg_type: 'text',
                    create_time: '1700000001000',
                    chat_id: 'oc_1',
                    message_position: 10,
                    sender: { id: 'ou_a', sender_name: 'Alice' },
                    body: { content: JSON.stringify({ text: 'hello world' }) },
                  },
                  {
                    message_id: 'om_post',
                    msg_type: 'post',
                    create_time: '1700000002000',
                    sender: { id: 'ou_b', sender_name: 'Bob' },
                    body: {
                      content: JSON.stringify({
                        zh_cn: {
                          title: '排查报告',
                          content: [
                            [
                              { tag: 'at', user_name: 'Joey' },
                              { tag: 'text', text: ' 看下 ' },
                              { tag: 'a', text: '文档', href: 'https://x.feishu.cn/docx/D1' },
                            ],
                            [{ tag: 'img', image_key: 'img_p1' }, { tag: 'media', file_key: 'med_p1' }],
                          ],
                          files: [
                            { file_key: 'fk_p1', file_name: 'log.txt', is_folder: false },
                            { file_key: 'fld_p1', file_name: 'logs_dir', is_folder: true },
                          ],
                        },
                      }),
                    },
                  },
                  {
                    message_id: 'om_img',
                    msg_type: 'image',
                    create_time: '1700000003000',
                    sender: { id: 'ou_c', sender_name: 'Carol' },
                    body: { content: JSON.stringify({ image_key: 'img_direct' }) },
                  },
                  {
                    message_id: 'om_file',
                    msg_type: 'file',
                    create_time: '1700000004000',
                    sender: { id: 'ou_d', sender_name: 'Dave' },
                    body: { content: JSON.stringify({ file_key: 'fk_direct', file_name: 'wave.csv' }) },
                  },
                  {
                    message_id: 'om_mf',
                    msg_type: 'merge_forward',
                    create_time: '1700000005000',
                    sender: { id: 'ou_e', sender_name: 'Eve' },
                    body: { content: 'Merged and Forwarded Message' },
                  },
                ],
              },
            };
          },
        };
      }
      if (url.endsWith('/open-apis/im/v1/messages/om_mf')) {
        return {
          ok: true,
          status: 200,
          async json() {
            return {
              code: 0,
              data: {
                items: [
                  {
                    message_id: 'om_mf',
                    msg_type: 'merge_forward',
                    create_time: '1700000005000',
                    sender: { id: 'ou_e', sender_name: 'Eve' },
                    body: { content: 'Merged and Forwarded Message' },
                  },
                  {
                    message_id: 'om_sub_2',
                    msg_type: 'file',
                    create_time: '1700000004200',
                    sender: { id: 'ou_b', sender_name: 'Bob' },
                    body: { content: JSON.stringify({ file_key: 'fk_sub', file_name: 'sub.log' }) },
                  },
                  {
                    message_id: 'om_sub_1',
                    msg_type: 'text',
                    create_time: '1700000004100',
                    sender: { id: 'ou_a', sender_name: 'Alice' },
                    body: { content: JSON.stringify({ text: '先看下这条' }) },
                  },
                ],
              },
            };
          },
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const res = await patcher.mgetMessages({
    messageIds: ['om_txt', 'om_post', 'om_img', 'om_file', 'om_mf'],
    downloadResources: false,
  });

  assert.equal(res.ok, true);
  assert.equal(res.transport, 'fast_http');
  const mgetReq = requests.find((r) => r.url.includes('/messages/mget?'));
  assert.ok(mgetReq);
  assert.equal(mgetReq.init.method, 'GET');
  assert.equal(mgetReq.init.headers.Authorization, 'Bearer tok-mget-1');
  const parsedUrl = new URL(mgetReq.url);
  assert.equal(parsedUrl.searchParams.get('with_sender_name'), 'true');
  assert.equal(parsedUrl.searchParams.get('card_msg_content_type'), 'raw_card_content');
  assert.deepEqual(parsedUrl.searchParams.getAll('message_ids'), [
    'om_txt',
    'om_post',
    'om_img',
    'om_file',
    'om_mf',
  ]);

  const msgs = res.data.data.messages;
  assert.equal(msgs.length, 5);
  assert.equal(msgs[0].content, 'hello world');
  assert.equal(msgs[0].sender.name, 'Alice');
  assert.equal(msgs[0].sender_id, 'ou_a');
  assert.equal(msgs[0].message_position, 10);

  assert.equal(
    msgs[1].content,
    '排查报告\n@Joey 看下 [文档](https://x.feishu.cn/docx/D1)\n![Image](img_p1)[media]\n<file key="fk_p1" name="log.txt"/>\n<folder key="fld_p1" name="logs_dir"/>'
  );
  assert.equal(msgs[2].content, '![Image](img_direct)');
  assert.equal(msgs[3].content, '<file key="fk_direct" name="wave.csv"/>');
  assert.equal(
    msgs[4].content,
    '[Alice] 先看下这条\n[Bob] <file key="fk_sub" name="sub.log"/>'
  );
});

test('FeishuFastPatcher.mgetMessages downloads resources concurrently, enforces maxAttachmentBytes, neutralizes traversal, and retries 401 safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-mget-dl-'));
  try {
    const secret = 'sec_dl_super_secret';
    let tokenCounter = 0;
    let inFlight = 0;
    let maxObservedConcurrency = 0;
    let subImgAttempts = 0;
    const downloadUrls = [];

    const patcher = new FeishuFastPatcher({
      appId: 'cli_dl',
      appSecret: secret,
      fetchFn: async (url) => {
        if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
          tokenCounter += 1;
          return {
            ok: true,
            status: 200,
            async json() {
              return { code: 0, tenant_access_token: `tok-dl-${tokenCounter}`, expire: 7200 };
            },
          };
        }
        if (url.includes('/messages/mget?')) {
          if (tokenCounter === 1) {
            // Simulate 99991663 on mget first attempt -> single refresh retry
            return {
              ok: true,
              status: 200,
              async json() {
                return { code: 99991663, msg: `expired ${secret}` };
              },
            };
          }
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                code: 0,
                data: {
                  items: [
                    {
                      message_id: 'om_traversal',
                      msg_type: 'file',
                      sender: { id: 'ou_1', sender_name: 'U1' },
                      body: {
                        content: JSON.stringify({
                          file_key: 'fk_trav',
                          file_name: '../../evil/..\\..\\secret.txt',
                        }),
                      },
                    },
                    {
                      message_id: 'om_cl_big',
                      msg_type: 'file',
                      sender: { id: 'ou_1', sender_name: 'U1' },
                      body: {
                        content: JSON.stringify({ file_key: 'fk_cl_big', file_name: 'cl_big.bin' }),
                      },
                    },
                    {
                      message_id: 'om_stream_big',
                      msg_type: 'file',
                      sender: { id: 'ou_1', sender_name: 'U1' },
                      body: {
                        content: JSON.stringify({
                          file_key: 'fk_stream_big',
                          file_name: 'stream_big.bin',
                        }),
                      },
                    },
                    {
                      message_id: 'om_mf_res',
                      msg_type: 'merge_forward',
                      sender: { id: 'ou_2', sender_name: 'U2' },
                      body: { content: 'MF' },
                    },
                    {
                      message_id: 'om_err_res',
                      msg_type: 'file',
                      sender: { id: 'ou_3', sender_name: 'U3' },
                      body: {
                        content: JSON.stringify({ file_key: 'fk_missing', file_name: 'gone.log' }),
                      },
                    },
                  ],
                },
              };
            },
          };
        }
        if (url.endsWith('/open-apis/im/v1/messages/om_mf_res')) {
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                code: 0,
                data: {
                  items: [
                    {
                      message_id: 'om_mf_res',
                      msg_type: 'merge_forward',
                    },
                    {
                      message_id: 'om_child_img',
                      msg_type: 'image',
                      create_time: '100',
                      sender: { id: 'ou_c', sender_name: 'Child' },
                      body: { content: JSON.stringify({ image_key: 'img_child_1' }) },
                    },
                    {
                      message_id: 'om_child_sticker',
                      msg_type: 'sticker',
                      create_time: '200',
                      sender: { id: 'ou_c', sender_name: 'Child' },
                      body: { content: JSON.stringify({ file_key: 'stk_1' }) },
                    },
                  ],
                },
              };
            },
          };
        }
        if (url.includes('/resources/')) {
          downloadUrls.push(url);
          inFlight += 1;
          if (inFlight > maxObservedConcurrency) maxObservedConcurrency = inFlight;
          try {
            await new Promise((r) => setTimeout(r, 15));

            if (url.includes('/om_traversal/resources/fk_trav')) {
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'text/plain', 'content-length': '11' }),
                async arrayBuffer() {
                  return Buffer.from('safe-inside');
                },
              };
            }
            if (url.includes('/om_cl_big/resources/fk_cl_big')) {
              let bodyCancelled = false;
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-length': '5000' }),
                body: {
                  async cancel() {
                    bodyCancelled = true;
                  },
                  getReader() {
                    throw new Error('Should not read body when Content-Length exceeds limit');
                  },
                },
                get _cancelled() {
                  return bodyCancelled;
                },
              };
            }
            if (url.includes('/om_stream_big/resources/fk_stream_big')) {
              const stream = new ReadableStream({
                start(controller) {
                  controller.enqueue(Buffer.alloc(60, 0x41));
                  controller.enqueue(Buffer.alloc(60, 0x42)); // exceeds 100 bytes
                  controller.close();
                },
              });
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'application/octet-stream' }),
                body: stream,
              };
            }
            if (url.includes('/om_child_img/resources/img_child_1')) {
              subImgAttempts += 1;
              if (subImgAttempts === 1) {
                return {
                  ok: false,
                  status: 401,
                  async json() {
                    return { code: 99991661, msg: `token expired ${secret}` };
                  },
                };
              }
              return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': 'image/png' }),
                async arrayBuffer() {
                  return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
                },
              };
            }
            if (url.includes('/om_err_res/resources/fk_missing')) {
              return {
                ok: false,
                status: 400,
                async json() {
                  return { code: 234043, msg: `not found ${secret} tok-dl-3` };
                },
              };
            }
          } finally {
            inFlight -= 1;
          }
        }
        throw new Error(`Unexpected URL: ${url}`);
      },
    });

    const res = await patcher.mgetMessages({
      messageIds: ['om_traversal', 'om_cl_big', 'om_stream_big', 'om_mf_res', 'om_err_res'],
      downloadResources: true,
      cwd: tmpDir,
      maxAttachmentBytes: 100,
      maxConcurrency: 2,
    });

    assert.equal(res.ok, true);
    assert.ok(maxObservedConcurrency <= 2);
    assert.equal(tokenCounter, 3); // initial + mget 99991663 refresh + resource 401 refresh

    const outDir = path.resolve(tmpDir, 'lark-im-resources');
    const msgs = res.data.data.messages;

    // 1. Path traversal neutralized inside outDir
    const travRes = msgs[0].resources[0];
    assert.equal(travRes.error, undefined);
    assert.equal(path.dirname(travRes.local_path), outDir);
    assert.ok(path.basename(travRes.local_path).endsWith('secret.txt'));
    assert.equal(travRes.local_path.includes('..'), false);
    assert.equal(fs.readFileSync(travRes.local_path, 'utf8'), 'safe-inside');

    // 2. Content-Length oversize skipped without writing file
    const clBigRes = msgs[1].resources[0];
    assert.equal(clBigRes.error, 'exceeds_max_attachment_bytes');
    assert.equal(clBigRes.size_bytes, 5000);
    assert.equal(clBigRes.local_path, undefined);

    // 3. Stream chunk overflow aborted without writing partial file
    const streamBigRes = msgs[2].resources[0];
    assert.equal(streamBigRes.error, 'exceeds_max_attachment_bytes');
    assert.ok(streamBigRes.size_bytes > 100);
    assert.equal(streamBigRes.local_path, undefined);

    // 4. merge_forward child uses child message_id (om_child_img, NEVER om_mf_res), ignores sticker, retries 401, derives .png
    assert.ok(downloadUrls.some((u) => u.includes('/om_child_img/resources/img_child_1?type=image')));
    assert.equal(downloadUrls.some((u) => u.includes('/om_mf_res/resources/')), false);
    assert.equal(msgs[3].resources.length, 1);
    assert.equal(msgs[3].resources[0].message_id, 'om_child_img');
    assert.ok(msgs[3].resources[0].local_path.endsWith('.png'));
    assert.equal(msgs[3].resources[0].size_bytes, 4);

    // 5. Single resource HTTP failure (234043) does not fail batch and redacts secrets
    const errRes = msgs[4].resources[0];
    assert.ok(errRes.error);
    assert.equal(errRes.error.includes(secret), false);
    assert.equal(errRes.error.includes('tok-dl-3'), false);
    assert.ok(errRes.error.includes('[REDACTED]'));

    // Verify no oversize/partial files exist in outDir
    const writtenFiles = fs.readdirSync(outDir);
    assert.equal(writtenFiles.length, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LarkCli.mgetMessages uses fastPatcher for bot, bypasses for user, and falls back with --no-reactions on error', async () => {
  const secret = 'sec_mget_cli_secret';
  const spawnedCalls = [];
  const warns = [];
  const fastCalls = [];

  const spawnFn = (bin, args, opts) => {
    const child = createFakeChild();
    spawnedCalls.push({ bin, args, opts });
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify({ ok: true, data: { messages: [{ message_id: 'om_cli' }] } }));
      child.emit('close', 0, null);
    });
    return child;
  };

  let fastMode = 'ok';
  const mockFastPatcher = {
    isEnabled: () => true,
    _sanitize: (msg) => String(msg ?? '').split(secret).join('[REDACTED]'),
    async mgetMessages(opts) {
      fastCalls.push(opts);
      if (fastMode === 'ok') {
        return {
          ok: true,
          status: 200,
          exitCode: 0,
          data: { ok: true, data: { messages: [] } },
          transport: 'fast_http',
        };
      }
      if (fastMode === 'throw') {
        throw new Error(`boom ${secret}`);
      }
      return {
        ok: false,
        status: 500,
        exitCode: 1,
        data: null,
        error: { type: 'http_error', message: `upstream fail ${secret}` },
        transport: 'fast_http',
      };
    },
  };

  const cli = new LarkCli({
    binPath: 'lark-cli.exe',
    spawnFn,
    cwd: 'C:\\default-cwd',
    fastPatcher: mockFastPatcher,
    logger: { warn: (m) => warns.push(m) },
  });

  // 1. as: 'bot' uses fastPatcher even when messages: [] (so enricher can fall back to user)
  const fastEmptyOk = await cli.mgetMessages({
    messageIds: ['om_1'],
    as: 'bot',
    downloadResources: true,
    maxAttachmentBytes: 2048,
  });
  assert.equal(fastEmptyOk.ok, true);
  assert.equal(fastEmptyOk.transport, 'fast_http');
  assert.equal(fastCalls.length, 1);
  assert.equal(fastCalls[0].cwd, 'C:\\default-cwd');
  assert.equal(fastCalls[0].maxAttachmentBytes, 2048);
  assert.equal(spawnedCalls.length, 0);

  // 2. as: 'user' bypasses fastPatcher and invokes CLI with --no-reactions
  const userRes = await cli.mgetMessages({ messageIds: ['om_2'], as: 'user' });
  assert.equal(userRes.ok, true);
  assert.equal(fastCalls.length, 1);
  assert.equal(spawnedCalls.length, 1);
  assert.ok(spawnedCalls[0].args.includes('user'));
  assert.ok(spawnedCalls[0].args.includes('--no-reactions'));

  // 3. Bot HTTP error falls back to lark-cli with --no-reactions and redacts warning
  fastMode = 'fail';
  const fbFail = await cli.mgetMessages({ messageIds: ['om_3'], as: 'bot' });
  assert.equal(fbFail.ok, true);
  assert.equal(spawnedCalls.length, 2);
  assert.ok(spawnedCalls[1].args.includes('--no-reactions'));
  assert.equal(warns.length, 1);
  assert.equal(warns[0].includes(secret), false);
  assert.ok(warns[0].includes('[REDACTED]'));

  // 4. Bot thrown error falls back cleanly and redacts warning
  fastMode = 'throw';
  const fbThrow = await cli.mgetMessages({ messageIds: ['om_4'], as: 'bot' });
  assert.equal(fbThrow.ok, true);
  assert.equal(spawnedCalls.length, 3);
  assert.equal(warns.length, 2);
  assert.equal(warns[1].includes(secret), false);
  assert.ok(warns[1].includes('[REDACTED]'));
});

test('FeishuFastPatcher.mgetMessages strips trailing dots in NTFS paths and chunks >50 IDs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fast-mget-edge-'));
  const mgetBatchSizes = [];
  const patcher = new FeishuFastPatcher({
    appId: 'cli_edge_1',
    appSecret: 'sec_edge_1',
    fetchFn: async (url) => {
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        return new Response(JSON.stringify({ code: 0, tenant_access_token: 't_edge', expire: 7200 }), {
          status: 200,
        });
      }
      if (url.includes('/open-apis/im/v1/messages/mget?')) {
        const u = new URL(url);
        const ids = u.searchParams.getAll('message_ids');
        mgetBatchSizes.push(ids.length);
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              items: ids.map((id, idx) =>
                idx === 0 && ids.length === 50
                  ? {
                      message_id: id,
                      msg_type: 'file',
                      sender: { sender_name: 'Alice', id: 'ou_a' },
                      body: { content: JSON.stringify({ file_key: 'fk_dot', file_name: 'report.' }) },
                    }
                  : {
                      message_id: id,
                      msg_type: 'text',
                      sender: { sender_name: 'Alice', id: 'ou_a' },
                      body: { content: JSON.stringify({ text: `msg ${id}` }) },
                    }
              ),
            },
          }),
          { status: 200 }
        );
      }
      if (url.includes('/resources/fk_dot')) {
        return new Response(Buffer.from('PNGDATA'), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      }
      return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    },
  });

  try {
    const fiftyFiveIds = Array.from({ length: 55 }, (_, i) => `om_bulk_${i}`);
    const res = await patcher.mgetMessages({
      messageIds: fiftyFiveIds,
      downloadResources: true,
      cwd: tmpRoot,
    });
    assert.equal(res.ok, true);
    assert.deepEqual(mgetBatchSizes, [50, 5]);
    assert.equal(res.data.data.messages.length, 55);
    const att = res.data.data.messages[0].resources[0];
    assert.equal(att.local_path.endsWith('.png'), true);
    assert.equal(att.local_path.endsWith('..png'), false);
    assert.equal(fs.existsSync(att.local_path), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('FeishuFastPatcher and LarkCli addMessageReaction/deleteMessageReaction handle fast_http, 401 retry, secret redaction, and CLI fallback', async () => {
  const secret = 'sec_react_secret_123';
  let tokenCount = 0;
  let addAttempts = 0;
  const requests = [];

  const patcher = new FeishuFastPatcher({
    appId: 'cli_react',
    appSecret: secret,
    fetchFn: async (url, init) => {
      requests.push({ url, init });
      if (url.endsWith('/open-apis/auth/v3/tenant_access_token/internal')) {
        tokenCount += 1;
        return new Response(
          JSON.stringify({ code: 0, tenant_access_token: `tok-react-${tokenCount}`, expire: 7200 }),
          { status: 200 }
        );
      }
      if (url.endsWith('/open-apis/im/v1/messages/om_msg_1/reactions') && init.method === 'POST') {
        addAttempts += 1;
        if (addAttempts === 1) {
          return new Response(JSON.stringify({ code: 99991663, msg: `expired ${secret}` }), {
            status: 401,
          });
        }
        const parsed = JSON.parse(init.body);
        assert.equal(parsed.reaction_type.emoji_type, 'THINKING');
        return new Response(
          JSON.stringify({ code: 0, data: { reaction_id: 'react_001' } }),
          { status: 200 }
        );
      }
      if (
        url.endsWith('/open-apis/im/v1/messages/om_msg_1/reactions/react_001') &&
        init.method === 'DELETE'
      ) {
        return new Response(JSON.stringify({ code: 0, data: { reaction_id: 'react_001' } }), {
          status: 200,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  const badAdd = await patcher.addMessageReaction({ messageId: '', emojiType: 'THINKING' });
  assert.equal(badAdd.ok, false);
  const badDel = await patcher.deleteMessageReaction({ messageId: 'om_1', reactionId: '' });
  assert.equal(badDel.ok, false);

  const addRes = await patcher.addMessageReaction({ messageId: 'om_msg_1', emojiType: 'THINKING' });
  assert.equal(addRes.ok, true);
  assert.equal(addRes.reactionId, 'react_001');
  assert.equal(tokenCount, 2);

  const delRes = await patcher.deleteMessageReaction({
    messageId: 'om_msg_1',
    reactionId: 'react_001',
  });
  assert.equal(delRes.ok, true);

  // LarkCli fallback to lark-cli when fastPatcher fails
  const spawned = [];
  const warns = [];
  const cli = new LarkCli({
    binPath: 'lark-cli.exe',
    logger: { warn: (m) => warns.push(m) },
    fastPatcher: {
      isEnabled: () => true,
      _sanitize: (m) => String(m).split(secret).join('[REDACTED]'),
      async addMessageReaction() {
        return { ok: false, error: { message: `http err ${secret}` } };
      },
      async deleteMessageReaction() {
        throw new Error(`net err ${secret}`);
      },
    },
    spawnFn: (_bin, args) => {
      const child = createFakeChild();
      spawned.push({ args, child });
      queueMicrotask(() => {
        child.stdout.write(JSON.stringify({ ok: true, data: { reaction_id: 'react_cli_2' } }));
        child.emit('close', 0, null);
      });
      return child;
    },
  });

  const cliAdd = await cli.addMessageReaction({ messageId: 'om_msg_2', emojiType: 'OnIt' });
  assert.equal(cliAdd.ok, true);
  assert.equal(cliAdd.reactionId, 'react_cli_2');
  assert.deepEqual(spawned[0].args.slice(0, 7), [
    'im',
    'reactions',
    'create',
    '--as',
    'bot',
    '--message-id',
    'om_msg_2',
  ]);
  assert.equal(warns[0].includes(secret), false);
  assert.ok(warns[0].includes('[REDACTED]'));

  const cliDel = await cli.deleteMessageReaction({
    messageId: 'om_msg_2',
    reactionId: 'react_cli_2',
  });
  assert.equal(cliDel.ok, true);
  assert.deepEqual(spawned[1].args.slice(0, 9), [
    'im',
    'reactions',
    'delete',
    '--as',
    'bot',
    '--message-id',
    'om_msg_2',
    '--reaction-id',
    'react_cli_2',
  ]);
  assert.equal(warns[1].includes(secret), false);
});

test('normalizeSdkBotMenuEvent and LarkEventBus native WS dispatch application.bot.menu_v6 as bot_menu', async () => {
  const norm = normalizeSdkBotMenuEvent({
    event_id: 'ev_menu_1',
    event_key: ' menu_lookup_colleague ',
    timestamp: 1732500000,
    operator: {
      operator_name: 'Joey',
      operator_id: { open_id: 'ou_owner_1' },
    },
  });
  assert.equal(norm.type, 'application.bot.menu_v6');
  assert.equal(norm.event_id, 'ev_menu_1');
  assert.equal(norm.event_key, 'menu_lookup_colleague');
  assert.equal(norm.operator_id, 'ou_owner_1');
  assert.equal(norm.operator_name, 'Joey');

  let registeredHandlers = null;
  const mockSdk = {
    Domain: { Feishu: 0 },
    LoggerLevel: { warn: 2 },
    EventDispatcher: class {
      register(map) {
        registeredHandlers = map;
        return this;
      }
    },
    WSClient: class {
      async start() {}
      close() {}
    },
  };

  const bus = new LarkEventBus({
    appId: 'cli_ws_menu',
    appSecret: 'sec_ws_menu',
    sdkModule: mockSdk,
    logger: { info() {}, warn() {}, error() {} },
  });

  const menuEvents = [];
  bus.on('bot_menu', (ev) => menuEvents.push(ev));
  bus.start();
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(typeof registeredHandlers['application.bot.menu_v6'], 'function');
  await registeredHandlers['application.bot.menu_v6']({
    event_id: 'ev_ws_menu_1',
    event_key: 'menu_code_qa',
    operator: { operator_id: { open_id: 'ou_owner_ws' }, operator_name: 'Owner' },
    timestamp: 1732500123,
  });

  assert.equal(menuEvents.length, 1);
  assert.equal(menuEvents[0].event_key, 'menu_code_qa');
  assert.equal(menuEvents[0].operator_id, 'ou_owner_ws');
  await bus.stop();
});

test('Quick-action Card 2.0 builders (@, #, ~) pass validateCard2Schema across empty, populated, dedup, and >900-char overflow states', () => {
  const sampleRepos = [
    { id: 'UPS1-3K', label: 'UPS1-3K', hint: 'UPS 1-3K 低压单相平台' },
    { id: 'INV3KU', label: 'INV3KU', hint: '离网逆变器 3KU 平台' },
    { id: 'INV3KU', label: 'INV3KU-dup', hint: 'duplicate id must be deduped' },
  ];
  const sampleContacts = Array.from({ length: 8 }, (_, idx) => ({
    kind: idx === 1 ? 'group' : 'p2p',
    chatId: `oc_${idx}`,
    userId: idx === 1 ? '' : `ou_${idx}`,
    label: idx === 1 ? '技术支持群' : `同事${idx}`,
    department: idx === 1 ? '' : '研发部',
  }));
  const longQuestion = '母线过压保护触发条件与滤波计数请核对。'.repeat(60);
  assert.ok(longQuestion.length > 900);

  const cards = [
    buildColleagueQuickPickerCard({ recentContacts: [] }),
    buildColleagueQuickPickerCard({ recentContacts: sampleContacts, notice: '提示：未找到上次输入' }),
    buildQuickCodeQaCard({ repos: [] }),
    buildQuickCodeQaCard({ repos: sampleRepos, preselectedRepoId: 'INV3KU', prefilledQuestion: 'E03 阈值' }),
    buildQuickCodeQaCard({ repos: sampleRepos, prefilledQuestion: longQuestion }),
    buildQuickHandoffCard({ repos: [] }),
    buildQuickHandoffCard({ repos: [sampleRepos[0]], prefilledQuestion: '深查母线采样' }),
    buildQuickHandoffCard({ repos: sampleRepos, preselectedRepoId: 'UPS1-3K', prefilledQuestion: longQuestion }),
  ];

  for (const card of cards) {
    assert.equal(validateCard2Schema(card), true, `Card failed schema: ${card.header?.title?.content}`);
    const bounded = ensureCardWithinSizeLimit(card);
    assert.equal(validateCard2Schema(bounded), true);
  }

  // Recent contacts capped at 6 buttons and use updated terminology
  const pickerPopulated = cards[1];
  const colSet = pickerPopulated.body.elements.find((el) => el.tag === 'column_set');
  assert.ok(colSet);
  assert.equal(colSet.columns.length, 6);
  assert.ok(colSet.columns[1].elements[0].text.content.startsWith('[群] 技术支持群'));
  const pickerJson = JSON.stringify(pickerPopulated);
  assert.ok(pickerJson.includes('点一下直接看最近聊天'));
  assert.ok(pickerJson.includes('🔍 搜索最近聊天'));
  assert.equal(pickerJson.includes('拉取近期诉求'), false);

  // Quick Code QA form has select_static with ONLY clean short repo labels (no __auto__, no hint truncation)
  const codeQaForm = cards[3].body.elements.find((el) => el.tag === 'form');
  const codeQaSelect = codeQaForm.elements.find((el) => el.tag === 'select_static');
  assert.equal(codeQaSelect.options.length, 2); // 2 unique repos, no __auto__
  assert.equal(codeQaSelect.initial_option, 'INV3KU');
  assert.equal(codeQaSelect.options[0].text.content, 'UPS1-3K');
  assert.equal(codeQaSelect.options[1].text.content, 'INV3KU');
  assert.equal(codeQaSelect.options.some((o) => o.value === '__auto__'), false);
  const codeQaJson = JSON.stringify(cards[3]);
  assert.ok(codeQaJson.includes('直接开始排查'));
  assert.equal(codeQaJson.includes('自动推荐'), false);

  // Overflow prefilled question moves full text above form and sets required=false on input
  const codeQaOverflow = cards[4];
  const overflowFormIdx = codeQaOverflow.body.elements.findIndex((el) => el.tag === 'form');
  const mdAbove = codeQaOverflow.body.elements
    .slice(0, overflowFormIdx)
    .find((el) => el.tag === 'markdown' && el.content.includes(longQuestion));
  assert.ok(mdAbove);
  const overflowInput = codeQaOverflow.body.elements[overflowFormIdx].elements.find(
    (el) => el.name === 'question'
  );
  assert.equal(overflowInput.default_value, '');
  assert.equal(overflowInput.required, false);

  // Quick Handoff with 0 repos renders friendly notice without broken empty select
  assert.equal(cards[5].body.elements.some((el) => el.tag === 'form'), false);
  // Single repo auto-preselected
  const singleHandoffForm = cards[6].body.elements.find((el) => el.tag === 'form');
  assert.equal(
    singleHandoffForm.elements.find((el) => el.tag === 'select_static').initial_option,
    'UPS1-3K'
  );

  // prefilledBranchHint populates branch_hint default_value cleanly while passing Card 2.0 validation
  const withBranchQa = buildQuickCodeQaCard({
    repos: sampleRepos,
    preselectedRepoId: 'INV3KU',
    prefilledBranchHint: 'Dev_zy',
  });
  const withBranchHandoff = buildQuickHandoffCard({
    repos: sampleRepos,
    preselectedRepoId: 'UPS1-3K',
    prefilledBranchHint: '天科纳能',
  });
  assert.equal(validateCard2Schema(withBranchQa), true);
  assert.equal(validateCard2Schema(withBranchHandoff), true);
  assert.equal(
    withBranchQa.body.elements.find((e) => e.tag === 'form').elements.find((e) => e.name === 'branch_hint')
      .default_value,
    'Dev_zy'
  );
  assert.equal(
    withBranchHandoff.body.elements
      .find((e) => e.tag === 'form')
      .elements.find((e) => e.name === 'branch_hint').default_value,
    '天科纳能'
  );

  // normalizeSdkMessageEvent extracts attached files from Feishu post.files
  const postWithFiles = normalizeSdkMessageEvent({
    sender: { sender_id: { open_id: 'ou_u1' }, sender_type: 'user' },
    message: {
      message_id: 'om_post_files',
      chat_id: 'oc_p2p',
      chat_type: 'p2p',
      message_type: 'post',
      content: JSON.stringify({
        zh_cn: {
          title: '故障日志',
          content: [[{ tag: 'text', text: '请排查附件' }]],
          files: [{ file_key: 'fk_1', file_name: 'ovp.log' }],
        },
      }),
    },
  });
  assert.ok(postWithFiles.content.includes('[file:ovp.log]'));
});

test('Batch 1 UX cards & LarkEventBus CLI degradation: ISO due date slicing, stateless quick task, clarify copy, and menu_v6 fallback', async () => {
  // 1. ISO timestamp due_iso is cleanly sliced to YYYY-MM-DD in date_picker
  const isoTaskCard = buildTaskPreviewCard({
    caseId: 'case_iso_1',
    taskDraft: {
      summary: '核对升级包',
      description: '确认版本',
      due_iso: '2026-11-30T18:00:00+08:00',
    },
  });
  assert.equal(validateCard2Schema(isoTaskCard), true);
  const picker = isoTaskCard.body.elements
    .find((e) => e.tag === 'form')
    .elements.find((e) => e.tag === 'date_picker');
  assert.equal(picker.initial_date, '2026-11-30');

  // 2. Stateless empty ! quick task panel omits false auto-detected copy and CONVERT_TO_CODE_QA
  const quickTaskCard = buildTaskPreviewCard({ isQuickPanel: true });
  assert.equal(validateCard2Schema(quickTaskCard), true);
  const quickTaskJson = JSON.stringify(quickTaskCard);
  assert.equal(quickTaskJson.includes('识别为待办任务'), false);
  assert.equal(quickTaskJson.includes(CARD_ACTIONS.CONVERT_TO_CODE_QA), false);
  assert.ok(quickTaskJson.includes(CARD_ACTIONS.SUBMIT_QUICK_TASK));

  // 3. Clarify card uses standalone editable multiline input without required and removes blue copy button
  const clarifyCard = buildClarifyCard({
    caseId: 'case_cl_1',
    summary: '缺版本号',
    missingInfo: ['固件版本号'],
    suggestedFollowup: '请问一下固件版本是多少？',
    copiedToClipboard: true,
  });
  assert.equal(validateCard2Schema(clarifyCard), true);
  assert.equal(clarifyCard.body.elements.some((e) => e.tag === 'form'), false);
  const clInput = clarifyCard.body.elements.find((e) => e.tag === 'input' && e.name === 'followup_reply');
  assert.ok(clInput, 'Clarify card must render standalone editable multiline input');
  assert.equal(clInput.input_type, 'multiline_text');
  assert.equal(clInput.label.content, '建议追问话术（可直接编辑后复制）');
  assert.equal(clInput.default_value, '请问一下固件版本是多少？');
  assert.equal(Object.prototype.hasOwnProperty.call(clInput, 'required'), false);
  const clCopyBtn = clarifyCard.body.elements.find(
    (e) => e.tag === 'button' && e.behaviors?.[0]?.value?.action === CARD_ACTIONS.COPY_FOLLOWUP
  );
  assert.equal(clCopyBtn, undefined, 'Clarify card must not render blue copy button');
  assert.equal(JSON.stringify(clarifyCard).includes('📋 获取可复制追问'), false);
  assert.equal(JSON.stringify(clarifyCard).includes(CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY), false);

  // Clarify card >900-char overflow renders full markdown above + standalone editable box cleanly
  const longFollowup = '麻烦补充现场报错截图与固件版本号。'.repeat(65);
  assert.ok(longFollowup.length > 900);
  const clarifyOverflow = buildClarifyCard({
    caseId: 'case_cl_overflow',
    summary: '缺现场信息',
    missingInfo: ['现场日志'],
    suggestedFollowup: longFollowup,
  });
  assert.equal(validateCard2Schema(clarifyOverflow), true);
  assert.ok(
    clarifyOverflow.body.elements.some((e) => e.tag === 'markdown' && e.content.includes(longFollowup))
  );
  const clOverflowInput = clarifyOverflow.body.elements.find(
    (e) => e.tag === 'input' && e.name === 'followup_reply'
  );
  assert.ok(clOverflowInput);
  assert.equal(clOverflowInput.default_value, '');
  assert.equal(Object.prototype.hasOwnProperty.call(clOverflowInput, 'required'), false);

  // 4. Task completed card uses primaryActionUrl for 查看飞书任务
  const taskDone = buildCompletedCard({
    title: '✅ 飞书任务已创建',
    detailMarkdown: '**任务标题**：测试',
    primaryActionUrl: 'https://applink.feishu.cn/client/todo/detail?guid=t1',
    primaryActionText: '查看飞书任务',
    sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1',
  });
  assert.equal(validateCard2Schema(taskDone), true);
  const btnRow = taskDone.body.elements.find((e) => e.tag === 'column_set');
  assert.equal(btnRow.columns[0].elements[0].text.content, '查看飞书任务');
  assert.equal(btnRow.columns[0].elements[0].type, 'primary_filled');
  assert.equal(btnRow.columns[1].elements[0].text.content, '打开原会话');

  // 5. LarkEventBus with appId & empty appSecret warns explicitly and spawns optional menu_v6 fallback without infinite restart
  const warnings = [];
  const spawned = [];
  const bus = new LarkEventBus({
    binPath: 'mock-lark-cli.exe',
    appId: 'cli_only_no_secret',
    appSecret: '',
    spawnFn: (bin, args) => {
      const child = createFakeChild();
      spawned.push({ bin, args, child });
      return child;
    },
    logger: {
      info() {},
      warn: (m) => warnings.push(String(m)),
      error() {},
    },
    backoffMs: [15],
  });

  const menuEvents = [];
  bus.on('bot_menu', (ev) => menuEvents.push(ev));
  bus.start();

  assert.equal(bus.mode, 'cli');
  assert.equal(bus.degradedReason, 'missing_app_secret');
  assert.ok(warnings.some((w) => w.includes('appSecret')));
  assert.equal(spawned.length, 3);
  assert.deepEqual(spawned[2].args, ['event', 'consume', 'application.bot.menu_v6', '--as', 'bot']);

  // Unready exit of optional menu_v6 warns and does NOT respawn
  spawned[2].child.emit('close', 1, null);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(spawned.length, 3);
  assert.ok(warnings.some((w) => w.includes('application.bot.menu_v6')));

  const stopPromise = bus.stop();
  spawned[0].child.emit('close', 0, null);
  spawned[1].child.emit('close', 0, null);
  await stopPromise;
});

test('Batch 2 cards & enricher: unified discard labels, no unjustified primary highlight in picker, clean RepoPicker, knowledge approval card, removed upgrade card, and unsupported cloud link warnings', async () => {
  const { extractFeishuUnsupportedCloudUrls } = await import('../src/lark/enricher.mjs');

  // 1. Target picker: marks (无私聊记录), uses default (no unjustified primary_filled), footer uses 暂不处理
  const picker = buildTargetPickerCard({
    caseId: 'c_tp_b2',
    query: '张',
    candidates: [
      { kind: 'p2p', chatId: 'oc_1', userId: 'ou_1', label: '张三' },
      { kind: 'p2p', chatId: '', userId: 'ou_2', label: '张无私聊' },
    ],
  });
  assert.equal(validateCard2Schema(picker), true);
  const pickerBtns = picker.body.elements.filter((el) => el.tag === 'button');
  assert.equal(pickerBtns.some((b) => b.type === 'primary_filled'), false);
  assert.ok(pickerBtns[1].text.content.includes('(无私聊记录)'));
  assert.ok(JSON.stringify(picker).includes('"content":"暂不处理"'));

  // 2. Deprecated buildRepoPickerCard and buildDirectChatUpgradeCard have been removed from cards.mjs
  const cardsModule = await import('../src/lark/cards.mjs');
  assert.equal('buildRepoPickerCard' in cardsModule, false, 'deprecated buildRepoPickerCard must be removed');
  assert.equal(
    'buildDirectChatUpgradeCard' in cardsModule,
    false,
    'unreachable buildDirectChatUpgradeCard must be removed'
  );

  // 3. DemandApproval card for knowledge repo hides branch select & IDE handoff button
  const kbApproval = buildDemandApprovalCard({
    caseId: 'c_kb_ap',
    recommendedRepo: { id: 'kb1', label: '售后知识库', kind: 'knowledge' },
    allRepos: [{ id: 'kb1', label: '售后知识库', kind: 'knowledge' }],
    branchOptions: [{ value: 'refs/heads/main', text: 'main' }],
    pendingFollowupsCount: 2,
  });
  assert.equal(validateCard2Schema(kbApproval), true);
  const kbJson = JSON.stringify(kbApproval);
  assert.equal(kbJson.includes('branch_select'), false);
  assert.equal(kbJson.includes('IDE'), false);
  assert.ok(kbJson.includes('开始检索知识库'));
  assert.ok(kbJson.includes(CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS));

  // 4. Unsupported Feishu cloud URLs cover slides, mindnotes, file, drive/folder, docs
  const urls = extractFeishuUnsupportedCloudUrls(
    '看下 https://corp.feishu.cn/slides/S1 https://corp.feishu.cn/mindnotes/M1 https://corp.feishu.cn/file/F1 https://corp.feishu.cn/drive/folder/D1 https://corp.feishu.cn/docs/OldDoc1 以及支持的 https://corp.feishu.cn/docx/NewDoc1'
  );
  assert.equal(urls.length, 5);
  assert.equal(urls.some((u) => u.includes('/docx/')), false);

  // 6. Task preview card supports pendingFollowupsCount bring-in button and unified 改为查仓库 / 暂不处理 labels
  const taskCard = buildTaskPreviewCard({
    caseId: 'c_task_b2',
    taskDraft: { summary: '核对参数表', description: '检查电压阈值' },
    pendingFollowupsCount: 1,
  });
  assert.equal(validateCard2Schema(taskCard), true);
  const taskJson = JSON.stringify(taskCard);
  assert.ok(taskJson.includes(CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS));
  assert.ok(taskJson.includes('改为查仓库'));
  assert.ok(taskJson.includes('暂不处理'));

  // 7. LarkEventBus preserves everReady across reconnects for optional application.bot.menu_v6 consumer
  const menuChildren = [];
  const reconnectBus = new LarkEventBus({
    binPath: 'lark-cli.exe',
    appId: 'cli_test_reconnect',
    appSecret: '',
    backoffMs: [15, 15],
    logger: { info() {}, warn() {}, error() {} },
    spawnFn: (_bin, args) => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new PassThrough();
      child.stdin.on('finish', () => child.emit('close', 0, null));
      child.kill = () => child.emit('close', 0, null);
      if (args.includes('application.bot.menu_v6')) {
        menuChildren.push(child);
      }
      return child;
    },
  });
  try {
    reconnectBus.start();
    assert.equal(menuChildren.length, 1);
    // First spawn becomes ready, then disconnects transiently
    menuChildren[0].stderr.write('[event] ready\n');
    await new Promise((r) => setTimeout(r, 10));
    menuChildren[0].emit('close', 1, null);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(menuChildren.length, 2, 'optional consumer should reconnect after being ready once');
    // Second spawn fails before ready (transient outage) -> must STILL retry because everReady was true
    menuChildren[1].emit('close', 1, null);
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(
      menuChildren.length >= 3,
      'optional consumer must preserve everReady across reconnects instead of permanently dying on first failed retry'
    );
  } finally {
    await reconnectBus.stop();
  }
});

test('buildReplyReviewCard localizes confidence enums to Chinese and preserves Chinese inputs', () => {
  const cases = [
    ['HIGH', '高把握'],
    ['MID', '需核实'],
    ['LOW', '仅供参考'],
    ['low', '仅供参考'],
    ['medium', '需核实'],
    ['VERY LOW', '仅供参考'],
    ['VERY-LOW', '仅供参考'],
    ['very  low', '仅供参考'],
    ['UNKNOWN', '待确认'],
    ['高把握', '高把握'],
    ['需现场复测', '需现场复测'],
  ];
  for (const [input, expected] of cases) {
    const card = buildReplyReviewCard({
      caseId: `case_conf_${input}`,
      repoLabel: 'repo-a',
      internalAnalysis: '分析结论',
      confidence: input,
    });
    assert.equal(validateCard2Schema(card), true);
    const headerText = card.body.elements[0].content;
    assert.ok(
      headerText.includes(`**把握度**：\`${expected}\``),
      `expected "${input}" to render as "${expected}", got: ${headerText}`
    );
    if (/^[A-Z_\-\s]+$/i.test(input)) {
      assert.equal(
        headerText.includes(`\`${input}\``),
        false,
        `raw English confidence "${input}" should not leak to card header`
      );
    }
  }

  for (const emptyVal of ['', '   ', null, undefined]) {
    const noConfidenceCard = buildReplyReviewCard({
      caseId: `case_conf_empty_${String(emptyVal)}`,
      repoLabel: 'repo-a',
      internalAnalysis: '分析结论',
      confidence: emptyVal,
    });
    assert.equal(validateCard2Schema(noConfidenceCard), true);
    assert.equal(noConfidenceCard.body.elements[0].content.includes('把握度'), false);
  }
});

test('buildErrorCard renders optional IDE handoff button only when showHandoffButton is true', () => {
  const defaultErr = buildErrorCard({
    caseId: 'case_err_default',
    title: '操作执行失败',
    errorMessage: '网络超时',
  });
  assert.equal(validateCard2Schema(defaultErr), true);
  const defaultJson = JSON.stringify(defaultErr);
  assert.ok(defaultJson.includes('重试分析'));
  assert.equal(defaultJson.includes('转本机 IDE 深查'), false);
  assert.equal(defaultJson.includes(CARD_ACTIONS.HANDOFF_DEEP_QA), false);

  const codeErr = buildErrorCard({
    caseId: 'case_err_code',
    title: '操作执行失败',
    errorMessage: '本次处理超时了，建议点击「转本机 IDE 深查」。',
    sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_1',
    showHandoffButton: true,
  });
  assert.equal(validateCard2Schema(codeErr), true);
  const codeJson = JSON.stringify(codeErr);
  assert.ok(codeJson.includes('🚀 转本机 IDE 深查'));
  assert.ok(codeJson.includes(`"action":"${CARD_ACTIONS.HANDOFF_DEEP_QA}"`));
  assert.ok(codeJson.includes('"caseId":"case_err_code"'));
  assert.ok(codeJson.includes('打开原会话'));
});

test('P0-1: LarkEventBus tracks wsReady/transportMode health and retries native WS startup failures with bounded exponential backoff', async () => {
  const wsErrors = [];
  const logErrors = [];
  let startAttempts = 0;
  let capturedCallbacks = null;
  let closeCalls = 0;

  class FakeEventDispatcher {
    register() {
      return this;
    }
  }

  class FakeWSClient {
    constructor(opts) {
      capturedCallbacks = opts;
    }
    async start() {
      startAttempts += 1;
      if (startAttempts <= 2) {
        throw new Error(`network fail #${startAttempts}`);
      }
      // 3rd attempt succeeds and fires onReady
      capturedCallbacks.onReady?.();
    }
    close() {
      closeCalls += 1;
    }
  }

  const bus = new LarkEventBus({
    appId: 'cli_test_ws_retry',
    appSecret: 'sec_test_ws_retry',
    backoffMs: [15, 30],
    sdkModule: {
      EventDispatcher: FakeEventDispatcher,
      WSClient: FakeWSClient,
      Domain: { Feishu: 0 },
      LoggerLevel: { warn: 2 },
    },
    logger: {
      info() {},
      warn() {},
      error: (...args) => logErrors.push(args.map(String).join(' ')),
    },
  });

  assert.equal(bus.transportMode, 'native_ws');
  assert.equal(bus.wsReady, false);
  assert.equal(bus.isReady(), false);

  bus.on('ws_error', (ev) => wsErrors.push(ev));
  bus.start();

  // Wait for 2 failed attempts + 3rd successful attempt (15ms + 30ms + margin)
  await new Promise((r) => setTimeout(r, 150));

  assert.equal(startAttempts, 3);
  assert.equal(wsErrors.length, 2);
  assert.equal(wsErrors[0].willRetry, true);
  assert.equal(wsErrors[0].retryDelayMs, 15);
  assert.equal(wsErrors[1].willRetry, true);
  assert.equal(wsErrors[1].retryDelayMs, 30);
  assert.ok(logErrors.some((l) => l.includes('retrying in 15ms')));
  assert.ok(logErrors.some((l) => l.includes('retrying in 30ms')));
  assert.equal(bus.wsReady, true);
  assert.equal(bus.isReady(), true);
  assert.deepEqual(bus.getHealth(), {
    ready: true,
    wsReady: true,
    transportMode: 'native_ws',
    degradedReason: '',
    lastError: null,
  });

  // Reconnecting sets wsReady=false; reconnected restores wsReady=true
  capturedCallbacks.onReconnecting?.();
  assert.equal(bus.wsReady, false);
  assert.equal(bus.isReady(), false);
  capturedCallbacks.onReconnected?.();
  assert.equal(bus.wsReady, true);
  assert.equal(bus.isReady(), true);

  // Runtime onError surfaces unhealthy state
  capturedCallbacks.onError?.(new Error('ws terminal error'));
  assert.equal(bus.wsReady, false);
  assert.equal(bus.isReady(), false);
  assert.equal(bus.getHealth().lastError, 'ws terminal error');

  await bus.stop();
  assert.equal(bus.wsReady, false);
  assert.equal(bus.isReady(), false);
  assert.ok(closeCalls >= 1);

  // Exhausted maxWsStartRetries surfaces terminal unhealthy state and stops retrying
  let terminalAttempts = 0;
  const terminalEvents = [];
  const failingBus = new LarkEventBus({
    appId: 'cli_test_ws_fail',
    appSecret: 'sec_test_ws_fail',
    backoffMs: [10],
    maxWsStartRetries: 2,
    sdkModule: {
      EventDispatcher: FakeEventDispatcher,
      WSClient: class {
        async start() {
          terminalAttempts += 1;
          throw new Error('permanent auth reject');
        }
        close() {}
      },
      Domain: { Feishu: 0 },
      LoggerLevel: { warn: 2 },
    },
    logger: { info() {}, warn() {}, error() {} },
  });
  failingBus.on('ws_error', (ev) => terminalEvents.push(ev));
  failingBus.start();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(terminalAttempts, 2);
  assert.equal(terminalEvents.length, 2);
  assert.equal(terminalEvents[1].willRetry, false);
  assert.equal(failingBus.isReady(), false);
  assert.equal(failingBus.getHealth().lastError, 'permanent auth reject');
  await failingBus.stop();
});

test('P1-2: resolveResourceDownloadDir unifies resource download paths without double-nesting', async () => {
  const { DEFAULT_RESOURCE_DIR, resolveResourceDownloadDir } = await import('../src/types.mjs');
  const defaultOut = resolveResourceDownloadDir();
  assert.equal(defaultOut, path.join(DEFAULT_RESOURCE_DIR, 'lark-im-resources'));
  assert.equal(resolveResourceDownloadDir(defaultOut), defaultOut);
});

test('P0-1: LarkEventBus recovers via bounded backoff when SDK start() resolves and reports terminal failure via onError', async () => {
  const wsErrors = [];
  let startCount = 0;
  let closeCount = 0;
  let activeCallbacks = null;

  class FakeEventDispatcher {
    register() {
      return this;
    }
  }

  class AsyncSdkWSClient {
    constructor(opts) {
      activeCallbacks = opts;
    }
    async start() {
      startCount += 1;
      const attempt = startCount;
      const cbs = activeCallbacks;
      // Mirrors real @larksuiteoapi/node-sdk: start() resolves immediately, then fires onError/onReady async
      queueMicrotask(() => {
        if (attempt <= 2) {
          cbs.onError?.(new Error(`pullConnectConfig failed #${attempt}`));
        } else {
          cbs.onReady?.();
        }
      });
    }
    close() {
      closeCount += 1;
    }
  }

  const bus = new LarkEventBus({
    appId: 'cli_test_sdk_onerror',
    appSecret: 'sec_test_sdk_onerror',
    backoffMs: [15, 30],
    sdkModule: {
      EventDispatcher: FakeEventDispatcher,
      WSClient: AsyncSdkWSClient,
      Domain: { Feishu: 0 },
      LoggerLevel: { warn: 2 },
    },
    logger: { info() {}, warn() {}, error() {} },
  });

  bus.on('ws_error', (ev) => wsErrors.push(ev));
  bus.start();

  await new Promise((r) => setTimeout(r, 150));

  assert.equal(startCount, 3, 'Must retry via #startNativeWs after SDK onError terminal failures');
  assert.equal(wsErrors.length, 2);
  assert.equal(wsErrors[0].source, 'runtime');
  assert.equal(wsErrors[0].willRetry, true);
  assert.equal(wsErrors[0].retryDelayMs, 15);
  assert.equal(wsErrors[1].retryDelayMs, 30);
  assert.equal(bus.isReady(), true);
  assert.equal(bus.getHealth().lastError, null);
  assert.ok(closeCount >= 2, 'Failed WSClient instances must be closed before retrying');

  // Post-connect runtime onError resets backoff to backoffMs[0] and recovers automatically
  activeCallbacks.onError?.(new Error('reconnect exhausted'));
  assert.equal(bus.isReady(), false);
  assert.equal(bus.getHealth().lastError, 'reconnect exhausted');
  assert.equal(wsErrors[2].retryDelayMs, 15, 'Backoff must reset after successful onReady');

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(startCount, 4);
  assert.equal(bus.isReady(), true);
  assert.equal(bus.getHealth().lastError, null);

  await bus.stop();
});

test('P1-2: LarkCli.mgetMessages ensures explicit non-existent cwd exists before spawning lark-cli when downloadResources is true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-cli-cwd-'));
  const targetCwd = path.join(tmpDir, 'nested', 'resources');
  let capturedCwd = '';
  try {
    const cli = new LarkCli({
      binPath: 'lark-cli',
      spawnFn: (_bin, _args, opts) => {
        capturedCwd = opts.cwd;
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        queueMicrotask(() => {
          child.stdout.end(JSON.stringify({ ok: true, data: { messages: [] } }));
          child.emit('close', 0, null);
        });
        return child;
      },
    });
    const res = await cli.mgetMessages({
      messageIds: ['om_test_1'],
      as: 'user',
      downloadResources: true,
      cwd: targetCwd,
    });
    assert.equal(res.ok, true);
    assert.equal(capturedCwd, targetCwd);
    assert.equal(fs.existsSync(targetCwd), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
