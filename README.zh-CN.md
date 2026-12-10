<p align="center">
  <img src="docs/assets/tellrun-icon.png" alt="Tellrun 图标" width="128" height="128" />
</p>

# Tellrun — 面向 AI 编程 Agent 的 Telegram 与飞书机器人

**Tellrun 让你通过 Telegram 和飞书（Lark）使用服务器上的 OpenAI Codex CLI 或 Antigravity CLI（`agy`），两个平台可同时在线。** 通过 npm 安装即可复用已有的 CLI。Tellrun 把配置和任务状态保存在本地 JSON 文件中，无需单独部署数据库。

在手机或电脑上打开机器人私聊，就能提交编码任务、继续上次的会话，并实时查看流式回复。

[English](https://github.com/chaoyue1998/tellrun/blob/main/README.md) | **简体中文**

[npm](https://www.npmjs.com/package/tellrun) · [GitHub](https://github.com/chaoyue1998/tellrun) · [问题反馈](https://github.com/chaoyue1998/tellrun/issues)

[快速开始](#安装并接入机器人) · [聊天命令](#聊天命令) · [终端命令](#终端命令) · [配置](#配置与数据) · [常见问题](#常见问题) · [本地开发](#本地开发)

## 功能

- **远程编码**：在机器人私聊中发送任务，由服务器上的编程 Agent 执行。
- **图片与文件**：发送截图、照片或文件，并附带任务说明；执行中也可以追加附件。
- **会话管理**：通过 `/cwd` 指定项目目录，用 `/new` 创建命名会话，通过 `/list` 的按钮选择并继续历史对话。
- **即时反馈**：实时原地更新 Markdown 回复，支持标题、列表、表格和代码块；输出期间可以继续发送命令和补充要求。
- **任务控制**：查看状态和最近结果，中断任务后直接续聊；重启后保留当前会话与任务状态。
- **定时任务**：通过 `/cron` 创建五段 Cron 计划，按服务器时区执行并接收结果。
- **审批与提问**：通过按钮处理命令、文件和权限审批；点击选项或明确回复对应问题，多题全部回答后提交。
- **权限选择**：通过 `/permissions` 选择当前 Agent 的权限模式，选择会保存并用于后续任务。

## 安装并接入机器人

### 1. 准备环境

- **最新稳定版编程 Agent CLI**（在运行 Tellrun 的同一系统用户下安装并完成登录，确认可在终端正常使用）：
  - **[Codex CLI](https://github.com/openai/codex)**（`codex`）
  - **[Antigravity CLI](https://antigravity.google/)**（`agy`）
- **Node.js ≥ 24.5.0**（在 Linux / macOS 上使用下方一键脚本时若缺失或版本过低会自动安装）。

### 2. 安装并配置

**Linux / macOS 一键安装与升级**

首次安装时，在终端运行以下命令并按提示完成配置。

```sh
curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
```

**或通过 npm 安装：**

```sh
npm install -g tellrun
tellrun setup
```

Telegram 和飞书（Lark）插件都随 Tellrun 发布。运行 `tellrun setup`，勾选一个或多个要启用的插件。

- **飞书（Lark）**。用飞书或 Lark 扫描终端二维码，或打开终端中的授权链接。确认应用及其权限后，Tellrun 会在本地保存应用凭据和扫码人的 Open ID。如果飞书未返回 Open ID，向导会提示输入你在此应用下的 Open ID（`ou_…`）。机器人通过出站 WebSocket 长连接接收事件，只接受该用户的私聊。
- **Telegram**。输入从 BotFather 获取的机器人 Token 和你的 Telegram 数字用户 ID。

同时勾选两个插件并配置好凭据后，两个机器人会在同一 Tellrun 进程中同时在线。每个聊天独立选择会话、管理定时任务，任务回复发回原聊天。通过任一机器人发送 `/status`，可以查看所有已启用 IM 的连接状态。

某个已配置的 Agent CLI 启动检查失败时，只要还有可用的 CLI，Tellrun 就能启动。聊天会保留原来的 Agent 和会话，可用 `/agent` 手动切换。所有 CLI 都不可用时，启动会列出失败原因。

### 3. 与机器人私聊

打开与机器人的私聊，依次发送以下消息，将示例目录替换为服务器上实际存在的项目绝对路径：

```text
/start
/cwd /home/you/projects/my-app
帮我了解这个项目，说明主要模块和启动方式。
```

未设置 `/cwd` 时，工作目录默认为服务启动目录；后台服务默认使用当前用户的主目录。切换目录会开始新会话。

## 聊天命令

在飞书私聊中直接发送 `/status` 等命令。在 Telegram 中也可以通过输入框旁的菜单按钮选择命令。

| 命令                  | 作用                                                                   |
| --------------------- | ---------------------------------------------------------------------- |
| `/agent [名称]`       | 通过按钮或名称切换当前编程 Agent（如 `codex`、`agy`）                  |
| `/new [名称]`         | 创建并切换到新会话，名称可省略                                         |
| `/list`               | 分页显示当前项目会话，每页 10 个，支持上下翻页和点击切换               |
| `/cwd`                | 查看当前目录，分页选择历史项目目录，每页 10 个                         |
| `/cwd /absolute/path` | 切换工作目录并开始新会话                                               |
| `/status`             | 查看各 IM 的连接状态、版本更新、目录、会话、模型、权限和任务状态          |
| `/usage [agent\|all]` | 查看当前 Agent、指定 Agent 或全部 Agent 的配额剩余、重置时间与用量统计 |
| `/last [数量]`        | 查看最近 N 个已结束轮次，逐条发送完整原问题和回复，默认 1 条           |
| `/interrupt`          | 中断当前选中会话的任务，其他会话继续运行                               |
| `/model`              | 查看当前选择，通过按钮选择模型和推理强度                               |
| `/permissions`        | 选择后续任务的权限模式                                                 |
| `/cron`               | 查看、创建、删除或启停定时任务                                         |
| `/restart`            | 重启 Tellrun 并重新加载配置，保留会话与任务状态                        |
| `/update`             | 自动检查、安装 Tellrun 新版本并重启服务                                |
| `/help`、`/start`     | 查看使用说明                                                           |

### 会话管理

会话由各 Agent 自行保存，新建或切换会话会保留当前模型与权限设置。任务执行中也可使用 `/new`、`/list`、`/cwd` 及其按钮。切换后发送消息立即在所选会话开始任务，不等待其他会话；同一目录下的不同会话也可并发。所选会话已有任务时，新消息补充到该任务。

- **选择目录**：`/cwd` 从当前 Agent 的历史会话中提取项目目录并去重（Codex 会排除已归档与子 Agent 会话），当前目录置顶并以 ✓ 标记，其余按最近使用顺序排列。每页 10 个，通过 Previous / Next 原地翻页，点击目录即可切换；切换到不同目录后开始新会话，选择当前目录则保留会话。仍可用 `/cwd /绝对路径` 指定新目录。列表有效期为 10 分钟，任务运行中可查看、翻页和切换；已删除或无法访问的目录会在选择时提示错误。
- **查看与切换**：`/list` 按最近更新时间分页列出工作目录与当前目录完全一致的会话，每页 10 个。通过 Previous / Next 按钮在原消息中翻页并查看页码，点击会话按钮即可切换，当前会话以 ✓ 标记。列表包含 Tellrun 和当前 Agent 其他客户端创建的会话（Codex 不包含已归档与子 Agent 会话）。列表有效期为 10 分钟，再次发送 `/list` 可刷新。
- **新建会话**：`/new [名称]` 切换到新会话。
- **操作确认**：新建或切换会话后，等待成功确认再发送任务。如果无法确认会话是否创建成功，先用 `/list` 检查，再决定是否重试。
- **任务控制**：`/interrupt` 中断当前选中会话的任务，其他会话继续运行。`/status` 同时列出其他活动任务及其会话名称，名称规则与 `/list` 一致；`/last` 查看选中会话的结果。
- **并发输出**：各任务的进度消息轮流更新，结果、审批和附件标明所属任务与会话。切换选择不会改变旧任务的目录、模型、权限或输出归属。

### 定时任务

| 命令                                            | 作用                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/cron`                                         | 列出当前聊天的计划 ID、启用状态、表达式、Agent、模型与推理强度、权限、时区、目录、任务描述和下次执行时间 |
| `/cron add <分> <时> <日> <月> <周> <任务描述>` | 创建并启用五段 Cron 计划，任务描述可以包含空格                                                           |
| `/cron del <id>`                                | 删除计划及其待执行触发                                                                                   |
| `/cron enable <id>`                             | 启用计划，从下一个匹配时间开始执行                                                                       |
| `/cron disable <id>`                            | 禁用计划并清空待执行触发                                                                                 |

例如，每个工作日的服务器时间 09:00 检查当前项目：

```text
/cron add 0 9 * * 1-5 检查项目并汇报问题
```

## 终端命令

在运行 Tellrun 的电脑或服务器上，以配置 Tellrun 的同一系统用户执行。后台服务使用 Linux systemd 或 macOS launchd；前台运行使用 `tellrun run`。

| 命令                              | 作用                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `tellrun setup`                   | 交互配置，并选择启动服务、启用自启或仅保存配置；需要交互式终端                                              |
| `tellrun run`                     | 前台运行，适合终端诊断或外部进程管理器托管；使用 `Ctrl+C` 停止                                              |
| `tellrun start [--enable]`        | 创建或更新当前用户的服务定义，并启动后台服务；加 `--enable` 启用自动启动（Linux 开机、macOS 登录时）        |
| `tellrun stop`                    | 停止后台服务，保留服务定义与自启设置                                                                        |
| `tellrun restart`                 | 重启后台服务，加载新配置或新版本，并更新 Node.js 和 CLI 入口路径                                            |
| `tellrun status`                  | 查看服务状态、自启状态、配置与数据路径                                                                      |
| `tellrun logs [-f]`               | 查看最近 100 条后台日志；加 `-f` 或 `--follow` 持续跟随，使用 `Ctrl+C` 退出查看                             |
| `tellrun uninstall`               | 统一移除服务；全局安装同时卸载当前 npm 包，保留用户数据                                                     |
| `tellrun -h`、`tellrun --help`    | 显示总帮助                                                                                                  |
| `tellrun help [命令]`             | 显示总帮助或子命令帮助；也可使用 `tellrun <命令> -h` 或 `tellrun <命令> --help`，例如 `tellrun logs --help` |
| `tellrun -V`、`tellrun --version` | 显示当前 CLI 版本；短参数为大写 `-V`                                                                        |

### 升级

```sh
tellrun stop
npm install -g tellrun@latest
tellrun restart
```

配置与状态保存在 `~/.tellrun/`，全局包升级会保留这些数据。升级 Node.js 或 Tellrun 后，`restart` 会更新服务使用的 Node 和 CLI 入口路径。

### 卸载

```sh
tellrun uninstall
```

停止并移除当前用户的后台服务，再从当前安装前缀卸载 Tellrun 的 npm 全局包。配置、状态、附件及应用日志保留在 `~/.tellrun/`，卸载完成后会提示自行删除。Linux 用户 linger 设置保持不变。

## 配置与数据

运行 `tellrun setup` 创建或更新配置。使用 Telegram 时，已有 Bot Token 可留空保留原值。

| 路径                         | 内容                                                                     |
| ---------------------------- | ------------------------------------------------------------------------ |
| `~/.tellrun/config.json`     | 聊天平台、机器人凭据、授权用户 ID、各 Agent 路径和可选 Telegram 代理                          |
| `~/.tellrun/state.json`      | 当前会话、活动任务、最近结果、定时计划与待执行触发、交互、回复和去重状态 |
| `~/.tellrun/attachments/`    | 用户上传的图片与文件，按独立标识保存，避免同名覆盖                       |
| `~/.tellrun/tellrun.service` | Linux 后台服务定义                                                       |
| `~/.tellrun/tellrun.plist`   | macOS 后台服务定义                                                       |
| `~/.tellrun/tellrun.log`     | macOS 服务诊断日志，可通过 `tellrun logs` 查看                           |

### 配置参数

`~/.tellrun/config.json` 的参数配置：

| 参数                | 类型                 | 要求 / 默认行为                | 说明                                                                                                                           |
| ------------------- | -------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `enabledIms` | 插件 ID 数组 | 未设置 `TELLRUN_IMS` 时必填 | 至少选择一个插件。同时启用两个插件可填 `["telegram", "feishu"]`，环境变量 `TELLRUN_IMS=telegram,feishu` 优先。 |
| `im.feishu.appId` | 字符串 | 飞书必填 | 扫码配置取得的 App ID，可通过 `FEISHU_APP_ID` 覆盖。 |
| `im.feishu.appSecret` | 字符串 | 飞书必填 | 扫码配置取得的 App Secret，可通过 `FEISHU_APP_SECRET` 覆盖。 |
| `im.feishu.ownerOpenId` | 字符串 | 飞书必填 | 授权用户在此应用下的 Open ID，可通过 `FEISHU_OWNER_OPEN_ID` 覆盖。 |
| `im.feishu.domain` | `"feishu"` \| `"lark"` | 默认 `"feishu"` | 国际版 Lark 租户使用 `"lark"`，可通过 `FEISHU_DOMAIN` 覆盖。 |
| `im.telegram.token`    | 字符串               | Telegram 必填                  | 从 BotFather 获取的机器人 Token，可通过 `TELEGRAM_BOT_TOKEN` 覆盖。                                                                                              |
| `im.telegram.ownerId`  | 正整数或数字字符串   | Telegram 必填                  | 本人 Telegram 数字用户 ID，可通过 `TELEGRAM_OWNER_ID` 覆盖。                                                    |
| `im.telegram.proxyUrl` | 字符串               | 可选；省略时继承运行环境的代理 | 支持 HTTP 或 HTTPS 代理地址，设为 `""` 表示直连。可通过 `TELEGRAM_PROXY_URL` 覆盖。                                                                  |
| `updateProxyUrl` | 字符串 | 可选 | Tellrun 检查更新时使用的代理地址，可通过 `TELLRUN_UPDATE_PROXY_URL` 覆盖。 |
| `defaultAgent`      | `"codex"` \| `"agy"` | 可选，默认为首个已配置 Agent   | 默认启用的 Agent，可通过 `TELLRUN_AGENT` 覆盖。                                                                                |
| `agents.codex.path` | 字符串               | 可选（至少配置一个 Agent）     | Codex CLI 命令名或可执行文件路径，可通过 `CODEX_PATH` 覆盖。                                                                   |
| `agents.agy.path`   | 字符串               | 可选（至少配置一个 Agent）     | Antigravity CLI (`agy`) 命令名或可执行文件路径，可通过 `AGY_PATH` 覆盖。可同时配置两者并在私聊内通过 `/agent` 实时切换。 |

手动配置飞书应用时，启用机器人能力，授予应用 `im:message.p2p_msg:readonly`、`im:message:send_as_bot`、`im:message:readonly`、`im:resource` 权限，以长连接方式订阅 `im.message.receive_v1` 事件和 `card.action.trigger` 回调，然后发布应用。

插件凭据保存在 `im` 对象中，以插件 ID 为键。手动修改配置后运行 `tellrun restart`。

## 常见问题

### 机器人没有回复怎么办？

确认是在私聊中使用、配置的用户 ID 正确。使用飞书时，确认应用对当前账号可用，在「事件与回调」中检查接收消息事件（`im.message.receive_v1`）与卡片回调（`card.action.trigger`）都使用长连接。修改应用配置后需发布新版本。使用 Telegram 时，检查网络与代理是否可用。查看 `tellrun logs` 排查错误；前台运行时查看终端输出。

### 服务重启后会重新执行任务吗？

尚未派发的任务会保留；执行状态不确定的任务不会自动重跑。通过 `/status`、`/last` 和本机会话核对状态后，可直接发送新消息。开始新轮次前，Tellrun 会检查 Codex 会话是否空闲。

## 本地开发

```sh
git clone https://github.com/chaoyue1998/tellrun.git
cd tellrun
npm ci
npm run build
node dist/cli.js setup
npm run dev
```

在配置向导中选择仅保存配置，再启动开发进程。开发环境与全局安装共用 `~/.tellrun/`，请先停止已有实例。也可参考仓库中的 [.env.example](https://github.com/chaoyue1998/tellrun/blob/main/.env.example)，创建 `.env` 提供开发配置。

| 命令            | 用途                     |
| --------------- | ------------------------ |
| `npm run dev`   | 监听源码并自动重启       |
| `npm run check` | 格式、静态检查与类型检查 |
| `npm run build` | 编译到 `dist/`           |
| `npm start`     | 运行编译产物             |

如果让 Agent 修改 Tellrun 自身，使用 `npm run build` 后执行 `npm start`，避免源码监听重启打断任务。

### 新增内置 IM 插件

1. 创建 `src/im/plugins/<id>/`，选用稳定且唯一的 ID。配置和已保存的聊天记录都使用这个 ID。在 `index.ts` 中用 `defineImPlugin` 定义并导出插件，声明平台能力和敏感字段。在 `config.ts` 中定义配置校验、环境变量映射和配置向导。可参阅[插件接口](src/im/plugin.ts)和[飞书实现](src/im/plugins/feishu/)。
2. 通过 `createConnection` 加载 `connection.ts`。`initialize` 返回插件、机器人账号和授权用户的 ID。在 `start` 中接收授权事件并交给 `handleMessage`。实现 `deliver(reply)`，在 `reply.chatId` 指定的聊天中发送或编辑消息，返回平台消息 ID。运行层按插件管理发送队列、回执和重试。通过 `classifyDeliveryError` 标记已知的 SDK 错误，并在平台给出重试时间时一并返回。将文件处理放在 `attachments.ts`，通过 `prepareAttachments` 读取用户发来的附件。在 `stop` 中立即取消进行中的操作，若释放资源需要异步等待，则返回对应的 Promise。Tellrun 会等清理完成后再退出。
3. 网络暂时中断时，由插件自行重连，通过 `reportStatus` 上报重连与恢复状态。平台永久拒绝连接时，上报停止状态和不含凭据的简要原因，正常结束 `start`，其他插件可继续在线。若共享状态无法可靠保存等故障需要停止整个服务，则让 `start` 抛出异常。
4. 在 `src/im/registry.ts` 中从插件的 `index.js` 入口导入插件，加入内置列表后运行 `npm run check` 和 `npm test`。注册后的插件会随 npm 包发布。可参阅[注册表](src/im/registry.ts)和[插件测试](test/im-plugins.test.ts)。

## 许可证

[MIT](https://github.com/chaoyue1998/tellrun/blob/main/LICENSE)
