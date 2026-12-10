import * as p from "@clack/prompts";
import { z } from "zod";
import { requireAnswer } from "../../../setup-prompts.js";
import { configureFeishuMenu, feishuMenuEvent } from "./menu.js";

export const feishuSchema = z.strictObject({
  appId: z
    .string()
    .trim()
    .regex(/^cli_[\w-]+$/),
  appSecret: z.string().trim().min(1),
  ownerOpenId: z
    .string()
    .trim()
    .regex(/^ou_[\w-]+$/),
  domain: z.enum(["feishu", "lark"]).default("feishu"),
});
export type FeishuConfig = z.output<typeof feishuSchema>;

// SDK diagnostics can include raw HTTP requests and app credentials.
const ignoreSdkLog = () => {};
export const feishuSdkLogger = {
  error: ignoreSdkLog,
  warn: ignoreSdkLog,
  info: ignoreSdkLog,
  debug: ignoreSdkLog,
  trace: ignoreSdkLog,
};

export function feishuEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(env.FEISHU_APP_ID !== undefined && { appId: env.FEISHU_APP_ID }),
    ...(env.FEISHU_APP_SECRET !== undefined && { appSecret: env.FEISHU_APP_SECRET }),
    ...(env.FEISHU_OWNER_OPEN_ID !== undefined && { ownerOpenId: env.FEISHU_OWNER_OPEN_ID }),
    ...(env.FEISHU_DOMAIN !== undefined && { domain: env.FEISHU_DOMAIN }),
  };
}

export async function configureFeishu(value?: unknown): Promise<FeishuConfig> {
  const config = await selectFeishuBot(value);
  const { Client, Domain, defaultHttpInstance } = await import("@larksuiteoapi/node-sdk");
  defaultHttpInstance.defaults.timeout = 60_000;
  const client = new Client({
    appId: config.appId,
    appSecret: config.appSecret,
    domain: config.domain === "lark" ? Domain.Lark : Domain.Feishu,
    logger: feishuSdkLogger,
  });
  const consoleUrl =
    config.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
  const appUrl = `${consoleUrl}/app/${config.appId}`;
  try {
    await configureFeishuMenu(client);
    p.log.info(
      `Bot menu configured. If it is missing from your chat, check for unpublished menu changes at ${appUrl}/version`,
    );
  } catch {
    p.log.warn(
      `Bot menu setup is incomplete. If the app is pending review, wait for approval. Check connectivity and verify that application:application:patch is active at ${appUrl}. Then rerun tellrun setup with this bot.`,
    );
  }
  return config;
}

async function selectFeishuBot(value?: unknown): Promise<FeishuConfig> {
  const credentials = feishuSchema.omit({ ownerOpenId: true }).strip().safeParse(value).data;
  const action = requireAnswer(
    await p.select<"create" | "existing">({
      message: "Feishu bot setup",
      initialValue: credentials ? "existing" : "create",
      options: [
        { value: "create", label: "Create a new bot" },
        { value: "existing", label: "Select an existing bot" },
      ],
    }),
  );
  const create = action === "create";

  if (!create && credentials) {
    const current = feishuSchema.safeParse(value).data;
    if (
      requireAnswer(
        await p.confirm({
          message: current
            ? `Keep Feishu bot ${current.appId} and its authorized owner?`
            : `Keep Feishu bot ${credentials.appId} and enter its authorized owner?`,
          initialValue: true,
        }),
      )
    ) {
      return (
        current ?? {
          ...credentials,
          ownerOpenId: await askForOwner("Enter your open_id for this app (ou_...)."),
        }
      );
    }
  }

  const { registerApp } = await import("@larksuiteoapi/node-sdk");
  const { default: qr } = await import("qrcode-terminal");
  p.log.info("Requesting a Feishu authorization link...");
  let detectedDomain: FeishuConfig["domain"] = "feishu";
  const result = await registerApp({
    source: "tellrun",
    ...(create ? { createOnly: true, appPreset: { name: "Tellrun" } } : {}),
    addons: {
      preset: false,
      scopes: {
        tenant: [
          "im:message.p2p_msg:readonly",
          "im:message:send_as_bot",
          "im:message:readonly",
          "im:resource",
          "im:chat:read",
          "application:application:patch",
        ],
      },
      events: { items: { tenant: ["im.message.receive_v1", feishuMenuEvent] } },
      callbacks: { items: ["card.action.trigger"] },
    },
    onQRCodeReady({ url, expireIn }) {
      const scanAction = create ? "confirm the new bot" : "select and authorize your existing bot";
      p.log.info(
        `Scan with Feishu or Lark and ${scanAction} within ${Math.ceil(expireIn / 60)} minutes.`,
      );
      qr.generate(url, { small: true });
      console.log(`Or open this link: ${url}`);
    },
    onStatusChange({ status }) {
      if (status === "domain_switched") detectedDomain = "lark";
    },
  }).catch((error: unknown) => {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "expired_token")
      throw new Error("Feishu registration expired. Run tellrun setup to scan again.");
    if (code === "access_denied") throw new Error("Feishu registration was declined.");
    throw new Error("Feishu registration failed. Check your network and run tellrun setup again.");
  });

  const owner = feishuSchema.shape.ownerOpenId.safeParse(result.user_info?.open_id);
  const ownerOpenId = owner.success
    ? owner.data
    : await askForOwner(
        "Feishu did not return your open_id. Enter your open_id for this app (ou_...).",
      );
  return feishuSchema.parse({
    appId: result.client_id,
    appSecret: result.client_secret,
    ownerOpenId,
    domain: result.user_info?.tenant_brand ?? detectedDomain,
  });
}

async function askForOwner(message: string) {
  const owner = requireAnswer(
    await p.text({
      message,
      validate: (value) =>
        feishuSchema.shape.ownerOpenId.safeParse(value).success
          ? undefined
          : "Enter a Feishu open_id starting with ou_.",
    }),
  );
  return feishuSchema.shape.ownerOpenId.parse(owner);
}
