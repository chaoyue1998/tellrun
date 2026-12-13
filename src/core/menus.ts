import {
  type Action,
  type Channel,
  type Menu,
  type MenuKind,
  menuFields,
  menuPage,
  numberedMenu,
  openMenus,
} from "./choices.js";
import { numberedCommands } from "./commands.js";
import type { State } from "./schema.js";
import type {
  AgentModel,
  AgentOption,
  AgentSessionPage,
  ImCapabilities,
  MessageId,
} from "./types.js";

export interface ListQuery {
  channelId: number;
  kind: "session" | "cwd";
  agent: string;
  id: string;
  cwd: string;
  page: number;
  cursor: string | null;
}

function newMenu(options: AgentOption[] = []) {
  return { id: crypto.randomUUID(), options, messages: [], expiresAt: Date.now() + 600_000 };
}

function markCurrent(options: readonly AgentOption[], selected: string | null) {
  return options.map(({ id, label }) => ({ id, label: id === selected ? `✓ ${label}` : label }));
}

export function createMenus(context: {
  read: () => Pick<State, "channels" | "outbox">;
  capabilitiesFor: (platform: string) => ImCapabilities;
  update: <T>(action: () => T) => T;
  enqueueReply: (
    channelId: number,
    text: string,
    delivery?: Pick<State["outbox"][number], "messageId" | "menuId">,
  ) => void;
}) {
  function updateChannel<T>(channelId: number, action: (channel: Channel) => T) {
    return context.update(() => {
      const channel = context.read().channels.find((item) => item.id === channelId);
      if (channel) return action(channel);
    });
  }

  function closeMenu(channel: Channel, kind: MenuKind, keepMessageId?: MessageId) {
    const key = menuFields[kind];
    const menu = channel[key];
    if (!menu) return;
    const state = context.read();
    state.outbox = state.outbox.filter((reply) => reply.menuId !== menu.id);
    const message = menu.messages[0];
    if (
      message &&
      message.messageId !== keepMessageId &&
      context.capabilitiesFor(channel.platform).editMessages
    )
      context.enqueueReply(channel.id, message.text, { messageId: message.messageId });
    channel[key] = null;
  }

  function closeMenus(channel: Channel, keepMessageId?: MessageId) {
    for (const { kind } of openMenus(channel)) closeMenu(channel, kind, keepMessageId);
  }

  function showMenu(channel: Channel, menu: Menu, heading: string, previous?: MessageId) {
    const capabilities = context.capabilitiesFor(channel.platform);
    const text =
      capabilities.choices === "numbered"
        ? `${heading}\n\n${numberedMenu(menu, menu !== channel.permissionMenu)}`
        : heading;
    const messageId = capabilities.editMessages ? previous : undefined;
    menu.messages = messageId === undefined ? [] : [{ messageId, text }];
    context.enqueueReply(channel.id, text, { menuId: menu.id, messageId });
  }

  function showPage(
    channel: Channel,
    menu: NonNullable<Channel["cwdMenu"] | Channel["sessionMenu"]>,
  ) {
    const { page, pages } = menuPage(menu);
    const heading =
      "cursors" in menu
        ? `Sessions · Page ${page + 1}\n${menu.options.length ? "Choose a session to switch." : "No sessions on this page. Go back or refresh with /list."}`
        : `Directory: ${channel.cwd}\nDirectories · Page ${page + 1}/${pages}\nChoose a directory to switch and start a new session.\nUse /cwd /absolute/path to enter another directory.`;
    // A page can contain different sessions when revisited, even in the same message.
    const previous = menu.messages[0]?.messageId;
    if (previous !== undefined) menu.id = crypto.randomUUID();
    showMenu(channel, menu, heading, previous);
  }

  return {
    closeMenu,
    closeMenus,
    dismissMenus(channelId: number) {
      updateChannel(channelId, (channel) => closeMenus(channel));
    },
    openCommands(channelId: number) {
      updateChannel(channelId, (channel) => {
        closeMenus(channel);
        const { options, text } = numberedCommands();
        channel.commandMenu = newMenu(options);
        context.enqueueReply(channelId, text, { menuId: channel.commandMenu.id });
      });
    },
    openList(channelId: number, kind: "session" | "cwd") {
      return updateChannel(channelId, (channel): ListQuery => {
        closeMenu(channel, kind);
        const menu = { ...newMenu(), page: 0, loading: true };
        if (kind === "cwd") channel.cwdMenu = menu;
        else channel.sessionMenu = { ...menu, cursors: [null] };
        return {
          channelId,
          kind,
          agent: channel.agent,
          cwd: channel.cwd,
          id: menu.id,
          page: 0,
          cursor: null,
        };
      });
    },
    turnListPage(channelId: number, { kind, id, page }: Extract<Action, { type: "page" }>) {
      return updateChannel(channelId, (channel): ListQuery | string | undefined => {
        const menu = channel[menuFields[kind]];
        if (menu?.id !== id || menu.loading) return "List expired. Open it again.";
        if (!("cursors" in menu)) {
          menu.page = page;
          showPage(channel, menu);
          return;
        }
        const cursor = menu.cursors[page];
        if (cursor === undefined) return "Invalid page. Open /list again.";
        menu.loading = true;
        return { channelId, kind, agent: channel.agent, cwd: channel.cwd, id, page, cursor };
      });
    },
    fillSessions(
      channelId: number,
      id: string,
      page: number,
      result: AgentSessionPage | undefined,
      error?: string,
    ) {
      updateChannel(channelId, (channel) => {
        const menu = channel.sessionMenu;
        if (menu?.id !== id || !menu.loading || menu.expiresAt <= Date.now()) return;
        menu.loading = false;
        if (!result) {
          if (!menu.messages.length) closeMenu(channel, "session");
          context.enqueueReply(channelId, error ?? "Cannot load sessions. Try /list again.");
          return;
        }
        if (page === 0 && !result.sessions.length) {
          closeMenu(channel, "session");
          context.enqueueReply(channelId, "No sessions yet. Create one with /new [name].");
          return;
        }
        menu.page = page;
        menu.options = markCurrent(result.sessions, channel.sessionId);
        menu.cursors.length = page + 1;
        if (result.nextCursor) menu.cursors.push(result.nextCursor);
        showPage(channel, menu);
      });
    },
    fillDirectories(
      channelId: number,
      id: string,
      directories: string[] | undefined,
      error?: string,
    ) {
      updateChannel(channelId, (channel) => {
        const menu = channel.cwdMenu;
        if (menu?.id !== id || !menu.loading || menu.expiresAt <= Date.now()) return;
        if (!directories) {
          closeMenu(channel, "cwd");
          context.enqueueReply(
            channelId,
            `Directory: ${channel.cwd}\n${error ?? "Cannot load directories. Try /cwd again."}\nUse /cwd /absolute/path to change directory.`,
          );
          return;
        }
        menu.loading = false;
        menu.options = [...new Set([channel.cwd, ...directories])].map((id) => ({
          id,
          label: id === channel.cwd ? `✓ ${id}` : id,
        }));
        showPage(channel, menu);
      });
    },
    openMenu(
      channelId: number,
      kind: "permissions" | "model" | "agent",
      options: readonly AgentOption[] = [],
    ) {
      return updateChannel(channelId, (channel) => {
        closeMenu(channel, kind);
        if (kind === "model") {
          channel.modelMenu = { ...newMenu(), stage: "loading", options: [] };
          return {
            channelId,
            agent: channel.agent,
            cwd: channel.cwd,
            id: channel.modelMenu.id,
            model: channel.model,
            reasoningEffort: channel.reasoningEffort,
          };
        }
        if (kind === "agent") {
          const label = options.find((item) => item.id === channel.agent)?.label ?? channel.agent;
          channel.agentMenu = newMenu(markCurrent(options, channel.agent));
          showMenu(
            channel,
            channel.agentMenu,
            `Agent\nCurrent: ${label}\nActive tasks continue in the background.`,
          );
          return;
        }
        if (!options.length) {
          context.enqueueReply(channelId, "No permission modes available. Check agent settings.");
          return;
        }
        const current =
          options.find((item) => item.id === channel.permissionMode)?.label ??
          channel.permissionMode ??
          (channel.sessionId ? "Session default" : (options[0]?.label ?? "Not set"));
        channel.permissionMenu = newMenu(options.map(({ id, label }) => ({ id, label })));
        showMenu(
          channel,
          channel.permissionMenu,
          `Permissions\nCurrent selection: ${current}\nApplies to future tasks. Modes are subject to local configuration.`,
        );
      });
    },
    fillModels(
      channelId: number,
      id: string,
      models: readonly AgentModel[] | undefined,
      current: (AgentOption & { reasoningEffort: string | null }) | undefined,
    ) {
      updateChannel(channelId, (channel) => {
        const menu = channel.modelMenu;
        if (menu?.id !== id || menu.stage !== "loading" || menu.expiresAt <= Date.now()) return;
        const label =
          current?.label ??
          models?.find((item) => item.id === channel.model)?.label ??
          channel.model;
        const effort = current ? current.reasoningEffort : channel.reasoningEffort;
        const text = label
          ? `Current: ${label}${effort ? ` · ${effort}` : ""}`
          : "Current: Unavailable (try /model again)";
        if (!models?.length) {
          closeMenu(channel, "model");
          const reason = models
            ? "No models available. Check agent settings."
            : "Could not load models. Try /model again.";
          context.enqueueReply(channelId, `${text}\n${reason}`);
          return;
        }
        channel.modelMenu = { ...menu, stage: "model", options: [...models] };
        showMenu(channel, channel.modelMenu, text);
      });
    },
    chooseOption(channelId: number, choice: Extract<Action, { type: "permissions" | "model" }>) {
      const { type, id, messageId, option } = choice;
      return updateChannel(channelId, (channel) => {
        const menu = channel[menuFields[type]];
        if (menu?.id !== id) return `Menu expired. Open /${type} again.`;
        closeMenu(channel, type, messageId);
        if (type === "permissions") {
          channel.permissionMode = option.id;
          context.enqueueReply(channelId, `Selected: ${option.label}. Applies to the next task.`, {
            messageId,
          });
          return;
        }
        if ("reasoningEfforts" in option && option.reasoningEfforts.length) {
          const defaultEffort = channel.agent === "codex" ? option.defaultReasoningEffort : null;
          channel.modelMenu = {
            stage: "reasoning",
            id: crypto.randomUUID(),
            expiresAt: menu.expiresAt,
            model: { id: option.id, label: option.label },
            options: option.reasoningEfforts.map(({ id }) => ({
              id,
              label: id === defaultEffort ? `${id} (default)` : id,
            })),
            messages: [],
          };
          showMenu(
            channel,
            channel.modelMenu,
            `Model: ${option.label}\nChoose reasoning`,
            messageId,
          );
          return;
        }
        const model = "stage" in menu && menu.stage === "reasoning" ? menu.model : undefined;
        channel.model = model?.id ?? option.id;
        channel.reasoningEffort = model ? option.id : null;
        context.enqueueReply(
          channelId,
          `✓ ${model?.label ?? option.label}${model ? ` · ${option.id}` : ""}`,
          { messageId },
        );
      });
    },
  };
}
