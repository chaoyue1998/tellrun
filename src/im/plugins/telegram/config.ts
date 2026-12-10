import * as p from "@clack/prompts";
import { z } from "zod";
import { requireAnswer } from "../../../setup-prompts.js";

export const telegramSchema = z.strictObject({
  token: z
    .string()
    .trim()
    .regex(/^\d+:[\w-]+$/),
  ownerId: z
    .union([
      z.number(),
      z
        .string()
        .trim()
        .regex(/^[1-9]\d*$/)
        .transform(Number),
    ])
    .pipe(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)),
  proxyUrl: z
    .string()
    .trim()
    .pipe(z.url({ protocol: /^https?$/ }).or(z.literal("")))
    .optional(),
});
export type TelegramConfig = z.output<typeof telegramSchema>;

export function telegramEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return {
    ...(env.TELEGRAM_BOT_TOKEN !== undefined && { token: env.TELEGRAM_BOT_TOKEN }),
    ...(env.TELEGRAM_OWNER_ID !== undefined && { ownerId: env.TELEGRAM_OWNER_ID }),
    ...(env.TELEGRAM_PROXY_URL !== undefined && { proxyUrl: env.TELEGRAM_PROXY_URL }),
  };
}

export async function configureTelegram(value?: unknown): Promise<TelegramConfig> {
  const raw = z.record(z.string(), z.unknown()).safeParse(value).data;
  const savedToken = telegramSchema.shape.token.safeParse(raw?.token).data;
  const savedOwner = telegramSchema.shape.ownerId.safeParse(raw?.ownerId).data;
  const savedProxy = telegramSchema.shape.proxyUrl.safeParse(raw?.proxyUrl).data;
  const token = requireAnswer(
    await p.text({
      message: savedToken ? "Telegram bot token (blank to keep)" : "Telegram bot token",
      validate: (value) =>
        telegramSchema.shape.token.safeParse(value?.trim() || savedToken).success
          ? undefined
          : "Enter a valid bot token.",
    }),
  );
  const ownerId = requireAnswer(
    await p.text({
      message: "Your Telegram user ID",
      initialValue: savedOwner ? String(savedOwner) : "",
      validate: (value) =>
        telegramSchema.shape.ownerId.safeParse(value).success
          ? undefined
          : "Enter a positive numeric user ID.",
    }),
  );
  const proxyUrl = requireAnswer(
    await p.text({
      message: "Telegram proxy URL (optional)",
      initialValue: savedProxy ?? "",
      validate: (value) =>
        telegramSchema.shape.proxyUrl.safeParse(value).success
          ? undefined
          : "Enter a valid http:// or https:// proxy URL, or leave blank.",
    }),
  );
  return telegramSchema.parse({
    token: token.trim() || savedToken,
    ownerId,
    ...(proxyUrl.trim() || savedProxy === "" ? { proxyUrl: proxyUrl.trim() } : {}),
  });
}
