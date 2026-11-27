import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseLookupQuery,
  parseLookupBody,
  parseDmCommand,
  matchRepoToken,
  resolveLookupTarget,
  fetchReverseTimelinePage,
  formatTimelineForPrompt,
  selectWindowMessages,
  materializeSelectedWindow,
} from '../src/lark/lookup.mjs';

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

test('parseLookupQuery recognizes short person/group queries and rejects non-lookup inputs', () => {
  assert.deepEqual(parseLookupQuery('张三'), {
    isLookup: true,
    targetQuery: '张三',
    focusHint: '',
    explicitGroup: false,
  });

  assert.deepEqual(parseLookupQuery('张三 E03告警'), {
    isLookup: true,
    targetQuery: '张三',
    focusHint: 'E03告警',
    explicitGroup: false,
  });

  assert.deepEqual(parseLookupQuery('群:研发测试群 母线电压'), {
    isLookup: true,
    targetQuery: '研发测试群',
    focusHint: '母线电压',
    explicitGroup: true,
  });

  assert.deepEqual(parseLookupQuery('群： 硬件售后群'), {
    isLookup: true,
    targetQuery: '硬件售后群',
    focusHint: '',
    explicitGroup: true,
  });

  for (const invalid of [
    '',
    '   ',
    '/status',
    '看下 https://x.feishu.cn/docx/123',
    '第一行\n第二行',
    '这是一段超过三十个字的长消息用来描述复杂的现场问题和背景信息',
    '二十一字符的超级长目标名字一二三四五六七八九十',
  ]) {
    assert.equal(parseLookupQuery(invalid).isLookup, false, `Expected non-lookup for: ${invalid}`);
  }
});

test('resolveLookupTarget handles p2p resolved, hasChatted=false retry, no_p2p, ambiguous, and group fallback', async () => {
  const uatQueue = createPassthroughUatQueue();
  const userSearchCalls = [];
  const chatSearchCalls = [];

  // 1. Retry hasChatted=false -> single resolved p2p
  let mockCli = {
    async searchUsers(opts) {
      userSearchCalls.push(opts);
      if (opts.hasChatted) {
        return { ok: true, data: { ok: true, data: { users: [] } } };
      }
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            users: [
              {
                open_id: 'ou_zhangsan',
                p2p_chat_id: 'oc_p2p_1',
                localized_name: '张三',
                department: '研发部',
                enterprise_email: 'zhangsan@corp.com',
              },
            ],
          },
        },
      };
    },
    async searchChats(opts) {
      chatSearchCalls.push(opts);
      return { ok: true, data: { ok: true, data: { items: [] } } };
    },
  };

  const res1 = await resolveLookupTarget({ targetQuery: '张三', larkCli: mockCli, uatQueue });
  assert.equal(res1.status, 'resolved');
  assert.equal(res1.target.kind, 'p2p');
  assert.equal(res1.target.chatId, 'oc_p2p_1');
  assert.equal(res1.target.userId, 'ou_zhangsan');
  assert.equal(res1.target.department, '研发部');
  assert.equal(userSearchCalls.length, 2);
  assert.equal(chatSearchCalls.length, 0);
  assert.equal(uatQueue.calls.length, 2);

  // 2. Single user without p2p_chat_id -> no_p2p
  mockCli.searchUsers = async () => ({
    ok: true,
    data: { ok: true, data: { users: [{ open_id: 'ou_nop2p', localized_name: '李四' }] } },
  });
  const res2 = await resolveLookupTarget({ targetQuery: '李四', larkCli: mockCli, uatQueue });
  assert.equal(res2.status, 'no_p2p');
  assert.equal(res2.target.userId, 'ou_nop2p');

  // 3. Multiple users -> ambiguous capped at 8
  mockCli.searchUsers = async () => ({
    ok: true,
    data: {
      ok: true,
      data: {
        users: Array.from({ length: 10 }, (_, i) => ({
          open_id: `ou_${i}`,
          p2p_chat_id: `oc_${i}`,
          localized_name: `王${i}`,
        })),
      },
    },
  });
  const res3 = await resolveLookupTarget({ targetQuery: '王', larkCli: mockCli, uatQueue });
  assert.equal(res3.status, 'ambiguous');
  assert.equal(res3.targetKind, 'p2p');
  assert.equal(res3.candidates.length, 8);

  // 4. explicitGroup=true skips searchUsers, filters normal chats, resolves single chat
  let userCalledForGroup = false;
  mockCli.searchUsers = async () => {
    userCalledForGroup = true;
    return { ok: true, data: { data: { users: [] } } };
  };
  mockCli.searchChats = async () => ({
    ok: true,
    data: {
      ok: true,
      data: {
        items: [
          { chat_id: 'oc_disbanded', name: '旧群', chat_status: 'disbanded' },
          { chat_id: 'oc_active', name: 'UPS 售后群', chat_status: 'normal' },
        ],
      },
    },
  });
  const res4 = await resolveLookupTarget({
    targetQuery: 'UPS',
    explicitGroup: true,
    larkCli: mockCli,
    uatQueue,
  });
  assert.equal(userCalledForGroup, false);
  assert.equal(res4.status, 'resolved');
  assert.equal(res4.target.kind, 'group');
  assert.equal(res4.target.chatId, 'oc_active');

  // 5. Fallback from 0 users to not_found
  mockCli.searchUsers = async () => ({ ok: true, data: { data: { users: [] } } });
  mockCli.searchChats = async () => ({ ok: true, data: { data: { items: [] } } });
  const res5 = await resolveLookupTarget({ targetQuery: '不存在', larkCli: mockCli, uatQueue });
  assert.equal(res5.status, 'not_found');
});

