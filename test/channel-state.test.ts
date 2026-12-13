import assert from "node:assert/strict";
import test from "node:test";
import { type State, stateSchema } from "../src/core/schema.js";
import { createState } from "../src/core/state.js";
import type { ChannelIdentity, ImCapabilities, IncomingMessage } from "../src/core/types.js";
import { parseButton, replyButtons } from "../src/im/buttons.js";
import { imPlugins } from "../src/im/registry.js";

const channels: ChannelIdentity[] = [
  { platform: "telegram", accountId: "1", chatId: "42", userId: "42" },
  { platform: "feishu", accountId: "cli_example", chatId: "oc_chat", userId: "ou_example" },
];

function persistentState(capabilitiesFor: (id: string) => ImCapabilities) {
  let saved: State | undefined;
  return () =>
    createState({
      initialState: saved,
      capabilitiesFor,
      save: (snapshot) => {
        saved = stateSchema.parse(snapshot);
      },
      cwd: "/tmp",
      defaultAgent: "codex",
      availableAgents: ["codex"],
      agentLabel: (agent) => agent,
      permissionLabel: (_agent, mode) => mode ?? "default",
    });
}

for (const channel of channels) {
  const plugin = imPlugins.get(channel.platform);
  assert.ok(plugin);
  const capabilities = plugin.capabilities;

  test(`${channel.platform} checks the active page and receipt before switching sessions`, () => {
    const state = persistentState(() => capabilities)();
    state.accept(
      { channel, eventId: "open", content: { type: "command", name: "list", args: "" } },
      (row) => {
        const menu = state.openList(row.id, "session");
        assert.ok(menu);
        state.fillSessions(row.id, menu.id, 0, {
          sessions: [{ id: "first", label: "First" }],
          nextCursor: "next",
        });
        return undefined;
      },
    );
    const messageId = channel.platform === "feishu" ? "om_list" : 42;
    function display() {
      const reply = state.claimReply(channel, "priority");
      assert.ok(reply);
      const buttons = replyButtons(reply).flat();
      state.removeReply(reply.id, messageId);
      return buttons.map(({ data }) => {
        assert.ok(Buffer.byteLength(data) <= 64);
        const content = parseButton(data, messageId);
        assert.equal(content?.type, "menu");
        return content;
      });
    }
    function turn(content: IncomingMessage["content"], id: string, nextCursor: string | null) {
      state.accept({ channel, eventId: crypto.randomUUID(), content }, (row, action) => {
        assert.equal(action.type, "page");
        assert.equal(action.kind, "session");
        const query = state.turnListPage(row.id, action);
        assert.ok(query && typeof query !== "string");
        state.fillSessions(row.id, query.id, query.page, {
          sessions: [{ id, label: id }],
          nextCursor,
        });
        return undefined;
      });
      return display();
    }
    const [first, next] = display();
    assert.ok(first && next);
    const id = "second".repeat(50);
    const [second, back] = turn(next, id, null);
    assert.ok(second && back);
    for (const answer of ["next", "2", "0"]) {
      const reason = state.accept(
        { channel, eventId: crypto.randomUUID(), content: { ...second, answer } },
        () => assert.fail("option outside the displayed page"),
      );
      assert.match(reason ?? "", /Invalid/);
    }
    for (const content of [first, { ...second, messageId: "wrong" }]) {
      const reason = state.accept({ channel, eventId: crypto.randomUUID(), content }, () =>
        assert.fail("invalid selection"),
      );
      assert.match(reason ?? "", /expired/);
    }
    const result = state.accept(
      { channel, eventId: "current", content: second },
      (_row, action) => {
        assert.deepEqual(action, { type: "session", id });
        return "selected";
      },
    );
    assert.equal(result, "selected");

    // The same page and button position may now refer to a different session.
    const [updated] = turn(back, "new", "next");
    assert.ok(updated);
    assert.match(
      state.accept({ channel, eventId: "stale", content: first }, () =>
        assert.fail("stale button"),
      ) ?? "",
      /expired/,
    );
    state.accept({ channel, eventId: "updated", content: updated }, (_row, action) => {
      assert.deepEqual(action, { type: "session", id: "new" });
      return undefined;
    });
  });

  test(`${channel.platform} preserves menu message IDs and deduplicates updates across restarts`, () => {
    const load = persistentState(() => capabilities);
    let state = load();
    const request: IncomingMessage = {
      channel,
      eventId: "first",
      content: { type: "command", name: "permissions", args: "" },
    };
    state.accept(request, (row) => {
      state.openMenu(row.id, "permissions", [{ id: "default", label: "Default" }]);
      return undefined;
    });
    const reply = state.claimReply(channel, "priority");
    assert.ok(reply);
    const button = replyButtons(reply)[0]?.[0];
    assert.ok(button);
    const messageId = channel.platform === "feishu" ? "om_menu" : 10;
    state.removeReply(reply.id, messageId);

    state = load();
    state.accept(request, () => assert.fail("duplicate command reached the handler"));
    assert.equal(state.channelId({ ...channel, userId: "another-user" }), undefined);
    const content = parseButton(button.data, messageId);
    assert.equal(content?.type, "menu");
    const answer = state.accept({ channel, eventId: "second", content }, (row, selection) => {
      assert.equal(selection.type, "permissions");
      return state.chooseOption(row.id, selection);
    });
    assert.equal(answer, undefined);
    const saved = state.claimReply(channel, "priority");
    assert.equal(saved?.messageId, messageId);
    assert.match(saved.text, /Selected: Default/);
    assert.deepEqual(replyButtons(saved), []);
    state.removeReply(saved.id, messageId);
    assert.equal(state.claimReply(channel, "priority"), undefined);
    assert.match(
      state.accept({ channel, eventId: "again", content }, () => assert.fail("already applied")) ??
        "",
      /expired/,
    );
    state.accept({ channel, eventId: "next", content: { type: "text", text: "hello" } }, (row) => {
      assert.equal(row.permissionMode, "default");
      return undefined;
    });
  });
}

