import { setTimeout as delay } from "node:timers/promises";
import * as p from "@clack/prompts";
import { z } from "zod";
import { requireAnswer } from "../../../setup-prompts.js";
import {
  getWeixinBotConfig,
  loginOrigin,
  requestWeixin,
  WeixinError,
  weixinOrigin,
} from "./api.js";
import { type WeixinConfig, weixinSchema } from "./config.js";

const qrSchema = z.object({ qrcode: z.string().min(1), qrcode_img_content: z.string().min(1) });
const statusSchema = z.object({
  status: z.string(),
  bot_token: z.string().optional(),
  ilink_bot_id: z.string().optional(),
  ilink_user_id: z.string().optional(),
  baseurl: z.string().optional(),
  redirect_host: z.string().optional(),
});

export async function bindWeixin(
  showQr: (content: string) => void,
  readPin: () => Promise<string>,
): Promise<WeixinConfig> {
  const deadline = Date.now() + 480_000;
  for (let attempt = 0; attempt <= 3 && Date.now() < deadline; attempt++) {
    let qr: z.infer<typeof qrSchema>;
    try {
      qr = await requestWeixin(
        new URL("/ilink/bot/get_bot_qrcode?bot_type=3", loginOrigin),
        qrSchema,
        AbortSignal.timeout(15_000),
        { local_token_list: [] },
      );
    } catch (error) {
      if (!(error instanceof WeixinError) || !error.transient || attempt === 3) throw error;
      await delay((error.retryAfterSeconds ?? 2 ** attempt) * 1000);
      continue;
    }
    showQr(qr.qrcode_img_content);
    let origin = loginOrigin;
    let pin: string | undefined;
    while (Date.now() < deadline) {
      const url = new URL("/ilink/bot/get_qrcode_status", origin);
      url.searchParams.set("qrcode", qr.qrcode);
      if (pin) url.searchParams.set("verify_code", pin);
      let result: z.infer<typeof statusSchema>;
      try {
        result = await requestWeixin(url, statusSchema, AbortSignal.timeout(35_000));
      } catch (error) {
        if (!(error instanceof WeixinError) || !error.transient) throw error;
        await delay((error.retryAfterSeconds ?? 1) * 1000);
        continue;
      }
      if (result.status === "expired" || result.status === "verify_code_blocked") break;
      if (result.status.includes("need_verifycode")) {
        pin = await readPin();
        continue;
      }
      if (result.status === "confirmed") {
        const config = weixinSchema.safeParse({
          botId: result.ilink_bot_id,
          ownerId: result.ilink_user_id,
          token: result.bot_token,
          baseUrl: result.baseurl || origin,
        });
        if (!config.success) throw new Error("Incomplete WeChat binding. Run tellrun setup again.");
        return config.data;
      }
      if (result.status === "scaned_but_redirect") {
        const redirected = weixinOrigin.safeParse(`https://${result.redirect_host}`);
        if (!redirected.success) throw new Error("Invalid WeChat login redirect.");
        origin = redirected.data;
        continue;
      }
      if (result.status === "binded_redirect")
        throw new Error(
          "ClawBot is already linked. Reuse its saved credentials or unlink it in WeChat and scan again.",
        );
      if (result.status === "scaned") pin = undefined;
      else if (result.status !== "wait")
        throw new Error("WeChat binding failed. Run tellrun setup again.");
      await delay(1_000);
    }
  }
  throw new Error("WeChat QR code expired. Run tellrun setup to scan again.");
}

// Checking the account config leaves the running service's long poll and cursor untouched.
export async function checkWeixinBinding(config: WeixinConfig) {
  try {
    await getWeixinBotConfig(config, AbortSignal.timeout(5_000));
    return "valid";
  } catch (error) {
    if (!(error instanceof WeixinError)) throw error;
    return error.unauthorized || error.code === -14 ? "expired" : "unavailable";
  }
}

export async function configureWeixin(value?: unknown): Promise<WeixinConfig> {
  const existing = weixinSchema.safeParse(value).data;
  if (existing) {
    const status = await checkWeixinBinding(existing);
    if (status === "expired") {
      p.log.warn("WeChat login expired. Scan a new QR code to rebind.");
    } else {
      if (status === "unavailable")
        p.log.warn(
          "Could not verify the WeChat login. Check the connection or keep the saved credentials.",
        );
      if (
        requireAnswer(
          await p.confirm({
            message: "Keep the current WeChat ClawBot and its authorized owner?",
            initialValue: true,
          }),
        )
      )
        return existing;
    }
  }

  const { default: qr } = await import("qrcode-terminal");
  return bindWeixin(
    (content) => {
      p.log.info("Scan with your own WeChat account and confirm the ClawBot connection.");
      qr.generate(content, { small: true });
    },
    async () =>
      requireAnswer(
        await p.password({
          message: "Enter the verification code shown in WeChat",
          validate: (value) =>
            /^\d+$/u.test(value ?? "") ? undefined : "Enter the digits shown on your phone.",
        }),
      ),
  );
}
