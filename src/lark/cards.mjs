import { CARD_ACTIONS, SOURCE_KINDS } from '../types.mjs';
import { resolveSourceKind } from '../config.mjs';

const OVERFLOW_PLACEHOLDER = '此处输入将追加到文末的补充内容（留空则直接采用上方正文）';
const INPUT_PREFILL_LIMIT = 900;
const INPUT_MAX_LENGTH = 1000;
const MAX_CARD_SCHEMA_BYTES = 30720;

const ACTION_PICK_LOOKUP_TARGET = CARD_ACTIONS.PICK_LOOKUP_TARGET || 'pick_lookup_target';
const ACTION_SELECT_BRANCH = CARD_ACTIONS.SELECT_BRANCH || 'select_branch';
const ACTION_TOGGLE_APPROVAL_ADVANCED =
  CARD_ACTIONS.TOGGLE_APPROVAL_ADVANCED || 'toggle_approval_advanced';
const ACTION_APPLY_APPROVAL_OPTIONS =
  CARD_ACTIONS.APPLY_APPROVAL_OPTIONS || 'apply_approval_options';
const ACTION_APPROVE_RECOMMENDED_REPO =
  CARD_ACTIONS.APPROVE_RECOMMENDED_REPO || 'approve_recommended_repo';
const ACTION_HANDOFF_DEEP_QA = CARD_ACTIONS.HANDOFF_DEEP_QA || 'handoff_deep_qa';
const ACTION_LOAD_MORE_HISTORY = CARD_ACTIONS.LOAD_MORE_HISTORY || 'load_more_history';
const ACTION_CONVERT_TO_TASK = CARD_ACTIONS.CONVERT_TO_TASK || 'convert_to_task';
const ACTION_CONVERT_TO_CODE_QA = CARD_ACTIONS.CONVERT_TO_CODE_QA || 'convert_to_code_qa';
const ACTION_RECHECK_AUTH = CARD_ACTIONS.RECHECK_AUTH || 'recheck_auth';
const ACTION_SEND_PLAIN_TEXT_REPLY =
  CARD_ACTIONS.SEND_PLAIN_TEXT_REPLY || 'send_plain_text_reply';
const ACTION_CANCEL_RERUN = CARD_ACTIONS.CANCEL_RERUN || 'cancel_rerun';
const ACTION_UNDO_IGNORE = CARD_ACTIONS.UNDO_IGNORE || 'undo_ignore';
const ACTION_SUBMIT_QUICK_TASK = CARD_ACTIONS.SUBMIT_QUICK_TASK || 'submit_quick_task';
const ACTION_FORCE_ANALYZE_WAITING =
  CARD_ACTIONS.FORCE_ANALYZE_WAITING || 'force_analyze_waiting';
const ACTION_CONFIRM_NEW_CHAT = CARD_ACTIONS.CONFIRM_NEW_CHAT || 'confirm_new_chat';
const ACTION_CANCEL_NEW_CHAT = CARD_ACTIONS.CANCEL_NEW_CHAT || 'cancel_new_chat';
const ACTION_UPGRADE_DIRECT_CHAT = CARD_ACTIONS.UPGRADE_DIRECT_CHAT || 'upgrade_direct_chat';
const ACTION_APPLY_PENDING_FOLLOWUPS =
  CARD_ACTIONS.APPLY_PENDING_FOLLOWUPS || 'apply_pending_followups';
const ACTION_QUICK_PICK_RECENT_CONTACT =
  CARD_ACTIONS.QUICK_PICK_RECENT_CONTACT || 'quick_pick_recent_contact';
const ACTION_SUBMIT_QUICK_LOOKUP = CARD_ACTIONS.SUBMIT_QUICK_LOOKUP || 'submit_quick_lookup';
const ACTION_SUBMIT_QUICK_CODE_QA = CARD_ACTIONS.SUBMIT_QUICK_CODE_QA || 'submit_quick_code_qa';
const ACTION_SUBMIT_QUICK_HANDOFF = CARD_ACTIONS.SUBMIT_QUICK_HANDOFF || 'submit_quick_handoff';

function isKnowledgeSource(repo) {
  return Boolean(repo && resolveSourceKind(repo) === SOURCE_KINDS.KNOWLEDGE);
}

function normalizeIsoDateOnly(rawVal) {
  const str = String(rawVal ?? '').trim();
  if (!str) return '';
  const m = str.match(/^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/);
  return m ? m[1] : '';
}

function quoteReplyHintElement(text = '💬 直接「引用回复」本卡片即可补充说明或继续追问') {
  return {
    tag: 'markdown',
    content: `<font color='grey'>${text}</font>`,
  };
}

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