test("a text-only channel can answer an approval and receive its final task result", () => {
  const state = persistentState(() => ({
    markdownLimit: 2000,
    attachments: "none",
    choices: "none",
    editMessages: false,
  }))();
  const channel = { platform: "text", accountId: "bot", userId: "owner", chatId: "chat" };
  state.accept({ channel, eventId: "1", content: { type: "text", text: "task" } }, (row) => {
    state.createTask(row, "task");
    return undefined;
  });
  const task = state.claimTask(channel, new Set());
  assert.ok(task);
  state.markRunning(task.id, "run");
  state.setDraft(task.id, [{ id: "segment", text: "working" }]);
  assert.deepEqual(state.pendingDrafts(channel), []);
  const request = crypto.randomUUID();
  state.addInteraction(task.id, {
    id: request,
    kind: "approval",
    blocking: true,
    expiresAt: null,
    text: "Run this task?",
    choices: [{ id: "yes", label: "Yes" }],
    questions: [],
  });
  const prompt = state.claimReply(channel, "priority");
  assert.ok(prompt);
  assert.deepEqual(replyButtons(prompt), []);
  assert.match(prompt.text, /1\. Yes/);
  state.removeReply(prompt.id, "prompt");
  const answer = { type: "text", text: "1", replyToMessageId: "prompt" } as const;
  assert.match(state.answerInteraction(task.channelId, answer) ?? "", /Saved/);
  assert.deepEqual(state.claimInteraction(task.id)?.answer, { decision: "yes" });
  state.closeInteraction(request, "Submitted.");
  const closed = state.claimReply(channel, "priority");
  assert.ok(closed);
  assert.equal(closed.messageId, undefined);
  state.removeReply(closed.id, "closed");
  assert.equal(state.claimReply(channel, "priority"), undefined);
  state.finishTask(task.id, {
    status: "completed",
    text: "done",
    attachments: [{ name: "report.txt", path: "/tmp/report.txt", kind: "file" }],
  });
  assert.match(state.claimReply(channel, "text")?.text ?? "", /done[\s\S]+report\.txt/);
  assert.equal(state.claimReply(channel, "attachment"), undefined);
});

