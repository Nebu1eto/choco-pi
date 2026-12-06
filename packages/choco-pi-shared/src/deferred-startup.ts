import { isBoolean, isRuntimeArray, isRuntimeRecord, type RuntimeValue } from "./runtime-values.ts";
import { readGlobalSlot } from "./symbols.ts";

const DEFERRED_STARTUP_SYMBOL = Symbol.for("choco-pi:deferred-startup/v1");
const STALE_EXTENSION_MESSAGE = "extension ctx is stale";

type DeferredLoader = () => Promise<void>;

interface DeferredStartupSlot {
  wave: DeferredLoader[];
  pending: Promise<void> | undefined;
  scheduled: boolean;
  closed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

function startupSlot(): DeferredStartupSlot {
  const found = readGlobalSlot(DEFERRED_STARTUP_SYMBOL);
  if (isDeferredStartupSlot(found)) return found;
  if (found !== undefined) throw new Error("Invalid deferred startup slot");
  const created: DeferredStartupSlot = {
    wave: [],
    pending: undefined,
    scheduled: false,
    closed: false,
    timer: undefined,
  };
  Object.defineProperty(globalThis, DEFERRED_STARTUP_SYMBOL, {
    value: created,
    configurable: true,
    writable: true,
    enumerable: false,
  });
  return created;
}

function isDeferredStartupSlot(value: RuntimeValue): value is DeferredStartupSlot {
  if (!isRuntimeRecord(value)) return false;
  if (
    !("wave" in value) ||
    !("pending" in value) ||
    !("scheduled" in value) ||
    !("closed" in value)
  ) {
    return false;
  }
  return (
    isRuntimeArray(value.wave) &&
    isBoolean(value.scheduled) &&
    isBoolean(value.closed) &&
    (value.pending === undefined || value.pending instanceof Promise)
  );
}

function openWave(slot: DeferredStartupSlot): void {
  if (!slot.closed && slot.pending === undefined) return;
  slot.closed = false;
  slot.pending = undefined;
  slot.scheduled = false;
  slot.wave = [];
  if (slot.timer) clearTimeout(slot.timer);
  slot.timer = undefined;
}

/** Join the one post-init load. A completed wave starts a new one on the next registration. */
export function registerDeferredLoader(loader: DeferredLoader): void {
  const slot = startupSlot();
  openWave(slot);
  slot.wave.push(loader);
}

/** Run every loader registered for the current wave. Later callers share that promise. */
export function ensureDeferredStartup(): Promise<void> {
  const slot = startupSlot();
  if (slot.pending) return slot.pending;
  const batch = slot.wave.slice();
  slot.closed = true;
  slot.pending = (async () => {
    for (const loader of batch) await loader();
  })();
  return slot.pending;
}

function isStaleExtensionError(error: RuntimeValue): boolean {
  return error instanceof Error && error.message.includes(STALE_EXTENSION_MESSAGE);
}

function ignoreStaleShutdown(error: RuntimeValue): void {
  if (isStaleExtensionError(error)) return;
  if (error instanceof Error) throw error;
  throw new Error("Deferred startup failed");
}

/**
 * Start the shared load on the next timer, after interactive init returns.
 * A caller that cannot wait schedules nothing extra once the wave is running.
 */
export function scheduleDeferredStartup(): void {
  const slot = startupSlot();
  if (slot.closed || slot.pending) return;
  if (slot.timer) clearTimeout(slot.timer);
  slot.scheduled = true;
  slot.timer = setTimeout(() => {
    const current = startupSlot();
    current.timer = undefined;
    current.scheduled = false;
    void ensureDeferredStartup().catch(ignoreStaleShutdown);
  }, 0);
}
