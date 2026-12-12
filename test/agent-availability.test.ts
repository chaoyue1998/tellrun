import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";
import { createAgentRegistry } from "../src/agents/index.js";
import type { Config } from "../src/config.js";
import { createRelayService } from "../src/core/relay.js";
import { type State, stateSchema } from "../src/core/schema.js";
import { createState } from "../src/core/state.js";
import type { IncomingMessage } from "../src/core/types.js";

const missing = join(tmpdir(), `tellrun-missing-cli-${randomUUID()}`);
const config: Config = {
  defaultAgent: "agy",
  agents: { codex: { path: missing }, agy: { path: process.execPath } },
  enabledIms: ["telegram", "feishu"],
  im: {},
};

test("a failed non-default CLI is reported without blocking a healthy agent", async () => {
  const agents = await createAgentRegistry(config);
  assert.equal(agents.resolve().name, "Antigravity");
  assert.equal(agents.resolve().unavailableReason, undefined);
  assert.match(agents.resolve("codex").unavailableReason ?? "", /executable not found/);
  assert.match(agents.list().find(({ id }) => id === "codex")?.label ?? "", /unavailable/);
});

test("startup reports each failed CLI when no configured agent can run", async () => {
  await assert.rejects(
    createAgentRegistry({
      ...config,
      agents: { codex: { path: missing }, agy: { path: missing } },
    }),
    /No coding agent is available.*Codex.*Antigravity/,
  );
});

test("an unavailable default keeps its session until an explicit switch on each IM", async () => {
  const agents = await createAgentRegistry({ ...config, defaultAgent: "codex" });
  const recovered = Promise.withResolvers<void>();
  let saved: State | undefined;
  const state = createState({
    cwd: process.cwd(),
    defaultAgent: agents.defaultId,
    availableAgents: agents.list().map(({ id }) => id),
    initialState: undefined,
    save: (snapshot) => {
      saved = stateSchema.parse(snapshot);
      if (saved.tasks.some((task) => task.status === "interrupted")) recovered.resolve();
    },
    agentLabel: (id) => agents.resolve(id).name,
    permissionLabel: (_id, mode) => mode ?? "default",
    capabilitiesFor: () => ({
      markdownLimit: 1000,
      choices: "none",
      attachments: "none",
      editMessages: false,
    }),
  });
  const channels = config.enabledIms.map((platform) => ({
    platform,
    accountId: "bot",
    userId: "owner",
    chatId: "chat",
  }));
  for (const channel of channels) {
    state.accept(
      { channel, eventId: "before-restart", content: { type: "text", text: "old" } },
      (row) => {
        state.setSession(row.id, row.cwd, { id: `saved-${channel.platform}` });
        if (channel.platform === "telegram") state.createTask(row, "already running");
        return undefined;
      },
    );
  }
  const telegram = channels[0];
  assert.ok(telegram);
  const original = state.claimTask(telegram, new Set());
  assert.ok(original);
  state.markRunning(original.id, "old-codex-run");
  const unexpected = () => assert.fail("Unexpected operation");
  const relay = createRelayService({
    state,
    agents,
    updates: { version: "test", check: unexpected, upgrade: unexpected },
    restart: undefined,
    imStatuses: () => [],
  });
  relay.addSource(telegram, unexpected);
  const running = relay.run();
  try {
    await Promise.race([recovered.promise, running, setTimeout(2_000, undefined, { ref: false })]);
    assert.equal(saved?.tasks[0]?.status, "interrupted");
    assert.equal(saved?.tasks[0]?.agent, "codex");
    relay.removeSource(telegram);
    for (const channel of channels) {
      const send = (content: IncomingMessage["content"]) =>
        relay.handleMessage({ channel, eventId: randomUUID(), content });
      const help = await send({ type: "command", name: "help", args: "" });
      assert.match(help ?? "", /Codex is unavailable/);
      assert.match(help ?? "", /Switch coding agent \(agy\)/);
      assert.match(
        (await send({ type: "text", text: "task" })) ?? "",
        /Codex is unavailable.*\/agent/,
      );
      assert.equal(state.activeTasks().length, 0);
      const selection = () => saved?.channels.find((row) => row.platform === channel.platform);
      assert.equal(selection()?.sessionId, `saved-${channel.platform}`);
      assert.match(
        (await send({ type: "command", name: "agent", args: "agy" })) ?? "",
        /Antigravity/,
      );
      assert.match(
        (await send({ type: "command", name: "agent", args: "codex" })) ?? "",
        /unavailable/,
      );
      assert.equal(selection()?.agent, "agy");
      assert.equal(selection()?.sessionId, null);
      assert.equal(selection()?.agentStates.codex?.sessionId, `saved-${channel.platform}`);
      await send({ type: "text", text: "new task" });
      const task = state.claimTask(channel, new Set());
      assert.ok(task);
      assert.equal(task.agent, "agy");
      assert.equal(task.sessionId, null);
      state.finishTask(task.id, { status: "completed", text: "done" });
    }
  } finally {
    relay.stop();
    await running;
  }
});
