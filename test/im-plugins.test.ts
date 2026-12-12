import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { z } from "zod";
import { loadConfig } from "../src/config.js";
import { stateSchema } from "../src/core/schema.js";
import { createState } from "../src/core/state.js";
import { deliverReplies } from "../src/im/delivery.js";
import { createImRegistry, defineImPlugin } from "../src/im/plugin.js";
import { imPlugins } from "../src/im/registry.js";
import { startImPlugins } from "../src/im/runtime.js";
import { createLogger } from "../src/logger.js";

const schema = z.strictObject({ key: z.string().min(1), region: z.string().default("local") });
const example = {
  id: "example",
  label: "Example",
  schema,
  capabilities: { markdownLimit: 1000, attachments: "none", choices: "none", editMessages: false },
  secretFields: ["key", "EXAMPLE_KEY"],
  envPrefix: "EXAMPLE_",
  readEnv: (env: NodeJS.ProcessEnv) =>
    env.EXAMPLE_KEY === undefined ? {} : { key: env.EXAMPLE_KEY },
  configure: async (current?: unknown) => schema.parse(current),
} as const;

function makeState(plugins: typeof imPlugins) {
  return createState({
    cwd: process.cwd(),
    capabilitiesFor: (id) => {
      const plugin = plugins.get(id);
      assert.ok(plugin);
      return plugin.capabilities;
    },
    initialState: undefined,
    save: (snapshot) => stateSchema.parse(snapshot),
    defaultAgent: "codex",
    availableAgents: ["codex"],
    agentLabel: (id) => id,
    permissionLabel: (_id, mode) => mode ?? "default",
  });
}

test("a registered IM loads its own config and exchanges messages through the common runtime", async (t) => {
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const lifecycle: string[] = [];
  const channel = { platform: "example", accountId: "bot", userId: "owner", chatId: "chat" };
  const plugin = defineImPlugin({
    ...example,
    createConnection(config, { handleMessage }) {
      assert.deepEqual(config, { key: "from-env", region: "local" });
      return {
        initialize: async () => channel,
        prepareAttachments: async () => [],
        async start() {
          await handleMessage({ channel, eventId: "1", content: { type: "text", text: "ping" } });
          await stopped.promise;
        },
        async deliver(reply) {
          assert.equal(reply.chatId, channel.chatId);
          assert.equal(reply.text, "pong");
          started.resolve();
          return 1;
        },
        stop() {
          lifecycle.push("stop");
          stopped.resolve();
        },
      };
    },
  });
  const plugins = createImRegistry([...imPlugins.values(), plugin]);
  const dir = mkdtempSync(join(tmpdir(), "tellrun-im-plugin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ agents: { codex: { path: "codex" } } }));
  const env = { TELLRUN_IMS: "example", EXAMPLE_KEY: "from-env" };
  assert.throws(() => loadConfig(env, path), /enabledIms/);
  assert.throws(() => loadConfig({ ...env, EXAMPLE_KEY: "" }, path, plugins), /example/);
  const config = loadConfig(env, path, plugins);
  assert.deepEqual(config.enabledIms, ["example"]);

  const state = makeState(plugins);
  const runtime = startImPlugins({
    plugins,
    config,
    state,
    logger: createLogger(),
    onReady: async (label) => {
      lifecycle.push(`ready ${label}`);
    },
    relay: {
      addSource: (source) => lifecycle.push(`add ${source.platform}`),
      removeSource: (source) => lifecycle.push(`remove ${source.platform}`),
      handleMessage: async (message) =>
        state.accept(message, () => {
          assert.deepEqual(message.channel, channel);
          assert.deepEqual(message.content, { type: "text", text: "ping" });
          return "pong";
        }),
    },
  });
  try {
    await Promise.race([started.promise, runtime.done]);
    assert.deepEqual(lifecycle, ["add example", "ready Example"]);
  } finally {
    runtime.stop();
    await runtime.done;
  }
  assert.deepEqual(lifecycle, ["add example", "ready Example", "stop", "remove example"]);
});

test("a rate-limited delivery is retained for its source while another source delivers", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const state = makeState(imPlugins);
  const telegram = { platform: "telegram", chatId: "1", accountId: "bot", userId: "owner" };
  const feishu = { ...telegram, platform: "feishu" };
  const logger = createLogger();
  logger.level = "silent";
  for (const channel of [telegram, feishu])
    state.accept(
      { channel, eventId: "1", content: { type: "text", text: "ping" } },
      () => channel.platform,
    );
  const limited = new AbortController();
  await deliverReplies(
    "priority",
    telegram,
    {
      async deliver() {
        throw new Error("rate limited");
      },
      classifyDeliveryError: () => ({
        kind: "retry",
        code: 429,
        rateLimited: true,
        retryAfterSeconds: 7,
      }),
    },
    {
      ...state,
      retryReply(...args) {
        state.retryReply(...args);
        limited.abort();
      },
    },
    logger,
    limited.signal,
  );
  assert.equal(state.replyRetryAt(telegram), 17_000);
  assert.equal(state.claimReply(telegram, "priority"), undefined);
  for (const channel of [feishu, telegram]) {
    if (channel === telegram) t.mock.timers.tick(7_000);
    const sent = new AbortController();
    await deliverReplies(
      "priority",
      channel,
      {
        async deliver(reply) {
          assert.equal(reply.text, channel.platform);
          sent.abort();
          return 1;
        },
      },
      state,
      logger,
      sent.signal,
    );
    assert.equal(state.claimReply(channel, "priority"), undefined);
  }
});

test("in-flight delivery outcomes are recorded even after shutdown starts", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const channel = { platform: "telegram", chatId: "1", accountId: "bot", userId: "owner" };
  const logger = createLogger();
  logger.level = "silent";
  for (const failure of [
    { kind: "permanent", code: 400 },
    { kind: "retry", code: 429, retryAfterSeconds: 20, rateLimited: true },
    undefined,
  ] as const) {
    const state = makeState(imPlugins);
    state.accept({ channel, eventId: "1", content: { type: "text", text: "ping" } }, () => "reply");
    const shutdown = new AbortController();
    const response = Promise.withResolvers<number>();
    const sending = deliverReplies(
      "priority",
      channel,
      {
        deliver: () => response.promise,
        classifyDeliveryError: () => failure,
      },
      state,
      logger,
      shutdown.signal,
    );
    shutdown.abort();
    response.reject(new Error("send interrupted or rejected"));
    await sending;
    assert.equal(state.replyRetryAt(channel), failure?.kind === "retry" ? 30_000 : 0);
    if (failure?.kind === "retry") {
      assert.equal(state.claimReply(channel, "priority"), undefined);
      t.mock.timers.tick(20_000);
    }
    assert.equal(
      state.claimReply(channel, "priority")?.text,
      failure?.kind === "permanent" ? undefined : "reply",
    );
  }
});