test('fetchReverseTimelinePage, formatTimelineForPrompt, and selectWindowMessages process timeline cleanly', async () => {
  const uatQueue = createPassthroughUatQueue();
  const listCalls = [];
  const mockCli = {
    async listChatMessages(opts) {
      listCalls.push(opts);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            has_more: true,
            page_token: 'next_tok',
            messages: [
              {
                message_id: 'om_3',
                create_time: '2026-11-24 10:05',
                sender: { id: 'ou_owner', name: 'Joey' },
                msg_type: 'text',
                content: '好的我看下',
              },
              {
                message_id: 'om_deleted',
                deleted: true,
                create_time: '2026-11-24 10:03',
                sender: { id: 'ou_col' },
                content: '已撤回',
              },
              {
                message_id: 'om_1',
                create_time: '2026-11-24 10:00',
                sender: { id: 'ou_col', name: '张三' },
                msg_type: 'text',
                content: 'E03 告警',
              },
              {
                message_id: 'om_2',
                create_time: '2026-11-24 10:02',
                sender: { id: 'ou_col', name: '张三' },
                msg_type: 'image',
                content: '',
              },
            ],
          },
        },
      };
    },
  };

  const page = await fetchReverseTimelinePage({
    chatId: 'oc_chat',
    pageToken: 'prev_tok',
    pageSize: 25,
    larkCli: mockCli,
    uatQueue,
  });
  assert.equal(page.ok, true);
  assert.equal(page.hasMore, true);
  assert.equal(page.pageToken, 'next_tok');
  assert.equal(page.messages.length, 3);
  assert.equal(listCalls[0].noReactions, true);
  assert.equal(listCalls[0].pageToken, 'prev_tok');
  assert.equal(listCalls[0].as, 'user');

  const formatted = formatTimelineForPrompt(page.messages, 'ou_owner');
  assert.deepEqual(
    formatted.sortedMessages.map((m) => m.message_id),
    ['om_1', 'om_2', 'om_3']
  );
  assert.equal(formatted.timeRangeLabel, '2026-11-24 10:00 ~ 2026-11-24 10:05');
  assert.ok(formatted.timelineText.includes('[id:om_1][2026-11-24 10:00][同事:张三] E03 告警'));
  assert.ok(formatted.timelineText.includes('[id:om_2][2026-11-24 10:02][同事:张三] [image]'));
  assert.ok(formatted.timelineText.includes('[id:om_3][2026-11-24 10:05][我:Joey] 好的我看下'));

  const sliced = selectWindowMessages(formatted.sortedMessages, 'om_1', 'om_2');
  assert.deepEqual(
    sliced.map((m) => m.message_id),
    ['om_1', 'om_2']
  );

  const fallbackSliced = selectWindowMessages(formatted.sortedMessages, 'om_missing', 'om_other');
  assert.equal(fallbackSliced.length, 3);
});

