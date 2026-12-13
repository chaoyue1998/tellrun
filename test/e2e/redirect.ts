import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";

// Move the CLI's clock across cron boundaries without speeding up network or polling timers.
if (process.env.TELLRUN_TEST_NOW) {
  const { mock } = await import("node:test");
  mock.timers.enable({ apis: ["Date"], now: Number(process.env.TELLRUN_TEST_NOW) });
  process.on("message", (ms: number) => mock.timers.tick(ms));
  process.channel?.unref();
}

// Only loaded in the CLI subprocess. Keep both SDKs on the loopback interface.
const port = Number(process.env.TELLRUN_TEST_PORT);
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  assert.ok(
    ["https://ilinkai.weixin.qq.com", "https://novac2c.cdn.weixin.qq.com"].includes(url.origin),
  );
  return fetchLocal(`http://127.0.0.1:${port}${url.pathname}${url.search}`, init);
};

// The Telegram and Feishu SDKs use node:https.
https.request = (options, callback) => {
  assert.ok(typeof options === "object" && !(options instanceof URL));
  assert.ok(options.hostname === "api.telegram.org" || options.hostname === "open.feishu.cn");
  const local: http.RequestOptions = {
    hostname: "127.0.0.1",
    port,
    path: options.path,
    method: options.method,
    headers: options.headers,
  };
  return http.request(local, typeof callback === "function" ? callback : undefined);
};

https.get = (
  url: string | URL | https.RequestOptions,
  options?: https.RequestOptions | ((res: http.IncomingMessage) => void),
  callback?: (res: http.IncomingMessage) => void,
) => {
  assert.ok(
    typeof url === "string" &&
      (url.startsWith("https://api.telegram.org/file/") ||
        url.startsWith("https://registry.npmjs.org/")),
  );
  return http.get(
    {
      hostname: "127.0.0.1",
      port,
      path: new URL(url).pathname,
      signal: typeof options === "object" ? options.signal : undefined,
    },
    typeof options === "function" ? options : callback,
  );
};
syncBuiltinESMExports();
