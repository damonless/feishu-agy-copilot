# feishu-agy-copilot (Joey Copilot)

基于飞书机器人 + `lark-cli` + `agy` 的个人只读代码答疑与待办分拣助手。所有分析结果与审核操作卡片**仅私信发送给所有者（`ownerOpenId`）**，绝不在群聊中或向同事自动代发回复。

---

## 核心功能

- **极速直聊 Joey（Direct Chat）**：私聊直接发送无前缀纯文本（无论长短）即走独立常驻低延迟对话槽，纯文本回复、记住最近约 10 轮上下文（空闲 30 分钟自动重置，`/new` 随时清空），并带有「思考中」轻量表情反馈（回复后自动撤回）。
- **快捷符号体系（兼容全角 `＠＃！～`）**：
  - `@` / `@同事名 [关键词]` / `@群:群名`：单发 `@` 弹最近/高频同事快捷选择卡（带搜索框）；带名模糊查同事/群并倒序提炼诉求。
  - `#` / `#仓名 问题` / `#问题`：`#仓名 问题` 唯一命中仓库免审批直查源码；`#问题` 自动推荐仓库；单发 `#` 弹选仓提问卡。
  - `!` / `!事项`：一句话速抽待办预览确认卡；单发 `!` 弹快速记待办卡。
  - `~` / `~仓名 问题`：直转本机 Antigravity IDE 深度排查；单发 `~` 弹选仓深查卡。
- **引用回复与底部三栏菜单**：引用 Joey 的历史卡片可自动补充上下文或原仓追问；接入飞书机器人自定义菜单（`application.bot.menu_v6`），手机端零输入一键触达。
- **代码答疑（Read-Only Code QA）**：自动收集消息上下文、合并转发、图片/文件附件与关联飞书文档，分拣后供你选择代码仓库与分支；调用 `agy` 只读分析源码定位根因，生成「仅你可见的技术分析」与「干净可复制的对外回复草稿」。
- **待办解析（Task Parsing）**：自动识别行动项并提取任务标题、详情与截止日期，在飞书卡片中预览修改后一键创建飞书任务（自动关联原会话跳转链接，具备幂等保护）。

> 📖 面向产品使用与决策的完整交互逻辑说明与菜单配置清单，请直接用浏览器打开 [docs/Joey-Copilot-产品设计说明书.html](docs/Joey-Copilot-产品设计说明书.html)。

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

## 触发方式与介质分流边界

1. **私聊直接发文字（极速直聊）**
   所有无前缀纯文本（不含飞书文档/知识库/表格/多维表格链接、不含图片/附件）一律极速直聊 Joey；需要查代码、查同事、建待办或转 IDE 深查时加 `#` / `@` / `!` / `~`（兼容全角 `＃＠！～`）。
2. **私聊 `@` 查同事/查群（DM Lookup）**
   单发 `@`（或点底部菜单「🔍 找同事」）弹最近/高频同事快捷选择卡；发送 `@张三`、`@张三 E03报错` 或 `@群:项目群` 自动倒序回溯上下文并提炼完整需求。
3. **私聊转发 / 附件 / 飞书文档链接（自动分拣）**
   将同事的问题或聊天记录**合并转发**，或发送截图、Excel/文本附件、含飞书文档链接的消息给 Joey，自动进入分拣与审阅流程。
4. **群内 `@Joey`**
   在工作群中 `@Joey` 提问时，服务会自动聚合防抖窗口内的连续消息，并回溯前后上下文；**所有审核卡片仍只私发给你本人，绝不在群内回复**。
5. **消息打 Flag（收藏标记）**
   在飞书任意会话消息上打 Flag 收藏，`FlagPoller` 定时轮询增量 Flag 并自动拉取上下文进入分拣流程（首次启动自动快进历史 Flag，不回溯旧消息）。

---

## 审核卡操作说明

| 卡片阶段 | 可用操作 | 说明 |
|---|---|---|
| **目标/仓库审批（`PENDING_TARGET_PICK` / `PENDING_APPROVAL`）** | 一键快速查代码 / 转 IDE 深度排查 / 切换平台与分支 / 加载更多历史 / 转任务 / 忽略 | 倒序提炼需求后展示推荐仓库与一站式平台分支确认卡，支持双轨只读排查与随时中止 |
| **回复审阅（`PENDING_REPLY_REVIEW`）** | 编辑草稿 +「确认并生成可复制回复」 / 重新分析 / 切换平台或分支 / 引用回复追问 / 忽略 | 确认后写入 Windows 剪贴板，并**自动向你私发一条纯文本消息**便于手机端直接长按复制（超长草稿 >900 字时输入框支持填写补充备注并自动合并） |
| **待澄清（`PENDING_CLARIFY`）** | 补充上下文后「带上下文重跑」 / 直接引用回复卡片 / 生成可复制追问 / 忽略 | 缺少型号、固件版本或日志时，可一键复制追问话术（同步发送纯文本私信）或补充信息重跑 |
| **待办预览（`PENDING_TASK_CONFIRM`）** | 编辑标题、描述、截止日期 +「确认创建任务」 / 改为代码排查 / 忽略 | 确认后通过 UAT 串行队列调用 `task +create` 创建个人待办 |

### DM 快捷指令（私聊 Joey 发送）

- `/new`：清空直聊上下文，开启新对话
- `/status`：查看运行状态、直聊记忆轮数、UAT 队列待处理数、近期 Case 概览并热加载仓库列表
- `/repos`：热加载并列出 `config/repos.json` 中的全部仓库
- `/auth`：检测飞书 Bot 与 User（UAT）Token 有效性及过期时间
- `/help`：显示完整快捷符号、系统指令与自动分拣说明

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
