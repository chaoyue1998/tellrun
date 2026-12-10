<p align="center">
  <img src="docs/assets/tellrun-icon.png" alt="Tellrun icon" width="128" height="128" />
</p>

# Tellrun — Telegram and Feishu Bot for AI Coding Agents

**Tellrun connects Telegram, Feishu (Lark), or both to OpenAI Codex CLI or Antigravity CLI (`agy`) on your server.** Install it with npm and use the CLI you already have. Tellrun saves its configuration and task state in local JSON files, so there’s no database service to manage.

From a private chat on your phone or desktop, send coding tasks, resume a session, and read replies as they stream in.

**English** | [简体中文](https://github.com/chaoyue1998/tellrun/blob/main/README.zh-CN.md)

[npm](https://www.npmjs.com/package/tellrun) · [GitHub](https://github.com/chaoyue1998/tellrun) · [Report an issue](https://github.com/chaoyue1998/tellrun/issues)

[Quick start](#install-and-connect-a-bot) · [Chat commands](#chat-commands) · [Terminal commands](#terminal-commands) · [Configuration](#configuration-and-data) · [FAQ](#faq) · [Local development](#local-development)

## Features

- **Remote coding**: send tasks in a private chat with your bot and let your coding agent execute them on your server.
- **Images and files**: send screenshots, photos, or files with task instructions, including while a task is running.
- **Session management**: select a project with `/cwd`, create named sessions with `/new`, and use the buttons in `/list` to select and resume conversations.
- **Live feedback**: see live Markdown replies updated in place with headings, lists, tables, and code blocks, while continuing to send commands and additional instructions.
- **Task control**: check status and the latest result, interrupt a task and continue chatting, and retain the current conversation and task state across restarts.
- **Scheduled tasks**: create five-field cron schedules with `/cron`, using the server timezone, and receive results in the same chat.
- **Approvals and questions**: use buttons for command, file, and permission approvals; select options or reply directly to questions, with answers submitted after all questions are answered.
- **Permission modes**: use `/permissions` to choose one of the active agent's permission modes, saved for subsequent tasks.

## Install and connect a bot

### 1. Prerequisites

- **The latest stable release of a supported coding agent CLI**. Install and sign in as the same operating system user that will run Tellrun, and confirm it works in your terminal.
  - **[Codex CLI](https://github.com/openai/codex)** (`codex`)
  - **[Antigravity CLI](https://antigravity.google/)** (`agy`)
- **Node.js ≥ 24.5.0** (installed automatically by the one-line script on Linux and macOS if missing or outdated).

### 2. Install and configure

**One-command install and upgrade on Linux / macOS**

For a first-time install, run the following command in a terminal and follow the setup prompts.

```sh
curl -fsSL https://raw.githubusercontent.com/chaoyue1998/tellrun/main/install.sh | sh
```

**Or with npm:**

```sh
npm install -g tellrun
tellrun setup
```

Tellrun ships with Telegram and Feishu (Lark) plugins. Run `tellrun setup` and select one or more plugins.

- **Feishu (Lark)**. Scan the terminal QR code with Feishu or Lark, or open the displayed link. Confirm the bot application and its permissions. Tellrun saves the app credentials and the scanning user's Open ID locally. If Feishu omits that ID, setup prompts for your Open ID for this app (`ou_…`). The bot accepts private messages from this user and connects over an outbound WebSocket.
- **Telegram**. Enter the bot token from BotFather and your numeric Telegram user ID.

Select and configure both plugins to keep both bots online in one Tellrun process. Each private chat keeps its selected session and schedules, and receives replies to the tasks it starts. Send `/status` from either bot to see the connection state of every enabled IM.

If a configured agent CLI fails its startup check, Tellrun can start with another available CLI. Chats keep their selected agent and session. Use `/agent` to switch. If every configured CLI is unavailable, startup reports the failures.

### 3. Start a private chat

Open a private chat with your bot and send these messages one at a time. Replace the example path with an existing absolute project path on your server:

```text
/start
/cwd /home/you/projects/my-app
Help me understand this project. Explain its main modules and how to run it.
```

Without `/cwd`, the working directory defaults to the directory where the service starts. Background services start in the current user's home directory. Changing directories starts a new conversation.

## Chat commands

In Feishu, send commands such as `/status` as chat messages. In Telegram, you can also select commands from the menu beside the chat input.

| Command               | Purpose                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------- |
| `/agent [name]`       | Switch the active coding agent (`codex`, `agy`) using buttons or by name                                |
| `/new [name]`         | Create and select a session, with an optional name                                                      |
| `/list`               | Browse project sessions, 10 per page, with Previous / Next buttons; tap a session to switch             |
| `/cwd`                | Show the current directory and browse project directories, 10 per page                                  |
| `/cwd /absolute/path` | Change the working directory and start a new conversation                                               |
| `/status`             | Show each enabled IM’s connection state, version updates, directory, session, model, permissions, and tasks   |
| `/usage [agent\|all]` | Show quota limits, reset times, and usage statistics for the active agent, a named agent, or all agents |
| `/last [count]`       | Send recent finished turns with full questions and replies (default: 1)                                 |
| `/interrupt`          | Interrupt the task in the selected session                                                              |
| `/model`              | Show the current selection and choose model and reasoning effort                                        |
| `/permissions`        | Choose the permission mode for subsequent tasks                                                         |
| `/cron`               | List, create, delete, enable, or disable scheduled tasks                                                |
| `/restart`            | Restart Tellrun and reload configuration while preserving session and task state                        |
| `/update`             | Check for and install Tellrun updates automatically, then restart                                       |
| `/help`, `/start`     | Show usage instructions                                                                                 |

### Session management

Sessions are stored by each agent. Creating or switching sessions preserves your current model and permission settings. Use `/new`, `/list`, `/cwd`, and their buttons while tasks run. After switching, sending a message starts a task immediately in the selected session, even in the same directory. Messages in a session with an active task add to that task.

- **Choose a directory**: `/cwd` collects and deduplicates project directories from the active agent's sessions (excluding archived and subagent sessions in Codex). The current directory appears first with ✓; others follow most recently used order. Browse 10 per page with Previous / Next buttons, then tap to switch. Choosing a different directory starts a new conversation; choosing the current directory keeps the session. Use `/cwd /absolute/path` to enter a new directory. Lists expire after 10 minutes. You can browse, turn pages, and switch while tasks are running. Missing or inaccessible directories report an error when selected.
- **View and switch**: `/list` shows sessions whose working directory exactly matches the current directory, ordered by most recently updated, 10 per page. Use Previous / Next to update the same message and view the page number. Tap a session to switch; ✓ marks the current session. The list includes sessions created by Tellrun and other clients of the active agent (excluding archived and subagent sessions in Codex). Lists expire after 10 minutes; use `/list` again to refresh.
- **Create a session**: `/new [name]` selects a new session.
- **Confirm the change**: after creating or switching sessions, wait for confirmation before sending a task. If you cannot confirm that a session was created, check `/list` before deciding whether to retry.
- **Control tasks**: `/interrupt` interrupts the task in the selected session while other sessions continue. `/status` also lists other active tasks and their session names, using the same naming rules as `/list`; `/last` reads the selected session.
- **Concurrent output**: each task has its own progress messages, updated in turn. Results, approvals, and attachments identify their task and session. Switching preserves each running task’s directory, model, permissions, and output destination.

### Scheduled tasks

| Command                                                    | Purpose                                                                                                                                                                |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/cron`                                                    | List this chat's schedule IDs, enabled status, expressions, agent, model, reasoning effort, permissions, timezones, directories, task descriptions, and next run times |
| `/cron add <minute> <hour> <day> <month> <weekday> <task>` | Create and enable a five-field cron schedule; the task description can contain spaces                                                                                  |
| `/cron del <id>`                                           | Delete a schedule and its pending trigger                                                                                                                              |
| `/cron enable <id>`                                        | Enable a schedule, starting at the next matching time                                                                                                                  |
| `/cron disable <id>`                                       | Disable a schedule and clear its pending trigger                                                                                                                       |

For example, check the current project at 09:00 server time every weekday:

```text
/cron add 0 9 * * 1-5 Check the project and report issues
```

## Terminal commands

Run these commands on the computer or server running Tellrun, as the same operating system user that configured it. Background services use systemd on Linux or launchd on macOS; use `tellrun run` for foreground operation.

| Command                           | Purpose                                                                                                                                         |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `tellrun setup`                   | Configure interactively, then choose to start the service, enable automatic startup, or save only; requires an interactive terminal             |
| `tellrun run`                     | Run in the foreground for diagnostics or an external process manager; stop with `Ctrl+C`                                                        |
| `tellrun start [--enable]`        | Create or update the current user's service definition and start it; add `--enable` for automatic startup at boot on Linux or at login on macOS |
| `tellrun stop`                    | Stop the background service, keeping its definition and automatic startup settings                                                              |
| `tellrun restart`                 | Restart with the current configuration or installed version and update the service's Node.js and CLI paths                                      |
| `tellrun status`                  | Show service status, automatic startup status, and configuration and data paths                                                                 |
| `tellrun logs [-f]`               | Show the latest 100 background log entries; add `-f` or `--follow` to follow new entries, and exit the viewer with `Ctrl+C`                     |
| `tellrun uninstall`               | Remove the service and, for a global installation, the current npm package; keep user data                                                      |
| `tellrun -h`, `tellrun --help`    | Show general help                                                                                                                               |
| `tellrun help [command]`          | Show general or subcommand help; also accepts `tellrun <command> -h` or `tellrun <command> --help`, for example `tellrun logs --help`           |
| `tellrun -V`, `tellrun --version` | Show the current CLI version; the short option is uppercase `-V`                                                                                |

### Upgrade

```sh
tellrun stop
npm install -g tellrun@latest
tellrun restart
```

Configuration and state live in `~/.tellrun/` and are preserved when upgrading the global package. After upgrading Node.js or Tellrun, `restart` updates the Node and CLI paths used by the service.

### Uninstall

```sh
tellrun uninstall
```

Stops and removes the current user's background service, then uninstalls the global npm package from its installation prefix. Configuration, state, attachments, and application logs remain in `~/.tellrun/`; the command reminds you to delete that directory yourself if no longer needed. Linux user linger settings stay unchanged.

## Configuration and data

Run `tellrun setup` to create or update your configuration. For Telegram, leave the Bot Token blank to keep the existing value.

| Path                         | Contents                                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `~/.tellrun/config.json`     | Enabled platforms, bot credentials, authorized user IDs, configured agent paths, and optional Telegram proxy                                                |
| `~/.tellrun/state.json`      | Conversation, active task, latest result, schedules and pending triggers, interactions, replies, and deduplication state |
| `~/.tellrun/attachments/`    | Uploaded images and files, stored under unique IDs to prevent filename collisions                                        |
| `~/.tellrun/tellrun.service` | Linux background service definition                                                                                      |
| `~/.tellrun/tellrun.plist`   | macOS background service definition                                                                                      |
| `~/.tellrun/tellrun.log`     | macOS service diagnostics; view with `tellrun logs`                                                                      |

### Configuration parameters

Parameters in `~/.tellrun/config.json`:

| Parameter           | Type                               | Requirement / default behavior                             | Description                                                                                                                                                              |
| ------------------- | ---------------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `enabledIms` | Array of plugin IDs | Required unless `TELLRUN_IMS` is set | Select at least one plugin. Use `["telegram", "feishu"]` to run both. The environment setting `TELLRUN_IMS=telegram,feishu` takes precedence. |
| `im.feishu.appId` | String | Required for Feishu | App ID from QR setup. Override with `FEISHU_APP_ID`. |
| `im.feishu.appSecret` | String | Required for Feishu | App Secret from QR setup. Override with `FEISHU_APP_SECRET`. |
| `im.feishu.ownerOpenId` | String | Required for Feishu | Open ID of the authorized user for this app. Override with `FEISHU_OWNER_OPEN_ID`. |
| `im.feishu.domain` | `"feishu"` \| `"lark"` | Defaults to `"feishu"` | Use `"lark"` for an international Lark tenant. Override with `FEISHU_DOMAIN`. |
| `im.telegram.token`    | String                             | Required for Telegram                                      | Bot token from BotFather. Override with `TELEGRAM_BOT_TOKEN`.                                                                                                                                       |
| `im.telegram.ownerId`  | Positive integer or numeric string | Required for Telegram                                      | Your numeric Telegram user ID. Override with `TELEGRAM_OWNER_ID`.                                                               |
| `im.telegram.proxyUrl` | String                             | Optional; inherits environment proxy settings when omitted | Supports HTTP or HTTPS proxy URLs. Set to `""` to connect directly. Override with `TELEGRAM_PROXY_URL`.                                                                                            |
| `updateProxyUrl` | String | Optional | Proxy URL for Tellrun update checks. Override with `TELLRUN_UPDATE_PROXY_URL`. |
| `defaultAgent`      | `"codex"` \| `"agy"`               | Optional; defaults to the first configured agent           | Default active coding agent. Can be overridden with `TELLRUN_AGENT`.                                                                                                     |
| `agents.codex.path` | String                             | Optional (at least one agent required)                     | Codex CLI command or executable path. Can be overridden with `CODEX_PATH`.                                                                                               |
| `agents.agy.path`   | String                             | Optional (at least one agent required)                     | Antigravity CLI (`agy`) command or executable path. Can be overridden with `AGY_PATH`. Both `codex` and `agy` can be configured together and switched live via `/agent`. |

If you configure a Feishu bot manually, enable the bot and grant the app `im:message.p2p_msg:readonly`, `im:message:send_as_bot`, `im:message:readonly`, and `im:resource`. Subscribe to the `im.message.receive_v1` event and the `card.action.trigger` callback using a persistent connection, then publish the app.

Plugin credentials are stored under the plugin ID in the `im` object. Run `tellrun restart` after editing the file manually.

## FAQ

### Why is the bot not replying?

Check that you are using a private chat and that your configured user ID is correct. For Feishu, check that the app is available to your account and that **Events & Callbacks** uses a persistent connection for both the message event (`im.message.receive_v1`) and card actions (`card.action.trigger`). Publish any app configuration changes. For Telegram, check network and proxy connectivity. Inspect `tellrun logs` for errors, or the terminal output if running in the foreground.

### Will tasks run again after a restart?

Tasks that have not been dispatched are retained. Tasks with uncertain execution status are not automatically rerun. Check `/status`, `/last`, and the local session before sending a new message. Tellrun checks that the Codex session is idle before starting a new turn.

## Local development

```sh
git clone https://github.com/chaoyue1998/tellrun.git
cd tellrun
npm ci
npm run build
node dist/cli.js setup
npm run dev
```

Choose to save configuration without starting a background service in the setup wizard, then start the development process. Development and global installations share `~/.tellrun/`, so stop any existing instance first. You can also create a `.env` file using the repository's [.env.example](https://github.com/chaoyue1998/tellrun/blob/main/.env.example) for development configuration.

| Command         | Purpose                                          |
| --------------- | ------------------------------------------------ |
| `npm run dev`   | Watch source files and restart automatically     |
| `npm run check` | Run formatting, static analysis, and type checks |
| `npm run build` | Compile to `dist/`                               |
| `npm start`     | Run the compiled application                     |

When asking an agent to modify Tellrun itself, run `npm run build` followed by `npm start` so source changes do not trigger a restart during the task.

### Add a bundled IM plugin

1. Create `src/im/plugins/<id>/` using a unique, stable ID. Configuration and saved chats use this ID. In `index.ts`, export the plugin with `defineImPlugin` and declare its capabilities and secret fields. Put the configuration schema, environment variable mappings, and setup prompts in `config.ts`. See the [plugin contract](src/im/plugin.ts) and the [Feishu implementation](src/im/plugins/feishu/).
2. Have `createConnection` load `connection.ts`. Its `initialize` method returns the plugin, bot account, and authorized user IDs. Use `start` to receive authorized events and pass them to `handleMessage`. Implement `deliver(reply)` to send or edit a message in `reply.chatId` and return the platform message ID. The runtime manages each plugin’s queues, delivery receipts and retries. Implement `classifyDeliveryError` for known SDK errors and supply the platform’s retry delay when available. Put file handling in `attachments.ts` and expose the inbound loader as `prepareAttachments`. In `stop`, cancel pending work immediately and return a promise if releasing resources takes time. Tellrun waits for cleanup before exiting.
3. Reconnect inside the plugin after temporary network failures. Use `reportStatus` to report reconnection and recovery. If the platform permanently rejects the connection, report a stopped state with a brief, credential-free reason and let `start` resolve so other plugins can stay online. A rejection from `start` stops the service, for example when shared state can no longer be saved reliably.
4. Import the plugin from its `index.js` entry in `src/im/registry.ts` and add it to the built-in list. Run `npm run check` and `npm test`. The registered plugin ships in the npm package. See the [registry](src/im/registry.ts) and [plugin tests](test/im-plugins.test.ts).

## License

[MIT](https://github.com/chaoyue1998/tellrun/blob/main/LICENSE)
