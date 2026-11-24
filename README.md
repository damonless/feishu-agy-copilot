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

## 三种触发方式

1. **私聊转发 / 合并转发给 Joey**
   将同事的问题或聊天记录**合并转发**（或直接粘贴/附带截图、文档链接）发给机器人 Joey。
2. **群内 `@Joey`**
   在工作群中 `@Joey` 提问时，服务会自动聚合防抖窗口内的连续消息，并回溯同发送者后续补充消息；**所有审核卡片仍只私发给你本人，绝不在群内回复**。
3. **消息打 Flag（收藏标记）**
   在飞书任意会话消息上打 Flag 收藏，`FlagPoller` 定时轮询增量 Flag 并自动拉取上下文进入分拣流程（首次启动自动快进历史 Flag，不回溯旧消息）。

---

## 审核卡操作说明

| 卡片阶段 | 可用操作 | 说明 |
|---|---|---|
| **选仓库（`PENDING_REPO_SELECT`）** | 点击仓库按钮 / 忽略 | 动态热加载 `config/repos.json`，选定后以 `--mode plan --sandbox --add-dir` 只读分析源码 |
| **回复审阅（`PENDING_REPLY_REVIEW`）** | 编辑草稿 +「确认并生成可复制回复」 / 重新分析 / 切换仓库 / 忽略 | 确认后自动写入 Windows 剪贴板（超长草稿 >900 字时输入框支持填写补充备注并自动合并） |
| **待澄清（`PENDING_CLARIFY`）** | 补充上下文后「带上下文重跑」 / 生成可复制追问 / 忽略 | 缺少型号、固件版本或日志时，可一键复制追问话术或补充信息重跑 |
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

## Windows 开机自启脚本

项目提供当前用户登录自启的计划任务脚本（`FeishuAgyCopilot`）：

```powershell
# 注册开机自启（以当前用户登录触发 node.exe src/index.mjs）
powershell -ExecutionPolicy Bypass -File .\scripts\install-autostart.ps1

# 卸载开机自启
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-autostart.ps1
```
