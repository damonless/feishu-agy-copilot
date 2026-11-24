import { createHash } from 'node:crypto';

export function buildTaskIdempotencyKey(chatId, rootMsgId) {
  const digest = createHash('sha256')
    .update(`${String(chatId ?? '')}:${String(rootMsgId ?? '')}`)
    .digest('hex')
    .slice(0, 32);
  return `feishu-agy-${digest}`;
}

export async function createFeishuTask({
  larkCli,
  uatQueue,
  ownerOpenId,
  defaultTasklistGuid = '',
  caseData,
  formValues,
}) {
  const draft = caseData?.triage?.task_draft ?? {};
  const summary = String(
    formValues?.summary ?? formValues?.task_summary ?? draft.summary ?? ''
  ).trim();
  const description = String(
    formValues?.description ?? formValues?.task_description ?? draft.description ?? ''
  ).trim();
  const rawDue =
    formValues?.due ??
    formValues?.task_due ??
    formValues?.due_iso ??
    draft.due ??
    draft.due_iso ??
    '';
  const due = typeof rawDue === 'string' ? rawDue.trim() || undefined : rawDue || undefined;

  if (!summary) {
    throw new Error('Cannot create Feishu task without a non-empty summary');
  }

  const chatId = caseData?.chatId ?? caseData?.source_chat_id;
  const rootMsgId = caseData?.rootMsgId ?? caseData?.source_msg_id;
  const sourceAppLink = caseData?.sourceAppLink ?? caseData?.source_app_link;

  const idempotencyKey = buildTaskIdempotencyKey(chatId, rootMsgId);

  const data = sourceAppLink
    ? {
        origin: {
          platform_i18n_name: { zh_cn: '飞书消息' },
          href: {
            url: sourceAppLink,
            title: '查看原对话',
          },
        },
      }
    : undefined;

  return uatQueue.run(() =>
    larkCli.createTask({
      assignee: ownerOpenId,
      summary,
      description,
      due,
      tasklistId: defaultTasklistGuid || undefined,
      idempotencyKey,
      data,
    })
  );
}
