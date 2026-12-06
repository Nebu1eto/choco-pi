import { arr, bool, compile, lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { isFunction } from "@choco-pi/shared/runtime-values";
import {
  ensureDeferredStartup,
  registerDeferredLoader,
  scheduleDeferredStartup,
} from "@choco-pi/shared/deferred-startup";
import { readObjectProperty, type LspBoundaryValue } from "./clients/runtime-guards.ts";
import { readHostMember } from "./clients/host-member.ts";
import { resolvePackagePath } from "./clients/package-root.ts";
import { isRuntimeFunction, isRuntimeObject, type RuntimeGuard } from "./tools/runtime-values.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TURN_SUMMARY_CUSTOM_TYPE } from "./clients/turn-summary.ts";
import { renderTurnSummaryMessage } from "./clients/turn-summary-render.ts";
import registrationManifestJson from "./registration-manifest.json" with { type: "json" };

type HostTool = Parameters<ExtensionAPI["registerTool"]>[0];
type HostCommand = Parameters<ExtensionAPI["registerCommand"]>[1];
type HostCommandHandler = HostCommand["handler"];
type HostFlag = Parameters<ExtensionAPI["registerFlag"]>[1];
interface DeferredEvent {
  readonly __chocoPiLspEventBrand?: never;
}

interface DeferredContext {
  readonly __chocoPiLspContextBrand?: never;
}

type DeferredEventResult = object | void;
type DeferredEventHandler = (
  event: DeferredEvent,
  ctx: DeferredContext,
) => DeferredEventResult | Promise<DeferredEventResult>;

interface ManifestTool {
  metadata: Omit<HostTool, "execute" | "renderCall" | "renderResult">;
  functionKeys: string[];
}

interface ManifestCommand {
  name: string;
  metadata: Omit<HostCommand, "handler">;
  functionKeys: string[];
}

interface ManifestFlag {
  name: string;
  options: HostFlag;
}

interface ManifestSchemaMetadata {
  toolName: string;
  path: Array<string | number>;
  key: string;
  value: string | boolean;
}

interface RegistrationManifest {
  tools: ManifestTool[];
  commands: ManifestCommand[];
  events: string[];
  flags: ManifestFlag[];
  renderers: string[];
  schemaMetadata: ManifestSchemaMetadata[];
}

interface CapturedRuntime {
  tools: Map<string, HostTool>;
  commands: Map<string, HostCommandHandler>;
  events: Map<string, DeferredEventHandler>;
}

const ManifestFlagDescriptionSchema = { description: opt(str()) } as const;

const isRegistrationManifest: RuntimeGuard<RegistrationManifest> = compile(
  obj(
    {
      tools: arr(
        obj(
          {
            metadata: obj(
              {
                name: str(),
                label: str(),
                description: str(),
                promptSnippet: opt(str()),
                defaultActive: opt(bool()),
                parameters: obj({}, { open: true }),
              },
              { open: true },
            ),
            functionKeys: arr(str()),
          },
          { open: true },
        ),
      ),
      commands: arr(
        obj(
          {
            name: str(),
            metadata: obj({ description: opt(str()) }, { open: true }),
            functionKeys: arr(str()),
          },
          { open: true },
        ),
      ),
      events: arr(str()),
      flags: arr(
        obj(
          {
            name: str(),
            options: union([
              obj(
                { ...ManifestFlagDescriptionSchema, type: lit("boolean"), default: opt(bool()) },
                { open: true },
              ),
              obj(
                { ...ManifestFlagDescriptionSchema, type: lit("string"), default: opt(str()) },
                { open: true },
              ),
            ]),
          },
          { open: true },
        ),
      ),
      renderers: arr(str()),
      schemaMetadata: arr(
        obj(
          {
            toolName: str(),
            path: arr(union([str(), num()])),
            key: str(),
            value: union([str(), bool()]),
          },
          { open: true },
        ),
      ),
    },
    { open: true },
  ),
).check;

function loadRegistrationManifest(): RegistrationManifest {
  const parsed: LspBoundaryValue = registrationManifestJson;
  if (!isRegistrationManifest(parsed)) {
    throw new Error(
      "choco-pi-lsp registration-manifest.json does not match the registration contract",
    );
  }
  return parsed;
}

const manifest = loadRegistrationManifest();

function restoreRegistrationSchemaMetadata(registration: RegistrationManifest): void {
  const tools = new Map(registration.tools.map((tool) => [tool.metadata.name, tool]));
  for (const metadata of registration.schemaMetadata) {
    const tool = tools.get(metadata.toolName);
    if (!tool) throw new Error(`Missing registration metadata for ${metadata.toolName}`);
    let target: object = tool.metadata.parameters;
    for (const segment of metadata.path) {
      const next: LspBoundaryValue = Object.getOwnPropertyDescriptor(target, segment)?.value;
      if (next === null || !(isRuntimeObject(next) || isRuntimeFunction(next))) {
        throw new Error(`Invalid registration schema path for ${metadata.toolName}`);
      }
      target = next;
    }
    Object.defineProperty(target, metadata.key, {
      value: metadata.value,
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }
}

restoreRegistrationSchemaMetadata(manifest);

function createRegistrationAdapter(pi: ExtensionAPI, captured: CapturedRuntime): ExtensionAPI {
  const registrationOverrides = new Map<PropertyKey, LspBoundaryValue>([
    [
      "registerTool",
      (candidate: HostTool): void => {
        captured.tools.set(candidate.name, candidate);
      },
    ],
    [
      "registerCommand",
      (name: string, options: HostCommand): void => {
        captured.commands.set(name, options.handler);
      },
    ],
    ["registerFlag", (): void => {}],
    ["registerMessageRenderer", (): void => {}],
    [
      "on",
      (channel: string, handler: DeferredEventHandler): void => {
        captured.events.set(channel, handler);
      },
    ],
  ]);
  return new Proxy(pi, {
    get(host, property): LspBoundaryValue {
      if (registrationOverrides.has(property)) return registrationOverrides.get(property);
      const member = readHostMember(host, property);
      return isFunction(member) ? member.bind(host) : member;
    },
    getOwnPropertyDescriptor(host, property) {
      if (!registrationOverrides.has(property)) {
        return Reflect.getOwnPropertyDescriptor(host, property);
      }
      const value = registrationOverrides.get(property);
      return { value, writable: true, enumerable: true, configurable: true };
    },
  });
}

async function captureRuntime(pi: ExtensionAPI): Promise<CapturedRuntime> {
  const captured: CapturedRuntime = { tools: new Map(), commands: new Map(), events: new Map() };
  const runtimeExtension = await import("./runtime-extension.ts");
  await runtimeExtension.default(createRegistrationAdapter(pi, captured));
  return captured;
}

function requireRuntimeTool(runtime: CapturedRuntime, name: string): HostTool {
  const tool = runtime.tools.get(name);
  if (!tool) throw new Error(`choco-pi-lsp runtime did not register tool ${name}`);
  return tool;
}

export default function chocoPiLspExtension(pi: ExtensionAPI): void {
  let runtime: CapturedRuntime | undefined;
  let runtimePromise: Promise<CapturedRuntime> | undefined;
  const getRuntime = (): Promise<CapturedRuntime> => {
    runtimePromise ??= captureRuntime(pi).then((captured) => {
      runtime = captured;
      return captured;
    });
    return runtimePromise;
  };

  for (const flag of manifest.flags) {
    pi.registerFlag(flag.name, flag.options);
  }

  for (const command of manifest.commands) {
    pi.registerCommand(command.name, {
      ...command.metadata,
      async handler(...args: Parameters<HostCommandHandler>) {
        await ensureDeferredStartup();
        const captured = await getRuntime();
        const handler = captured.commands.get(command.name);
        if (!handler) {
          throw new Error(`choco-pi-lsp runtime did not register command ${command.name}`);
        }
        return handler(...args);
      },
    });
  }

  for (const item of manifest.tools) {
    const name = item.metadata.name;
    const tool: HostTool = {
      ...item.metadata,
      async execute(...args: Parameters<HostTool["execute"]>) {
        await ensureDeferredStartup();
        const captured = await getRuntime();
        return requireRuntimeTool(captured, name).execute(...args);
      },
    };
    if (item.functionKeys.includes("renderCall")) {
      tool.renderCall = (...args: Parameters<NonNullable<HostTool["renderCall"]>>) => {
        const renderCall = runtime?.tools.get(name)?.renderCall;
        if (!renderCall) {
          void getRuntime();
          throw new Error(`choco-pi-lsp runtime renderer for ${name} is not ready`);
        }
        return renderCall(...args);
      };
    }
    if (item.functionKeys.includes("renderResult")) {
      tool.renderResult = (...args: Parameters<NonNullable<HostTool["renderResult"]>>) => {
        const renderResult = runtime?.tools.get(name)?.renderResult;
        if (!renderResult) {
          void getRuntime();
          throw new Error(`choco-pi-lsp runtime renderer for ${name} is not ready`);
        }
        return renderResult(...args);
      };
    }
    try {
      pi.registerTool(tool);
    } catch {}
  }

  const hostOn = readObjectProperty(pi, "on");
  registerStartupEvents(pi, hostOn, getRuntime);

  if (
    pi.registerMessageRenderer instanceof Function &&
    manifest.renderers.includes(TURN_SUMMARY_CUSTOM_TYPE)
  ) {
    pi.registerMessageRenderer(TURN_SUMMARY_CUSTOM_TYPE, renderTurnSummaryMessage);
  }
}

function registerStartupEvents(
  pi: ExtensionAPI,
  hostOn: LspBoundaryValue,
  getRuntime: () => Promise<CapturedRuntime>,
): void {
  let savedSessionStart: { event: DeferredEvent; ctx: DeferredContext } | undefined;
  registerDeferredLoader(async () => {
    const captured = await getRuntime();
    const handler = captured.events.get("session_start");
    if (!savedSessionStart || !handler) return;
    await handler(savedSessionStart.event, savedSessionStart.ctx);
  });
  if (!isRuntimeFunction(hostOn)) throw new Error("choco-pi-lsp host API has no on() registration");
  for (const channel of manifest.events) {
    if (channel === "resources_discover") {
      hostOn.call(pi, channel, () => ({
        skillPaths: [resolvePackagePath(import.meta.url, "skills")],
      }));
      continue;
    }
    if (channel === "session_start") {
      hostOn.call(pi, channel, (event: DeferredEvent, ctx: DeferredContext) => {
        savedSessionStart = { event, ctx };
        scheduleDeferredStartup();
      });
      continue;
    }
    const forwardEvent: DeferredEventHandler = async (event, ctx) => {
      await ensureDeferredStartup();
      const captured = await getRuntime();
      const handler = captured.events.get(channel);
      if (!handler) throw new Error("choco-pi-lsp runtime did not register " + channel);
      return handler(event, ctx);
    };
    hostOn.call(pi, channel, forwardEvent);
  }
}
