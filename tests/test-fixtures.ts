import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type {
  ExtensionUIContext,
  KeybindingsManager,
  Theme,
  ToolInfo,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { makeTui, plainTheme, testKeybindings } from "./helpers/host-fixtures.ts";
import type { RuntimeValue } from "../profile/extensions/lib/runtime-values.ts";

const FIXTURE_TIMESTAMP = Date.parse("2026-01-01T00:00:00.000Z");

let entrySequence = 0;

export function defaultUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function makeUsage(overrides: Partial<Usage> = {}): Usage {
  return { ...defaultUsage(), ...overrides };
}

export function defaultUserMessage(): UserMessage {
  return { role: "user", content: [], timestamp: FIXTURE_TIMESTAMP };
}

export function makeUserMessage(overrides: Partial<UserMessage> = {}): UserMessage {
  return { ...defaultUserMessage(), ...overrides };
}

export function defaultAssistantMessage(): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-test",
    usage: defaultUsage(),
    stopReason: "stop",
    timestamp: FIXTURE_TIMESTAMP,
  };
}

export function makeAssistantMessage(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
  return { ...defaultAssistantMessage(), ...overrides };
}

export function makeMessageEntry(
  message: AgentMessage,
  overrides: Partial<SessionMessageEntry> = {},
): SessionMessageEntry {
  entrySequence += 1;
  return {
    type: "message",
    id: `entry-${entrySequence}`,
    parentId: null,
    timestamp: new Date(FIXTURE_TIMESTAMP).toISOString(),
    message,
    ...overrides,
  };
}

export function makeToolInfo(name: string, overrides: Partial<ToolInfo> = {}): ToolInfo {
  return {
    name,
    description: name,
    parameters: {},
    exposure: "direct",
    sourceInfo: { path: name, source: "extension", scope: "temporary", origin: "top-level" },
    ...overrides,
  };
}

export function exportedValue<Value extends RuntimeValue>(
  module: Record<string, RuntimeValue>,
  name: string,
  guard: (value: RuntimeValue) => value is Value,
): Value {
  const value = module[name];
  if (!guard(value)) throw new TypeError(`the module does not export a valid ${name}`);
  return value;
}

export type MountedComponent = Component & { dispose?(): void };

export type CustomOptions = Parameters<ExtensionUIContext["custom"]>[1];

type CustomFactory<Result> = (
  tui: TUI,
  theme: Theme,
  keybindings: KeybindingsManager,
  done: (result: Result) => void,
) => MountedComponent | Promise<MountedComponent>;

/** Options for `mountingCustom`: the host objects handed to the factory and how to drive the mounted component. */
export interface MountingCustomOptions {
  tui?: TUI;
  theme?: Theme;
  drive?: (component: MountedComponent, options: CustomOptions) => void;
  open?: () => void;
  onDone?: (result: RuntimeValue) => void;
}

export function mountingCustom(options: MountingCustomOptions = {}) {
  const tui = options.tui ?? makeTui();
  const theme = options.theme ?? plainTheme();
  const drive = options.drive ?? (() => undefined);
  const onDone = options.onDone ?? (() => undefined);
  const open = options.open ?? (() => undefined);
  return function custom<Result>(
    factory: CustomFactory<Result>,
    customOptions?: CustomOptions,
  ): Promise<Result> {
    return new Promise<Result>((resolve, reject) => {
      open();
      let settled = false;
      const done = (result: Result) => {
        if (settled) return;
        settled = true;
        onDone(result);
        resolve(result);
      };
      const fail = (reason: RuntimeValue) => {
        const error =
          reason instanceof Error ? reason : new Error("the custom view failed", { cause: reason });
        if (settled) throw error;
        settled = true;
        reject(error);
      };
      new Promise<MountedComponent>((mount) => {
        mount(factory(tui, theme, testKeybindings(), done));
      })
        .then((component) => {
          drive(component, customOptions);
        })
        .catch(fail);
    });
  };
}