function callbackButton({ text, type = 'default', value, width }) {
  const btn = {
    tag: 'button',
    text: { tag: 'plain_text', content: text },
    type,
    behaviors: [{ type: 'callback', value }],
  };
  if (width) {
    btn.width = width;
  }
  return btn;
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

export function buildProgressCard({
  title,
  stageText,
  caseId,
  sourceLabel = '',
  showCancelButton = true,
  canCancelRerun = false,
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const bodyText = stageText || '正在处理中，请稍候...';
  const elements = [
    {
      tag: 'markdown',
      content: bodyText,
    },
  ];
  if (caseId && (showCancelButton || canCancelRerun)) {
    const buttons = [];
    if (canCancelRerun) {
      buttons.push(
        callbackButton({
          text: '取消重跑（恢复上版）',
          type: 'default',
          value: { action: ACTION_CANCEL_RERUN, caseId },
        })
      );
    }
    if (showCancelButton) {
      buttons.push(
        callbackButton({
          text: '停止',
          type: 'default',
          value: { action: CARD_ACTIONS.IGNORE, caseId },
        })
      );
    }
    const footerRow = buttonRow(buttons);
    if (footerRow) elements.push(footerRow);
  }
  return baseCard({
    title: title || '正在处理',
    subtitle: cleanSource || undefined,
    template: 'blue',
    tagText: '处理中',
    elements,
  });
}

export function buildTargetPickerCard({ caseId, query, candidates = [], notice = '' } = {}) {
  const list = Array.isArray(candidates) ? candidates.slice(0, 8) : [];
  const elements = [];
  const cleanNotice = typeof notice === 'string' ? notice.trim() : String(notice ?? '').trim();
  if (cleanNotice) {
    elements.push({
      tag: 'markdown',
      content: cleanNotice,
    });
  }
  elements.push(
    {
      tag: 'markdown',
      content: `**搜索关键词**：\`${query || ''}\`\n找到 ${list.length} 个匹配对象，请选择要查看近期消息的目标：`,
    },
    { tag: 'hr' }
  );

  list.forEach((c, idx) => {
    const kindPrefix = c.kind === 'group' ? '[群] ' : '';
    const deptSuffix = c.department ? ` · ${c.department}` : '';
    const noP2pSuffix = c.kind !== 'group' && !c.chatId ? ' (无私聊记录)' : '';
    const labelText = `${kindPrefix}${c.label || c.chatId || c.userId || `候选 ${idx + 1}`}${deptSuffix}${noP2pSuffix}`.slice(
      0,
      60
    );
    elements.push(
      callbackButton({
        text: labelText,
        type: 'default',
        width: 'fill',
        value: {
          action: ACTION_PICK_LOOKUP_TARGET,
          caseId,
          candidateIndex: idx,
          kind: c.kind || 'p2p',
          chatId: c.chatId || '',
          userId: c.userId || '',
          label: c.label || '',
        },
      })
    );
  });

  const footerRow = buttonRow([
    callbackButton({
      text: '暂不处理',
      type: 'default',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    }),
  ]);
  if (footerRow) elements.push(footerRow);

  return baseCard({
    title: '请选择查找对象',
    template: 'blue',
    tagText: '选对象',
    elements,
  });
}

export function buildDemandApprovalCard({
  caseId,
  targetLabel = '',
  targetKind = '',
  timeRangeLabel = '',
  messageCount,
  problemSummary = '',
  demandSummary = '',
  sourceLabel = '',
  attachmentsSummary = '',
  warnings = [],
  recommendedRepo = null,
  selectedRepo = undefined,
  alternativeRepos = [],
  recommendationReason = '',
  allRepos = [],
  branchOptions = [],
  selectedBranchRef = '',
  branchNotice = '',
  branchInputDefault = '',
  ownerNotes = '',
  showAdvancedOptions = false,
  sourceAppLink = '',
  canLoadMore = false,
  pendingFollowupsCount = 0,
} = {}) {
  const activeRepo = selectedRepo !== undefined ? selectedRepo : recommendedRepo;
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const cleanOwnerNotes =
    typeof ownerNotes === 'string' ? ownerNotes.trim() : String(ownerNotes ?? '').trim();
  const cleanBranchInputDefault = String(branchInputDefault || '').trim().slice(0, 200);
  const advancedVisible = Boolean(showAdvancedOptions || cleanBranchInputDefault);

  const elements = [];

  if (targetLabel) {
    const kindLabel =
      targetKind === 'group' ? '（群聊）' : targetKind === 'p2p' ? '（私聊）' : '';
    const metaParts = [
      `**会话对象**：${targetLabel}${kindLabel}`,
      `**截取消息**：${messageCount ?? 0} 条`,
    ];
    if (timeRangeLabel) {
      metaParts.push(`**时间范围**：${timeRangeLabel}`);
    }
    elements.push({
      tag: 'markdown',
      content: metaParts.join('\n'),
    });
  }

  if (problemSummary || !demandSummary) {
    elements.push({
      tag: 'markdown',
      content: `**问题背景**\n${problemSummary || '暂未提取'}`,
    });
  }
  elements.push({
    tag: 'markdown',
    content: `**核心诉求**\n${demandSummary || '暂未提取'}`,
  });

  if (attachmentsSummary) {
    elements.push({
      tag: 'markdown',
      content: `**附件与文档摘要**\n${attachmentsSummary}`,
    });
  }

  if (Array.isArray(warnings) && warnings.length > 0) {
    elements.push({
      tag: 'markdown',
      content: `**注意事项**\n${warnings.map((w) => `- ${w}`).join('\n')}`,
    });
  }

  if (recommendedRepo) {
    const recLabel = recommendedRepo.label || recommendedRepo.id;
    const altText =
      Array.isArray(alternativeRepos) && alternativeRepos.length > 0
        ? `\n备选仓库：${alternativeRepos.map((r) => `\`${r.label || r.id}\``).join('、')}`
        : '';
    const reasonText = recommendationReason ? `\n> ${recommendationReason}` : '';
    const selectedText =
      activeRepo && activeRepo.id !== recommendedRepo.id
        ? `\n**当前选中仓库**：\`${activeRepo.label || activeRepo.id}\``
        : '';
    elements.push({
      tag: 'markdown',
      content: `**推荐仓库**：\`${recLabel}\`${reasonText}${altText}${selectedText}`,
    });
  } else if (activeRepo) {
    elements.push({
      tag: 'markdown',
      content: `**当前选中仓库**：\`${activeRepo.label || activeRepo.id}\``,
    });
  } else {
    elements.push({
      tag: 'markdown',
      content: '**目标仓库**：暂未自动匹配到唯一推荐，请先在下方点击选择目标仓库。',
    });
  }

  elements.push({ tag: 'hr' });

  const repoList =
    Array.isArray(allRepos) && allRepos.length > 0
      ? allRepos
      : activeRepo
        ? [activeRepo]
        : [];
  if (repoList.length > 0) {
    const repoButtons = repoList.map((r) =>
      callbackButton({
        text: `${r.label || r.id}${recommendedRepo?.id === r.id ? ' [推荐]' : ''}`,
        type: activeRepo?.id === r.id ? 'primary_filled' : 'default',
        value: { action: CARD_ACTIONS.SELECT_REPO, caseId, repoId: r.id },
      })
    );
    const repoRow = buttonRow(repoButtons);
    if (repoRow) elements.push(repoRow);
  }

  if (branchNotice) {
    elements.push({
      tag: 'markdown',
      content: String(branchNotice),
    });
  }

  if (activeRepo) {
    const activeLabel = activeRepo.label || activeRepo.id;
    const knowledgeMode = isKnowledgeSource(activeRepo);
    const supportsBranches = !knowledgeMode;

    if (supportsBranches && Array.isArray(branchOptions) && branchOptions.length > 0) {
      const opts = [];
      const seenValues = new Set();
      for (const o of branchOptions) {
        if (opts.length >= 20) break;
        const val = String(o?.value ?? '').trim();
        if (!val || seenValues.has(val)) continue;
        seenValues.add(val);
        const label = String(o?.text || o?.label || val).slice(0, 64);
        opts.push({
          text: { tag: 'plain_text', content: label },
          value: val,
        });
      }

      if (opts.length > 0) {
        const selectEl = {
          tag: 'select_static',
          name: 'branch_select',
          width: 'fill',
          placeholder: { tag: 'plain_text', content: '选择目标分支（已默认预选，可按需展开搜索其他分支）' },
          options: opts,
          behaviors: [
            {
              type: 'callback',
              value: {
                action: ACTION_SELECT_BRANCH,
                caseId,
                repoId: activeRepo.id,
              },
            },
          ],
        };
        if (
          typeof selectedBranchRef === 'string' &&
          selectedBranchRef.length > 0 &&
          seenValues.has(selectedBranchRef)
        ) {
          selectEl.initial_option = selectedBranchRef;
        }
        elements.push(selectEl);
      }
    }

    if (cleanOwnerNotes) {
      elements.push({
        tag: 'markdown',
        content: `**已补充分析提示**：${cleanOwnerNotes.slice(0, 200)}`,
      });
    }

    if (advancedVisible) {
      const formElements = [];
      if (supportsBranches) {
        formElements.push({
          tag: 'input',
          name: 'branch_input',
          required: false,
          input_type: 'text',
          width: 'fill',
          max_length: 200,
          label: { tag: 'plain_text', content: '搜索或指定其他分支（可选）' },
          placeholder: {
            tag: 'plain_text',
            content: '输入分支名或客户关键词，如 Dev_zy、天科纳能（留空保持当前分支）',
          },
          default_value: cleanBranchInputDefault,
        });
      }
      formElements.push(
        {
          tag: 'input',
          name: 'extra_guidance',
          required: false,
          input_type: 'multiline_text',
          rows: 2,
          width: 'fill',
          max_length: INPUT_MAX_LENGTH,
          label: { tag: 'plain_text', content: '补充分析提示（可选，对快速排查与 IDE 深查均生效）' },
          placeholder: {
            tag: 'plain_text',
            content: '可补充排查重点、机型差异或忽略项',
          },
          default_value: cleanOwnerNotes.slice(0, INPUT_PREFILL_LIMIT),
        },
        {
          tag: 'button',
          name: ACTION_APPLY_APPROVAL_OPTIONS,
          text: { tag: 'plain_text', content: supportsBranches ? '保存分支与补充说明' : '保存补充说明' },
          type: 'default',
          width: 'fill',
          form_action_type: 'submit',
        }
      );

      elements.push({
        tag: 'form',
        name: 'form_demand_approval',
        elements: formElements,
      });
    }

    const qaActionLabel = knowledgeMode
      ? `⚡ 开始检索知识库：${activeLabel}`
      : `⚡ 快速查代码（~1-3分钟）：${activeLabel}`;
    elements.push(
      callbackButton({
        text: qaActionLabel,
        type: 'primary_filled',
        width: 'fill',
        value: {
          action: ACTION_APPROVE_RECOMMENDED_REPO,
          caseId,
          repoId: activeRepo.id,
        },
      })
    );

    if (!knowledgeMode) {
      elements.push(
        callbackButton({
          text: `🚀 转本机 IDE 深度排查：${activeLabel}`,
          type: 'default',
          width: 'fill',
          value: {
            action: ACTION_HANDOFF_DEEP_QA,
            caseId,
            repoId: activeRepo.id,
          },
        })
      );
    }
  } else {
    elements.push({
      tag: 'markdown',
      content: '请先点击上方目标仓库按钮，再开始排查。',
    });
  }

  if (pendingFollowupsCount > 0 && caseId) {
    elements.push(
      {
        tag: 'markdown',
        content: `📌 刚才处理期间你引用暂存了 **${pendingFollowupsCount} 条补充信息**，可一键带入后继续。`,
      },
      callbackButton({
        text: `🔄 带入暂存补充（${pendingFollowupsCount}条）`,
        type: 'default',
        width: 'fill',
        value: { action: ACTION_APPLY_PENDING_FOLLOWUPS, caseId },
      })
    );
  }

  const actionButtons = [];
  const activeSupportsBranches = !isKnowledgeSource(activeRepo);
  if (activeRepo) {
    actionButtons.push(
      callbackButton({
        text: advancedVisible
          ? '收起高级选项'
          : activeSupportsBranches
            ? '🔎 搜索分支 / 补充说明'
            : '📝 补充分析说明',
        type: 'default',
        value: {
          action: ACTION_TOGGLE_APPROVAL_ADVANCED,
          caseId,
          expanded: !advancedVisible,
        },
      })
    );
  }
  if (canLoadMore) {
    actionButtons.push(
      callbackButton({
        text: '往前加载更多聊天',
        type: 'default',
        value: { action: ACTION_LOAD_MORE_HISTORY, caseId },
      })
    );
  }
  actionButtons.push(
    callbackButton({
      text: '转为飞书任务',
      type: 'default',
      value: { action: ACTION_CONVERT_TO_TASK, caseId },
    })
  );
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '暂不处理',
      type: 'default',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );

  const row = buttonRow(actionButtons);
  if (row) elements.push(row);
  elements.push(quoteReplyHintElement());

  const titleText = !activeSupportsBranches
    ? targetLabel
      ? '聊天诉求已提取 · 请确认仓库'
      : '请确认目标仓库'
    : targetLabel
      ? '聊天诉求已提取 · 请确认仓库与分支'
      : '请确认目标仓库与分支';

  return baseCard({
    title: titleText,
    subtitle: cleanSource || undefined,
    template: 'blue',
    tagText: '待确认',
    elements,
  });
}