for (const channel of channels) {
  test(`${channel.platform} silently delivers a file and preserves its actual receipt`, () => {
    const load = persistentState(() => {
      const plugin = imPlugins.get(channel.platform);
      assert.ok(plugin);
      return plugin.capabilities;
    });
    let state = load();
    const file = { name: "avatar.png", path: "/tmp/avatar.png", kind: "file" } as const;
    state.accept(
      { channel, eventId: "1", content: { type: "text", text: "send the original" } },
      (row) => {
        state.createTask(row, "send the original");
        return undefined;
      },
    );
    const task = state.claimTask(channel, new Set());
    assert.ok(task);
    state.recordSession(task.id, "session");
    state.markRunning(task.id, "turn");
    state.finishTask(task.id, { status: "completed", text: "", attachments: [file] });
    assert.equal(state.claimReply(channel, "text"), undefined);
    assert.equal(state.claimReply(channel, "priority"), undefined);
    const queued = state.claimReply(channel, "attachment");
    assert.ok(queued);
    state.retryReply(queued.id, 0);
    state = load();
    state.recoverTasks();
    assert.match(state.fileDeliverySummary(task.channelId, "codex", "session", "turn"), /待发送/);
    const retry = state.claimReply(channel, "attachment");
    assert.ok(retry);
    const msg = channel.platform === "telegram" ? 2660 : "om_file";
    state.removeReply(retry.id, msg);
    state = load();
    assert.match(
      state.fileDeliverySummary(task.channelId, "codex", "session", "turn"),
      new RegExp(`已发送.*${msg}`),
    );
    assert.equal(state.fileDeliverySummary(task.channelId, "codex", "other", "turn"), "");
    assert.equal(state.claimReply(channel, "attachment"), undefined);
    assert.equal(state.claimReply(channel, "priority"), undefined);
    assert.equal(state.claimReply(channel, "text"), undefined);
  });
}

test("an interrupted upload updates the original result once and is not uploaded again", () => {
  const channel = channels[0];
  assert.ok(channel);
  const load = persistentState(() => {
    const plugin = imPlugins.get(channel.platform);
    assert.ok(plugin);
    return plugin.capabilities;
  });
  let state = load();
  state.accept({ channel, eventId: "1", content: { type: "text", text: "export" } }, (row) => {
    state.createTask(row, "export");
    return undefined;
  });
  const task = state.claimTask(channel, new Set());
  assert.ok(task);
  state.recordSession(task.id, "s");
  state.markRunning(task.id, "r");
  state.finishTask(task.id, {
    status: "completed",
    text: "Your report",
    attachments: [{ kind: "file", name: "result.txt", path: "/tmp/result.txt" }],
  });
  const text = state.claimReply(channel, "text");
  assert.ok(text);
  state.removeReply(text.id, 2659);
  assert.ok(state.claimReply(channel, "attachment"));
  state = load();
  state.recoverTasks();
  state.recoverTasks();
  assert.equal(state.claimReply(channel, "attachment"), undefined);
  const edit = state.claimReply(channel, "priority");
  assert.ok(edit);
  assert.equal(edit.messageId, 2659);
  assert.match(edit.text, /Your report[\s\S]+发送结果未确认/);
  state.removeReply(edit.id, 2659);
  assert.equal(state.claimReply(channel, "priority"), undefined);
  assert.match(state.fileDeliverySummary(task.channelId, "codex", "s", "r"), /发送结果未确认/);
});
