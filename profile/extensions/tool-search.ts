import { isPrefixLocked, lockPrefix, publishPrefixLock, unlockPrefix } from "./lib/prefix-lock.ts";
import { createToolSearchToolDefinition, DISABLED_TOOL_NAMES } from "./lib/tool-search-tool.ts";
import { isInputSchemaDeclarable } from "./lib/tool-search-declarable.ts";
import { readChildSessionProbe } from "./lib/usage-limit-contract.ts";
import {
  ALWAYS_ACTIVE_TOOL_NAMES,
  isDeclarableExposure,
  isSearchLoadedExposure,
  publishLeanSurface,
  TOOL_SEARCH_TOOL_NAME,
} from "./lib/tool-surface.ts";
import {
  parseArgs,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type ToolExposure,
} from "@earendil-works/pi-coding-agent";
import { hasCanonicalSearch } from "../../packages/choco-pi-web-search/index.ts";

export {
  ALWAYS_ACTIVE_TOOL_NAMES,
  LEAN_SURFACE_SYMBOL,
  type LeanSurfacePolicy,
} from "./lib/tool-surface.ts";

const LEGACY_SEARCH_TOOL_NAMES = new Set<string>([
  "web_run",
  "web__run",
  "synthetic_web_search",
  "agent_browser_web_search",
]);

function loadingForChildSession(): boolean {
  try {
    return readChildSessionProbe()?.isChildSessionContext() === true;
  } catch {
    return true;
  }
}

class LeanToolSurface {
  private readonly pi: ExtensionAPI;
  private scheduledImmediate: ReturnType<typeof setImmediate> | undefined;
  private initialized = false;
  private awaited: AwaitedTools = NOTHING_AWAITED;
  private activeBeforeTree: ReadonlySet<string> | undefined;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  withoutUnavailableTools(names: readonly string[]): string[] {
    const canonicalSearch = hasCanonicalSearch(this.pi.events);
    return names.filter(
      (name) =>
        !DISABLED_TOOL_NAMES.has(name) && (!canonicalSearch || !LEGACY_SEARCH_TOOL_NAMES.has(name)),
    );
  }

  private computeLeanSurface(): string[] {
    const tools = this.pi.getAllTools();
    const exposures = new Map<string, ToolExposure | undefined>(
      tools.map((tool) => [tool.name, tool.exposure]),
    );
    const undeclarable = new Set(
      tools.filter((tool) => !isInputSchemaDeclarable(tool.parameters)).map((tool) => tool.name),
    );
    const available = new Set(this.withoutUnavailableTools([...exposures.keys()]));
    const surface = new Set<string>();
    const include = (name: string): void => {
      if (available.has(name)) surface.add(name);
    };
    for (const name of ALWAYS_ACTIVE_TOOL_NAMES) {
      if (name !== TOOL_SEARCH_TOOL_NAME && isDeclarableExposure(exposures.get(name))) {
        include(name);
      }
    }
    for (const name of this.pi.getActiveTools()) {
      if (name === TOOL_SEARCH_TOOL_NAME || !exposures.has(name) || undeclarable.has(name))
        continue;
      const exposure = exposures.get(name);
      if (isSearchLoadedExposure(exposure)) include(name);
      else if (this.initialized && isDeclarableExposure(exposure)) include(name);
    }
    if (
      exposures.has(TOOL_SEARCH_TOOL_NAME) &&
      isDeclarableExposure(exposures.get(TOOL_SEARCH_TOOL_NAME))
    ) {
      include(TOOL_SEARCH_TOOL_NAME);
    }
    return [...surface];
  }

  private commitLeanSurface(): void {
    if (isPrefixLocked()) return;
    const names = this.computeLeanSurface();
    const active = this.pi.getActiveTools();
    this.initialized = true;
    if (active.length === names.length && active.every((name, index) => name === names[index])) {
      return;
    }
    this.pi.setActiveTools(names);
  }

  private cancelScheduledLeanSurface(): void {
    if (this.scheduledImmediate !== undefined) clearImmediate(this.scheduledImmediate);
    this.scheduledImmediate = undefined;
  }

  private scheduleLeanSurface(): void {
    if (this.scheduledImmediate !== undefined) return;
    this.scheduledImmediate = setImmediate(() => {
      this.scheduledImmediate = undefined;
      this.commitLeanSurface();
    });
  }

  private awaitUnregistered(
    names: ReadonlySet<string>,
    accepts: AwaitedTools["accepts"],
  ): AwaitedTools {
    const registered = new Set(this.pi.getAllTools().map((tool) => tool.name));
    return { names: new Set([...names].filter((name) => !registered.has(name))), accepts };
  }