test('materializeSelectedWindow downloads media for selected window as user, chunks <=50, extracts previews/docs, and preserves message_app_link', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-agy-lookup-'));
  try {
    const logPath = path.join(dir, 'fault.log');
    fs.writeFileSync(logPath, 'ERR_CODE=E03\nBUS_VOLT=450V\n', 'utf8');

    const mgetCalls = [];
    const docCalls = [];
    const uatQueue = createPassthroughUatQueue();
    const mockCli = {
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
                body: { content: JSON.stringify({ file_key: `fk_${id}`, file_name: 'fault.log' }) },
                resources: [
                  {
                    message_id: id,
                    key: `fk_${id}`,
                    type: 'file',
                    local_path: 'fault.log',
                    size_bytes: 28,
                  },
                ],
              })),
            },
          },
        };
      },
      async fetchDoc({ url }) {
        docCalls.push(url);
        return {
          ok: true,
          data: { ok: true, data: { document: { document_id: 'D1', content: 'Doc body' } } },
        };
      },
    };

    const selectedMessages = [
      {
        message_id: 'om_txt',
        msg_type: 'text',
        create_time: '1000',
        content: '日志和文档见 https://corp.feishu.cn/docx/D1',
        message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_txt&position=10',
      },
      {
        message_id: 'om_big',
        msg_type: 'file',
        create_time: '1500',
        content: '超大附件',
        resources: [{ message_id: 'om_big', key: 'fk_big', type: 'file', name: 'huge.zip', size_bytes: 20 * 1024 * 1024 }],
      },
      ...Array.from({ length: 55 }, (_, i) => ({
        message_id: `om_media_${i}`,
        msg_type: 'file',
        create_time: String(2000 + i),
        content: `附件 ${i}`,
        message_app_link: `https://applink.feishu.cn/client/message/open?messageId=om_media_${i}&position=${100 + i}`,
      })),
    ];

    const result = await materializeSelectedWindow({
      selectedMessages,
      target: { kind: 'p2p', chatId: 'oc_p2p', userId: 'ou_col', label: '张三' },
      larkCli: mockCli,
      uatQueue,
      resourceDir: dir,
      maxAttachmentBytes: 15 * 1024 * 1024,
    });

    // 55 eligible media messages -> 2 mget chunks (50 + 5), om_big skipped pre-download
    assert.equal(mgetCalls.length, 2);
    assert.equal(mgetCalls[0].as, 'user');
    assert.equal(mgetCalls[0].messageIds.length, 50);
    assert.equal(mgetCalls[1].messageIds.length, 5);
    assert.equal(mgetCalls.flatMap((c) => c.messageIds).includes('om_big'), false);

    assert.equal(docCalls.length, 1);
    assert.equal(result.docExcerpts.length, 1);
    assert.ok(result.attachmentPreviews.some((p) => p.status === 'skipped_large' && p.name === 'huge.zip'));
    assert.ok(
      result.attachmentPreviews.some(
        (p) => p.status === 'previewed' && p.name === 'fault.log' && p.previewText.includes('ERR_CODE=E03')
      )
    );
    assert.equal(
      result.sourceAppLink,
      'https://applink.feishu.cn/client/message/open?messageId=om_media_54&position=154'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('GATE-4 Case 3b382f51 regression: --order desc same-minute timeline preserves position order through format, select, and materialize', async () => {
  // Exact reverse-order page as returned by listChatMessages --order desc
  const descMessages = [
    {
      message_id: 'om_1106',
      chat_id: 'oc_3b38',
      create_time: '2026-11-24 16:15',
      message_position: 1106,
      sender: { id: 'ou_col', name: '张三' },
      msg_type: 'text',
      content: '软启时间是多少来着',
      message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_1106&position=1106',
    },
    {
      message_id: 'om_1105',
      chat_id: 'oc_3b38',
      create_time: '2026-11-24 16:15',
      message_position: 1105,
      sender: { id: 'ou_col', name: '张三' },
      msg_type: 'image',
      content: '',
      message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_1105&position=1105',
    },
    {
      message_id: 'om_1104',
      chat_id: 'oc_3b38',
      create_time: '2026-11-24 16:15',
      message_position: 1104,
      sender: { id: 'ou_col', name: '张三' },
      msg_type: 'text',
      content: '没事 不用了',
      message_app_link: 'https://applink.feishu.cn/client/message/open?messageId=om_1104&position=1104',
    },
    {
      message_id: 'om_1103',
      chat_id: 'oc_3b38',
      create_time: '2026-11-24 16:05',
      message_position: 1103,
      sender: { id: 'ou_owner', name: 'Joey' },
      msg_type: 'text',
      content: '我开完会看看',
    },
    {
      message_id: 'om_1099',
      chat_id: 'oc_3b38',
      create_time: '2026-11-24 16:00',
      message_position: 1099,
      sender: { id: 'ou_col', name: '张三' },
      msg_type: 'text',
      content: '告警61',
    },
  ];

  const formatted = formatTimelineForPrompt(descMessages, 'ou_owner', { sourceOrder: 'desc' });
  assert.deepEqual(
    formatted.sortedMessages.map((m) => m.message_id),
    ['om_1099', 'om_1103', 'om_1104', 'om_1105', 'om_1106']
  );
  const lines = formatted.timelineText.split('\n');
  assert.ok(lines[lines.length - 1].includes('软启时间是多少来着'));

  const selected = selectWindowMessages(descMessages, 'om_1104', 'om_1106', { sourceOrder: 'desc' });
  assert.deepEqual(
    selected.map((m) => m.message_id),
    ['om_1104', 'om_1105', 'om_1106']
  );

  // mgetMessages returns minute-precision create_time WITHOUT message_position or message_app_link
  const mockCli = {
    async mgetMessages({ messageIds }) {
      assert.deepEqual(messageIds, ['om_1105']);
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            messages: [
              {
                message_id: 'om_1105',
                msg_type: 'image',
                create_time: '2026-11-24 16:15',
                content: '',
              },
            ],
          },
        },
      };
    },
  };

  const materialized = await materializeSelectedWindow({
    selectedMessages: selected,
    target: { kind: 'p2p', chatId: 'oc_3b38', userId: 'ou_col', label: '张三' },
    larkCli: mockCli,
    uatQueue: createPassthroughUatQueue(),
  });

  assert.deepEqual(
    materialized.rawMessages.map((m) => m.message_id),
    ['om_1104', 'om_1105', 'om_1106']
  );
  assert.equal(materialized.rawMessages[1].message_position, 1105);
  assert.equal(
    materialized.sourceAppLink,
    'https://applink.feishu.cn/client/message/open?messageId=om_1106&position=1106'
  );
  assert.equal(
    materialized.combinedText,
    '没事 不用了\n\n[image]\n\n软启时间是多少来着'
  );
});

