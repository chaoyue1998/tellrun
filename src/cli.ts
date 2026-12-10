#!/usr/bin/env node
import { chmodSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import * as p from "@clack/prompts";
import { Command, CommanderError } from "commander";
import which from "which";
import { ZodError } from "zod";
import { createAgent } from "./agents/index.js";
import {
  type AgentType,
  agentDefinitions,
  agentSettingsSchema,
  agentTypes,
  appDirectory,
  asRecord,
  buildConfigInput,
  configSchema,
  configuredAgents,
  readConfigFile,
} from "./config.js";
import { imPlugins } from "./im/registry.js";
import { manageService } from "./service.js";
import { requireAnswer } from "./setup-prompts.js";
import { writeJson } from "./storage/json.js";
import { uninstall } from "./uninstall.js";
import { tellrunVersion } from "./updates.js";

const program = new Command()
  .name("tellrun")
  .description("Chat with AI coding agents via IM plugins")
  .version(tellrunVersion, "-V, --version", "Show version")
  .helpOption("-h, --help", "Show help")
  .addHelpCommand("help [command]", "Show command help")
  .showHelpAfterError()
  .exitOverride();

program
  .command("setup")
  .description("Configure Tellrun and start the service")
  .action(async () => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      throw new Error("Run tellrun setup in an interactive terminal.");
    }
    p.intro("Tellrun setup");
    let saved: Record<string, unknown> = {};
    try {
      saved = readConfigFile();
    } catch {
      p.log.warn("Could not load config. It will be kept until you save.");
    }
    p.log.info("Config: ~/.tellrun/config.json");

    const savedDraft = buildConfigInput(saved, {});
    const draft = buildConfigInput(saved, process.env);
    const savedSettings = agentSettingsSchema.safeParse(savedDraft).data;
    const current = agentSettingsSchema.safeParse(draft).data ?? savedSettings;
    const enabledIms = requireAnswer(
      await p.multiselect<string>({
        message: "Enabled IM plugins (space to toggle, enter to confirm)",
        initialValues: Array.isArray(draft.enabledIms)
          ? draft.enabledIms.filter((id): id is string => imPlugins.has(id))
          : [],
        required: true,
        options: Array.from(imPlugins.values(), ({ id, label }) => ({ value: id, label })),
      }),
    );
    const detected = await Promise.all(
      agentTypes.map(
        async (type) =>
          [type, await which(agentDefinitions[type].defaultCommand, { nothrow: true })] as const,
      ),
    );
    const detectedMap = new Map(detected);
    const initialEnabled: AgentType[] = current
      ? configuredAgents(current).map((entry) => entry.type)
      : (() => {
          const found = detected.filter(([, path]) => Boolean(path)).map(([type]) => type);
          return found.length ? found : ["codex"];
        })();

    const enabledAgents = requireAnswer(
      await p.multiselect<AgentType>({
        message: "Enabled coding agent CLIs (space to toggle, enter to confirm)",
        initialValues: initialEnabled,
        required: true,
        options: agentTypes.map((type) => {
          const foundPath = detectedMap.get(type);
          return {
            value: type,
            label: agentDefinitions[type].label,
            ...(foundPath ? { hint: foundPath } : {}),
          };
        }),
      }),
    );

    const agentEntries: Partial<Record<AgentType, { path: string }>> = {};
    const availableAgents: AgentType[] = [];
    for (const type of enabledAgents) {
      const definition = agentDefinitions[type];
      const initialValue =
        current?.agents[type]?.path ??
        process.env[definition.envVar]?.trim() ??
        detectedMap.get(type) ??
        definition.defaultCommand;
      const enteredPath = requireAnswer(
        await p.text({
          message: `${definition.label} command or path`,
          initialValue,
          validate: (value) =>
            value?.trim() ? undefined : `Enter a ${definition.label} command or path.`,
        }),
      );
      const requested = enteredPath.trim();
      const executable = await which(requested, { nothrow: true });
      const path = executable ? resolve(executable) : requested;
      const agent = executable ? await createAgent(type, path).catch(() => undefined) : undefined;
      agent?.disconnect();
      if (agent && !agent.unavailableReason) availableAgents.push(type);
      else {
        if (requested !== savedSettings?.agents[type]?.path)
          throw new Error(
            `${definition.label} check failed. Check its path and permissions; config unchanged.`,
          );
        p.log.warn(
          `${definition.label} is currently unavailable at its configured path (${path}).`,
        );
      }
      agentEntries[type] = { path };
    }
    if (!availableAgents.length)
      throw new Error("At least one enabled coding agent must be available to save this config.");

    const defaultAgent: AgentType =
      enabledAgents.length > 1
        ? requireAnswer(
            await p.select<AgentType>({
              message: "Default coding agent (you can switch anytime with /agent)",
              initialValue:
                current && enabledAgents.includes(current.defaultAgent)
                  ? current.defaultAgent
                  : (enabledAgents[0] ?? "codex"),
              options: enabledAgents.map((type) => ({
                value: type,
                label: availableAgents.includes(type)
                  ? agentDefinitions[type].label
                  : `${agentDefinitions[type].label} (unavailable)`,
              })),
            }),
          )
        : (enabledAgents[0] ?? "codex");

    const launch = ["linux", "darwin"].includes(process.platform)
      ? requireAnswer(
          await p.select({
            message: "After setup",
            options: [
              {
                value: "boot",
                label:
                  process.platform === "darwin"
                    ? "Start or restart, enable at login"
                    : "Start or restart, enable at boot",
              },
              { value: "start", label: "Start or restart" },
              { value: "later", label: "Save only" },
            ],
          }),
        )
      : "later";

    const selected = buildConfigInput(saved, process.env, { selectedIms: enabledIms });
    const im = { ...asRecord(selected.im) };
    for (const id of enabledIms) {
      const plugin = imPlugins.get(id);
      if (!plugin) throw new Error(`Unknown IM plugin: ${id}.`);
      const stored = asRecord(savedDraft.im)[id];
      if (!plugin.schema.safeParse(im[id]).success && plugin.schema.safeParse(stored).success) {
        p.log.warn(
          `Invalid ${plugin.label} environment overrides. Using the saved credentials for setup.`,
        );
        im[id] = stored;
      }
      im[id] = await plugin.configure(im[id]);
    }
    const updateProxy = configSchema.shape.updateProxyUrl.safeParse(selected.updateProxyUrl);
    const config = configSchema.parse({
      enabledIms,
      im,
      updateProxyUrl: updateProxy.success
        ? updateProxy.data
        : configSchema.shape.updateProxyUrl.safeParse(savedDraft.updateProxyUrl).data,
      defaultAgent,
      agents: agentEntries,
    });
    mkdirSync(appDirectory, { recursive: true, mode: 0o700 });
    chmodSync(appDirectory, 0o700);
    writeJson(join(appDirectory, "config.json"), config);
    p.outro("Config saved. Run tellrun restart to reload.");
    if (launch !== "later") await manageService("restart", { enable: launch === "boot" });
    else
      console.log(
        ["linux", "darwin"].includes(process.platform)
          ? "Run tellrun start to start the service."
          : "Run tellrun run. Background mode requires Linux or macOS.",
      );
  });

