import { access } from "node:fs/promises";
import { arch } from "node:os";
import { compile, lit, num, obj, opt, str } from "@earendil-works/pi-schema";
import { checkedFields, isJsonObject, type JsonObject } from "../../src/json.ts";
import { assertNever } from "@choco-pi/shared/exhaustiveness";
import { socketBusy } from "../preflight.ts";
import { rectOf, type Rect } from "./displays-score.ts";
import { isMainHelper } from "./score.ts";

export interface HelperEndpoint {
  helperApp: string;
  helperSocket: string;
}

export type PreflightFailure =
  | { reason: "helper_is_main" }
  | { reason: "arch_unsupported"; platform: string; arch: string }
  | { reason: "output_not_fresh"; path: string }
  | { reason: "helper_socket_idle"; socket: string };

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export async function runnerPreflight(
  helper: HelperEndpoint,
  outputPath: string,
): Promise<PreflightFailure | undefined> {
  if (isMainHelper(helper.helperApp, helper.helperSocket)) return { reason: "helper_is_main" };
  if (process.platform !== "darwin" || arch() !== "arm64")
    return { reason: "arch_unsupported", platform: process.platform, arch: arch() };
  if (await pathExists(outputPath)) return { reason: "output_not_fresh", path: outputPath };
  if (!(await socketBusy(helper.helperSocket)))
    return { reason: "helper_socket_idle", socket: helper.helperSocket };
  return undefined;
}

export function preflightProblemText(failure: PreflightFailure, runner: string): string {
  switch (failure.reason) {
    case "helper_is_main":
      return `HELPER_IS_MAIN ${runner} must not use the main helper app or socket`;
    case "arch_unsupported":
      return `ARCH_UNSUPPORTED ${failure.platform}/${failure.arch}`;
    case "output_not_fresh":
      return `OUT_NOT_FRESH ${failure.path} exists; choose a new --out`;
    case "helper_socket_idle":
      return `HELPER_SOCKET no daemon listening at ${failure.socket}`;
  }
  return assertNever(failure);
}

export function compactPreflightProblemText(failure: PreflightFailure): string {
  switch (failure.reason) {
    case "helper_is_main":
      return "HELPER_IS_MAIN";
    case "arch_unsupported":
      return "";
    case "output_not_fresh":
      return `OUT_NOT_FRESH ${failure.path}`;
    case "helper_socket_idle":
      return `HELPER_SOCKET no daemon at ${failure.socket}`;
  }
  return assertNever(failure);
}

const OPEN = { open: true };
const isSuccessfulLookReply = compile(
  obj(
    {
      ok: lit(true),
      result: obj(
        {
          lookId: str(),
          outline: obj({}, OPEN),
          window: obj({ scaleFactor: opt(num()) }, OPEN),
          image: obj({ width: num(), height: num() }, OPEN),
        },
        OPEN,
      ),
    },
    OPEN,
  ),
).check;

export interface SuccessfulLook {
  lookId: string;
  outline: JsonObject;
  frame: Rect;
  scaleFactor?: number;
  imageWidth: number;
  imageHeight: number;
}

export function decodeSuccessfulLook(reply: JsonObject): SuccessfulLook | undefined {
  const checked = checkedFields(reply, isSuccessfulLookReply);
  const result = isJsonObject(reply.result) ? reply.result : undefined;
  const outline = isJsonObject(result?.outline) ? result.outline : undefined;
  const window = isJsonObject(result?.window) ? result.window : undefined;
  const frame = rectOf(window?.framePoints);
  if (!checked || !outline || !frame) return undefined;
  const { lookId, window: decodedWindow, image } = checked.required.result;
  return {
    lookId,
    outline,
    frame,
    scaleFactor: decodedWindow.scaleFactor,
    imageWidth: image.width,
    imageHeight: image.height,
  };
}