test('formatTimelineForPrompt and selectWindowMessages reverse same-minute --order desc without message_position and preserve ascending input', () => {
  const sameMinuteDesc = [
    { message_id: 'om_3', create_time: '2026-11-24 16:15', sender: { id: 'ou_col' }, content: '第三条' },
    { message_id: 'om_2', create_time: '2026-11-24 16:15', sender: { id: 'ou_col' }, content: '第二条' },
    { message_id: 'om_1', create_time: '2026-11-24 16:15', sender: { id: 'ou_col' }, content: '第一条' },
  ];

  const formatted = formatTimelineForPrompt(sameMinuteDesc, 'ou_owner');
  assert.deepEqual(
    formatted.sortedMessages.map((m) => m.message_id),
    ['om_1', 'om_2', 'om_3']
  );

  const selectedFromDesc = selectWindowMessages(sameMinuteDesc, 'om_1', 'om_3', { sourceOrder: 'desc' });
  assert.deepEqual(
    selectedFromDesc.map((m) => m.message_id),
    ['om_1', 'om_2', 'om_3']
  );

  // Ascending input without message_position preserves original ascending order
  const sameMinuteAsc = [
    { message_id: 'om_1', create_time: '2026-11-24 16:15', content: '第一条' },
    { message_id: 'om_2', create_time: '2026-11-24 16:15', content: '第二条' },
    { message_id: 'om_3', create_time: '2026-11-24 16:15', content: '第三条' },
  ];
  const selectedFromAsc = selectWindowMessages(sameMinuteAsc, 'om_1', 'om_3');
  assert.deepEqual(
    selectedFromAsc.map((m) => m.message_id),
    ['om_1', 'om_2', 'om_3']
  );
});