program
  .command("run")
  .description("Run in the foreground")
  .action(async () => {
    await import("./main.js");
  });
program
  .command("start")
  .description("Start the background service")
  .option("--enable", process.platform === "darwin" ? "Enable at login" : "Enable at boot")
  .action(async (options: { enable?: boolean }) => {
    await manageService("start", options);
  });
program
  .command("stop")
  .description("Stop the background service")
  .action(async () => {
    await manageService("stop");
  });
program
  .command("restart")
  .description("Restart with updated config or version")
  .action(async () => {
    await manageService("restart");
  });
program
  .command("status")
  .description("Show service status and data paths")
  .action(async () => {
    await manageService("status");
  });
program
  .command("logs")
  .description("Show the last 100 log entries")
  .option("-f, --follow", "Follow logs")
  .action(async (options: { follow?: boolean }) => {
    await manageService("logs", options);
  });
program
  .command("uninstall")
  .description("Uninstall Tellrun; keep user data")
  .action(async () => {
    await uninstall();
  });

try {
  const [nodeMajor = 0, nodeMinor = 0] = process.versions.node.split(".").map(Number);
  if (nodeMajor < 24 || (nodeMajor === 24 && nodeMinor < 5)) {
    throw new Error(
      `Node.js 24.5.0+ required (current: ${process.versions.node}). Upgrade Node.js.`,
    );
  }
  if (process.argv.length <= 2) program.outputHelp();
  else await program.parseAsync();
} catch (error) {
  if (error instanceof CommanderError) process.exitCode = error.exitCode;
  else {
    process.exitCode = 1;
    console.error(
      error instanceof ZodError
        ? "Invalid config. Existing config unchanged."
        : error instanceof Error
          ? error.message
          : "Command failed.",
    );
  }
}
