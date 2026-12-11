import { execFile } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, dirname } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { isImEnv } from "../im/registry.js";

let shellEnvPromise: Promise<NodeJS.ProcessEnv | null> | undefined;

export function createChildProcessEnv(
  source: NodeJS.ProcessEnv,
  excludedKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([key]) =>
        !isImEnv(key) &&
        !/^(TELLRUN_|NOTIFY_SOCKET$|INVOCATION_ID$)/.test(key) &&
        !excludedKeys.includes(key),
    ),
  );
}

function quoteShellArg(value: string, shell: string) {
  if (basename(shell) === "fish") {
    return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
  }
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function readUserShellEnv(): Promise<NodeJS.ProcessEnv | null> {
  const shell = userInfo().shell || process.env.SHELL || "/bin/sh";
  const script = "process.stdout.write(String.fromCharCode(0) + JSON.stringify(process.env))";
  shellEnvPromise ??= promisify(execFile)(
    shell,
    [
      "-i",
      "-l",
      "-c",
      `exec ${quoteShellArg(process.execPath, shell)} -e ${quoteShellArg(script, shell)}`,
    ],
    { cwd: homedir(), timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 1_048_576 },
  )
    .then(({ stdout }) => {
      if (!stdout.includes("\0")) throw new Error("Missing shell environment.");
      return z
        .record(z.string(), z.string())
        .parse(JSON.parse(stdout.slice(stdout.lastIndexOf("\0") + 1)));
    })
    .catch(() => null);
  return shellEnvPromise;
}

async function loadAgentEnv(agentName: string): Promise<{
  env: NodeJS.ProcessEnv;
  unavailableReason?: string;
}> {
  let env: NodeJS.ProcessEnv = process.env;
  let unavailableReason: string | undefined;
  if (
    process.platform !== "win32" &&
    (process.env.NOTIFY_SOCKET || process.env.TELLRUN_LAUNCHD === "1")
  ) {
    const loaded = await readUserShellEnv();
    if (loaded) {
      env = loaded;
    } else {
      unavailableReason = `${agentName} is unavailable: failed to load the user shell environment. Check your shell startup scripts for errors or prompts, then restart Tellrun.`;
    }
  }
  env = createChildProcessEnv(env, ["CODEX_PATH", "AGY_PATH"]);
  env.PATH = [env.PATH, dirname(process.execPath)].filter(Boolean).join(delimiter);
  return unavailableReason ? { env, unavailableReason } : { env };
}

export async function probeAgentCli(command: string, agentName: string) {
  const { env, unavailableReason } = await loadAgentEnv(agentName);
  const { stdout } = unavailableReason
    ? { stdout: "" }
    : await promisify(execFile)(command, ["--version"], {
        timeout: 5_000,
        maxBuffer: 4_096,
        env,
      });
  return { env, unavailableReason, versionOutput: stdout };
}