test('matchRepoToken matches exact, normalized, unique prefix/substring and refuses ambiguous or 1-char tokens', () => {
  const repos = [
    { id: 'UPS1-3K', label: 'UPS1-3K', hint: 'UPS 1-3K' },
    { id: 'UPS6-10K', label: 'UPS6-10K', hint: 'UPS 6-10K' },
    { id: 'INV3KU', label: 'INV3KU', hint: '3KU' },
    { id: 'INV6KU', label: 'INV6KU', hint: '6KU' },
    { id: 'INVBOOT', label: 'INVBOOT', hint: 'Bootloader' },
  ];

  assert.equal(matchRepoToken('INV3KU', repos)?.id, 'INV3KU');
  assert.equal(matchRepoToken('inv3ku', repos)?.id, 'INV3KU');
  assert.equal(matchRepoToken('ups13k', repos)?.id, 'UPS1-3K');
  assert.equal(matchRepoToken('ups610k', repos)?.id, 'UPS6-10K');
  assert.equal(matchRepoToken('invb', repos)?.id, 'INVBOOT');
  assert.equal(matchRepoToken('3ku', repos)?.id, 'INV3KU');
  assert.equal(matchRepoToken('boot', repos)?.id, 'INVBOOT');

  // Ambiguous across UPS1-3K and UPS6-10K -> null
  assert.equal(matchRepoToken('ups', repos), null);
  assert.equal(matchRepoToken('inv', repos), null);
  // Single char or empty -> null
  assert.equal(matchRepoToken('u', repos), null);
  assert.equal(matchRepoToken('', repos), null);
  assert.equal(matchRepoToken('E03', repos), null);
});