export function buildClarifyCard({
  caseId,
  summary,
  missingInfo = [],
  suggestedFollowup = '',
  copiedToClipboard = false,
  sourceAppLink,
  sourceLabel = '',
  pendingFollowupsCount = 0,
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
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

  if (copiedToClipboard) {
    elements.push({
      tag: 'markdown',
      content:
        '✅ **追问话术已复制到剪贴板**，发给同事后直接「引用回复」本卡片即可自动继续分析。',
    });
  }

  elements.push({ tag: 'hr' });

  const { aboveElements, inputElement: followupInput } = buildMultilineInputWithOverflow({
    name: 'followup_reply',
    label: '建议追问话术（可直接编辑后复制）',
    draft: suggestedFollowup || '方便补充一下具体机型、固件版本和报错现场信息吗？',
    overflowHeading: '建议追问话术',
    placeholder: '编辑要发给同事的追问话术',
    rows: 4,
    required: false,
  });
  elements.push(...aboveElements);

  elements.push({
    tag: 'form',
    name: 'form_clarify_copy',
    elements: [
      followupInput,
      {
        tag: 'button',
        name: CARD_ACTIONS.COPY_FOLLOWUP,
        text: { tag: 'plain_text', content: '📋 复制追问话术' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  if (pendingFollowupsCount > 0 && caseId) {
    elements.push(
      {
        tag: 'markdown',
        content: `📌 刚才处理期间你引用暂存了 **${pendingFollowupsCount} 条补充信息**，可一键带入重跑。`,
      },
      callbackButton({
        text: `🔄 带入暂存补充并重跑（${pendingFollowupsCount}条）`,
        type: 'default',
        width: 'fill',
        value: { action: ACTION_APPLY_PENDING_FOLLOWUPS, caseId },
      })
    );
  }

  const actionButtons = [
    callbackButton({
      text: '📱 发纯文本',
      type: 'default',
      value: { action: ACTION_SEND_PLAIN_TEXT_REPLY, caseId, mode: 'followup' },
    }),
    callbackButton({
      text: '直接查仓库',
      type: 'default',
      value: { action: ACTION_CONVERT_TO_CODE_QA, caseId },
    }),
  ];
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '暂不处理',
      type: 'default',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );

  const row = buttonRow(actionButtons);
  if (row) elements.push(row);
  elements.push(
    quoteReplyHintElement('💬 同事回复后，直接「引用回复」本卡片（可附文字/截图/文件）即可自动续跑')
  );

  return baseCard({
    title: '需要补充信息',
    subtitle: cleanSource || undefined,
    template: 'orange',
    tagText: '待澄清',
    elements,
  });
}

export function buildDirectChatUpgradeCard({
  kind = 'code_qa',
  question = '',
  repo = null,
} = {}) {
  const isTask = kind === 'task';
  const cleanQuestion = String(question || '').trim().slice(0, 600);
  const repoId = repo?.id || '';
  const repoLabel = repo?.label || repoId || '';
  const knowledgeMode = isKnowledgeSource(repo);

  const buttonText = isTask
    ? '📝 立即建飞书任务'
    : repoLabel
      ? knowledgeMode
        ? `⚡ 检索「${repoLabel}」知识库`
        : `⚡ 查「${repoLabel}」源码`
      : '⚡ 立即去查仓库';

  const hintText = isTask
    ? '看起来像一条待办事项，可直接一键生成任务确认卡（也可随时发 `!事项`）：'
    : repoLabel
      ? `如需核对 \`${repoLabel}\` 实际内容，可一键发起排查（也可随时发 \`#${repoId} 问题\`）：`
      : '如需核对仓库实际源码/文档，可一键发起排查（也可随时发 `#问题`）：';

  return baseCard({
    title: isTask ? '💡 快捷转为飞书任务' : '💡 快捷升级为仓库排查',
    template: isTask ? 'wathet' : 'blue',
    tagText: isTask ? '建任务' : '查仓库',
    elements: [
      {
        tag: 'markdown',
        content: hintText,
      },
      callbackButton({
        text: buttonText,
        type: 'primary_filled',
        width: 'fill',
        value: {
          action: ACTION_UPGRADE_DIRECT_CHAT,
          upgradeKind: isTask ? 'task' : 'code_qa',
          repoId,
          question: cleanQuestion,
        },
      }),
    ],
  });
}

const CONFIDENCE_LABELS = Object.freeze({
  HIGH: '高把握',
  MID: '需核实',
  MEDIUM: '需核实',
  LOW: '仅供参考',
  VERY_LOW: '仅供参考',
  UNKNOWN: '待确认',
});

function formatConfidenceLabel(confidence) {
  const raw = String(confidence ?? '').trim();
  if (!raw) return '';
  const normalized = raw.toUpperCase().replace(/[\s-]+/g, '_');
  return CONFIDENCE_LABELS[normalized] || raw;
}

export function buildReplyReviewCard({
  caseId,
  repoLabel,
  branchLabel = '',
  commitSha = '',
  internalAnalysis,
  evidenceFiles = [],
  externalReplyDraft = '',
  sourceAppLink,
  sourceLabel = '',
  confidence = '',
  checkedMacros = [],
  needsMoreInfo = false,
  followupQuestions = [],
  copiedToClipboard = false,
  showHandoffButton = true,
  pendingFollowupsCount = 0,
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const confidenceLabel = formatConfidenceLabel(confidence);
  const headerMeta = branchLabel
    ? `**目标仓库**：\`${repoLabel || '未知仓库'}\`  |  **分支**：\`${branchLabel}${commitSha ? ` @ ${String(commitSha).slice(0, 7)}` : ''}\`${confidenceLabel ? `  |  **把握度**：\`${confidenceLabel}\`` : ''}`
    : confidenceLabel
      ? `**目标仓库**：\`${repoLabel || '未知仓库'}\`  |  **把握度**：\`${confidenceLabel}\``
      : `**目标仓库**：\`${repoLabel || '未知仓库'}\``;

  const elements = [
    {
      tag: 'markdown',
      content: headerMeta,
    },
    {
      tag: 'markdown',
      content: `**内部分析（仅你可见）**\n${internalAnalysis || '暂无内部分析'}`,
    },
  ];

  if (needsMoreInfo || (Array.isArray(followupQuestions) && followupQuestions.length > 0)) {
    const questionsText =
      Array.isArray(followupQuestions) && followupQuestions.length > 0
        ? followupQuestions.map((q) => `- ${q}`).join('\n')
        : '- 建议向对方补充确认现场条件或固件配置';
    elements.push({
      tag: 'markdown',
      content: `**需进一步确认事项${needsMoreInfo ? '（需要补充信息）' : ''}**\n${questionsText}`,
    });
  }

  const macroList = Array.isArray(checkedMacros) ? checkedMacros.filter(Boolean) : [];
  const fileList = Array.isArray(evidenceFiles) ? evidenceFiles.filter(Boolean) : [];
  if (fileList.length > 0 || macroList.length > 0) {
    const panelElements = [];
    if (fileList.length > 0) {
      panelElements.push({
        tag: 'markdown',
        content: `**参考位置（${fileList.length}）**\n${fileList.map((file) => `- \`${file}\``).join('\n')}`,
      });
    }
    if (macroList.length > 0) {
      panelElements.push({
        tag: 'markdown',
        content: `**已核对宏/配置开关（${macroList.length}）**\n${macroList.map((m) => `- \`${m}\``).join('\n')}`,
      });
    }
    const titleParts = [];
    if (fileList.length > 0) titleParts.push(`${showHandoffButton ? '源码依据' : '参考文档'} ${fileList.length}`);
    if (macroList.length > 0) titleParts.push(`宏开关 ${macroList.length}`);
    elements.push({
      tag: 'collapsible_panel',
      expanded: false,
      header: {
        title: {
          tag: 'plain_text',
          content: `查看排查依据（${titleParts.join(' · ')}）`,
        },
      },
      elements: panelElements,
    });
  }

  if (copiedToClipboard) {
    elements.push({
      tag: 'markdown',
      content:
        '✅ **已复制到剪贴板**（可直接粘贴发送，也可继续修改草稿、点「发纯文本」或直接引用本卡追问）',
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
        text: { tag: 'plain_text', content: '📋 复制回复到剪贴板' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  if (pendingFollowupsCount > 0 && caseId) {
    elements.push(
      {
        tag: 'markdown',
        content: `📌 分析期间你通过引用回复暂存了 **${pendingFollowupsCount} 条补充信息**，点击下方按钮可一键带入重跑。`,
      },
      callbackButton({
        text: `🔄 带入暂存补充并重跑（${pendingFollowupsCount}条）`,
        type: 'default',
        width: 'fill',
        value: { action: ACTION_APPLY_PENDING_FOLLOWUPS, caseId },
      })
    );
  }

  const actionButtons = [];
  if (showHandoffButton) {
    actionButtons.push(
      callbackButton({
        text: '🚀 转本机 IDE 深查',
        type: 'default',
        value: { action: ACTION_HANDOFF_DEEP_QA, caseId },
      })
    );
  }
  actionButtons.push(
    callbackButton({
      text: '📱 发纯文本',
      type: 'default',
      value: { action: ACTION_SEND_PLAIN_TEXT_REPLY, caseId, mode: 'reply' },
    }),
    callbackButton({
      text: '重新分析',
      type: 'default',
      value: { action: CARD_ACTIONS.REANALYZE, caseId },
    }),
    callbackButton({
      text: showHandoffButton ? '切换仓库/分支' : '切换仓库',
      type: 'default',
      value: { action: CARD_ACTIONS.SWITCH_REPO, caseId },
    })
  );
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  actionButtons.push(
    callbackButton({
      text: '暂不处理',
      type: 'default',
      value: { action: CARD_ACTIONS.IGNORE, caseId },
    })
  );

  const row = buttonRow(actionButtons);
  if (row) elements.push(row);
  elements.push(quoteReplyHintElement());

  return baseCard({
    title: '分析完成 · 请确认回复',
    subtitle: cleanSource || undefined,
    template: 'green',
    tagText: copiedToClipboard ? '已复制' : '待确认',
    elements,
  });
}

export function buildTaskPreviewCard({
  caseId = '',
  taskDraft = {},
  sourceAppLink = '',
  sourceLabel = '',
  isQuickPanel = false,
  notice = '',
  pendingFollowupsCount = 0,
} = {}) {
  const quickMode = Boolean(isQuickPanel || !caseId);
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const cleanNotice = typeof notice === 'string' ? notice.trim() : String(notice ?? '').trim();

  const elements = [];
  if (cleanNotice) {
    elements.push({
      tag: 'markdown',
      content: cleanNotice,
    });
  }
  elements.push({
    tag: 'markdown',
    content: quickMode
      ? '填写任务标题、详情或截止日期后提交，将为你创建一条个人飞书任务。'
      : '**已提取待办参数，确认或微调后即可创建飞书任务**',
  });

  const { aboveElements, inputElement: descInput } = buildMultilineInputWithOverflow({
    name: 'description',
    label: '任务描述（可选）',
    draft: taskDraft?.description || '',
    overflowHeading: '任务描述正文',
    placeholder: '补充或修改任务详情',
    rows: 4,
  });

  elements.push(...aboveElements);

  const rawSummary = String(taskDraft?.summary || '');
  const summaryDefault =
    rawSummary.length > INPUT_PREFILL_LIMIT
      ? rawSummary.slice(0, INPUT_PREFILL_LIMIT)
      : rawSummary;
  const dueDefault = normalizeIsoDateOnly(taskDraft?.due_iso ?? taskDraft?.due ?? '');

  const dueDatePicker = {
    tag: 'date_picker',
    name: 'due',
    required: false,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: '选择截止日期（可选）' },
  };
  if (dueDefault) {
    dueDatePicker.initial_date = dueDefault;
  }

  elements.push({
    tag: 'form',
    name: quickMode ? 'form_quick_task' : 'form_task_preview',
    elements: [
      {
        tag: 'input',
        name: 'summary',
        required: true,
        input_type: 'text',
        width: 'fill',
        max_length: INPUT_MAX_LENGTH,
        label: { tag: 'plain_text', content: '任务标题' },
        placeholder: { tag: 'plain_text', content: '请输入任务标题，如：周五前给客户回传升级包' },
        default_value: summaryDefault,
      },
      descInput,
      dueDatePicker,
      {
        tag: 'button',
        name: quickMode ? ACTION_SUBMIT_QUICK_TASK : CARD_ACTIONS.CONFIRM_CREATE_TASK,
        text: { tag: 'plain_text', content: quickMode ? '✅ 创建飞书任务' : '确认创建任务' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  if (!quickMode) {
    if (pendingFollowupsCount > 0 && caseId) {
      elements.push(
        {
          tag: 'markdown',
          content: `📌 刚才处理期间你引用暂存了 **${pendingFollowupsCount} 条补充信息**，可一键带入任务描述。`,
        },
        callbackButton({
          text: `🔄 带入暂存补充（${pendingFollowupsCount}条）`,
          type: 'default',
          width: 'fill',
          value: { action: ACTION_APPLY_PENDING_FOLLOWUPS, caseId },
        })
      );
    }
    const actionButtons = [
      callbackButton({
        text: '改为查仓库',
        type: 'default',
        value: { action: ACTION_CONVERT_TO_CODE_QA, caseId },
      }),
    ];
    if (sourceAppLink) {
      actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
    }
    actionButtons.push(
      callbackButton({
        text: '暂不处理',
        type: 'default',
        value: { action: CARD_ACTIONS.IGNORE, caseId },
      })
    );
    const row = buttonRow(actionButtons);
    if (row) elements.push(row);
    elements.push(quoteReplyHintElement('💬 直接「引用回复」本卡片即可向任务描述追加补充说明'));
  }

  return baseCard({
    title: quickMode ? '📝 快速新建飞书任务' : '待办任务预览',
    subtitle: quickMode ? undefined : cleanSource || undefined,
    template: 'blue',
    tagText: quickMode ? '!待办' : '待创建',
    elements,
  });
}

export function buildCompletedCard({
  title,
  subtitle,
  detailMarkdown,
  copyableText,
  sourceAppLink,
  sourceLabel = '',
  primaryActionUrl = '',
  primaryActionText = '',
  undoIgnoreCaseId = '',
  tagText = '已完成',
  template = 'green',
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const effectiveSubtitle = subtitle || cleanSource || undefined;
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

  const footerButtons = [];
  if (primaryActionUrl && primaryActionText) {
    footerButtons.push(
      openUrlButton({ text: primaryActionText, url: primaryActionUrl, type: 'primary_filled' })
    );
  }
  if (undoIgnoreCaseId) {
    footerButtons.push(
      callbackButton({
        text: '↩️ 撤销忽略',
        type: 'default',
        value: { action: ACTION_UNDO_IGNORE, caseId: undoIgnoreCaseId },
      })
    );
  }
  if (sourceAppLink) {
    footerButtons.push(
      openUrlButton({
        text: '打开原会话',
        url: sourceAppLink,
        type: footerButtons.length === 0 ? 'primary_filled' : 'default',
      })
    );
  }
  const row = buttonRow(footerButtons);
  if (row) elements.push(row);

  return baseCard({
    title: title || '处理完成',
    subtitle: effectiveSubtitle,
    template,
    tagText,
    elements,
  });
}

export function buildErrorCard({
  caseId,
  title,
  errorMessage,
  sourceAppLink,
  sourceLabel = '',
  showHandoffButton = false,
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const elements = [
    {
      tag: 'markdown',
      content: `**异常说明**\n${errorMessage || '处理过程中遇到未知异常，请稍后重试。'}`,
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
    if (showHandoffButton) {
      actionButtons.push(
        callbackButton({
          text: '🚀 转本机 IDE 深查',
          type: 'default',
          value: { action: ACTION_HANDOFF_DEEP_QA, caseId },
        })
      );
    }
  }
  if (sourceAppLink) {
    actionButtons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  if (caseId) {
    actionButtons.push(
      callbackButton({
        text: '暂不处理',
        type: 'default',
        value: { action: CARD_ACTIONS.IGNORE, caseId },
      })
    );
  }
  const row = buttonRow(actionButtons);
  if (row) elements.push(row);
  if (caseId) {
    elements.push(quoteReplyHintElement('💬 也可以直接「引用回复」本卡片补充信息后自动重试'));
  }

  return baseCard({
    title: title || '处理失败',
    subtitle: cleanSource || undefined,
    template: 'red',
    tagText: '异常',
    elements,
  });
}

export function buildWaitingMoreCard({
  caseId,
  summary = '',
  sourceAppLink = '',
  sourceLabel = '',
} = {}) {
  const cleanSource =
    typeof sourceLabel === 'string' ? sourceLabel.trim() : String(sourceLabel ?? '').trim();
  const elements = [
    {
      tag: 'markdown',
      content: `${summary ? `**已收到片段**：${summary}\n\n` : ''}对方可能还没发完，收到后续消息会自动合并分析；你也可以手动立即开始或暂不处理。`,
    },
  ];
  const buttons = [];
  if (caseId) {
    buttons.push(
      callbackButton({
        text: '⚡ 立即开始分析',
        type: 'primary_filled',
        value: { action: ACTION_FORCE_ANALYZE_WAITING, caseId },
      })
    );
  }
  if (sourceAppLink) {
    buttons.push(openUrlButton({ text: '打开原会话', url: sourceAppLink }));
  }
  if (caseId) {
    buttons.push(
      callbackButton({
        text: '暂不处理',
        type: 'default',
        value: { action: CARD_ACTIONS.IGNORE, caseId },
      })
    );
  }
  const row = buttonRow(buttons);
  if (row) elements.push(row);
  elements.push(quoteReplyHintElement());

  return baseCard({
    title: '等待对方补充完整信息',
    subtitle: cleanSource || undefined,
    template: 'wathet',
    tagText: '等待中',
    elements,
  });
}

export function buildNewChatConfirmCard({ turns = 0, maxTurns = 10 } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `当前直聊已记住 **${turns}/${maxTurns} 轮**上下文。\n确认清空当前记忆并开启全新对话吗？`,
    },
  ];
  const row = buttonRow([
    callbackButton({
      text: '确认开启新对话',
      type: 'primary_filled',
      value: { action: ACTION_CONFIRM_NEW_CHAT },
    }),
    callbackButton({
      text: '保留当前记忆',
      type: 'default',
      value: { action: ACTION_CANCEL_NEW_CHAT },
    }),
  ]);
  if (row) elements.push(row);

  return baseCard({
    title: '确认开启新对话',
    template: 'orange',
    tagText: '/new',
    elements,
  });
}

export function buildAuthAlertCard({ message } = {}) {
  const elements = [
    {
      tag: 'markdown',
      content: `${message || '检测到你的个人飞书授权已过期或无效，查同事记录、收藏轮询、文档读取与创建任务将受影响。'}\n\n请在本地终端运行以下命令重新授权：\n\`\`\`powershell\nnpm.cmd run auth:login\n\`\`\``,
    },
  ];

  const row = buttonRow([
    callbackButton({
      text: '重新检查授权状态',
      type: 'primary_filled',
      value: { action: ACTION_RECHECK_AUTH },
    }),
  ]);
  if (row) elements.push(row);

  return baseCard({
    title: '飞书授权告警',
    template: 'red',
    tagText: '需重新授权',
    elements,
  });
}

export function buildColleagueQuickPickerCard({ recentContacts = [], notice = '' } = {}) {
  const elements = [];
  const cleanNotice = typeof notice === 'string' ? notice.trim() : String(notice ?? '').trim();
  if (cleanNotice) {
    elements.push({
      tag: 'markdown',
      content: cleanNotice,
    });
  }

  const contacts = (Array.isArray(recentContacts) ? recentContacts : [])
    .filter((c) => c && (c.chatId || c.userId))
    .slice(0, 6);

  if (contacts.length > 0) {
    elements.push({
      tag: 'markdown',
      content: '**最近 / 高频同事与群（点一下直接看最近聊天）**',
    });
    const quickButtons = contacts.map((c, idx) => {
      const prefix = c.kind === 'group' ? '[群] ' : '';
      const dept = c.department ? ` · ${c.department}` : '';
      const btnText = `${prefix}${c.label || c.chatId || c.userId}${dept}`.slice(0, 48);
      return callbackButton({
        text: btnText,
        type: idx === 0 ? 'primary_filled' : 'default',
        value: {
          action: ACTION_QUICK_PICK_RECENT_CONTACT,
          kind: c.kind === 'group' ? 'group' : 'p2p',
          chatId: c.chatId || '',
          userId: c.userId || '',
          label: c.label || '',
          department: c.department || '',
        },
      });
    });
    const row = buttonRow(quickButtons);
    if (row) elements.push(row);
  } else {
    elements.push({
      tag: 'markdown',
      content: '暂无最近常查对象，直接在下方输入同事姓名或群名搜索即可（查群可输入 `群:群名`）。',
    });
  }

  elements.push({ tag: 'hr' });

  elements.push({
    tag: 'form',
    name: 'form_quick_lookup',
    elements: [
      {
        tag: 'input',
        name: 'lookup_query',
        required: true,
        input_type: 'text',
        width: 'fill',
        max_length: 100,
        label: { tag: 'plain_text', content: '搜索同事姓名或群名称（可附关键词）' },
        placeholder: {
          tag: 'plain_text',
          content: '例如：张三、张三 E03报错，或 群:技术支持群',
        },
        default_value: '',
      },
      {
        tag: 'button',
        name: ACTION_SUBMIT_QUICK_LOOKUP,
        text: { tag: 'plain_text', content: '🔍 搜索最近聊天' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  return baseCard({
    title: '🔍 找同事 / 查群',
    template: 'blue',
    tagText: '@查找',
    elements,
  });
}

export function buildQuickCodeQaCard({
  repos = [],
  preselectedRepoId = '',
  prefilledQuestion = '',
  prefilledBranchHint = '',
  notice = '',
} = {}) {
  const elements = [];
  const cleanNotice = typeof notice === 'string' ? notice.trim() : String(notice ?? '').trim();
  if (cleanNotice) {
    elements.push({
      tag: 'markdown',
      content: cleanNotice,
    });
  }

  const repoList = Array.isArray(repos) ? repos : [];
  const opts = [
    {
      text: { tag: 'plain_text', content: '✨ 自动推荐最匹配仓库（先看确认卡再查）' },
      value: '__auto__',
    },
  ];
  const seen = new Set(['__auto__']);
  for (const r of repoList) {
    if (opts.length >= 20) break;
    const id = typeof r?.id === 'string' ? r.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const labelBase = r.label || id;
    const hintPart = r.hint ? ` — ${String(r.hint).slice(0, 26)}` : '';
    opts.push({
      text: { tag: 'plain_text', content: `${labelBase}${hintPart}`.slice(0, 64) },
      value: id,
    });
  }

  const initialOption =
    typeof preselectedRepoId === 'string' && seen.has(preselectedRepoId.trim())
      ? preselectedRepoId.trim()
      : '__auto__';

  const { aboveElements, inputElement: questionInput, isOverflow } = buildMultilineInputWithOverflow({
    name: 'question',
    label: '想查的代码问题 / 故障现象',
    draft: prefilledQuestion,
    overflowHeading: '问题描述正文',
    placeholder: '例如：E03 母线过压保护阈值与消抖计数是多少？',
    rows: 4,
    required: false,
  });
  questionInput.required = !isOverflow;

  elements.push({
    tag: 'markdown',
    content: '选定具体仓库后将**直接开始排查**；选「自动推荐」会先发送确认卡。',
  });
  elements.push(...aboveElements);

  elements.push({
    tag: 'form',
    name: 'form_quick_code_qa',
    elements: [
      {
        tag: 'select_static',
        name: 'repo_id',
        required: false,
        width: 'fill',
        placeholder: { tag: 'plain_text', content: '选择目标仓库或自动推荐' },
        options: opts,
        initial_option: initialOption,
      },
      {
        tag: 'input',
        name: 'branch_hint',
        required: false,
        input_type: 'text',
        width: 'fill',
        max_length: 120,
        label: { tag: 'plain_text', content: '指定分支关键词（可选）' },
        placeholder: {
          tag: 'plain_text',
          content: '留空默认用仓库当前分支；可填客户名或分支关键词',
        },
        default_value: String(prefilledBranchHint || '').slice(0, 120),
      },
      questionInput,
      {
        tag: 'button',
        name: ACTION_SUBMIT_QUICK_CODE_QA,
        text: { tag: 'plain_text', content: '⚡ 开始查代码' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  return baseCard({
    title: '💻 快速查代码',
    template: 'blue',
    tagText: '#查代码',
    elements,
  });
}

export function buildQuickHandoffCard({
  repos = [],
  preselectedRepoId = '',
  prefilledQuestion = '',
  prefilledBranchHint = '',
  notice = '',
} = {}) {
  const elements = [];
  const cleanNotice = typeof notice === 'string' ? notice.trim() : String(notice ?? '').trim();
  if (cleanNotice) {
    elements.push({
      tag: 'markdown',
      content: cleanNotice,
    });
  }

  const repoList = (Array.isArray(repos) ? repos : []).filter((r) => !isKnowledgeSource(r));
  const opts = [];
  const seen = new Set();
  for (const r of repoList) {
    if (opts.length >= 20) break;
    const id = typeof r?.id === 'string' ? r.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const labelBase = r.label || id;
    const hintPart = r.hint ? ` — ${String(r.hint).slice(0, 26)}` : '';
    opts.push({
      text: { tag: 'plain_text', content: `${labelBase}${hintPart}`.slice(0, 64) },
      value: id,
    });
  }

  if (opts.length === 0) {
    elements.push({
      tag: 'markdown',
      content: '暂未配置任何代码仓库（知识库无需转交 IDE，可直接发 `#` 快速检索；请先在 `config/repos.json` 中添加代码仓库后再使用 IDE 深查交接）。',
    });
    return baseCard({
      title: '🚀 转交本机 IDE 深度排查',
      template: 'purple',
      tagText: '~IDE深查',
      elements,
    });
  }

  const selectEl = {
    tag: 'select_static',
    name: 'repo_id',
    required: true,
    width: 'fill',
    placeholder: { tag: 'plain_text', content: '请选择目标仓库' },
    options: opts,
  };
  const trimmedPreselect = typeof preselectedRepoId === 'string' ? preselectedRepoId.trim() : '';
  if (trimmedPreselect && seen.has(trimmedPreselect)) {
    selectEl.initial_option = trimmedPreselect;
  } else if (opts.length === 1) {
    selectEl.initial_option = opts[0].value;
  }

  const { aboveElements, inputElement: questionInput, isOverflow } = buildMultilineInputWithOverflow({
    name: 'question',
    label: '深度排查问题描述',
    draft: prefilledQuestion,
    overflowHeading: '问题描述正文',
    placeholder: '描述需要在本机 IDE 深度追踪的模块、现象或怀疑点',
    rows: 4,
    required: false,
  });
  questionInput.required = !isOverflow;

  elements.push({
    tag: 'markdown',
    content: '选择仓库并填写问题后，将自动生成交接文件并写入剪贴板，一键切回本机 Antigravity IDE 深查。',
  });
  elements.push(...aboveElements);

  elements.push({
    tag: 'form',
    name: 'form_quick_handoff',
    elements: [
      selectEl,
      {
        tag: 'input',
        name: 'branch_hint',
        required: false,
        input_type: 'text',
        width: 'fill',
        max_length: 120,
        label: { tag: 'plain_text', content: '目标分支关键词（可选）' },
        placeholder: {
          tag: 'plain_text',
          content: '留空默认使用仓库当前工作区分支',
        },
        default_value: String(prefilledBranchHint || '').slice(0, 120),
      },
      questionInput,
      {
        tag: 'button',
        name: ACTION_SUBMIT_QUICK_HANDOFF,
        text: { tag: 'plain_text', content: '🚀 生成 IDE 深查交接' },
        type: 'primary_filled',
        width: 'fill',
        form_action_type: 'submit',
      },
    ],
  });

  return baseCard({
    title: '🚀 转交本机 IDE 深度排查',
    template: 'purple',
    tagText: '~IDE深查',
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

  try {
    if (Buffer.byteLength(JSON.stringify(card), 'utf8') > MAX_CARD_SCHEMA_BYTES) {
      return false;
    }
  } catch {
    return false;
  }

  const formComponentNames = new Set();

  const walk = (node, { isRoot, insideForm }) => {
    if (!node || typeof node !== 'object') return false;

    if (
      insideForm &&
      Object.prototype.hasOwnProperty.call(node, 'behaviors') &&
      node.behaviors !== undefined
    ) {
      return false;
    }

    if (
      !insideForm &&
      Object.prototype.hasOwnProperty.call(node, 'required') &&
      node.required !== undefined
    ) {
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

    if (node.tag === 'select_static') {
      const optionValues = new Set();
      if (node.options !== undefined) {
        if (!Array.isArray(node.options)) return false;
        for (const opt of node.options) {
          if (
            !opt ||
            typeof opt !== 'object' ||
            typeof opt?.text?.content !== 'string' ||
            opt.text.content.length === 0 ||
            typeof opt.value !== 'string' ||
            opt.value.length === 0
          ) {
            return false;
          }
          if (optionValues.has(opt.value)) return false;
          optionValues.add(opt.value);
        }
      }
      if (typeof node.initial_option === 'string' && node.initial_option !== '') {
        if (!Array.isArray(node.options) || !optionValues.has(node.initial_option)) {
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

function byteSizeOf(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

function collectMarkdownNodes(elements, list = []) {
  if (!Array.isArray(elements)) return list;
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    if (el.tag === 'markdown' && typeof el.content === 'string') {
      list.push(el);
    }
    if (Array.isArray(el.elements)) {
      collectMarkdownNodes(el.elements, list);
    }
    if (Array.isArray(el.columns)) {
      for (const col of el.columns) {
        collectMarkdownNodes(col?.elements, list);
      }
    }
  }
  return list;
}

export function ensureCardWithinSizeLimit(card, maxBytes = 29500) {
  if (!card || typeof card !== 'object') return card;
  const copy = JSON.parse(JSON.stringify(card));
  if (byteSizeOf(copy) <= maxBytes) return copy;

  const marker = '\n...(内容过长已自动截断)';
  const mdNodes = collectMarkdownNodes(copy?.body?.elements);
  mdNodes.sort((a, b) => b.content.length - a.content.length);

  for (const node of mdNodes) {
    const currentBytes = byteSizeOf(copy);
    if (currentBytes <= maxBytes) break;
    const excessBytes = currentBytes - maxBytes;
    const nodeBytes = Buffer.byteLength(node.content, 'utf8');
    const targetBytes = Math.max(80, nodeBytes - excessBytes - 64);

    if (nodeBytes > targetBytes) {
      let lo = 0;
      let hi = node.content.length;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const candidate = `${node.content.slice(0, mid)}${marker}`;
        if (Buffer.byteLength(candidate, 'utf8') <= targetBytes) {
          lo = mid;
        } else {
          hi = mid - 1;
        }
      }
      node.content = lo > 0 ? `${node.content.slice(0, lo)}${marker}` : marker.trim();
    }
  }

  // Final pass if multiple nodes together still push over maxBytes
  if (byteSizeOf(copy) > maxBytes) {
    for (const node of mdNodes) {
      if (byteSizeOf(copy) <= maxBytes) break;
      if (node.content.length > 120) {
        node.content = `${node.content.slice(0, 80)}${marker}`;
      }
    }
  }

  return copy;
}
