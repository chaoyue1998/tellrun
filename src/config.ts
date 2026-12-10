import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { ImPlugin } from "./im/plugin.js";
import { imPlugins } from "./im/registry.js";

export const appDirectory = join(homedir(), ".tellrun");

export const agentTypes = ["codex", "agy"] as const;
export type AgentType = (typeof agentTypes)[number];

export const agentDefinitions: Record<
  AgentType,
  { name: string; label: string; defaultCommand: string; envVar: "CODEX_PATH" | "AGY_PATH" }
> = {
  codex: { name: "Codex", label: "Codex CLI", defaultCommand: "codex", envVar: "CODEX_PATH" },
  agy: {
    name: "Antigravity",
    label: "Antigravity CLI (agy)",
    defaultCommand: "agy",
    envVar: "AGY_PATH",
  },
};

const agentTypeSchema = z.enum(agentTypes);
const agentEntrySchema = z.strictObject({
  path: z.string().trim().min(1),
});

const sharedConfig = {
  defaultAgent: agentTypeSchema,
  agents: z
    .strictObject({
      codex: agentEntrySchema.optional(),
      agy: agentEntrySchema.optional(),
    })
    .refine((agents) => Boolean(agents.codex || agents.agy), {
      message: "At least one agent must be configured.",
    }),
};

export function createConfigSchema(plugins: ReadonlyMap<string, ImPlugin>) {
  const pluginSchemas = Object.fromEntries(
    Array.from(plugins, ([id, plugin]) => [id, plugin.schema.optional()] as const),
  );
  return z
    .strictObject({
      ...sharedConfig,
      enabledIms: z.array(z.string().min(1)).min(1),
      im: z.strictObject(pluginSchemas),
      updateProxyUrl: z
        .string()
        .trim()
        .pipe(z.url({ protocol: /^https?$/ }).or(z.literal("")))
        .optional(),
    })
    .superRefine((config, ctx) => {
      if (!config.agents[config.defaultAgent]) {
        ctx.addIssue({
          code: "custom",
          path: ["defaultAgent"],
          message: "defaultAgent must be configured in agents.",
        });
      }
      const seen = new Set<string>();
      for (const [index, id] of config.enabledIms.entries()) {
        if (!plugins.has(id) || seen.has(id)) {
          ctx.addIssue({
            code: "custom",
            path: ["enabledIms", index],
            message: "Expected a unique registered IM plugin.",
          });
        } else if (config.im[id] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["im", id],
            message: "Enabled plugin requires configuration.",
          });
        }
        seen.add(id);
      }
    });
}

export const configSchema = createConfigSchema(imPlugins);
export type Config = z.output<typeof configSchema>;

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function readConfigFile(
  configPath = join(appDirectory, "config.json"),
): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError();
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw new Error(
      error instanceof SyntaxError
        ? "Invalid ~/.tellrun/config.json. Run tellrun setup."
        : "Cannot read ~/.tellrun/config.json. Check permissions.",
    );
  }
}

export function buildConfigInput(
  saved: Record<string, unknown>,
  env: NodeJS.ProcessEnv,
  {
    plugins = imPlugins,
    selectedIms,
  }: { plugins?: ReadonlyMap<string, ImPlugin>; selectedIms?: readonly string[] } = {},
) {
  const enabledIms =
    selectedIms ?? env.TELLRUN_IMS?.split(",").map((id) => id.trim()) ?? saved.enabledIms;
  let im = saved.im === undefined ? {} : saved.im;
  if (im && typeof im === "object" && !Array.isArray(im) && Array.isArray(enabledIms)) {
    const entries = { ...asRecord(im) };
    for (const id of enabledIms) {
      const plugin = plugins.get(id);
      if (!plugin) continue;
      const overrides = plugin.readEnv(env);
      if (Object.keys(overrides).length) entries[id] = { ...asRecord(entries[id]), ...overrides };
    }
    im = entries;
  }

  const savedAgents = { ...asRecord(saved.agents) };

  for (const type of agentTypes) {
    const envPath = env[agentDefinitions[type].envVar]?.trim();
    if (envPath) savedAgents[type] = { path: envPath };
  }

  const envDefault = env.TELLRUN_AGENT?.trim();
  const parsedEnvDefault = envDefault ? agentTypeSchema.safeParse(envDefault) : undefined;
  if (parsedEnvDefault?.success && !savedAgents[parsedEnvDefault.data]) {
    savedAgents[parsedEnvDefault.data] = {
      path: agentDefinitions[parsedEnvDefault.data].defaultCommand,
    };
  }

  const firstConfigured = agentTypes.find((type) => Boolean(savedAgents[type]));
  return {
    ...saved,
    enabledIms,
    im,
    updateProxyUrl: env.TELLRUN_UPDATE_PROXY_URL ?? saved.updateProxyUrl,
    defaultAgent: envDefault || saved.defaultAgent || firstConfigured,
    agents: savedAgents,
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  configPath = join(appDirectory, "config.json"),
  plugins: ReadonlyMap<string, ImPlugin> = imPlugins,
): Config {
  const candidate = buildConfigInput(readConfigFile(configPath), env, { plugins });
  const schema = plugins === imPlugins ? configSchema : createConfigSchema(plugins);
  const config = schema.safeParse(candidate);
  if (!config.success) {
    throw new Error(
      `Invalid config: ${[...new Set(config.error.issues.map((issue) => issue.path.join(".") || "root"))].join(", ")}. Run tellrun setup or check environment variables.`,
    );
  }
  return config.data;
}

export const agentSettingsSchema = z.object(sharedConfig);
export function configuredAgents(config: Pick<Config, "agents">) {
  return agentTypes.flatMap((type) => {
    const entry = config.agents[type];
    return entry ? [{ type, path: entry.path }] : [];
  });
}