test('parseDmCommand routes halfwidth/fullwidth symbols (@/#/!/~), slash commands, Feishu doc links, and direct chat', () => {
  const repos = [
    { id: 'UPS1-3K', label: 'UPS1-3K' },
    { id: 'UPS6-10K', label: 'UPS6-10K' },
    { id: 'INV3KU', label: 'INV3KU' },
  ];

  // Slash commands including /new
  assert.deepEqual(parseDmCommand('/new', repos), { kind: 'slash', command: '/new' });
  assert.deepEqual(parseDmCommand('/STATUS', repos), { kind: 'slash', command: '/status' });

  // @ / ＠ colleague & group lookup
  assert.deepEqual(parseDmCommand('@', repos), { kind: 'lookup_panel' });
  assert.deepEqual(parseDmCommand('＠  ', repos), { kind: 'lookup_panel' });
  assert.equal(parseDmCommand('@群:', repos).kind, 'lookup_panel');
  assert.deepEqual(parseDmCommand('@张三', repos).query, {
    isLookup: true,
    targetQuery: '张三',
    focusHint: '',
    explicitGroup: false,
  });
  assert.deepEqual(parseDmCommand('＠张三 刚才发的E03母线过压排查', repos).query, {
    isLookup: true,
    targetQuery: '张三',
    focusHint: '刚才发的E03母线过压排查',
    explicitGroup: false,
  });
  assert.deepEqual(parseDmCommand('@群：售后群 E08', repos).query, {
    isLookup: true,
    targetQuery: '售后群',
    focusHint: 'E08',
    explicitGroup: true,
  });

  // # / ＃ Code QA
  assert.deepEqual(parseDmCommand('#', repos), { kind: 'code_qa_panel' });
  assert.deepEqual(parseDmCommand('＃', repos), { kind: 'code_qa_panel' });
  const directQa = parseDmCommand('#INV3KU 软启时间是多少？', repos);
  assert.equal(directQa.kind, 'code_qa_direct');
  assert.equal(directQa.repo.id, 'INV3KU');
  assert.equal(directQa.question, '软启时间是多少？');

  const fullwidthDirectQa = parseDmCommand('＃3ku 母线过压\n第二行补充', repos);
  assert.equal(fullwidthDirectQa.kind, 'code_qa_direct');
  assert.equal(fullwidthDirectQa.repo.id, 'INV3KU');
  assert.ok(fullwidthDirectQa.question.includes('第二行补充'));

  assert.deepEqual(parseDmCommand('#INV3KU', repos), {
    kind: 'code_qa_panel',
    preselectedRepoId: 'INV3KU',
  });
  assert.deepEqual(parseDmCommand('#UPS 过压保护阈值', repos), {
    kind: 'code_qa_auto',
    question: 'UPS 过压保护阈值',
  });
  assert.deepEqual(parseDmCommand('#E03 告警原因', repos), {
    kind: 'code_qa_auto',
    question: 'E03 告警原因',
  });

  // ! / ！ Quick task
  assert.deepEqual(parseDmCommand('!', repos), { kind: 'task_panel' });
  assert.deepEqual(parseDmCommand('！', repos), { kind: 'task_panel' });
  assert.deepEqual(parseDmCommand('!本周五整理测试报告', repos), {
    kind: 'task_quick',
    text: '本周五整理测试报告',
  });
  assert.deepEqual(parseDmCommand('！明天找张工确认型号', repos), {
    kind: 'task_quick',
    text: '明天找张工确认型号',
  });

  // ~ / ～ IDE Handoff
  assert.deepEqual(parseDmCommand('~', repos), { kind: 'handoff_panel' });
  assert.deepEqual(parseDmCommand('～', repos), { kind: 'handoff_panel' });
  const directHandoff = parseDmCommand('~INV3KU 深入排查并机环流', repos);
  assert.equal(directHandoff.kind, 'handoff_direct');
  assert.equal(directHandoff.repo.id, 'INV3KU');
  assert.equal(directHandoff.question, '深入排查并机环流');
  assert.deepEqual(parseDmCommand('～INV3KU', repos), {
    kind: 'handoff_panel',
    preselectedRepoId: 'INV3KU',
  });
  assert.deepEqual(parseDmCommand('~深查母线采样滤波', repos), {
    kind: 'handoff_panel',
    prefilledQuestion: '深查母线采样滤波',
  });

  // Feishu doc/wiki/sheet/base links -> media_triage
  assert.equal(
    parseDmCommand('请看这个文档 https://corp.feishu.cn/docx/Abc123', repos).kind,
    'media_triage'
  );
  assert.equal(
    parseDmCommand('https://corp.feishu.cn/base/BaseToken99', repos).kind,
    'media_triage'
  );

  // Unprefixed plain text (short, long, multiline, non-Feishu URL) -> direct_chat
  assert.deepEqual(parseDmCommand('张三', repos), { kind: 'direct_chat', text: '张三' });
  assert.deepEqual(parseDmCommand('你好，MPPT 效率一般怎么测？', repos), {
    kind: 'direct_chat',
    text: '你好，MPPT 效率一般怎么测？',
  });
  assert.equal(
    parseDmCommand('这是一段超过五十个字的纯文本问题，按介质分流原则无论长短都应该直接和Joey聊天而不是进入分拣。', repos).kind,
    'direct_chat'
  );
  assert.equal(parseLookupBody('@张三 E03').targetQuery, '张三');

  // Colon-separated repo shortcuts (#repo：question / ~repo:question) & fullwidth ／slash
  assert.deepEqual(parseDmCommand('／new', repos), { kind: 'slash', command: '/new' });
  const colonQa = parseDmCommand('#INV3KU：软启时间是多少？', repos);
  assert.equal(colonQa.kind, 'code_qa_direct');
  assert.equal(colonQa.repo.id, 'INV3KU');
  assert.equal(colonQa.question, '软启时间是多少？');

  const colonHandoff = parseDmCommand('~3ku:排查过压保护逻辑', repos);
  assert.equal(colonHandoff.kind, 'handoff_direct');
  assert.equal(colonHandoff.repo.id, 'INV3KU');
  assert.equal(colonHandoff.question, '排查过压保护逻辑');

  // Legacy /docs/, /slides/, /mindnotes/, and /file/ Feishu links route to media_triage
  for (const url of [
    '看下旧文档 https://corp.feishu.cn/docs/doccnAbc123',
    'PPT 在这里 https://corp.feishu.cn/slides/SlideTok1',
    '脑图 https://corp.feishu.cn/mindnotes/MindTok2',
    '云盘文件 https://corp.feishu.cn/file/FileTok3',
  ]) {
    assert.equal(parseDmCommand(url, repos).kind, 'media_triage', `Expected media_triage for: ${url}`);
  }
});

