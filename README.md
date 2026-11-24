# feishu-agy-copilot (Joey Copilot)

基于飞书机器人 + `lark-cli` + `agy` 的个人只读代码答疑与待办分拣助手。所有分析结果与审核操作卡片**仅私信发送给所有者（`ownerOpenId`）**，绝不在群聊中或向同事自动代发回复。

---

## 核心功能

- **代码答疑（Read-Only Code QA）**：自动收集消息上下文、合并转发、图片/文件附件与关联飞书文档，分拣后供你选择代码仓库；调用 `agy` 只读分析源码定位根因，生成「仅你可见的技术分析」与「干净可复制的对外回复草稿」。
- **待办解析（Task Parsing）**：自动识别行动项并提取任务标题、详情与截止日期，在飞书卡片中预览修改后一键创建飞书任务（自动关联原会话跳转链接，具备幂等保护）。
- **飞书审核收件箱（Agent Inbox）**：所有状态流转、追问话术、代码分析与任务确认全部通过飞书 Card 2.0 交互卡片完成，严格校验发送者与卡片操作者身份。

---

## 快速启动与自检

```powershell
# 1. 运行非破坏性环境自检（检查仓库路径、node:sqlite、agy、lark-cli 授权与事件订阅）
npm run smoke

# 2. 运行单元测试
npm test

# 3. 启动主服务
npm start
```

---

## 四种触发方式

1. **私聊直接查人/查群（DM Lookup，推荐）**
   直接私聊 Joey 发送同事姓名（如 `张三`）、姓名加关键词（如 `张三 1KU`）或群名（如 `群:项目群`），自动按时间倒序回溯上下文并提炼完整需求，生成一站式审批卡（支持选仓/确认分析、补充加载历史消息或转任务）。
2. **私聊转发 / 合并转发给 Joey**
   将同事的问题或聊天记录**合并转发**（或直接粘贴/附带截图、Excel/文本附件、文档链接）发给机器人 Joey。
3. **群内 `@Joey`**
   在工作群中 `@Joey` 提问时，服务会自动聚合防抖窗口内的连续消息，并回溯同发送者后续补充消息；**所有审核卡片仍只私发给你本人，绝不在群内回复**。
4. **消息打 Flag（收藏标记）**
   在飞书任意会话消息上打 Flag 收藏，`FlagPoller` 定时轮询增量 Flag 并自动拉取上下文进入分拣流程（首次启动自动快进历史 Flag，不回溯旧消息）。

---

## 审核卡操作说明

| 卡片阶段 | 可用操作 | 说明 |
|---|---|---|
| **目标/仓库审批（`PENDING_TARGET_PICK` / `PENDING_REPO_SELECT`）** | 一键确认推荐仓库 / 切换仓库 / 加载更多历史 / 忽略 | 倒序提炼需求后展示推荐仓库与一站式审批卡，选定后以 `--mode plan --sandbox --add-dir` 只读分析源码 |
| **回复审阅（`PENDING_REPLY_REVIEW`）** | 编辑草稿 +「确认并生成可复制回复」 / 重新分析 / 切换仓库 / 忽略 | 确认后写入 Windows 剪贴板，并**自动向你私发一条纯文本消息**便于手机端直接长按复制（超长草稿 >900 字时输入框支持填写补充备注并自动合并） |
| **待澄清（`PENDING_CLARIFY`）** | 补充上下文后「带上下文重跑」 / 生成可复制追问 / 忽略 | 缺少型号、固件版本或日志时，可一键复制追问话术（同步发送纯文本私信）或补充信息重跑 |
| **待办预览（`PENDING_TASK_CONFIRM`）** | 编辑标题、描述、截止日期 +「确认创建任务」 / 忽略 | 确认后通过 UAT 串行队列调用 `task +create` 创建个人待办 |

### DM 快捷指令（私聊 Joey 发送）

- `/status`：查看运行状态、UAT 队列待处理数、近期 Case 概览并热加载仓库列表
- `/repos`：热加载并列出 `config/repos.json` 中的全部仓库
- `/auth`：检测飞书 Bot 与 User（UAT）Token 有效性及过期时间
- `/help`：显示可用指令与触发方式说明

---

## 仓库配置（`config/repos.json`）

首次使用请先从示例模板复制生成本地配置文件（`config/repos.json` 已加入 `.gitignore`，不会提交个人 OpenID、App ID 与本机路径）：

```powershell
Copy-Item config/repos.example.json config/repos.json
```

在 `config/repos.json` 中维护 `ownerOpenId`、`appId`、`defaultTasklistGuid` 及 `repos` 数组。每次触发 `/status`、`/repos` 或进入选仓卡片时都会自动热加载最新仓库列表，无需重启进程：

```json
{
  "id": "example-repo",
  "label": "Example Repo",
  "path": "D:\\Code\\example-repo",
  "hint": "Firmware / C"
}
```

---

## Windows 飞书隐形联动守护（Watchdog）

项目提供与 Windows 飞书客户端（`Feishu.exe`）联动的零黑框守护脚本（`FeishuAgyCopilotWatchdog`）：

- **随飞书启动即拉起**：通过 `wscript.exe` 隐藏执行 `scripts/feishu-watchdog-launcher.vbs` 与 `scripts/feishu-watchdog.mjs`，检测到 `Feishu.exe` 运行后自动启动主服务；异常退出按 `3s -> 10s -> 30s` 指数退避重启（稳定运行超过 60s 重置计数）。
- **飞书退出 120s 后优雅停服**：检测到 `Feishu.exe` 退出后开始 120s 宽限倒计时（期间若重新打开飞书则自动取消）；超时后通过命名管道 `\\.\pipe\feishu-agy-copilot-ctl` 发送 `shutdown` 指令触发优雅停服，超时 15s 未退出时兜底清理进程树。
- **按日轮转日志**：主服务输出与守护生命周期事件统一写入 `logs/copilot-YYYY-MM-DD.log`，自动清理超过 7 天的历史日志。

```powershell
# 注册并立即启动隐藏联动守护（自动清理旧版 FeishuAgyCopilot 计划任务）
powershell -ExecutionPolicy Bypass -File .\scripts\install-watchdog.ps1

# 优雅通知停服、清理守护与主服务进程并卸载计划任务
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-watchdog.ps1
```
