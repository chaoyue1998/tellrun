<p align="center">
  <img src="docs/assets/tellrun-icon.png" alt="Tellrun icon" width="128" height="128" />
</p>

# Tellrun

Tellrun connects private chats on Telegram, Feishu (Lark), and WeChat ClawBot to OpenAI Codex CLI or Antigravity CLI on your server. Send tasks and attachments, approve actions, and read results in chat.

**English** | [简体中文](https://github.com/chaoyue1998/tellrun/blob/main/README.zh-CN.md)

[npm](https://www.npmjs.com/package/tellrun) · [GitHub](https://github.com/chaoyue1998/tellrun) · [Report an issue](https://github.com/chaoyue1998/tellrun/issues)

## Features

- Send **images and files** with a task or add them while it runs. Telegram accepts task instructions in attachment captions. For a standalone screenshot, photo, or file in Feishu or WeChat, send instructions in a separate message.
- Manage **sessions** with `/cwd` to choose a project, `/new` to start a named session, and `/list` to resume one.
- Read **task replies** as live Markdown on Telegram and Feishu or in numbered parts on WeChat for long results. Send commands or add instructions while tasks run.
- Use **task controls** to check status and recent results, interrupt a task, and continue the conversation. Tellrun keeps session and task state across restarts.
- Create **scheduled tasks** with `/cron` using five-field cron expressions. Schedules use the server’s time zone and deliver results in chat.
- Handle **approvals and questions** in chat. Use buttons or numbered choices in WeChat to approve commands, file changes, and permissions. Choose an answer or reply to the question message. Tellrun submits the answers once every question has a response.

## Install and connect a bot

### 1. Prerequisites

- Install the latest stable version of a supported **coding agent CLI**. Sign in as the operating system user who will run Tellrun and confirm the CLI works in your terminal.
  - [Codex CLI](https://github.com/openai/codex) (`codex`)
  - [Antigravity CLI](https://antigravity.google/) (`agy`)

### 2. Install and configure

**One-command install and upgrade on Linux and macOS**

For a first installation, run the command in a terminal and follow the setup prompts.

```sh
curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
```

**Install with npm**

```sh
npm install -g tellrun
tellrun setup
```

### 3. Connect WeChat ClawBot

Select **WeChat (ClawBot)** in `tellrun setup`. Scan the QR code in the terminal with your own WeChat account and confirm on your phone. If WeChat displays a verification code, enter it in the terminal. Once the service starts, send `/help` to ClawBot. Tellrun connects directly to Tencent iLink and accepts private messages only from the scanning account. If the login expires, run setup again, scan a new code and restart the service. You can keep saved credentials during a temporary outage.

- **Command menu**. Send `/`, `/menu` or `/start` to see the Chinese menu in chat. Reply `2` to browse sessions, `10` to choose a model, or `0` to exit. The menu expires after 10 minutes. Reopening it closes old menus and preserves pending approvals and questions.
- **Selections**. Send a number when only one ordinary menu is open and no requests are pending. For `/permissions`, multiple menus or pending requests, quote the menu and reply with the option number. With no menu or request open, numbers are ordinary messages.
- **Approvals and questions**. Quote the relevant prompt and reply with an option number or, for an open question, your answer.
- **Paging**. Quote the current page and reply with `next` or `prev`.
- **Voice tasks**. Tellrun uses transcripts provided by WeChat as task instructions. Type commands, menu choices and approvals. If no transcript is available, Tellrun asks you to resend the message as text.
- **Progress and results**. When available, the typing indicator stays active while an agent works and stops when all tasks are waiting for input. Long replies are numbered, preserving indentation and diff markers inside code blocks.
- **Images and files**. Send or receive attachments up to 20 MB each. WeChat delivers attachments as separate messages.

## Chat commands

Telegram's native command list, Feishu's two-level bot menu and WeChat's numbered menu share the same command list.

| Command                  | Purpose                                                                   |
| ------------------------ | ------------------------------------------------------------------------- |
| `/cwd [path]`            | Browse projects or switch to an absolute path and start a new session.    |
| `/new [name]`, `/list`   | Create a session or resume one in the current project.                    |
| `/agent [name]`          | Switch coding agents.                                                     |
| `/model`, `/permissions` | Choose a model and reasoning effort, or set permissions for future tasks. |
| `/status`                | Check bot connections and active tasks.                                   |
| `/usage [agent\|all]`    | Show quotas and usage.                                                    |
| `/last [count]`          | Read recent questions and replies in the selected session.                |
| `/interrupt`             | Interrupt the task in the selected session.                               |
| `/cron`                  | List schedules and their IDs across all platforms.                        |
| `/restart`, `/update`    | Restart with the current configuration, or check for and install updates. |
| `/help`, `/start`        | Show chat commands. In WeChat, `/start` opens the numbered menu.           |

### Session management

Each agent stores its own sessions. Creating or switching sessions within a directory preserves your current model and permission settings. You can use `/new`, `/list`, `/cwd`, and their menus while tasks run. Switch to an idle session and send a message to start another task, even in the same directory. To add instructions to a running task or interrupt it, select its session in the chat that started it.

- Use `/cwd` to **choose a directory** from the active agent’s session history. Each directory appears once, with the current one marked ✓ and listed first. Codex excludes archived and subagent sessions and orders the other directories by their most recent session update. Browse 10 directories per page. Choosing a different directory starts a new session. Choosing the current one keeps your session. You can also enter `/cwd /absolute/path`. The list expires after 10 minutes and works while tasks run. Selecting a deleted or inaccessible directory displays an error.
- Use `/list` to **browse and switch sessions** whose working directory exactly matches the current one. The list includes sessions created by Tellrun and other clients of the active agent. Codex lists the most recently updated sessions first and excludes archived and subagent sessions. Each page shows up to 10 sessions. Choose a session to switch. A ✓ marks the current session. The menu expires after 10 minutes. Send `/list` again to refresh the list.
- **Create a session** with `/new [name]`, which also selects it.
- **Wait for confirmation** after creating or switching sessions before sending a task. If you’re unsure whether a session was created, check `/list` before retrying.
- **Control tasks** with `/interrupt` to stop the selected session’s task while other sessions continue. `/status` lists other active tasks with the session names used in `/list`. `/last` shows results for the selected session.
- Ask Codex to send an image or exported file to receive it in the originating chat. Tellrun retries rate-limited uploads in the background. Use `/last` to check delivery.
- **Follow concurrent tasks** in chat. Results and approvals identify the task and session. Telegram attachments carry the same label. Feishu and WeChat send attachments as separate messages in the originating chat. Running tasks keep their directory, model, permissions, and output destination when you switch sessions.

### Scheduled tasks

In any authorized chat on the same Tellrun instance, use `/cron` to list all schedules and their IDs. You can enable, disable, or delete any schedule by ID. Tellrun confirms the change in the current chat and sends run results to the chat where you created the schedule.

Each run uses its own session. Different schedules and manual tasks can run at the same time. Runs of the same schedule start one at a time in the order they were triggered. Use `/cron` to see the active task and queue length. Queued runs survive restarts. Tellrun skips triggers missed while offline.

You can edit the `crons` array in `~/.tellrun/cron.json` while Tellrun runs. Change an existing schedule’s `expression`, `timezone`, `prompt` or `enabled`. Keep `id`, `channelId` and `nextCronId` intact. Save, send `/restart`, then check the recalculated next run with `/cron`. Queues follow the schedule ID. Deleting or disabling a schedule clears its queue.

Ordinary messages and task runs leave `cron.json` untouched. Adding, deleting, enabling or disabling a schedule reads the file first and applies saved edits. If the file or an expression is invalid, chat `/restart` and schedule changes report an error and the service keeps its current schedules.

| Command                                                    | Purpose                                                                                                                                                                       |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/cron`                                                    | List each schedule’s ID, source platform, enabled status, expression, agent, model, reasoning effort, permissions, time zone, directory, task description, and next run time. |
| `/cron add <minute> <hour> <day> <month> <weekday> <task>` | Create and enable a five-field cron schedule. The task description can contain spaces.                                                                                        |
| `/cron del <id>`                                           | Delete the schedule and clear its queue. The active run continues.                                                                                                            |
| `/cron enable <id>`                                        | Enable the schedule starting at the next matching time.                                                                                                                       |
| `/cron disable <id>`                                       | Disable the schedule and clear its queue. The active run continues.                                                                                                           |

This example checks the project every weekday at 09:00 in the server’s time zone.

```text
/cron add 0 9 * * 1-5 Check the project and report issues
```

## Terminal commands

Linux and macOS support background services. On other platforms, use `tellrun run` in the foreground.

| Command                           | Purpose                                                                                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tellrun setup`                   | Configure Tellrun in an interactive terminal. On Linux and macOS, choose to start the service, enable automatic startup, or save the configuration. |
| `tellrun run`                     | Run in the foreground for diagnostics or under an external process manager. Press `Ctrl+C` to stop.                                                 |
| `tellrun start [--enable]`        | Create or update the current user’s service definition and start the service. Add `--enable` for startup at boot on Linux or at login on macOS.     |
| `tellrun stop`                    | Stop the background service, keeping its definition and automatic startup settings.                                                                 |
| `tellrun restart`                 | Restart with the current configuration or installed version and refresh the service’s Node.js and CLI paths.                                        |
| `tellrun status`                  | Show service status, automatic startup status, and config and data paths.                                                                           |
| `tellrun logs [-f]`               | Show the latest 100 service log entries. Use `-f` or `--follow` to follow new entries and `Ctrl+C` to exit.                                         |
| `tellrun uninstall`               | Remove the service and, for a global installation, the current npm package. User data is retained.                                                  |
| `tellrun -h`, `tellrun --help`    | Show general help.                                                                                                                                  |
| `tellrun help [command]`          | Show general or command-specific help. You can also use `tellrun <command> -h` or `tellrun <command> --help`, e.g. `tellrun logs --help`.           |
| `tellrun -V`, `tellrun --version` | Show the CLI version. The short flag is uppercase `-V`.                                                                                             |

### Upgrade

**Storage format change.** If your installation keeps schedules in `state.json`, let tasks finish, record the plans shown by `/cron`, stop Tellrun and move the old `state.json` to a backup directory. This version rejects the old format and does not migrate it. After startup, reselect sessions with `/list` and recreate schedules with `/cron add`. Queued runs, deduplication records and unsent replies from the old file will be unavailable.

For a script installation, rerun the one-line installer above. For a global npm installation, run `npm install -g tellrun@latest` in the same npm environment, then restart the background service with `tellrun restart`. If the storage format needs no changes, you can also send `/update` in a private chat.

## Configuration and data

Run `tellrun setup` to create or update your configuration. For Telegram, leave the bot token blank to keep the saved value.

| Path                         | Contents                                                                                                                         |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `~/.tellrun/config.json`     | Enabled platforms, bot credentials, authorized user IDs, agent paths, and the optional Telegram proxy.                           |
| `~/.tellrun/cron.json`      | Schedule definitions, destination channel IDs, execution settings and the next schedule ID. |
| `~/.tellrun/state.json`      | Sessions and preferences, unfinished tasks, queued triggers, prompt message IDs, outgoing replies, file receipts and deduplication records. |
| `~/.tellrun/attachments/`    | Uploaded images and files, stored under unique IDs to prevent filename collisions.                                               |
| `~/.tellrun/tellrun.service` | Linux background service definition.                                                                                             |
| `~/.tellrun/tellrun.plist`   | macOS background service definition.                                                                                             |
| `~/.tellrun/tellrun.log`     | macOS service diagnostics, available through `tellrun logs`.                                                                     |

Back up and restore `cron.json` and `state.json` together. Each schedule’s `channelId` references a chat in the state file. Leave that file under Tellrun’s control. Replies stay queued until delivery and `/last` reads history from the agent. Each chat keeps the latest 100 settled file receipts and all pending and in-flight receipts.

### Configuration parameters

The following settings live in `~/.tellrun/config.json`.

| Parameter               | Type                               | Requirement or default                                       | Description                                                                                                                                       |
| ----------------------- | ---------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabledIms` | Array of plugin IDs | Required unless `TELLRUN_IMS` is set | Enable one or more of `telegram`, `feishu`, and `weixin`. `TELLRUN_IMS=telegram,feishu,weixin` takes precedence. |
| `im.weixin.botId` | String | Required for WeChat | The `ilink_bot_id` from QR setup. Override with `WEIXIN_BOT_ID`. |
| `im.weixin.ownerId` | String | Required for WeChat | The scanning account’s `ilink_user_id`. Override with `WEIXIN_OWNER_ID`. |
| `im.weixin.token` | String | Required for WeChat | The `bot_token` from QR setup. Override with `WEIXIN_BOT_TOKEN`. |
| `im.weixin.baseUrl` | String | Defaults to `https://ilinkai.weixin.qq.com` | The API origin returned at login. Override with `WEIXIN_BASE_URL`. |
| `im.feishu.appId`       | String                             | Required for Feishu                                          | App ID from QR setup. Override with `FEISHU_APP_ID`.                                                                                              |
| `im.feishu.appSecret`   | String                             | Required for Feishu                                          | App Secret from QR setup. Override with `FEISHU_APP_SECRET`.                                                                                      |
| `im.feishu.ownerOpenId` | String                             | Required for Feishu                                          | Authorized user’s Open ID for this app. Override with `FEISHU_OWNER_OPEN_ID`.                                                                     |
| `im.feishu.domain`      | `"feishu"` \| `"lark"`             | Defaults to `"feishu"`                                       | Use `"lark"` for an international Lark tenant. Override with `FEISHU_DOMAIN`.                                                                     |
| `im.telegram.token`     | String                             | Required for Telegram                                        | Bot token from BotFather. Override with `TELEGRAM_BOT_TOKEN`.                                                                                     |
| `im.telegram.ownerId`   | Positive integer or numeric string | Required for Telegram                                        | Your numeric Telegram user ID. Override with `TELEGRAM_OWNER_ID`.                                                                                 |
| `im.telegram.proxyUrl`  | String                             | Optional, inherits the environment proxy when omitted        | HTTP or HTTPS proxy URL. Use `""` for a direct connection. Override with `TELEGRAM_PROXY_URL`.                                                    |
| `updateProxyUrl`        | String                             | Optional                                                     | Proxy for Tellrun update checks. Override with `TELLRUN_UPDATE_PROXY_URL`.                                                                        |
| `defaultAgent`          | `"codex"` \| `"agy"`               | Optional, defaults to `codex` if configured, otherwise `agy` | Default active agent. Override with `TELLRUN_AGENT`.                                                                                              |
| `agents.codex.path`     | String                             | Optional, at least one agent required                        | Codex CLI command or executable path. Override with `CODEX_PATH`.                                                                                 |
| `agents.agy.path`       | String                             | Optional, at least one agent required                        | Antigravity CLI (`agy`) command or executable path. Override with `AGY_PATH`. Configure both agents to switch between them in chat with `/agent`. |

### Feishu Developer Console setup

Run `tellrun setup`, scan the QR code, and confirm in Feishu or Lark. The platform configures permissions and event subscriptions and submits the app for release.

For manual setup, enable the bot. In the Developer Console, open **Permissions & Scopes → Batch Import/Export Permissions → Import** and paste this JSON.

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

Under **Events & Callbacks**, use a persistent connection for the `im.message.receive_v1` and `application.bot.menu_v6` events and the `card.action.trigger` callback.

Publish the app and wait for the changes to take effect. Then run `tellrun setup` and select the existing bot to configure its menu.

## FAQ

- **Bot silent?** Verify that you’re in a private chat with the authorized account. Check `tellrun logs -f` for a background service or the terminal output for a foreground process. For Feishu, check that the app is available to your account. For Telegram, check the network and proxy.
- **Restarted during a task?** Queued tasks are retained. Check `/status` and `/last` before retrying a task whose execution is uncertain.

## Local development

After installing dependencies, run `npm run check` for static checks and `npm test` to build the CLI and run all black-box end-to-end tests. The tests simulate terminal and chat interactions in temporary home directories with local stand-ins for WeChat, Telegram, Feishu, Codex, and Antigravity. No credentials are needed. The interactive setup test uses `expect` on macOS and `script` on Linux.

Base new tests on the user documentation and visible behavior. Drive the CLI or chat through commands, messages, buttons, and menus. Verify terminal output, replies, and attachments. Keep product imports and internal state out of the tests.

Development uses the same `~/.tellrun/` as a global install. Stop any running Tellrun instance and run these commands from a checkout. When setup asks how to start the service, choose **Save only**.

```sh
npm ci
npm run build
node dist/cli.js setup
npm run dev
```

To add a chat platform, implement the plugin interface and register it in `src/im/registry.ts`. [Plugin interface](src/im/plugin.ts) · [Feishu example](src/im/plugins/feishu/)

## License

[MIT](https://github.com/chaoyue1998/tellrun/blob/main/LICENSE)