test('parseDmCommand guards Markdown headings and repeated pure-symbol strings into direct_chat while preserving valid shortcuts', () => {
  const repos = [
    { id: 'UPS1-3K', label: 'UPS1-3K' },
    { id: 'UPS6-10K', label: 'UPS6-10K' },
    { id: 'INV3KU', label: 'INV3KU' },
    { id: 'INVBOOT', label: 'INVBOOT' },
  ];

  // Multi-line Markdown # headings (including ATX H1 headings whose first word matches a repo token) -> direct_chat
  for (const mdText of [
    '# 今日评审记录\n1. 确认并机方案\n2. 安排测试',
    '# 会议纪要\r\n- 事项A\r\n- 事项B',
    '＃ 周报汇总\n第一点完成',
    '# INV3KU 架构评审\n1. 确认并机方案\n2. 核对下周测试',
    '# boot 升级计划\n1. 完成校验\n2. 安排回归',
    '# INV3KU\n1. 事项A\n2. 事项B',
    '#今日评审\n1. 事项A',
    '#\n正文内容',
    '#   \nINV3KU',
  ]) {
    assert.deepEqual(
      parseDmCommand(mdText, repos),
      { kind: 'direct_chat', text: mdText.trim() },
      `Expected direct_chat for multiline heading: ${JSON.stringify(mdText)}`
    );
  }

  // Level 2+ Markdown headings (## / ### / ＃＃, even if mentioning a repo name) -> direct_chat
  for (const heading of [
    '## 标题',
    '### 三级标题',
    '#### 四级标题',
    '＃＃ 全角二级标题',
    '## INV3KU 架构评审',
    '### 问题排查\n1. 先看母线电压',
  ]) {
    assert.deepEqual(
      parseDmCommand(heading, repos),
      { kind: 'direct_chat', text: heading.trim() },
      `Expected direct_chat for Markdown subheading: ${JSON.stringify(heading)}`
    );
  }

  // Markdown headings containing Feishu cloud links still honor media_triage boundary
  for (const mdWithLink of [
    '# 今日评审记录\n详见 https://corp.feishu.cn/docx/Abc123',
    '# INV3KU 评审记录\n详见 https://corp.feishu.cn/docx/Abc456',
    '## 评审文档\nhttps://corp.feishu.cn/wiki/Wiki99',
  ]) {
    assert.equal(
      parseDmCommand(mdWithLink, repos).kind,
      'media_triage',
      `Expected media_triage for heading with Feishu link: ${JSON.stringify(mdWithLink)}`
    );
  }

  // Repeated pure punctuation / symbol strings (length >= 2, no letters/digits) -> direct_chat
  for (const punct of [
    '!!!',
    '！！',
    '!！',
    '!?',
    '！？',
    '~~~',
    '～～',
    '~_~',
    '###',
    '##',
    '＃＃',
    '@@@',
    '＠＠',
    '@_@',
    '! ! !',
    '!!!👍',
  ]) {
    assert.deepEqual(
      parseDmCommand(punct, repos),
      { kind: 'direct_chat', text: punct.trim() },
      `Expected direct_chat for pure punctuation: ${JSON.stringify(punct)}`
    );
  }

  // Single bare symbols still open their corresponding quick panels
  assert.deepEqual(parseDmCommand('@', repos), { kind: 'lookup_panel' });
  assert.deepEqual(parseDmCommand('＠', repos), { kind: 'lookup_panel' });
  assert.deepEqual(parseDmCommand('  #  ', repos), { kind: 'code_qa_panel' });
  assert.deepEqual(parseDmCommand('＃', repos), { kind: 'code_qa_panel' });
  assert.deepEqual(parseDmCommand('!', repos), { kind: 'task_panel' });
  assert.deepEqual(parseDmCommand('！', repos), { kind: 'task_panel' });
  assert.deepEqual(parseDmCommand('~', repos), { kind: 'handoff_panel' });
  assert.deepEqual(parseDmCommand('～', repos), { kind: 'handoff_panel' });

  // Valid # Code QA shortcuts remain intact
  assert.deepEqual(parseDmCommand('#INV3KU', repos), {
    kind: 'code_qa_panel',
    preselectedRepoId: 'INV3KU',
  });
  assert.equal(parseDmCommand('#INV3KU 软启时间是多少？', repos).kind, 'code_qa_direct');
  assert.equal(parseDmCommand('#INV3KU：软启时间是多少？', repos).kind, 'code_qa_direct');
  assert.equal(parseDmCommand('＃3ku 母线过压\n第二行补充', repos).kind, 'code_qa_direct');
  assert.deepEqual(parseDmCommand('#E03 告警原因', repos), {
    kind: 'code_qa_auto',
    question: 'E03 告警原因',
  });
  assert.deepEqual(parseDmCommand('# 软启时间是多少？', repos), {
    kind: 'code_qa_auto',
    question: '软启时间是多少？',
  });

  // Batch 2: /clear & /reset aliases -> /new, unknown slash guard (excluding file paths)
  assert.deepEqual(parseDmCommand('/clear', repos), { kind: 'slash', command: '/new' });
  assert.deepEqual(parseDmCommand('／reset', repos), { kind: 'slash', command: '/new' });
  assert.deepEqual(parseDmCommand('/foobar', repos), { kind: 'unknown_slash', command: '/foobar' });
  assert.equal(parseDmCommand('/usr/bin/node 报错了', repos).kind, 'direct_chat');
});

