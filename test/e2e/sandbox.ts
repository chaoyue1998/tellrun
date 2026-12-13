import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startCodex } from "./codex.js";
import { feishu } from "./feishu.js";
import { startMessaging, telegram, weixin } from "./messaging.js";

export const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const redirect = new URL("./redirect.ts", import.meta.url).href;

export function sandbox(t: TestContext) {
  // macOS limits Unix socket paths to 104 bytes, shorter than some TMPDIR paths.
  const home = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "tellrun-"));
  const dir = join(home, ".tellrun");
  mkdirSync(dir);
  const cleanup: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    rmSync(home, { recursive: true, force: true });
  });

  function run(port = 0, timeZone?: string, now?: number) {
    const child = spawn(process.execPath, ["--import", redirect, cli, "run"], {
      cwd: home,
      env: {
        HOME: home,
        CODEX_HOME: home,
        PATH: dirname(process.execPath),
        TELLRUN_TEST_PORT: String(port),
        TELLRUN_TEST_NOW: now?.toString(),
        TZ: timeZone,
      },
      stdio: ["ignore", "pipe", "pipe", now === undefined ? "ignore" : "ipc"],
      timeout: 90_000,
      killSignal: "SIGKILL",
    });
    let logs = "";
    for (const stream of [child.stdout, child.stderr]) {
      assert.ok(stream);
      stream.setEncoding("utf8").on("data", (chunk) => {
        logs += chunk;
      });
    }
    const closed = once(child, "close");
    let verified = false;
    cleanup.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
      if (!verified) t.diagnostic(logs);
    });
    return {
      advanceTime(ms: number) {
        child.send(ms);
      },
      async failure(pattern: RegExp) {
        assert.deepEqual(await closed, [1, null], logs);
        assert.match(logs, pattern);
        assert.ok(!logs.includes(weixin.token) && !logs.includes(telegram.token));
        verified = true;
      },
      async stop() {
        assert.ok(child.kill("SIGINT"), logs);
        assert.deepEqual(await closed, [0, null], logs);
        verified = true;
      },
      async crash() {
        assert.ok(child.kill("SIGKILL"), logs);
        assert.deepEqual(await closed, [null, "SIGKILL"], logs);
        verified = true;
      },
    };
  }

  return {
    home,
    dir,
    run,
    async fixtures() {
      const im = await startMessaging(t);
      cleanup.push(im.close);
      const codex = await startCodex(home);
      cleanup.push(codex.close);
      return { im, codex };
    },
    async start(
      options: { feishu?: boolean; missingCodex?: boolean; timeZone?: string; now?: number } = {},
    ) {
      const { im, codex } = await this.fixtures();
      const agy = join(home, "agy.ts");
      writeFileSync(agy, readFileSync(new URL("./agy.ts", import.meta.url)), { mode: 0o700 });
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({
          agents: {
            codex: { path: options.missingCodex ? join(home, "missing") : codex.path },
            agy: { path: agy },
          },
          defaultAgent: "codex",
          enabledIms: options.feishu ? ["feishu"] : ["weixin", "telegram"],
          im: { weixin, telegram, feishu },
        }),
      );
      return { im, service: run(im.port, options.timeZone, options.now) };
    },
  };
}
