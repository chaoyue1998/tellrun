import assert from "node:assert/strict";
import test from "node:test";
import { type State, stateSchema } from "../src/core/schema.js";
import { createState } from "../src/core/state.js";
import type { ChannelIdentity, ImCapabilities, IncomingMessage } from "../src/core/types.js";
import { deliveryReceipt, parseButton, replyButtons } from "../src/im/buttons.js";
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
  test(`${channel.platform} preserves menu message IDs and deduplicates updates across restarts`, () => {
    const load = persistentState((id) => {
      const plugin = imPlugins.get(id);
      assert.ok(plugin);
      return plugin.capabilities;
    });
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
    state.removeReply(reply.id, deliveryReceipt(reply, messageId));

    state = load();
    state.accept(request, () => assert.fail("duplicate command reached the handler"));
    assert.equal(state.channelId({ ...channel, userId: "another-user" }), undefined);
    const content = parseButton(button.data, messageId);
    assert.ok(content?.type === "permissions");
    const answer = state.accept({ channel, eventId: "second", content }, (row) =>
      state.chooseOption(row.id, content),
    );
    assert.equal(answer, "Permission mode saved.");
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
    buttons: false,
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
  state.removeReply(prompt.id, deliveryReceipt(prompt, "prompt"));
  const answer = { type: "text", text: "1", replyToMessageId: "prompt" } as const;
  assert.match(state.answerInteraction(task.channelId, answer) ?? "", /Saved/);
  assert.deepEqual(state.claimInteraction(task.id)?.answer, { decision: "yes" });
  state.closeInteraction(request, "Submitted.");
  const closed = state.claimReply(channel, "priority");
  assert.ok(closed);
  assert.equal(closed.messageId, undefined);
  state.removeReply(closed.id, deliveryReceipt(closed, "closed"));
  assert.equal(state.claimReply(channel, "priority"), undefined);
  state.finishTask(task.id, {
    status: "completed",
    text: "done",
    attachments: [{ name: "report.txt", path: "/tmp/report.txt", kind: "file" }],
  });
  assert.match(state.claimReply(channel, "text")?.text ?? "", /done[\s\S]+report\.txt/);
  assert.equal(state.claimReply(channel, "attachment"), undefined);
});
