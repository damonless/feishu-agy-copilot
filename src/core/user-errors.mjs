/**
 * Unified user-facing Chinese error translation layer.
 * Converts raw technical exceptions into concise, actionable Chinese messages
 * without exposing raw stack traces or local filesystem paths.
 */

function stripSensitivePaths(text) {
  return String(text ?? '')
    .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, '[本地路径]')
    .replace(/file:\/\/\/[^\s)>'"]+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatUserError(err, { context = '', allowIdeHandoff = true } = {}) {
  const raw =
    typeof err === 'string'
      ? err.trim()
      : String(err?.message || err?.stderr || err || '').trim();
  const lower = raw.toLowerCase();

  if (
    err?.isTimeout ||
    /timed?\s*out|timeout|etimedout/i.test(lower)
  ) {
    if (context === 'direct_chat') {
      return '这次响应超时了，可以稍后再发一次，或点击底部菜单「新对话」开启新对话。';
    }
    return allowIdeHandoff
      ? '本次处理超时了，可以点击「重试分析」；如果是复杂跨模块问题，建议点击「转本机 IDE 深查」。'
      : '本次处理超时了，可以点击「重试分析」或精简问题后重试。';
  }

  if (
    err?.name === 'DeniedActionsError' ||
    /denied_actions/i.test(lower)
  ) {
    return allowIdeHandoff
      ? '本次只读排查触及安全边界未能完成，建议点击「转本机 IDE 深查」在本地继续排查。'
      : '本次只读检索触及安全边界未能完成，请精简问题范围后点击「重试分析」。';
  }

  if (
    /unauthorized|forbidden|token.*(invalid|expired)|9999166|missing[_\s-]*scope|auth\s+status|未验证|授权已过期|需要重新授权/i.test(
      raw
    )
  ) {
    return '飞书授权已过期或权限不足，请点击底部菜单「授权检查」检查状态，或在终端运行 `npm.cmd run auth:login` 重新授权。';
  }

  if (
    /econnrefused|econnreset|enotfound|etimedout|fetch failed|network|socket hang up|getaddrinfo/i.test(
      lower
    )
  ) {
    return '网络连接异常，请确认本机网络正常后重试。';
  }

  if (
    /set-clipboard|clipboard|clipbrd|openclipboard/i.test(lower)
  ) {
    return '写入系统剪贴板失败（可能正被其他程序占用），可以点击「获取可复制回复/追问」直接复制。';
  }

  if (
    /not a git repository|worktree|rev-parse|unsafe or invalid git ref|failed to list branches|failed to resolve commit/i.test(
      lower
    )
  ) {
    return '读取本地仓库或分支快照失败，请检查该仓库目录是否存在且 Git 状态正常（可运行 `npm.cmd run smoke` 检查）。';
  }

  if (/enoent|no such file|cannot find|spawn\s+.*\s+enoent/i.test(lower)) {
    return '本地依赖文件或命令未找到，请运行 `npm.cmd run smoke` 检查环境与仓库路径配置。';
  }

  if (/too large|exceeded.*max|maxbuffer|过大/i.test(lower)) {
    return allowIdeHandoff
      ? '文件或输出内容超出处理上限，建议精简内容或改用「转本机 IDE 深查」。'
      : '文件或输出内容超出处理上限，建议精简内容后重试。';
  }

  if (/disposed|cancelled|canceled/i.test(lower)) {
    return '本次操作已取消或服务正在重启，请稍后重试。';
  }

  const sanitized = stripSensitivePaths(raw);
  if (!sanitized) {
    return '处理过程中遇到未知异常，请点击重试或稍后再试。';
  }

  // If the message is already primarily Chinese and concise, keep it clean
  if (/[\u4e00-\u9fa5]{4,}/.test(sanitized) && sanitized.length <= 160) {
    return sanitized;
  }

  return `处理未能完成（${sanitized.slice(0, 120)}），请稍后重试或运行 \`npm.cmd run smoke\` 检查服务状态。`;
}
