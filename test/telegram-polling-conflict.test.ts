import assert from "node:assert/strict";
import test from "node:test";
import { Api, GrammyError, HttpError } from "grammy";
import type { Logger } from "pino";
import { createState } from "../src/core/state.js";
import { createTelegramConnection } from "../src/im/plugins/telegram/connection.js";
import { imPlugins } from "../src/im/registry.js";

function makeConflictError(description: string) {
  return new GrammyError(
    description,
    {
      ok: false,
      error_code: 409,
      description,
    },
    "getUpdates",
    {},
  );
}

function createCapturingLogger() {
  const entries: {
    level: "info" | "warn" | "error";
    payload?: Record<string, unknown>;
    msg: string;
  }[] = [];
  const record = (level: "info" | "warn" | "error") => (first: unknown, second?: string) => {
    if (typeof first === "string") entries.push({ level, msg: first });
    else
      entries.push({
        level,
        payload: first as Record<string, unknown>,
        msg: second ?? "",
      });
  };
  const logger = {
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
  } as unknown as Logger;
  return { logger, entries };
}

function mockTelegramInit(t: test.TestContext, webhookUrl = () => "") {
  t.mock.method(Api.prototype, "getMe", async () => ({
    id: 555,
    is_bot: true,
    first_name: "Fixture",
    username: "fixture_bot",
  }));
  t.mock.method(Api.prototype, "getWebhookInfo", async () => ({ url: webhookUrl() }));
  for (const method of ["setMyCommands", "setChatMenuButton", "sendChatAction"] as const)
    t.mock.method(Api.prototype, method, async () => true);
}

function makeTelegramContext(
  logger: Logger,
  statuses: { state: string; detail?: string }[],
  onMessage?: (text: string) => void,
) {
  const plugin = imPlugins.get("telegram");
  assert.ok(plugin);
  const state = createState({
    cwd: process.cwd(),
    initialState: undefined,
    save() {},
    defaultAgent: "codex",
    availableAgents: ["codex"],
    agentLabel: (id) => id,
    permissionLabel: () => "default",
    capabilitiesFor: () => plugin.capabilities,
  });
  return {
    state,
    logger,
    capabilities: plugin.capabilities,
    reportStatus(state: string, detail?: string) {
      statuses.push(detail ? { state, detail } : { state });
    },
    async handleMessage(message: { content: { type: string; text?: string } }) {
      if (message.content.type === "text" && message.content.text)
        onMessage?.(message.content.text);
      return undefined;
    },
  };
}

test("transient Telegram 409 polling conflict retries and recovers without stopping polling", async (t) => {
  mockTelegramInit(t);
  const { logger, entries } = createCapturingLogger();
  const statuses: { state: string; detail?: string }[] = [];
  const received: string[] = [];
  const recovered = Promise.withResolvers<void>();
  const pollingEnded = Promise.withResolvers<void>();
  let calls = 0;

  t.mock.method(Api.prototype, "getUpdates", async () => {
    calls += 1;
    if (calls === 1 || calls === 2)
      throw makeConflictError(
        "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
      );
    if (calls === 3) {
      return [
        {
          update_id: 10,
          message: {
            message_id: 1,
            date: 1,
            text: "after-transient-409",
            chat: { type: "private", id: 44, first_name: "Owner" },
            from: { id: 44, is_bot: false, first_name: "Owner" },
          },
        },
      ];
    }
    recovered.resolve();
    await pollingEnded.promise;
    return [];
  });

  const connection = createTelegramConnection(
    { token: "555:test", ownerId: 44 },
    makeTelegramContext(logger, statuses, (text) => received.push(text)),
    { pollingConflictRetryDelaysMs: [5, 10, 15] },
  );
  await connection.initialize();
  const running = connection.start();
  try {
    await recovered.promise;
  } finally {
    pollingEnded.resolve();
    await connection.stop();
    await running;
  }

  assert.deepEqual(received, ["after-transient-409"]);
  const warnings = entries.filter((entry) => entry.level === "warn");
  assert.equal(warnings.length, 2);
  assert.equal(warnings[0]?.payload?.conflictType, "polling");
  assert.equal(warnings[0]?.payload?.attempt, 1);
  assert.equal(warnings[1]?.payload?.attempt, 2);
  assert.equal(
    entries.some((entry) => entry.level === "error"),
    false,
  );
  assert.deepEqual(statuses, [
    { state: "reconnecting" },
    { state: "reconnecting" },
    { state: "online" },
  ]);
});

test("persistent Telegram 409 polling conflict stops after bounded retries", async (t) => {
  mockTelegramInit(t);
  const { logger, entries } = createCapturingLogger();
  const statuses: { state: string; detail?: string }[] = [];
  let calls = 0;

  t.mock.method(Api.prototype, "getUpdates", async () => {
    calls += 1;
    throw makeConflictError(
      "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running",
    );
  });

  const connection = createTelegramConnection(
    { token: "555:test", ownerId: 44 },
    makeTelegramContext(logger, statuses),
    { pollingConflictRetryDelaysMs: [5, 10] },
  );
  await connection.initialize();
  await connection.start();
  await connection.stop();

  assert.equal(calls, 3);
  const warnings = entries.filter((entry) => entry.level === "warn");
  assert.equal(warnings.length, 2);
  const errors = entries.filter((entry) => entry.level === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.payload?.errorCode, 409);
  assert.equal(errors[0]?.payload?.conflictType, "polling");
  assert.deepEqual(statuses.at(-1), { state: "stopped", detail: "polling conflict" });
});

