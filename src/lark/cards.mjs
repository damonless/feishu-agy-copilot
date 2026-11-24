import { CARD_ACTIONS } from '../types.mjs';

const OVERFLOW_PLACEHOLDER = '可输入修改意见（正文过长已展示在上方）';
const INPUT_PREFILL_LIMIT = 900;
const INPUT_MAX_LENGTH = 1000;

function baseCard({ title, subtitle, template = 'blue', tagText, elements = [] }) {
  const header = {
    title: { tag: 'plain_text', content: String(title || 'Joey Copilot') },
    template,
  };
  if (subtitle) {
    header.subtitle = { tag: 'plain_text', content: String(subtitle) };
  }
  if (tagText) {
    const tagColor =
      template === 'default' ? 'blue' : template === 'grey' ? 'neutral' : template;
    header.text_tag_list = [
      {
        tag: 'text_tag',
        text: { tag: 'plain_text', content: String(tagText) },
        color: tagColor,
      },
    ];
  }

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'default',
    },
    header,
    body: {
      direction: 'vertical',
      vertical_spacing: 'medium',
      padding: '12px 12px 16px 12px',
      elements,
    },
  };
}

function callbackButton({ text, type = 'default', value }) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    behaviors: [{ type: 'callback', value }],
  };
}

function openUrlButton({ text, url, type = 'default' }) {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    behaviors: [{ type: 'open_url', default_url: url }],
  };
}

function buttonRow(buttons) {
  if (!buttons || buttons.length === 0) return null;
  return {
    tag: 'column_set',
    flex_mode: 'flow',
    horizontal_spacing: 'small',
    columns: buttons.map((btn) => ({
      tag: 'column',
      width: 'auto',
      elements: [btn],
    })),
  };
}

function buildMultilineInputWithOverflow({
  name,
  label,
  draft,
  overflowHeading,
  placeholder = '请输入内容',
  rows = 5,
  required = false,
}) {
  const text = String(draft ?? '');
  const isOverflow = text.length > INPUT_PREFILL_LIMIT;
  const aboveElements = [];

  if (isOverflow) {
    aboveElements.push({
      tag: 'markdown',
      content: `**${overflowHeading}（共 ${text.length} 字）**\n${text}`,
    });
  }

  const inputElement = {
    tag: 'input',
    name,
    required,
    input_type: 'multiline_text',
    rows,
    width: 'fill',
    max_length: INPUT_MAX_LENGTH,
    label: { tag: 'plain_text', content: label },
    placeholder: {
      tag: 'plain_text',
      content: isOverflow ? OVERFLOW_PLACEHOLDER : placeholder,
    },
    default_value: isOverflow ? '' : text,
  };

  return { aboveElements, inputElement, isOverflow };
}

export function buildProgressCard({ title, stageText, caseId } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: stageText || '正在处理中，请稍候...',
    },
  ];
  return baseCard({
    title: title || '正在处理',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'blue',
    tagText: '处理中',
    elements,
  });
}