test('Batch 2 resolveLookupTarget auto-falls back to group chats when colleague has no_p2p', async () => {
  const uatQueue = createPassthroughUatQueue();
  const mockCli = {
    async searchUsers() {
      return {
        ok: true,
        data: { ok: true, data: { users: [{ open_id: 'ou_no_p2p_2', localized_name: '赵六' }] } },
      };
    },
    async searchChats() {
      return {
        ok: true,
        data: {
          ok: true,
          data: {
            items: [{ chat_id: 'oc_grp_zhaoliu', name: '赵六技术支持群', chat_status: 'normal' }],
          },
        },
      };
    },
  };
  const res = await resolveLookupTarget({ targetQuery: '赵六', larkCli: mockCli, uatQueue });
  assert.equal(res.status, 'resolved');
  assert.equal(res.target.kind, 'group');
  assert.equal(res.target.chatId, 'oc_grp_zhaoliu');
  assert.equal(res.fallbackFromNoP2p, true);
});

test('Batch 2 rankLookupCandidates prioritizes selectable candidates and recentContacts order', async () => {
  const { rankLookupCandidates } = await import('../src/lark/lookup.mjs');
  const raw = [
    { kind: 'p2p', chatId: '', userId: 'ou_nop2p', label: '张无私聊' },
    { kind: 'p2p', chatId: 'oc_other', userId: 'ou_other', label: '张普通' },
    { kind: 'p2p', chatId: 'oc_recent', userId: 'ou_recent', label: '张常联系' },
  ];
  const recentContacts = [{ kind: 'p2p', chatId: 'oc_recent', userId: 'ou_recent', label: '张常联系' }];
  const ranked = rankLookupCandidates(raw, recentContacts);
  assert.deepEqual(
    ranked.map((c) => c.userId),
    ['ou_recent', 'ou_other', 'ou_nop2p']
  );
});