test("Telegram retries a webhook conflict until it confirms a configured webhook", async (t) => {
  let calls = 0;
  mockTelegramInit(t, () => (calls >= 2 ? "https://example.com/webhook" : ""));
  const { logger, entries } = createCapturingLogger();
  const statuses: { state: string; detail?: string }[] = [];

  t.mock.method(Api.prototype, "getUpdates", async () => {
    calls += 1;
    throw makeConflictError(
      "Conflict: can't use getUpdates method while webhook is active; use deleteWebhook to delete the webhook first",
    );
  });

  const connection = createTelegramConnection(
    { token: "555:test", ownerId: 44 },
    makeTelegramContext(logger, statuses),
    { pollingConflictRetryDelaysMs: [5, 10, 15] },
  );
  await connection.initialize();
  await connection.start();
  await connection.stop();

  assert.equal(calls, 2);
  assert.equal(entries.filter((entry) => entry.level === "warn").length, 1);
  const errors = entries.filter((entry) => entry.level === "error");
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.payload?.errorCode, 409);
  assert.equal(errors[0]?.payload?.conflictType, "webhook");
  assert.deepEqual(statuses.at(-1), { state: "stopped", detail: "webhook conflict" });
});

test("a rejected webhook setup lets Telegram resume polling", async (t) => {
  let calls = 0;
  mockTelegramInit(t, () => (calls === 2 ? "https://example.com/pending" : ""));
  const { logger } = createCapturingLogger();
  const statuses: { state: string; detail?: string }[] = [];
  const connection = createTelegramConnection(
    { token: "555:test", ownerId: 44 },
    makeTelegramContext(logger, statuses),
    { pollingConflictRetryDelaysMs: [1, 2] },
  );
  t.mock.method(Api.prototype, "getUpdates", async () => {
    calls++;
    if (calls === 1) throw makeConflictError("Conflict: terminated by setWebhook request");
    if (calls === 2)
      throw makeConflictError("Conflict: can't use getUpdates method while webhook is active");
    if (calls === 4) await connection.stop();
    return [];
  });
  await connection.initialize();
  await connection.start();
  await connection.stop();
  assert.equal(calls, 4);
  assert.deepEqual(statuses.at(-1), { state: "online" });
});

for (const stableMs of [59_999, 60_000]) {
  test(`Telegram polling conflict budget after ${stableMs} ms of healthy polls`, async (t) => {
    mockTelegramInit(t);
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const { logger, entries } = createCapturingLogger();
    const connection = createTelegramConnection(
      { token: "555:test", ownerId: 44 },
      makeTelegramContext(logger, []),
      { pollingConflictRetryDelaysMs: [1, 2] },
    );
    let calls = 0;
    t.mock.method(Api.prototype, "getUpdates", async () => {
      calls++;
      if (calls === 2) return [];
      if (calls === 3) {
        now += stableMs;
        return [];
      }
      throw makeConflictError("Conflict: terminated by other getUpdates request");
    });
    await connection.initialize();
    await connection.start();
    await connection.stop();
    const attempts = entries
      .filter((entry) => entry.level === "warn")
      .map((entry) => entry.payload?.attempt);
    assert.deepEqual(attempts, stableMs < 60_000 ? [1, 2] : [1, 1, 2]);
  });
}

test("Telegram HttpError retry logs safe cause type and socket error code", async (t) => {
  mockTelegramInit(t);
  const { logger, entries } = createCapturingLogger();
  const statuses: { state: string; detail?: string }[] = [];
  const restored = Promise.withResolvers<void>();
  const pollingEnded = Promise.withResolvers<void>();
  let calls = 0;

  t.mock.method(Api.prototype, "getUpdates", async () => {
    calls += 1;
    if (calls === 1) {
      const cause = Object.assign(
        new Error("request to https://api.telegram.org/bot555:test/getUpdates failed"),
        {
          name: "FetchError",
          code: "ECONNRESET",
        },
      );
      throw new HttpError("Network request failed", cause);
    }
    restored.resolve();
    await pollingEnded.promise;
    return [];
  });

  const connection = createTelegramConnection(
    { token: "555:test", ownerId: 44 },
    makeTelegramContext(logger, statuses),
    { pollingConflictRetryDelaysMs: [5] },
  );
  await connection.initialize();
  const running = connection.start();
  try {
    await restored.promise;
  } finally {
    pollingEnded.resolve();
    await connection.stop();
    await running;
  }

  const warning = entries.find((entry) => entry.level === "warn");
  assert.ok(warning);
  assert.equal(warning.payload?.errorType, "HttpError");
  assert.equal(warning.payload?.causeType, "FetchError");
  assert.equal(warning.payload?.errorCode, "ECONNRESET");
  assert.doesNotMatch(JSON.stringify(warning), /555:test/);
});