export function buildClarifyCard({
  caseId,
  summary,
  missingInfo = [],
  suggestedFollowup = '',
  sourceAppLink,
} = {}) {
  const missingBullets =
    Array.isArray(missingInfo) && missingInfo.length > 0
      ? missingInfo.map((item) => `- ${item}`).join('\n')
      : '- 缺少必要的故障现场信息或上下文';

  const elements = [
    {
      tag: 'markdown',
      content: `**问题摘要**\n${summary || '暂未提取到清晰摘要'}`,
    },
    {
      tag: 'markdown',
      content: `**缺失信息**\n${missingBullets}`,
    },
  ];

  if (suggestedFollowup) {
    elements.push({
      tag: 'markdown',
      content: `**建议追问话术**\n> ${String(suggestedFollowup).replace(/\n/g, '\n> ')}`,
    });
  }

  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'form',
    name: 'form_clarify_rerun',
    elements: [
      {
        tag: 'input',
        name: 'extra_context',
        required: true,
        input_type: 'multiline_text',
        rows: 4,
        width: 'fill',
        max_length: INPUT_MAX_LENGTH,
        label: { tag: 'plain_text', content: '补充上下文后重新分析' },
        placeholder: { tag: 'plain_text', content: '输入同事回复或额外型号/日志上下文' },
        default_value: '',
      },
      {
        tag: 'button',
        name: CARD_ACTIONS.RERUN_WITH_CONTEXT,
        text: { tag: 'plain_text', content: '带上下文重跑' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  const actionButtons = [];
  if (suggestedFollowup) {
    actionButtons.push(
      callbackButton({
        text: '生成可复制追问',
        type: 'default',
        value: { action: CARD_ACTIONS.COPY_FOLLOWUP, caseId },
      })
    );
  }
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '忽略',
      type: 'danger',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );

  const row = buttonRow(actionButtons);
  if (row) elements.push(row);

  return baseCard({
    title: '需要补充信息',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'orange',
    tagText: '待澄清',
    elements,
  });
}

export function buildRepoPickerCard({ caseId, summary, repos = [], sourceAppLink } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `**问题摘要**\n${summary || '请选择要分析的代码仓库'}`,
    },
    { tag: 'hr' },
  ];

  const repoList = Array.isArray(repos) ? repos : [];
  for (let i = 0; i < repoList.length; i += 2) {
    const pair = repoList.slice(i, i + 2);
    elements.push({
      tag: 'column_set',
      flex_mode: 'bisect',
      horizontal_spacing: 'small',
      columns: pair.map((repo, idx) => ({
        tag: 'column',
        width: 'weighted',
        weight: 1,
        elements: [
          callbackButton({
            text: repo.label || repo.id,
            type: i === 0 && idx === 0 ? 'primary_filled' : 'default',
            value: {
              action: CARD_ACTIONS.SELECT_REPO,
              caseId,
              repoId: repo.id,
            },
          }),
        ],
      })),
    });
  }

  const footerButtons = [];
  if (sourceAppLink) {
    footerButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  footerButtons.push(
    callbackButton({
      text: '忽略',
      type: 'danger',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );
  const footerRow = buttonRow(footerButtons);
  if (footerRow) elements.push(footerRow);

  return baseCard({
    title: '请选择目标代码仓库',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'blue',
    tagText: '选仓库',
    elements,
  });
}

export function buildReplyReviewCard({
  caseId,
  repoLabel,
  internalAnalysis,
  evidenceFiles = [],
  externalReplyDraft = '',
  sourceAppLink,
} = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `**目标仓库**：\`${repoLabel || '未知仓库'}\``,
    },
    {
      tag: 'markdown',
      content: `**内部分析（仅你可见）**\n${internalAnalysis || '暂无内部分析'}`,
    },
  ];

  if (Array.isArray(evidenceFiles) && evidenceFiles.length > 0) {
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: `参考源码位置（${evidenceFiles.length}）`,
        },
      },
      elements: [
        {
          tag: 'markdown',
          content: evidenceFiles.map((file) => `- \`${file}\``).join('\n'),
        },
      ],
    });
  }

  elements.push({ tag: 'hr' });

  const { aboveElements, inputElement } = buildMultilineInputWithOverflow({
    name: 'reply_draft',
    label: '拟对外回复草稿（可编辑）',
    draft: externalReplyDraft,
    overflowHeading: '拟对外回复草稿',
    placeholder: '可编辑最终发给同事的回复内容',
    rows: 6,
  });

  elements.push(...aboveElements);

  elements.push({
    tag: 'form',
    name: 'form_reply_review',
    elements: [
      inputElement,
      {
        tag: 'button',
        name: CARD_ACTIONS.CONFIRM_COPY_REPLY,
        text: { tag: 'plain_text', content: '确认并生成可复制回复' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  const actionButtons = [
    callbackButton({
      text: '重新分析',
      type: 'default',
      value: { action: CARD_ACTIONS.REANALYZE, caseId },
    }),
    callbackButton({
      text: '切换仓库',
      type: 'default',
      value: { action: CARD_ACTIONS.SWITCH_REPO, caseId },
    }),
  ];
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '忽略',
      type: 'danger',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );

  const row = buttonRow(actionButtons);
  if (row) elements.push(row);

  return baseCard({
    title: '代码分析完成 · 请确认回复',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'green',
    tagText: '待确认',
    elements,
  });
}

export function buildTaskPreviewCard({ caseId, taskDraft = {}, sourceAppLink } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: '**识别为待办任务，确认参数后将创建飞书任务**',
    },
  ];

  const { aboveElements, inputElement: descInput } = buildMultilineInputWithOverflow({
    name: 'description',
    label: '任务描述',
    draft: taskDraft?.description || '',
    overflowHeading: '任务描述正文',
    placeholder: '补充或修改任务详情',
    rows: 4,
  });

  elements.push(...aboveElements);

  const rawSummary = String(taskDraft?.summary || '');
  const summaryDefault = rawSummary.length > INPUT_PREFILL_LIMIT
    ? rawSummary.slice(0, INPUT_PREFILL_LIMIT)
    : rawSummary;
  const dueDefault = String(taskDraft?.due_iso ?? taskDraft?.due ?? '').slice(0, 100);

  elements.push({
    tag: 'form',
    name: 'form_task_preview',
    elements: [
      {
        tag: 'input',
        name: 'summary',
        required: true,
        input_type: 'text',
        width: 'fill',
        max_length: INPUT_MAX_LENGTH,
        label: { tag: 'plain_text', content: '任务标题' },
        placeholder: { tag: 'plain_text', content: '请输入任务标题' },
        default_value: summaryDefault,
      },
      descInput,
      {
        tag: 'input',
        name: 'due',
        required: false,
        input_type: 'text',
        width: 'fill',
        max_length: 100,
        label: { tag: 'plain_text', content: '截止日期（可选）' },
        placeholder: { tag: 'plain_text', content: 'YYYY-MM-DD 或 ISO-8601，留空表示无截止时间' },
        default_value: dueDefault,
      },
      {
        tag: 'button',
        name: CARD_ACTIONS.CONFIRM_CREATE_TASK,
        text: { tag: 'plain_text', content: '确认创建任务' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  const actionButtons = [];
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '忽略',
      type: 'danger',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );
  const row = buttonRow(actionButtons);
  if (row) elements.push(row);

  return baseCard({
    title: '待办任务预览',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'blue',
    tagText: '待创建',
    elements,
  });
}

export function buildCompletedCard({ title, detailMarkdown, copyableText, sourceAppLink } = {}) {
  const elements = [];
  if (detailMarkdown) {
    elements.push({
      tag: 'markdown',
      content: detailMarkdown,
    });
  }
  if (copyableText) {
    const text = String(copyableText);
    const matches = text.match(/`+/g) || [];
    const maxRun = matches.reduce((m, s) => Math.max(m, s.length), 0);
    const fence = '`'.repeat(Math.max(3, maxRun + 1));
    elements.push({
      tag: 'markdown',
      content: `**可复制文本**\n${fence}text\n${text}\n${fence}`,
    });
  }
  if (sourceAppLink) {
    const row = buttonRow([openUrlButton({ text: '打开原会话', url: sourceAppLink, type: 'primary_filled' })]);
    if (row) elements.push(row);
  }

  return baseCard({
    title: title || '处理完成',
    template: 'green',
    tagText: '已完成',
    elements,
  });
}

export function buildErrorCard({ caseId, title, errorMessage, sourceAppLink } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `**错误信息**\n${errorMessage || '处理过程中发生未知错误'}`,
    },
  ];

  const actionButtons = [];
  if (caseId) {
    actionButtons.push(
      callbackButton({
        text: '重试分析',
        type: 'primary_filled',
        value: { action: CARD_ACTIONS.REANALYZE, caseId },
      })
    );
  }
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  if (caseId) {
    actionButtons.push(
      callbackButton({
        text: '忽略',
        type: 'danger',
        value: { action: CARD_ACTIONS.IGNORE, caseId },
      })
    );
  }
  const row = buttonRow(actionButtons);
  if (row) elements.push(row);

  return baseCard({
    title: title || '处理失败',
    subtitle: caseId ? `Case: ${caseId}` : undefined,
    template: 'red',
    tagText: '异常',
    elements,
  });
}

export function buildAuthAlertCard({ message } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `${message || '检测到飞书用户授权已过期或无效，部分功能（群聊回溯、Flag 轮询、文档读取、任务创建）将受影响。'}\n\n请在本地终端运行以下命令重新授权：\n\`\`\`powershell\nlark-cli auth login\n\`\`\``,
    },
  ];

  return baseCard({
    title: '飞书授权告警',
    template: 'red',
    tagText: '需重新授权',
    elements,
  });
}

const FORM_INTERACTIVE_TAGS = new Set([
  'button',
  'input',
  'select_static',
  'multi_select_static',
  'select_person',
  'multi_select_person',
  'date_picker',
  'picker_time',
  'picker_datetime',
  'select_img',
  'checker',
]);

export function validateCard2Schema(card) {
  if (!card || typeof card !== 'object') return false;
  if (card.schema !== '2.0') return false;
  if (!card.body || !Array.isArray(card.body.elements)) return false;

  const formComponentNames = new Set();

  const walk = (node, { isRoot, insideForm }) => {
    if (!node || typeof node !== 'object') return false;

    if (insideForm && Object.prototype.hasOwnProperty.call(node, 'behaviors') && node.behaviors !== undefined) {
      return false;
    }

    if (node.tag === 'form') {
      if (!isRoot || insideForm) return false;
      if (typeof node.name !== 'string' || !node.name) return false;
      if (formComponentNames.has(node.name)) return false;
      formComponentNames.add(node.name);
      if (!Array.isArray(node.elements)) return false;
      for (const child of node.elements) {
        if (!walk(child, { isRoot: false, insideForm: true })) return false;
      }
      return true;
    }

    if (node.tag === 'table' && (!isRoot || insideForm)) {
      return false;
    }

    if (insideForm && FORM_INTERACTIVE_TAGS.has(node.tag)) {
      if (typeof node.name !== 'string' || !node.name) return false;
      if (formComponentNames.has(node.name)) return false;
      formComponentNames.add(node.name);
      if (node.tag === 'button') {
        if (node.form_action_type !== 'submit' && node.form_action_type !== 'reset') {
          return false;
        }
      }
    }

    if (node.tag === 'input' && typeof node.default_value === 'string') {
      const limit =
        typeof node.max_length === 'number' && node.max_length > 0
          ? Math.min(INPUT_MAX_LENGTH, node.max_length)
          : INPUT_MAX_LENGTH;
      if (node.default_value.length > limit) return false;
    }

    if (Array.isArray(node.elements)) {
      for (const child of node.elements) {
        if (!walk(child, { isRoot: false, insideForm })) return false;
      }
    }

    if (Array.isArray(node.columns)) {
      for (const col of node.columns) {
        if (!walk(col, { isRoot: false, insideForm })) return false;
      }
    }

    return true;
  };

  for (const el of card.body.elements) {
    if (!walk(el, { isRoot: true, insideForm: false })) return false;
  }

  return true;
}
