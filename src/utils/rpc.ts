import { createJSONRPCErrorResponse, createJSONRPCSuccessResponse } from "json-rpc-2.0";
import { tellrunVersion } from "../updates.js";

export const rpcClientInfo = {
  name: "tellrun",
  title: "Tellrun",
  version: tellrunVersion,
} as const;

export function toRpcResponse(
  id: string | number,
  response: {
    result?: unknown;
    error?: { code: number; message?: string | null | undefined } | null | undefined;
  },
  source: "agy" | "codex",
) {
  const { error, result } = response;
  return error
    ? createJSONRPCErrorResponse(id, error.code, error.message ?? "", source)
    : createJSONRPCSuccessResponse(id, result);
}
