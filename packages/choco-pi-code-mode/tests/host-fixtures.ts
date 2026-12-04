import {
  createSyntheticSourceInfo,
  keyHint,
  keyText,
  type ToolDefinition,
  type ToolInfo,
  type ToolLoadout,
} from "@earendil-works/pi-coding-agent";
import { obj } from "@earendil-works/pi-schema";
import { hostParams } from "../src/schema-bridge.ts";

/** The render context Pi passes to tool renderers. */
export type HostToolRenderContext = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

export function defaultToolRenderContext(): HostToolRenderContext {
  return {
    args: {},
    toolCallId: "fixture-call",
    invalidate: () => undefined,
    lastComponent: undefined,
    state: {},
    cwd: process.cwd(),
    executionStarted: false,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 0,
    keyText,
    keyHint,
  };
}

export function makeToolRenderContext(
  overrides: Partial<HostToolRenderContext> = {},
): HostToolRenderContext {
  return { ...defaultToolRenderContext(), ...overrides };
}

export function defaultToolLoadout(): ToolLoadout {
  return {
    declared: [],
    callable: [],
    registered: [],
    getExposure: () => "direct",
    getNamespace: () => undefined,
    getPromptGuidelines: () => [],
  };
}

export function makeToolLoadout(overrides: Partial<ToolLoadout> = {}): ToolLoadout {
  return { ...defaultToolLoadout(), ...overrides };
}

/** A registered-tool catalog entry as Pi's getAllTools reports it, with an open empty schema. */
export function makeToolInfo(name: string, overrides: Partial<ToolInfo> = {}): ToolInfo {
  return {
    name,
    description: name,
    parameters: hostParams(obj({}, { open: true })),
    exposure: "direct",
    sourceInfo: createSyntheticSourceInfo(name, { source: "test" }),
    ...overrides,
  };
}