test("a rejected attachment leaves one failure notice and a failed receipt write escapes the adapter", async () => {
  const state = makeState(imPlugins);
  const channel = { platform: "feishu", chatId: "chat", accountId: "bot", userId: "owner" };
  state.accept({ channel, eventId: "1", content: { type: "text", text: "task" } }, (row) => {
    state.createTask(row, "task");
    return undefined;
  });
  const task = state.claimTask(channel, new Set());
  assert.ok(task);
  state.finishTask(task.id, {
    status: "completed",
    text: "done",
    attachments: [{ name: "report.txt", path: "/tmp/report.txt", kind: "file" }],
  });
  const finalText = state.claimReply(channel, "text");
  assert.ok(finalText);
  state.removeReply(finalText.id);
  const rejected = new AbortController();
  const logger = createLogger();
  logger.level = "silent";
  await deliverReplies(
    "attachment",
    channel,
    {
      async deliver(reply) {
        assert.equal(reply.attachment?.name, "report.txt");
        throw new Error("unavailable");
      },
      classifyDeliveryError: () => ({
        kind: "permanent",
        code: "attachment",
        attachmentError: "unavailable",
      }),
    },
    {
      ...state,
      removeReply(...args) {
        state.removeReply(...args);
        rejected.abort();
      },
    },
    logger,
    rejected.signal,
  );
  assert.equal(state.claimReply(channel, "attachment"), undefined);
  const storageFailure = new Error("state write failed");
  await assert.rejects(
    deliverReplies(
      "priority",
      channel,
      {
        async deliver(reply) {
          assert.match(reply.text, /report\.txt\nunavailable$/);
          return "notice";
        },
        classifyDeliveryError: () => assert.fail("a storage error is not a transport failure"),
      },
      {
        ...state,
        removeReply() {
          throw storageFailure;
        },
      },
      logger,
      new AbortController().signal,
    ),
    (error) => error === storageFailure,
  );
});
