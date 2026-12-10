import * as p from "@clack/prompts";
import { z } from "zod";
import { requireAnswer } from "../../../setup-prompts.js";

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

export function feishuEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(env.FEISHU_APP_ID !== undefined && { appId: env.FEISHU_APP_ID }),
    ...(env.FEISHU_APP_SECRET !== undefined && { appSecret: env.FEISHU_APP_SECRET }),
    ...(env.FEISHU_OWNER_OPEN_ID !== undefined && { ownerOpenId: env.FEISHU_OWNER_OPEN_ID }),
    ...(env.FEISHU_DOMAIN !== undefined && { domain: env.FEISHU_DOMAIN }),
  };
}

export async function configureFeishu(value?: unknown): Promise<FeishuConfig> {
  const current = feishuSchema.safeParse(value).data;
  if (
    current &&
    requireAnswer(
      await p.confirm({
        message: `Keep Feishu bot ${current.appId} and its authorized owner?`,
        initialValue: true,
      }),
    )
  )
    return current;

  if (!current) {
    const credentials = feishuSchema.omit({ ownerOpenId: true }).strip().safeParse(value).data;
    if (
      credentials &&
      requireAnswer(
        await p.confirm({
          message: `Keep Feishu bot ${credentials.appId} and enter its authorized owner?`,
          initialValue: true,
        }),
      )
    ) {
      return {
        ...credentials,
        ownerOpenId: await askForOwner("Enter your open_id for this app (ou_...)."),
      };
    }
  }

  const { registerApp } = await import("@larksuiteoapi/node-sdk");
  const { default: qr } = await import("qrcode-terminal");
  p.log.info("Creating a Feishu bot registration link...");
  let detectedDomain: FeishuConfig["domain"] = "feishu";
  const result = await registerApp({
    source: "tellrun",
    createOnly: true,
    appPreset: { name: "Tellrun" },
    addons: {
      preset: false,
      scopes: {
        tenant: [
          "im:message.p2p_msg:readonly",
          "im:message:send_as_bot",
          "im:message:readonly",
          "im:resource",
        ],
      },
      events: { items: { tenant: ["im.message.receive_v1"] } },
      callbacks: { items: ["card.action.trigger"] },
    },
    onQRCodeReady({ url, expireIn }) {
      p.log.info(
        `Scan with Feishu or Lark and confirm within ${Math.ceil(expireIn / 60)} minutes.`,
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
