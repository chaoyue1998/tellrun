import { execFile } from "node:child_process";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { createAgentRegistry } from "./agents/index.js";
import {
  type AgentType,
  agentDefinitions,
  appDirectory,
  configuredAgents,
  loadConfig,
} from "./config.js";
import { createRelayService } from "./core/relay.js";
import { createState } from "./core/state.js";
import { createTelegramConnection } from "./im/telegram.js";
import { createLogger } from "./logger.js";
import { openStore, type Store } from "./storage/store.js";
import { createUpdateChecker } from "./updates.js";

const logger = createLogger();
const readyFile =
  process.platform === "darwin" && process.env.TELLRUN_LAUNCHD === "1"
    ? join(appDirectory, "launchd.ready")
    : undefined;
let store: Store | undefined;
let im: ReturnType<typeof createTelegramConnection> | undefined;
let relay: ReturnType<typeof createRelayService> | undefined;
let running: Promise<void>[] = [];
let phase = "Loading config";
let stopping = false;
let restarting = false;

function clearReady() {
  if (!readyFile) return;
  try {
    if (readFileSync(readyFile, "utf8") === String(process.pid)) rmSync(readyFile);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      logger.warn("Cannot clear service readiness.");
  }
}

function stop(signal?: NodeJS.Signals) {
  if (signal) restarting = false;
  if (stopping) return;
  stopping = true;
  clearReady();
  logger.info("Stopping service");
  im?.stop();
  relay?.stop();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);

try {
  const config = loadConfig();
  phase = "Loading state";
  store = openStore();
  if (readyFile) rmSync(readyFile, { force: true });
  phase = "Checking agents";
  const agents = await createAgentRegistry(config);
  for (const agent of agents.all()) {
    if (agent.unavailableReason) logger.warn({ agent: agent.name }, agent.unavailableReason);
    else logger.info({ agent: agent.name, version: agent.version }, "Agent CLI ready");
  }
  const state = createState({
    initialState: store.initialState,
    save: store.save,
    cwd: realpathSync(process.cwd()),
    defaultAgent: config.defaultAgent,
    availableAgents: configuredAgents(config).map((entry) => entry.type),
    agentLabel: (id) => agents.get(id)?.name ?? id,
    permissionLabel: (agentId, mode) => {
      const modes = agents.get(agentId)?.permissionModes;
      return (
        modes?.find((option) => option.id === mode)?.label ?? mode ?? modes?.[0]?.label ?? "Default"
      );
    },
  });

  if (!stopping) {
    im = createTelegramConnection(
      config.telegram,
      (message) => {
        if (!relay) throw new Error("Relay not initialized.");
        return relay.handleMessage(message);
      },
      state,
      logger,
    );
    relay = createRelayService({
      state,
      agents,
      updates: createUpdateChecker(config.telegram.proxyUrl),
      prepareAttachments: im.prepareAttachments,
      restart: process.execve
        ? () => {
            restarting = true;
            stop();
          }
        : undefined,
    });
    phase = "Connecting Telegram";
    const source = await im.initialize();
    if (source && !stopping) {
      if (process.env.NOTIFY_SOCKET) {
        phase = "Notifying systemd";
        await promisify(execFile)("systemd-notify", ["--ready", "--status=Telegram connected"], {
          timeout: 5_000,
        });
      }
      if (readyFile) writeFileSync(readyFile, String(process.pid), { mode: 0o600 });
      phase = "Processing messages";
      running = [im.start(), relay.run(source), relay.loadModels(source), relay.schedule(source)];
      await Promise.all(running);
    }
  }
} catch (error) {
  process.exitCode = 1;
  const errorCode =
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || typeof error.code === "number")
      ? error.code
      : undefined;
  const failedType =
    error instanceof Error &&
    "agentType" in error &&
    typeof error.agentType === "string" &&
    error.agentType in agentDefinitions
      ? (error.agentType as AgentType)
      : undefined;
  const failedPath =
    error instanceof Error && "agentPath" in error && typeof error.agentPath === "string"
      ? error.agentPath
      : undefined;
  logger.fatal(
    {
      phase,
      errorType: error instanceof Error ? error.name : "UnknownError",
      errorCode,
    },
    phase === "Checking agents" && errorCode === "ENOENT"
      ? `${failedType ? agentDefinitions[failedType].label : "Agent"} executable not found${failedPath ? ` (${failedPath})` : ""}. Check ${failedType ? agentDefinitions[failedType].envVar : "CODEX_PATH / AGY_PATH"} or ~/.tellrun/config.json, or run tellrun setup.`
      : phase === "Checking agents" && error instanceof Error
        ? `${failedType ? `${agentDefinitions[failedType].label} check failed` : "Agent check failed"}${failedPath ? ` (${failedPath})` : ""}: ${error.message}`
        : (phase === "Loading config" || phase === "Loading state") && error instanceof Error
          ? error.message
          : "Service failed",
  );
} finally {
  clearReady();
  im?.stop();
  relay?.stop();
  await Promise.allSettled(running);
  store?.close();
  process.removeListener("SIGINT", stop);
  process.removeListener("SIGTERM", stop);
  logger.info("Tellrun stopped");
}

if (restarting && !process.exitCode)
  process.execve?.(process.execPath, [
    process.execPath,
    ...process.execArgv,
    ...process.argv.slice(1),
  ]);
