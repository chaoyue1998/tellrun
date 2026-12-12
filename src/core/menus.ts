import { type MenuOptions, numberedMenu } from "./choices.js";
import type { State } from "./schema.js";
import type {
  AgentModel,
  AgentOption,
  AgentSessionPage,
  ImCapabilities,
  IncomingMessage,
  MessageId,
} from "./types.js";
import { listPageSize } from "./types.js";

export function createMenus(context: {
  read: () => Pick<State, "channels" | "outbox">;
  capabilitiesFor: (platform: string) => ImCapabilities;
  update: <T>(action: () => T) => T;
  switchAgent: (
    channelId: number,
    agentId: string,
    label: string,
    keepMessageId?: MessageId,
  ) => void;
  enqueueReply: (
    channelId: number,
    text: string,
    delivery?: Pick<
      State["outbox"][number],
      | "messageId"
      | "permissionMenuId"
      | "modelMenuId"
      | "agentMenuId"
      | "sessionMenuId"
      | "cwdMenuId"
    >,
  ) => void;
}) {
  function menuText(platform: string, heading: string, menu: MenuOptions, allowDirect = true) {
    return context.capabilitiesFor(platform).choices === "numbered"
      ? `${heading}\n\n${numberedMenu(menu, allowDirect)}`
      : heading;
  }

  function closeMenu(
    channelId: number,
    key: "permissionMenu" | "modelMenu" | "agentMenu" | "sessionMenu" | "cwdMenu",
    keepMessageId?: MessageId,
  ) {
    const state = context.read();
    const channel = state.channels.find((item) => item.id === channelId);
    const menu = channel?.[key];
    if (!channel || !menu) return;
    context.read().outbox = context
      .read()
      .outbox.filter(
        (reply) =>
          reply.permissionMenuId !== menu.id &&
          reply.modelMenuId !== menu.id &&
          reply.agentMenuId !== menu.id &&
          reply.sessionMenuId !== menu.id &&
          reply.cwdMenuId !== menu.id,
      );
    if (context.capabilitiesFor(channel.platform).editMessages)
      for (const message of menu.messages)
        if (message.messageId !== keepMessageId)
          context.enqueueReply(channelId, message.text, { messageId: message.messageId });
    channel[key] = null;
  }

  function replyListPage(channelId: number, kind: "session" | "cwd") {
    const channel = context.read().channels.find((item) => item.id === channelId);
    const menu = kind === "session" ? channel?.sessionMenu : channel?.cwdMenu;
    if (!channel || !menu) return;
    const heading =
      kind === "cwd"
        ? `Directory: ${channel.cwd}\nDirectories · Page ${menu.page + 1}/${Math.ceil(menu.options.length / listPageSize)}\nChoose a directory to switch and start a new session.\nUse /cwd /absolute/path to enter another directory.`
        : `Sessions · Page ${menu.page + 1}\n${menu.options.length ? "Choose a session to switch." : "No sessions on this page. Go back or refresh with /list."}`;
    const text = menuText(channel.platform, heading, menu);
    if (!context.capabilitiesFor(channel.platform).editMessages) menu.messages = [];
    const message = menu.messages[0];
    if (message) message.text = text;
    context.enqueueReply(channelId, text, {
      ...(kind === "cwd" ? { cwdMenuId: menu.id } : { sessionMenuId: menu.id }),
      ...(message ? { messageId: message.messageId } : {}),
    });
  }

  return {
    closeMenu,
    openList(channelId: number, kind: "session" | "cwd") {
      return context.update(() => {
        const channel = context.read().channels.find((item) => item.id === channelId);
        if (!channel) return;
        closeMenu(channelId, kind === "cwd" ? "cwdMenu" : "sessionMenu");
        const menu = {
          id: crypto.randomUUID(),
          expiresAt: Date.now() + 600_000,
          options: [],
          messages: [],
          page: 0,
          loading: true,
        };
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
    turnListPage(
      channelId: number,
      content: Extract<IncomingMessage["content"], { type: "sessionPage" | "cwdPage" }>,
    ) {
      const channel = context.read().channels.find((item) => item.id === channelId);
      const kind = content.type === "cwdPage" ? "cwd" : "session";
      const menu = kind === "cwd" ? channel?.cwdMenu : channel?.sessionMenu;
      if (
        !menu ||
        menu.id !== content.id ||
        menu.expiresAt <= Date.now() ||
        !menu.messages.some((message) => message.messageId === content.messageId)
      )
        return `List expired. Open /${kind === "cwd" ? "cwd" : "list"} again.`;
      if (menu.loading) return "Loading list. Please wait.";
      const cursor =
        kind === "cwd"
          ? content.page >= 0 && content.page * listPageSize < menu.options.length
            ? null
            : undefined
          : channel?.sessionMenu?.cursors[content.page];
      if (
        !Number.isInteger(content.page) ||
        Math.abs(content.page - menu.page) !== 1 ||
        cursor === undefined
      )
        return `Invalid page. Open /${kind === "cwd" ? "cwd" : "list"} again.`;
      return context.update(() => {
        const current = context.read().channels.find((item) => item.id === channelId);
        if (kind === "cwd") {
          if (!current?.cwdMenu) return;
          current.cwdMenu.page = content.page;
          replyListPage(channelId, kind);
          return "Directory page updated.";
        }
        if (!current?.sessionMenu) return;
        current.sessionMenu.loading = true;
        return {
          channelId,
          kind: "session" as const,
          agent: current.agent,
          cwd: current.cwd,
          id: menu.id,
          page: content.page,
          cursor,
        };
      });
    },
    fillSessions(
      channelId: number,
      id: string,
      page: number,
      result: AgentSessionPage | undefined,
      error?: string,
    ) {
      const menu = context.read().channels.find((item) => item.id === channelId)?.sessionMenu;
      if (menu?.id !== id || !menu.loading || menu.expiresAt <= Date.now()) return;
      context.update(() => {
        const channel = context.read().channels.find((item) => item.id === channelId);
        const current = channel?.sessionMenu;
        if (!current) return;
        current.loading = false;
        if (!result) {
          if (!current.messages.length) closeMenu(channelId, "sessionMenu");
          context.enqueueReply(channelId, error ?? "Cannot load sessions. Try /list again.");
          return;
        }
        if (page === 0 && !result.sessions.length) {
          closeMenu(channelId, "sessionMenu");
          context.enqueueReply(channelId, "No sessions yet. Create one with /new [name].");
          return;
        }
        current.page = page;
        current.options = result.sessions.map((session) => ({
          ...session,
          label: `${session.id === channel.sessionId ? "✓ " : ""}${session.label}`,
        }));
        current.cursors = current.cursors.slice(0, page + 1);
        if (result.nextCursor) current.cursors.push(result.nextCursor);
        replyListPage(channelId, "session");
      });
    },
    fillDirectories(
      channelId: number,
      id: string,
      directories: string[] | undefined,
      error?: string,
    ) {
      const menu = context.read().channels.find((item) => item.id === channelId)?.cwdMenu;
      if (menu?.id !== id || !menu.loading || menu.expiresAt <= Date.now()) return;
      context.update(() => {
        const channel = context.read().channels.find((item) => item.id === channelId);
        if (!channel?.cwdMenu) return;
        if (!directories) {
          closeMenu(channelId, "cwdMenu");
          context.enqueueReply(
            channelId,
            `Directory: ${channel.cwd}\n${error ?? "Cannot load directories. Try /cwd again."}\nUse /cwd /absolute/path to change directory.`,
          );
          return;
        }
        channel.cwdMenu.loading = false;
        channel.cwdMenu.options = [...new Set([channel.cwd, ...directories])].map((cwd) => ({
          id: cwd,
          label: `${cwd === channel.cwd ? "✓ " : ""}${cwd}`,
        }));
        replyListPage(channelId, "cwd");
      });
    },
    openMenu(
      channelId: number,
      kind: "permissions" | "model" | "agent",
      options: readonly AgentOption[] = [],
    ) {
      return context.update(() => {
        const channel = context.read().channels.find((item) => item.id === channelId);
        if (!channel) return;
        const key =
          kind === "permissions" ? "permissionMenu" : kind === "agent" ? "agentMenu" : "modelMenu";
        closeMenu(channelId, key);
        const menuOptions =
          kind === "agent"
            ? options.map(({ id, label }) => ({
                id,
                label: `${id === channel.agent ? "✓ " : ""}${label}`,
              }))
            : options.map(({ id, label }) => ({ id, label }));
        const menu = {
          id: crypto.randomUUID(),
          expiresAt: Date.now() + 600_000,
          options: menuOptions,
          messages: [],
        };
        if (kind === "model") {
          channel.modelMenu = { ...menu, stage: "loading", options: [] };
          return {
            channelId,
            agent: channel.agent,
            cwd: channel.cwd,
            id: menu.id,
            model: channel.model,
            reasoningEffort: channel.reasoningEffort,
          };
        }
        if (kind === "agent") {
          channel.agentMenu = menu;
          const currentLabel =
            options.find((option) => option.id === channel.agent)?.label ?? channel.agent;
          context.enqueueReply(
            channelId,
            menuText(
              channel.platform,
              `Agent\nCurrent: ${currentLabel}\nActive tasks continue in the background.`,
              menu,
            ),
            { agentMenuId: menu.id },
          );
          return;
        }
        channel.permissionMenu = menu;
        const currentPermission =
          options.find((mode) => mode.id === channel.permissionMode)?.label ??
          channel.permissionMode ??
          (channel.sessionId ? "Session default" : (options[0]?.label ?? "Not set"));
        context.enqueueReply(
          channelId,
          menuText(
            channel.platform,
            `Permissions\nCurrent selection: ${currentPermission}\nApplies to future tasks. Modes are subject to local configuration.`,
            menu,
            false,
          ),
          { permissionMenuId: menu.id },
        );
      });
    },
    fillModels(
      channelId: number,
      id: string,
      models: readonly AgentModel[] | undefined,
      current: (AgentOption & { reasoningEffort: string | null }) | undefined,
    ) {
      const menu = context.read().channels.find((channel) => channel.id === channelId)?.modelMenu;
      if (menu?.id !== id || menu.stage !== "loading" || menu.expiresAt <= Date.now()) return;
      context.update(() => {
        const channel = context.read().channels.find((channel) => channel.id === channelId);
        if (!channel?.modelMenu) return;
        closeMenu(channelId, "modelMenu");
        const text = current
          ? `Current: ${current.label}${current.reasoningEffort ? ` · ${current.reasoningEffort}` : ""}`
          : channel.model
            ? `Current: ${models?.find((model) => model.id === channel.model)?.label ?? channel.model}${channel.reasoningEffort ? ` · ${channel.reasoningEffort}` : ""}`
            : "Current: Unavailable (try /model again)";
        if (!models?.length) {
          context.enqueueReply(
            channelId,
            `${text}\n${
              models
                ? "No models available. Check agent settings."
                : "Could not load models. Try /model again."
            }`,
          );
          return;
        }
        channel.modelMenu = { ...menu, stage: "model", options: [...models], messages: [] };
        context.enqueueReply(channelId, menuText(channel.platform, text, channel.modelMenu), {
          modelMenuId: id,
        });
      });
    },
    chooseOption(
      channelId: number,
      content: Extract<IncomingMessage["content"], { type: "permissions" | "model" | "agent" }>,
    ) {
      const channel = context.read().channels.find((item) => item.id === channelId);
      const key =
        content.type === "permissions"
          ? "permissionMenu"
          : content.type === "agent"
            ? "agentMenu"
            : "modelMenu";
      const menu = channel?.[key];
      if (
        !menu ||
        menu.id !== content.id ||
        menu.expiresAt <= Date.now() ||
        !menu.messages.some((message) => message.messageId === content.messageId)
      )
        return `Menu expired. Open /${content.type} again.`;
      const option = menu.options[content.optionIndex];
      if (!option)
        return content.type === "permissions"
          ? "Invalid permission option."
          : content.type === "agent"
            ? "Invalid agent option."
            : "Invalid model option.";
      return context.update(() => {
        const current = context.read().channels.find((item) => item.id === channelId);
        if (!current) return;
        if (content.type === "agent") {
          const cleanLabel = option.label.replace(/^✓\s+/u, "");
          context.switchAgent(channelId, option.id, cleanLabel, content.messageId);
          return "Agent switched.";
        }
        if (content.type === "permissions") current.permissionMode = option.id;
        else {
          const model =
            current.modelMenu?.stage === "model"
              ? current.modelMenu.options[content.optionIndex]
              : undefined;
          if (model?.reasoningEfforts.length) {
            closeMenu(channelId, key, content.messageId);
            const text = `Model: ${model.label}\nChoose reasoning`;
            const defaultEffort = current.agent === "codex" ? model.defaultReasoningEffort : null;
            current.modelMenu = {
              stage: "reasoning",
              id: crypto.randomUUID(),
              expiresAt: menu.expiresAt,
              model: { id: model.id, label: model.label },
              options: model.reasoningEfforts.map((effort) => ({
                id: effort.id,
                label: `${effort.id}${effort.id === defaultEffort ? " (default)" : ""}`,
              })),
              messages: context.capabilitiesFor(current.platform).editMessages
                ? [{ messageId: content.messageId, text }]
                : [],
            };
            context.enqueueReply(channelId, menuText(current.platform, text, current.modelMenu), {
              messageId: content.messageId,
              modelMenuId: current.modelMenu.id,
            });
            return "Choose reasoning effort.";
          }
          const chosenLabel =
            current.modelMenu?.stage === "reasoning" ? current.modelMenu.model.label : option.label;
          current.model =
            current.modelMenu?.stage === "reasoning" ? current.modelMenu.model.id : option.id;
          current.reasoningEffort = current.modelMenu?.stage === "reasoning" ? option.id : null;
          context.enqueueReply(
            channelId,
            `✓ ${chosenLabel}${current.reasoningEffort ? ` · ${current.reasoningEffort}` : ""}`,
            { messageId: content.messageId },
          );
          closeMenu(channelId, key, content.messageId);
          return "Model saved.";
        }
        closeMenu(channelId, key);
        context.enqueueReply(channelId, `Selected: ${option.label}. Applies to the next task.`);
        return "Permission mode saved.";
      });
    },
  };
}
