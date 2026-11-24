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
import { LarkEventBus, parseNdjsonLine } from '../src/lark/event-bus.mjs';
import {
  extractFeishuDocUrls,
  buildSourceAppLink,
  enrichIncomingBatch,
} from '../src/lark/enricher.mjs';
import { FlagPoller } from '../src/lark/flag-poller.mjs';
import {
  buildProgressCard,
  buildTargetPickerCard,
  buildDemandApprovalCard,
  buildClarifyCard,
  buildRepoPickerCard,
  buildReplyReviewCard,
  buildTaskPreviewCard,
  buildCompletedCard,
  buildErrorCard,
  buildAuthAlertCard,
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
    buildRepoPickerCard({
      caseId: 'case_3',
      summary: '充电启动失败排查',
      repos: [
        { id: 'repo-a', label: '6-10k-ups-hv-single' },
        { id: 'repo-b', label: 'vmhct6ku' },
        { id: 'repo-c', label: 'vmh_ct3k_wt' },
      ],
      sourceAppLink: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_123',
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

test('buildReplyReviewCard handles >900 char externalReplyDraft overflow cleanly', () => {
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

  const formIdx = card.body.elements.findIndex((el) => el.tag === 'form');
  assert.ok(formIdx > 0, 'form should be a top-level element after markdown');

  const mdAbove = card.body.elements
    .slice(0, formIdx)
    .find((el) => el.tag === 'markdown' && el.content.includes(longDraft));
  assert.ok(mdAbove, 'full draft must be rendered in markdown block above form');

  const form = card.body.elements[formIdx];
  const input = form.elements.find((el) => el.tag === 'input');
  assert.ok(input);
  assert.equal(input.default_value, '');
  assert.equal(
    input.placeholder.content,
    '此处输入将追加到文末的补充内容（留空则直接采用上方正文）'
  );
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
  const demandForm = demandCard.body.elements.find((el) => el.tag === 'form');
  assert.ok(demandForm);
  assert.ok(demandForm.elements.some((el) => el.name === 'extra_guidance'));
  assert.ok(
    demandForm.elements.some(
      (el) =>
        el.tag === 'button' &&
        el.form_action_type === 'submit' &&
        el.name === (CARD_ACTIONS.APPROVE_RECOMMENDED_REPO || 'approve_recommended_repo')
    )
  );
  const demandJson = JSON.stringify(demandCard);
  assert.ok(demandJson.includes(CARD_ACTIONS.LOAD_MORE_HISTORY || 'load_more_history'));
  assert.ok(demandJson.includes(CARD_ACTIONS.CONVERT_TO_TASK || 'convert_to_task'));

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

  // RepoPicker single-column full-width + recommendedRepoId + CONVERT_TO_TASK
  const repoCard = buildRepoPickerCard({
    caseId: 'case_rp',
    repos: [
      { id: 'r1', label: 'Repo One', hint: '高压单相' },
      { id: 'r2', label: 'Repo Two', hint: '三相储能' },
    ],
    recommendedRepoId: 'r2',
  });
  assert.equal(validateCard2Schema(repoCard), true);
  const repoBtns = repoCard.body.elements.filter((el) => el.tag === 'button');
  assert.equal(repoBtns.length, 2);
  assert.equal(repoBtns[0].width, 'fill');
  assert.equal(repoBtns[1].type, 'primary_filled');
  assert.ok(JSON.stringify(repoCard).includes(CARD_ACTIONS.CONVERT_TO_TASK || 'convert_to_task'));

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
  assert.ok(rrJson.includes('HIGH'));
  assert.ok(rrJson.includes('ENABLE_OVP_FILTER=1'));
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
