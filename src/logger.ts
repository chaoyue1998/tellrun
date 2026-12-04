import { pino } from "pino";

export function createLogger() {
  return pino({
    name: "tellrun",
    level: "info",
    redact: {
      paths: [
        "telegramToken",
        "token",
        "TELEGRAM_BOT_TOKEN",
        "authorization",
        "prompt",
        "*.telegramToken",
        "*.token",
        "*.TELEGRAM_BOT_TOKEN",
        "*.authorization",
        "*.prompt",
      ],
      censor: "[REDACTED]",
    },
  });
}
