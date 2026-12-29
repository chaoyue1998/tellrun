<p align="center">
  <img src="docs/assets/tellrun-icon.png" alt="Tellrun 图标" width="128" height="128" />
</p>

# Tellrun

在 Telegram、飞书（Lark）或微信 ClawBot 私聊中使用服务器上的 OpenAI Codex CLI 或 Antigravity CLI。你可以发送任务和附件、查看回复，并在聊天中审批操作。

[English](https://github.com/chaoyue1998/tellrun/blob/main/README.md) | **简体中文**

[npm](https://www.npmjs.com/package/tellrun) · [GitHub](https://github.com/chaoyue1998/tellrun) · [问题反馈](https://github.com/chaoyue1998/tellrun/issues)

## 功能

- **图片与文件**可以随任务发送，也可以在执行中追加。Telegram 可在附件说明中描述任务。在飞书或微信单独发送截图、照片或文件时，可另发文字说明。
- **会话管理**：通过 `/cwd` 指定项目目录，用 `/new` 创建命名会话，通过 `/list` 选择并继续历史对话。
- **任务回复**：Telegram 和飞书原地更新 Markdown 消息，微信分段发送任务结果。任务执行期间可以继续发送命令和补充要求。
- **任务控制**：查看状态和最近结果，中断任务后直接续聊；重启后保留当前会话与任务状态。
- **定时任务**：通过 `/cron` 创建五段 Cron 计划，按服务器时区执行并接收结果。
- **审批与提问**：通过按钮或微信编号菜单审批命令、文件和权限。按提示选择选项或回复对应问题，多题全部回答后提交。

## 安装并接入机器人

### 1. 准备环境

- **最新稳定版编程 Agent CLI**（在运行 Tellrun 的同一系统用户下安装并完成登录，确认可在终端正常使用）：
  - **[Codex CLI](https://github.com/openai/codex)**（`codex`）
  - **[Antigravity CLI](https://antigravity.google/)**（`agy`）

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

### 3. 接入微信 ClawBot

在 `tellrun setup` 中勾选 **WeChat (ClawBot)**，用本人的微信扫描终端二维码并确认绑定。若手机显示验证码，在终端输入。服务启动后，在微信的 ClawBot 私聊中发送 `/help`。Tellrun 直接连接腾讯 iLink，仅处理扫码账号的私聊。登录失效时重新运行向导，按提示重新扫码并重启服务。网络暂时不可用时可以保留原凭据。

- **命令菜单**。发送 `/`、`/menu` 或 `/start`，在聊天中查看按「会话」「任务」「设置」分组的命令。回复 `2` 进入会话列表，回复 `10` 选择模型，回复 `0` 退出菜单。主菜单有效期为 10 分钟，重新打开会关闭旧菜单，保留待处理的审批和提问。
- **数字选择**。只有一个普通菜单且没有待处理请求时，可直接发送序号。用 `/permissions` 切换权限、同时打开多个菜单或有待处理请求时，请引用对应菜单回复序号。没有菜单或请求时，数字作为普通消息处理。
- **审批和提问**。请引用对应消息回复选项序号。开放问题可以直接引用问题回复文字。
- **翻页**。引用当前页回复 `next` 或 `prev`。
- **语音任务**。有微信转写文本时，Tellrun 会把它作为任务内容。聊天命令、选项和审批请用文字发送。没有转写时，Tellrun 会提示改发文字。
- **进度与结果**。微信支持时，任务运行中会显示正在输入。所有任务都暂停等待回答时会取消提示。长回复按页发送，代码和 diff 保留原有缩进与增删标记。
- **图片和文件**。支持双向收发，单个附件上限为 20 MB。微信将附件作为独立消息发送。

## 聊天命令

Telegram 使用原生命令列表，飞书使用两级机器人菜单，微信使用聊天中的编号菜单。三个平台共用同一份命令清单。

| 命令                     | 用途                                               |
| ------------------------ | -------------------------------------------------- |
| `/cwd [路径]`            | 浏览项目目录，或指定绝对路径切换目录并开始新会话。 |
| `/new [名称]`、`/list`   | 新建会话，或选择当前项目的历史会话。               |
| `/agent [名称]`          | 切换编程 Agent。                                   |
| `/model`、`/permissions` | 选择模型和推理强度，或设置后续任务的权限。         |
| `/status`                | 查看机器人连接状态和运行中的任务。                 |
| `/usage [agent\|all]`    | 查看配额和用量。                                   |
| `/last [数量]`           | 查看当前会话最近的问答。                           |
| `/interrupt`             | 中断当前会话的任务。                               |
| `/cron`                  | 列出所有平台的定时计划及其 ID。                    |
| `/restart`、`/update`    | 重启并加载当前配置，或检查并安装更新。             |
| `/help`、`/start`        | 查看聊天命令。微信中 `/start` 会打开编号菜单。      |

### 会话管理

会话由各 Agent 自行保存，在同一目录新建或切换会话会保留当前模型与权限设置。任务执行中也可使用 `/new`、`/list`、`/cwd` 及其菜单。切换到空闲会话后，发消息即可开始另一项任务，同一目录下的不同会话也可并发。要补充要求或中断正在执行的任务，请在发起任务的聊天中选中该会话。

- 用 `/cwd` **选择目录**。列表从当前 Agent 的历史会话中提取项目目录并去重，当前目录置顶并以 ✓ 标记。Codex 排除已归档与子 Agent 会话，其余目录按会话最近更新时间排列。每页 10 个，可前后翻页。选择其他目录会开始新会话，选择当前目录会保留会话。也可用 `/cwd /绝对路径` 指定新目录。列表有效期为 10 分钟，任务运行时也可翻页和切换。选择已删除或无法访问的目录时会提示错误。
- 用 `/list` **查看与切换会话**。列表仅显示工作目录与当前目录完全一致的会话，包括 Tellrun 和当前 Agent 其他客户端创建的会话。Codex 按最近更新时间排列，并排除已归档与子 Agent 会话。每页 10 个，选择会话即可切换，✓ 表示当前会话。菜单有效期为 10 分钟，再次发送 `/list` 可刷新。
- **新建会话**：`/new [名称]` 切换到新会话。
- **操作确认**：新建或切换会话后，等待成功确认再发送任务。如果无法确认会话是否创建成功，先用 `/list` 检查，再决定是否重试。
- **任务控制**：`/interrupt` 中断当前选中会话的任务，其他会话继续运行。`/status` 同时列出其他活动任务及其会话名称，名称规则与 `/list` 一致；`/last` 查看选中会话的结果。
- 在聊天中要求 Codex 发送图片或导出文件时，TellRun 会把附件发回当前聊天。限流时会在后台重试，可用 `/last` 查看该次投递的结果。
- 多个任务**并发输出**时，结果和审批标明所属任务与会话。Telegram 附件也带此说明，飞书和微信附件作为独立消息发回原聊天。切换会话后，运行中的任务继续使用原目录、模型、权限和输出目标。

### 定时任务

在同一 Tellrun 实例的任一授权私聊中，都可以用 `/cron` 查看全部计划，并按 ID 启用、禁用或删除任意计划。操作确认发到当前聊天，执行结果仍发回创建计划的聊天。

每次执行都使用独立会话。不同计划和普通任务可以同时运行。同一计划的每次触发都会按时间顺序排队，前一次结束后再执行下一次。用 `/cron` 查看运行中的任务和排队数量。重启会保留已排队的任务，停机期间错过的任务不会补跑。

可在服务运行时编辑 `~/.tellrun/cron.json` 的 `crons` 数组，修改已有计划的 `expression`、`timezone`、`prompt` 或 `enabled`，保留 `id`、`channelId` 和 `nextCronId`。保存后发送 `/restart`，再用 `/cron` 核对下次执行时间。服务启动时会重新计算该时间。计划按 ID 关联队列，删除或禁用会清空队列。

普通消息和任务执行不会写入 `cron.json`。新增、删除或启停计划前会先读取文件，因此也会应用已保存的编辑。若文件格式或计划表达式无效，聊天中的 `/restart` 和计划写入命令会提示修正，服务继续使用原计划。

| 命令                                            | 作用                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `/cron`                                         | 列出计划 ID、创建平台、启用状态、表达式、Agent、模型与推理强度、权限、时区、目录、任务描述和下次执行时间 |
| `/cron add <分> <时> <日> <月> <周> <任务描述>` | 创建并启用五段 Cron 计划，任务描述可以包含空格                                                           |
| `/cron del <id>`                                | 删除计划并清空队列，正在执行的任务继续运行                                                               |
| `/cron enable <id>`                             | 启用计划，从下一个匹配时间开始执行                                                                       |
| `/cron disable <id>`                            | 禁用计划并清空队列，正在执行的任务继续运行                                                               |

例如，每个工作日的服务器时间 09:00 检查当前项目：

```text
/cron add 0 9 * * 1-5 检查项目并汇报问题
```

## 终端命令

Linux 和 macOS 支持后台服务，其他平台用 `tellrun run` 前台运行。

| 命令                              | 作用                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `tellrun setup`                   | 在交互式终端配置。Linux 和 macOS 可选择启动服务、启用自启或仅保存配置                                       |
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

**存储格式已变更。** 如果旧版将定时计划保存在 `state.json` 中，请先等任务结束，记录 `/cron` 中的计划，停止服务并将旧 `state.json` 移到备份目录。新版本拒绝加载旧文件，不会自动迁移。首次启动后用 `/list` 重新选择会话，用 `/cron add` 重建计划。旧的排队任务、消息去重记录和未发送回复不会恢复。

通过一键脚本安装时，可重跑上方脚本。通过 npm 全局安装时，在原 npm 环境中运行 `npm install -g tellrun@latest`，然后用 `tellrun restart` 重启后台服务。无需更改存储格式时，也可在私聊中发送 `/update`。

## 配置与数据

运行 `tellrun setup` 创建或更新配置。使用 Telegram 时，已有 Bot Token 可留空保留原值。

| 路径                         | 内容                                                                     |
| ---------------------------- | ------------------------------------------------------------------------ |
| `~/.tellrun/config.json`     | 聊天平台、机器人凭据、授权用户 ID、各 Agent 路径和可选 Telegram 代理     |
| `~/.tellrun/cron.json`      | 定时计划、目标聊天编号、执行参数和下一个计划编号 |
| `~/.tellrun/state.json`      | 会话与偏好、未结束任务、待执行触发、交互消息编号、待发送回复、附件回执与去重记录 |
| `~/.tellrun/attachments/`    | 用户上传的图片与文件，按独立标识保存，避免同名覆盖                       |
| `~/.tellrun/tellrun.service` | Linux 后台服务定义                                                       |
| `~/.tellrun/tellrun.plist`   | macOS 后台服务定义                                                       |
| `~/.tellrun/tellrun.log`     | macOS 服务诊断日志，可通过 `tellrun logs` 查看                           |

请一起备份和恢复 `cron.json` 与 `state.json`，计划中的 `channelId` 引用后者的聊天记录。不要手动修改运行状态。任务结束后，待发送的回复会保留到投递完成，`/last` 从 Agent 读取历史。每个聊天保留最近 100 条已结束的附件回执，待发送和发送中的回执全部保留。

### 配置参数

`~/.tellrun/config.json` 的参数配置：

| 参数                    | 类型                   | 要求 / 默认行为                            | 说明                                                                                                                     |
| ----------------------- | ---------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `enabledIms` | 插件 ID 数组 | 未设置 `TELLRUN_IMS` 时必填 | 可选 `telegram`、`feishu`、`weixin`，至少启用一个。环境变量 `TELLRUN_IMS=telegram,feishu,weixin` 优先。 |
| `im.weixin.botId` | 字符串 | 微信必填 | 扫码返回的 `ilink_bot_id`，可通过 `WEIXIN_BOT_ID` 覆盖。 |
| `im.weixin.ownerId` | 字符串 | 微信必填 | 扫码账号的 `ilink_user_id`，可通过 `WEIXIN_OWNER_ID` 覆盖。 |
| `im.weixin.token` | 字符串 | 微信必填 | 扫码返回的 `bot_token`，可通过 `WEIXIN_BOT_TOKEN` 覆盖。 |
| `im.weixin.baseUrl` | 字符串 | 默认 `https://ilinkai.weixin.qq.com` | 使用绑定时返回的服务地址，可通过 `WEIXIN_BASE_URL` 覆盖。 |
| `im.feishu.appId`       | 字符串                 | 飞书必填                                   | 扫码配置取得的 App ID，可通过 `FEISHU_APP_ID` 覆盖。                                                                     |
| `im.feishu.appSecret`   | 字符串                 | 飞书必填                                   | 扫码配置取得的 App Secret，可通过 `FEISHU_APP_SECRET` 覆盖。                                                             |
| `im.feishu.ownerOpenId` | 字符串                 | 飞书必填                                   | 授权用户在此应用下的 Open ID，可通过 `FEISHU_OWNER_OPEN_ID` 覆盖。                                                       |
| `im.feishu.domain`      | `"feishu"` \| `"lark"` | 默认 `"feishu"`                            | 国际版 Lark 租户使用 `"lark"`，可通过 `FEISHU_DOMAIN` 覆盖。                                                             |
| `im.telegram.token`     | 字符串                 | Telegram 必填                              | 从 BotFather 获取的机器人 Token，可通过 `TELEGRAM_BOT_TOKEN` 覆盖。                                                      |
| `im.telegram.ownerId`   | 正整数或数字字符串     | Telegram 必填                              | 本人 Telegram 数字用户 ID，可通过 `TELEGRAM_OWNER_ID` 覆盖。                                                             |
| `im.telegram.proxyUrl`  | 字符串                 | 可选；省略时继承运行环境的代理             | 支持 HTTP 或 HTTPS 代理地址，设为 `""` 表示直连。可通过 `TELEGRAM_PROXY_URL` 覆盖。                                      |
| `updateProxyUrl`        | 字符串                 | 可选                                       | Tellrun 检查更新时使用的代理地址，可通过 `TELLRUN_UPDATE_PROXY_URL` 覆盖。                                               |
| `defaultAgent`          | `"codex"` \| `"agy"`   | 可选，默认使用已配置的 Agent，优先 `codex` | 默认启用的 Agent，可通过 `TELLRUN_AGENT` 覆盖。                                                                          |
| `agents.codex.path`     | 字符串                 | 可选（至少配置一个 Agent）                 | Codex CLI 命令名或可执行文件路径，可通过 `CODEX_PATH` 覆盖。                                                             |
| `agents.agy.path`       | 字符串                 | 可选（至少配置一个 Agent）                 | Antigravity CLI (`agy`) 命令名或可执行文件路径，可通过 `AGY_PATH` 覆盖。可同时配置两者并在私聊内通过 `/agent` 实时切换。 |

### 飞书后台配置

运行 `tellrun setup` 并扫码确认后，飞书会自动配置权限和事件订阅，并提交发布申请。

如需手动配置，先启用机器人能力，再到开发者后台的「权限管理 → 批量导入/导出权限 → 导入」粘贴以下 JSON。

```json
{
  "scopes": {
    "tenant": [
      "im:message.p2p_msg:readonly",
      "im:message:send_as_bot",
      "im:message:readonly",
      "im:resource",
      "im:chat:read",
      "application:application:patch"
    ],
    "user": []
  }
}
```

在「事件与回调」中，通过长连接订阅 `im.message.receive_v1` 和 `application.bot.menu_v6` 事件，以及 `card.action.trigger` 回调。

发布应用并等待配置生效后，运行 `tellrun setup`，选择已有机器人以配置菜单。

## 常见问题

- **机器人没有回复？** 确认使用已授权的账号私聊。后台服务用 `tellrun logs -f` 查看日志，前台运行查看终端输出。飞书检查应用是否对该账号可用，Telegram 检查网络和代理。
- **任务执行中服务重启了？** 排队中的任务会保留。若不确定某个任务是否已经执行，可先用 `/status` 和 `/last` 核对，再决定是否重试。

## 本地开发

安装依赖后，运行 `npm run check` 检查代码，运行 `npm test` 构建 CLI 并执行全部黑盒端到端测试。测试在临时主目录中模拟用户操作终端和聊天客户端，通过本地服务模拟微信、Telegram、飞书、Codex 和 Antigravity。无需真实凭据。交互式配置测试在 macOS 上使用 `expect`，在 Linux 上使用 `script`。

新增测试时，以用户文档和可见行为为准。通过终端命令、聊天消息、按钮或菜单触发操作，通过终端输出、聊天回复和附件验证结果。不要导入产品源码或读取内部状态。

开发环境与全局安装共用 `~/.tellrun/`。先停止正在运行的 Tellrun 实例，在仓库目录运行以下命令。向导询问启动方式时，选择 **Save only**。

```sh
npm ci
npm run build
node dist/cli.js setup
npm run dev
```

接入新的聊天平台时，实现插件接口并在 `src/im/registry.ts` 注册。[插件接口](src/im/plugin.ts) · [飞书示例](src/im/plugins/feishu/)

## 许可证

[MIT](https://github.com/chaoyue1998/tellrun/blob/main/LICENSE)
