# feishu-agy-copilot (Joey Copilot)

基于飞书机器人 + `lark-cli` + `agy` 的个人只读仓库答疑与待办分拣助手。所有分析结果与操作卡片**仅私信发送给所有者（`ownerOpenId`）**，绝不在群聊中或向同事自动代发回复。

> 📖 完整使用指南与运维配置手册，请直接用浏览器打开 [docs/Joey-Copilot-产品设计说明书.html](docs/Joey-Copilot-产品设计说明书.html)（支持顶部「日常使用 / 配置与运维」视图切换与全文高亮检索）。

---

## 核心能力

- **统一「仓库」心智 + 面向未来的知识库扩展**：同时支持**代码仓库**（`kind: "code"`，Git 分支快照隔离 + 只读源码追踪 + IDE 深查交接）与**知识库目录**（`kind: "knowledge"`，直接只读检索本地 `.md/.txt/.csv/.xlsx`，无需 Git）。
- **极速直聊 Joey**：私聊直接发送无前缀纯文本即走独立多轮对话槽（记住最近 10 轮，空闲 30 分钟自动开启新对话并轻提示）；遇到明显查代码或建待办诉求时，自动附带一键升级快捷卡片；支持 `/new`（及 `/clear`、`/reset` 别名）。
- **快捷符号（兼容全角 `＠＃！～`）**：
  - `@` / `@同事名 [关键词]` / `@群:群名`：单发 `@` 弹最近同事快捷选择卡；无私聊记录自动查群兜底，误点不毁候选卡。
  - `#` / `#仓库名 问题` / `#问题`：`#仓库名 问题` 命中仓库跳过确认卡直接排查；含图富文本带前缀优先按前缀路由并保留图片附件。
  - `!` / `!事项`：一句话提取待办预览卡；单发 `!` 弹无状态快速新建飞书任务卡。
  - `~` / `~仓库名 问题`：生成交接提示词并自动核对主工作区 HEAD 分支一致性，一键转本机 Antigravity IDE 深查。
- **高容错卡片体验**：
  - 确认卡默认预选工作区当前分支，按需展开分支搜索与补充说明，快速排查与 IDE 深查共享同一份已选状态。
  - 分析结果卡默认折叠排查依据与编译宏；点击「复制回复到剪贴板」不关单，需要手机端长按复制时按需点「发纯文本」，复杂问题可直接点「转本机 IDE 深查」。
  - 「暂不处理（忽略）」支持一键撤销恢复；「重新分析」前自动快照上版结果，取消重跑可秒回上版；处理中引用回复自动暂存，完成后一键带入。
- **静默防打扰**：群聊 `@Joey` 与收藏（Flag）入口默认静默分拣，判定闲聊零打扰；群 `@Joey` 防抖窗口内同发送者续发图文自动合并。

---

## 快速上手（Windows PowerShell）

> Windows PowerShell 环境下推荐统一使用 `npm.cmd`（避免 `npm.ps1` 受 ExecutionPolicy 限制）。

```powershell
# 1. 安装依赖（仅需 @larksuiteoapi/node-sdk）
npm.cmd install

# 2. 交互式初始化配置（生成 config/repos.json，支持代码仓库与知识库目录）
npm.cmd run setup

# 3. 登录飞书个人授权（UAT）
npm.cmd run auth:login

# 4. 一键非破坏性环境自检（失败项均附具体修复命令）
npm.cmd run smoke

# 5. 运行单元测试
npm.cmd test

# 6. 前台启动主服务
npm.cmd start
```

---

## 常用指令（私聊 Joey 发送）

| 指令 | 说明 |
|---|---|
| `/new`（或 `/clear`、`/reset`） | 清空直聊记忆，开启新对话（0 轮时不误清，菜单触发有记忆时先二次确认） |
| `/status` | 查看在线状态、直聊记忆轮数与近期动态（同时热刷新仓库列表） |
| `/repos` | 热刷新并列出已配置的全部代码仓库与知识库 |
| `/auth` | 检测飞书机器人与个人授权有效性（支持原卡就地重检） |
| `/help` | 查看快捷符号、系统指令与自动分拣入口 |

---

## 仓库与知识库配置（`config/repos.json`）

运行 `npm.cmd run setup` 即可交互式生成，或复制 `config/repos.example.json` 手动修改（`config/repos.json` 已加入 `.gitignore`）。每次调用 `/repos`、`/status` 或打开选仓卡片时自动热加载，无需重启服务：

```json
{
  "ownerOpenId": "ou_xxx",
  "appId": "cli_xxx",
  "appSecret": "xxx",
  "defaultTasklistGuid": "",
  "repos": [
    {
      "id": "UPS1-3K",
      "label": "UPS1-3K",
      "kind": "code",
      "path": "D:\\Code\\ups-1-3k",
      "projectSubdir": ".",
      "hint": "UPS 1-3K 单相固件仓库"
    },
    {
      "id": "KB-DOCS",
      "label": "产品知识库",
      "kind": "knowledge",
      "path": "D:\\Docs\\product-kb",
      "hint": "售后手册与参数表格（.md/.txt/.csv/.xlsx，无需 Git）"
    }
  ]
}
```

---

## Windows 隐形联动守护（Watchdog）

守护脚本自动监测 Windows 飞书客户端（同时兼容 `Feishu.exe` 与海外版 `Lark.exe`）：

- **随飞书启停**：打开飞书自动在后台静默拉起主服务；退出飞书超过 120 秒后通过命名管道优雅停服释放资源。
- **快速崩溃熔断**：异常退出按 `3s -> 10s -> 30s` 指数退避重启；2 分钟内连续崩溃 5 次自动触发熔断暂停重启，防止无限刷屏，待飞书重启后自动恢复。
- **按日轮转日志**：运行日志写入 `logs/copilot-YYYY-MM-DD.log`（自动保留 7 天），启动器异常写入 `logs/launcher-error.log`。

```powershell
# 注册并立即启动隐藏联动守护（安装前自动校验配置与 Node.js，启动后自动验活）
powershell -ExecutionPolicy Bypass -File .\scripts\install-watchdog.ps1

# 动态读取配置管道名优雅停服并卸载计划任务
powershell -ExecutionPolicy Bypass -File .\scripts\uninstall-watchdog.ps1
```
