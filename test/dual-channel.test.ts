import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createRelayService } from "../src/core/relay.js";
import { stateSchema } from "../src/core/schema.js";
import { createState } from "../src/core/state.js";
import type { Agent, ChannelIdentity, IncomingMessage } from "../src/core/types.js";
import { imPlugins } from "../src/im/registry.js";

const telegram = { platform: "telegram", accountId: "1", userId: "42", chatId: "42" };
const feishu = { platform: "feishu", accountId: "cli_test", userId: "ou_test", chatId: "oc_test" };

function newState() {
  return createState({
    capabilitiesFor: (platform) => {
      const plugin = imPlugins.get(platform);
      assert.ok(plugin);
      return plugin.capabilities;
    },
    initialState: undefined,
    save: (snapshot) => {
      stateSchema.parse(snapshot);
    },
    cwd: process.cwd(),
    defaultAgent: "codex",
    availableAgents: ["codex"],
    agentLabel: (id) => id,
    permissionLabel: (_id, mode) => mode ?? "default",
  });
}

test("two chats can select the same session while the originating chat retains task control", async () => {
  const state = newState();
  const unexpected = () => assert.fail("unexpected agent or service operation");
  const agent: Agent = {
    name: "Codex",
    version: "test",
    permissionModes: [],
    listSessions: unexpected,
    listDirectories: unexpected,
    createSession: unexpected,
    readSession: unexpected,
    readLastResult: unexpected,
    listModels: unexpected,
    describeModel: unexpected,
    run: unexpected,
    respond: unexpected,
    steer: unexpected,
    interrupt: unexpected,
    disconnect: unexpected,
  };
  let restarts = 0;
  let updateChecks = 0;
  const relay = createRelayService({
    state,
    imStatuses: () => [],
    agents: {
      defaultId: "codex",
      list: () => [],
      has: () => true,
      get: () => agent,
      resolve: () => agent,
      all: () => [agent],
    },
    updates: {
      version: "test",
      check: unexpected,
      upgrade: async () => {
        updateChecks++;
        return { status: "up-to-date", current: "test" };
      },
    },
    restart: () => {
      restarts++;
    },
  });
  const send = (channel: ChannelIdentity, content: IncomingMessage["content"]) =>
    relay.handleMessage({ channel, eventId: randomUUID(), content });
  for (const channel of [telegram, feishu]) {
    relay.addSource(channel, unexpected);
    state.accept(
      { channel, eventId: "open", content: { type: "session", id: "shared" } },
      (row) => {
        state.setSession(row.id, row.cwd, { id: "shared" });
        return undefined;
      },
    );
  }
  await send(telegram, { type: "text", text: "first" });
  const task = state.claimTask(telegram, new Set());
  assert.ok(task);
  state.markRunning(task.id, "run");
  const requestId = randomUUID();
  state.addInteraction(task.id, {
    id: requestId,
    kind: "approval",
    text: "Approve?",
    expiresAt: null,
    blocking: true,
    choices: [{ id: "yes", label: "Yes" }],
    questions: [],
  });
  const approval = state.claimReply(telegram, "priority");
  assert.ok(approval);
  state.removeReply(approval.id, { messageId: 1, text: approval.text, interactionId: requestId });
  const contents: IncomingMessage["content"][] = [
    { type: "text", text: "extra instructions" },
    {
      type: "attachments",
      text: "check this",
      attachments: [{ id: randomUUID(), fileId: "file", kind: "file", size: 1, name: "note" }],
    },
    { type: "command", name: "interrupt", args: "" },
  ];
  for (const content of contents)
    assert.match((await send(feishu, content)) ?? "", /busy in another chat/);
  assert.equal(
    await send(feishu, {
      type: "interaction",
      id: requestId,
      action: "approval",
      optionIndex: 0,
      messageId: 1,
    }),
    "Request expired.",
  );
  assert.equal(state.claimInteraction(task.id), undefined);
  assert.equal(state.claimTaskInput(task.id), undefined);
  assert.equal(state.activeTasks().length, 1);
  await send(feishu, { type: "command", name: "restart", args: "" });
  assert.equal(restarts, 1);
  assert.match(
    (await send(feishu, { type: "command", name: "update", args: "" })) ?? "",
    /wait for all tasks to finish/i,
  );
  assert.equal(updateChecks, 0);
  assert.match(
    (await send(telegram, {
      type: "interaction",
      id: requestId,
      action: "approval",
      optionIndex: 0,
      messageId: 1,
    })) ?? "",
    /Saved/,
  );
  assert.deepEqual(state.claimInteraction(task.id)?.answer, { decision: "yes" });
  await send(telegram, { type: "text", text: "allowed" });
  assert.equal(state.claimTaskInput(task.id)?.text, "allowed");

  state.finishTask(task.id, { status: "completed", text: "done" });
  await send(feishu, { type: "text", text: "next turn" });
  relay.removeSource(feishu);
  await send(telegram, { type: "command", name: "update", args: "" });
  assert.equal(updateChecks, 1);
  assert.equal(state.claimTask(feishu, new Set())?.prompt, "next turn");
});
