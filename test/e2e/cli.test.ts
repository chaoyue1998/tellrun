import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { telegram, weixin } from "./messaging.js";
import { cli, sandbox } from "./sandbox.js";

test("run rejects malformed configuration without overwriting it or printing credentials", async (t) => {
  const { dir, run } = sandbox(t);
  const path = join(dir, "config.json");
  const invalid = `{"im":${JSON.stringify({ weixin, telegram })},`;
  writeFileSync(path, invalid);
  await run().failure(/config\.json.*tellrun setup/i);
  assert.equal(readFileSync(path, "utf8"), invalid);
});

test("run reports a missing agent with an actionable configuration hint", async (t) => {
  const { dir, run, home } = sandbox(t);
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      agents: { codex: { path: join(home, "missing") } },
      enabledIms: ["weixin"],
      im: { weixin },
    }),
  );
  await run().failure(/Codex.*executable not found.*CODEX_PATH/i);
});

test("a second instance cannot take over a running bot", async (t) => {
  const app = sandbox(t);
  const { im, service } = await app.start();
  await im.tg("/help", /\/agent/);
  await app.run(im.port).failure(/another Tellrun instance/i);
  await im.tg("still running", /Codex reply for still running/);
  await service.stop();
});

test("terminal help, command help and version are available before setup", (t) => {
  const { home } = sandbox(t);
  const command = (...args: string[]) =>
    execFileSync(process.execPath, [cli, ...args], {
      cwd: home,
      env: { HOME: home },
      encoding: "utf8",
    });
  assert.match(command("--help"), /setup[\s\S]*run/);
  assert.match(command("help", "logs"), /--follow/);
  assert.equal(command("logs", "-h"), command("logs", "--help"));
  assert.match(command("--version"), /^\d+\.\d+\.\d+/);
  assert.equal(command("-V"), command("--version"));
});

test("first-time Telegram setup in a terminal can save credentials and receive the first task", async (t) => {
  const app = sandbox(t);
  const { im } = await app.fixtures();
  // Allocate a pseudo-terminal so the wizard receives real keystrokes.
  const [program, ...args] =
    process.platform === "darwin"
      ? ([
          "/usr/bin/expect",
          "-c",
          "set stty_init {rows 32 columns 120}; spawn -noecho $env(NODE) $env(CLI) setup; interact",
        ] as const)
      : ([
          "/usr/bin/script",
          "-qec",
          '/usr/bin/stty rows 32 cols 120; exec "$NODE" "$CLI" setup',
          "/dev/null",
        ] as const);
  const wizard = spawn(program, args, {
    cwd: app.home,
    env: {
      HOME: app.home,
      PATH: app.home,
      TERM: "xterm",
      LANG: "en_US.UTF-8",
      NODE: process.execPath,
      CLI: cli,
      SHELL: "/bin/sh",
    },
    timeout: 15000,
  });
  const exit = once(wizard, "close");
  t.after(async () => {
    if (wizard.exitCode === null) wizard.kill();
    await exit;
  });
  let screen = "";
  wizard.stdout.setEncoding("utf8").on("data", (s) => {
    screen += s;
  });
  wizard.stderr.setEncoding("utf8").on("data", (s) => {
    screen += s;
  });
  async function answer(prompt: RegExp, keys: string) {
    await t.waitFor(() => assert.match(stripVTControlCharacters(screen), prompt), {
      timeout: 4000,
    });
    screen = "";
    wizard.stdin.write(keys);
  }
  await answer(/Enabled IM plugins[\s\S]*Telegram/, " \r");
  await answer(/Enabled coding agent CLIs[\s\S]*Codex CLI/, "\r");
  await answer(/Codex CLI command or path/, "\r");
  await answer(/After setup[\s\S]*Save only/, "\x1b[B\x1b[B");
  await answer(/● Save only/, "\r");
  await answer(/Telegram bot token/, `${telegram.token}\r`);
  await answer(/Telegram user ID/, `${String(telegram.ownerId)}\r`);
  await answer(/Telegram proxy URL/, "\r");
  assert.deepEqual(await exit, [0, null], screen);
  assert.match(screen, /Config saved/);
  const service = app.run(im.port);
  await im.tg("第一次对话", /Codex reply for 第一次对话/);
  await service.stop();
});
