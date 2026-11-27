# feishu-agy-copilot (Joey Copilot)

基于飞书机器人 + `lark-cli` + `agy` 的个人只读仓库答疑与待办分拣助手。所有分析结果与操作卡片**仅私信发送给所有者（`ownerOpenId`）**，绝不在群聊中或向同事自动代发回复。

> 📖 完整使用指南与运维配置手册，请直接用浏览器打开 [docs/Joey-Copilot-产品设计说明书.html](docs/Joey-Copilot-产品设计说明书.html)（支持顶部「日常使用 / 配置与运维」视图切换与全文高亮检索）。

---

## 核心能力

- **统一「仓库」心智 + 面向未来的知识库扩展**：同时支持**代码仓库**（`kind: "code"`，Git 分支快照隔离 + 只读源码追踪 + IDE 深查交接）与**知识库目录**（`kind: "knowledge"`，直接只读检索本地 `.md/.txt/.csv/.xlsx`，无需 Git）。
- **极简入口边界（对话归对话，菜单归工作流）**：
  - **私聊输入框 = 纯直聊**：任何未引用卡片的消息（纯文本、`@`/`#`/`!`/`~`、转发、图片/文件）全部进入纯直聊模式（记住最近 10 轮，空闲 30 分钟自动开启新对话），不触发符号前缀路由或误弹快捷升级卡片。
  - **底部菜单栏 = 100% 结构化工作流**：`找同事`、`查代码`、`记待办`、`IDE深查`、`新对话`、`运行状态`、`仓库列表`、`授权检查`、`使用帮助` 统一从飞书底部菜单栏触发，并自动过滤超过 60 秒的过期重放菜单事件。
  - **卡片引用回复**：在 Joey 已发出的业务卡片上直接「引用回复」，可继续补充文字、截图或文件。
  - **被动入口默认关闭**：群聊 `@Joey` 与收藏（Flag）自动分拣默认关闭（`flagPoller.enabled: false`），杜绝静默打扰。
- **清爽大白话查代码体验**：
  - 选仓下拉框仅展示干净短仓库名，去除自动推荐，并自动记住上次所选仓库。
  - 分析结果卡采用大白话中文结论与边界说明，不展示文件路径、C 变量/函数名、宏开关与折叠面板（源码证据仍保留在内部供「转本机 IDE 深查」使用）；若快速查代码无法核实，绝不生成「代码库没找到」类对外草稿，直接突出「🚀 转本机 IDE 深查」主按钮。
  - 回复/追问卡片去除冗余编辑框与独立「发纯文本」按钮，仅保留单一主按钮「📋 获取可复制回复 / 追问」，点击一次同时写入 Windows 剪贴板并发送 1 条干净纯文本气泡（不关单）。
  - 「暂不处理（忽略）」支持一键撤销恢复；「重新分析」前自动快照上版结果，取消重跑可秒回上版；处理中引用回复自动暂存，完成后一键带入。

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

## 底部菜单栏功能

| 菜单项 | 说明 |
|---|---|
| `找同事` | 查看最近高频同事/群或按姓名搜索近期聊天并提取诉求 |
| `查代码` | 手动选择目标仓库（自动记住上次选择）直接快速查代码 |
| `记待办` | 打开快速新建个人飞书任务表单卡片 |
| `IDE深查` | 选择代码仓库生成交接提示词并写入剪贴板，转本机 IDE 深查 |
| `新对话` | 清空直聊记忆，开启新对话（有记忆时先二次确认） |
| `运行状态` | 查看在线状态、直聊记忆轮数与近期动态（同时热刷新仓库列表） |
| `仓库列表` | 热刷新并列出已配置的全部代码仓库与知识库 |
| `授权检查` | 检测飞书机器人与个人授权有效性（支持原卡就地重检） |
| `使用帮助` | 查看极简入口边界与底部菜单说明 |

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