  private activateAwaitedTools(): void {
    const { names, accepts } = this.awaited;
    this.awaited = NOTHING_AWAITED;
    if (names.size === 0) return;
    const declarable = this.pi
      .getAllTools()
      .filter((tool) => isInputSchemaDeclarable(tool.parameters));
    const exposures = new Map(declarable.map((tool) => [tool.name, tool.exposure]));
    const active = this.pi.getActiveTools();
    const ready = [...names].filter(
      (name) => exposures.has(name) && !active.includes(name) && accepts(exposures.get(name)),
    );
    if (ready.length > 0) this.pi.setActiveTools([...active, ...ready]);
  }

  sessionStart(ctx: ExtensionContext): void {
    unlockPrefix();
    this.initialized = false;
    const record = readBranchToolRecord(ctx.sessionManager.getBranch());
    this.awaited = record
      ? this.awaitUnregistered(withoutCliRemovals(record.current), isSearchLoadedExposure)
      : NOTHING_AWAITED;
    this.scheduleLeanSurface();
  }

  beforeAgentStart(): void {
    this.cancelScheduledLeanSurface();
    this.commitLeanSurface();
    lockPrefix();
    this.activateAwaitedTools();
  }

  sessionShutdown(): void {
    this.cancelScheduledLeanSurface();
  }

  modelSelect(): void {
    unlockPrefix();
    this.scheduleLeanSurface();
  }

  sessionBeforeTree(): void {
    this.activeBeforeTree = new Set(this.pi.getActiveTools());
  }

  sessionTree(ctx: ExtensionContext): void {
    const before = this.activeBeforeTree;
    this.activeBeforeTree = undefined;
    this.awaited = NOTHING_AWAITED;
    const record = before && readBranchToolRecord(ctx.sessionManager.getBranch());
    if (!before || !record) return;
    const active = this.pi.getActiveTools();
    const kept = active.filter((name) => before.has(name) || record.mentioned.has(name));
    if (kept.length === active.length) return;
    this.awaited = this.awaitUnregistered(record.current, () => true);
    this.pi.setActiveTools(kept);
  }
}

export default function toolSearch(pi: ExtensionAPI): void {
  publishLeanSurface();
  publishPrefixLock();
  if (loadingForChildSession()) return;
  const surface = new LeanToolSurface(pi);

  pi.registerTool(
    createToolSearchToolDefinition({
      host: pi,
      isAvailable: (name) => surface.withoutUnavailableTools([name]).length === 1,
    }),
  );

  pi.on("session_start", (_event, ctx) => {
    surface.sessionStart(ctx);
  });
  pi.on("before_agent_start", () => {
    surface.beforeAgentStart();
  });
  pi.on("session_shutdown", () => {
    surface.sessionShutdown();
  });
  pi.on("model_select", () => {
    surface.modelSelect();
  });
  pi.on("session_before_tree", () => {
    surface.sessionBeforeTree();
  });
  pi.on("session_tree", (_event, ctx) => {
    surface.sessionTree(ctx);
  });
}

interface AwaitedTools {
  names: ReadonlySet<string>;
  accepts: (exposure: ToolExposure | undefined) => boolean;
}

const NOTHING_AWAITED: AwaitedTools = { names: new Set(), accepts: () => false };

interface BranchToolRecord {
  mentioned: ReadonlySet<string>;
  current: ReadonlySet<string>;
}

function readBranchToolRecord(branch: readonly SessionEntry[]): BranchToolRecord | undefined {
  const mentioned = new Set<string>();
  const current = new Set<string>();
  let recorded = false;
  for (const entry of branch) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    recorded = true;
    for (const tool of entry.message.toolsRemoved ?? []) {
      mentioned.add(tool.name);
      current.delete(tool.name);
    }
    for (const tool of entry.message.toolsAdded ?? []) {
      mentioned.add(tool.name);
      current.add(tool.name);
    }
  }
  return recorded ? { mentioned, current } : undefined;
}

function withoutCliRemovals(names: ReadonlySet<string>): Set<string> {
  const modifiers = (parseArgs(process.argv.slice(2)).tools ?? []).filter(
    (entry) => entry.startsWith("+") || entry.startsWith("-"),
  );
  const removed = (name: string): boolean =>
    modifiers.reduce((isRemoved, entry) => {
      if (entry === `-${name}`) return true;
      if (entry === `+${name}`) return false;
      return isRemoved;
    }, false);
  return new Set([...names].filter((name) => !removed(name)));
}
