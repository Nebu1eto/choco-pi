import { randomUUID } from "node:crypto";
import { arr, compile, lit, num, obj, str, unknown } from "@earendil-works/pi-schema";
import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import {
  checkedFields,
  isJsonObject,
  isNumber,
  isString,
  jsonText,
  type JsonField,
  type JsonObject,
  type JsonValue,
} from "./json.ts";
import {
  parseLookResponse,
  serializeOutline,
  type Outline,
  type SerializedOutline,
} from "./outline.ts";
import { currentSessionScope, type SessionScope } from "./runtime.ts";

export interface CdpConsoleEntry {
  level: string;
  text: string;
}

export interface CdpPageContext {
  contextId: string;
  targetId: string;
  title: string;
  url: string;
}

export interface CdpSnapshotTarget {
  ref: string;
  source: "browser_ax";
  role: string;
  name: string;
  value?: string;
  actions: string[];
  backendNodeId?: number;
}

export interface CdpPageSnapshot {
  contextId: string;
  snapshotId: string;
  targetId: string;
  title: string;
  url: string;
  capturedAt: number;
  text: string;
  targets: CdpSnapshotTarget[];
  outline: SerializedOutline;
  viewport?: { width: number; height: number };
  diagnostics: {
    cdp: "connected";
    targetCount: number;
  };
}

export interface CdpEvaluationResult {
  contextId: string;
  value: JsonField;
}

interface CdpRawOutlineNode extends JsonObject {
  ref: string;
  role: string;
  subrole: string;
  identifier: string;
  title: string;
  description: string;
  value: string;
  actions: string[];
  canPress: boolean;
  canFocus: boolean;
  canSetValue: boolean;
  canScroll: boolean;
  canIncrement: boolean;
  canDecrement: boolean;
  isTextInput: boolean;
  rect: { x: number; y: number; w: number; h: number };
  children: CdpRawOutlineNode[];
}

interface CdpAxNode {
  nodeId?: string;
  parentId?: string;
  role: string;
  name: string;
  description: string;
  value: string;
  backendNodeId?: number;
  childIds: string[];
}

export interface WindowFrame {
  x: number;
  y: number;
  w: number;
  h: number;
}

const COMMAND_TIMEOUT_MS = 5_000;
const CDP_CONTEXT_PREFIX = "browser:";
const NAVIGATE_LOAD_TIMEOUT_MS = 10_000;
const CONNECT_FAILURE_RETRY_MS = 5_000;
const CONSOLE_BUFFER_LIMIT = 20;

type CdpCommandResult = JsonObject | undefined;

const OPEN = { open: true };
const isCdpResponse = compile(obj({ id: num() }, OPEN)).check;
const isCdpEvent = compile(obj({ method: str() }, OPEN)).check;
const isAxTreeResult = compile(obj({ nodes: arr(unknown()) }, OPEN)).check;
const isResolvedNode = compile(obj({ object: obj({ objectId: str() }, OPEN) }, OPEN)).check;
const isConnectedProbeResult = compile(
  obj({ result: obj({ value: lit(true) }, OPEN) }, OPEN),
).check;
const isWindowBoundsResult = compile(
  obj({ bounds: obj({ left: num(), top: num(), width: num(), height: num() }, OPEN) }, OPEN),
).check;
const isPageTargetEntry = compile(obj({ id: str(), type: str(), title: str() }, OPEN)).check;

function objectField(record: JsonObject | undefined, key: string): JsonObject | undefined {
  const value = record?.[key];
  return isJsonObject(value) ? value : undefined;
}

function parseCdpMessage(raw: string): JsonObject | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return isJsonObject(parsed) ? parsed : undefined;
}

function remoteObjectText(arg: JsonValue): string {
  const remote = isJsonObject(arg) ? arg : undefined;
  if (remote?.value !== undefined) return jsonText(remote.value);
  return jsonText(remote?.description ?? "");
}

function consoleApiEntry(params: JsonObject | undefined): CdpConsoleEntry {
  const argsValue = params?.args;
  const args = Array.isArray(argsValue) ? argsValue : [];
  const text = args.map(remoteObjectText).filter(Boolean).join(" ");
  return { level: jsonText(params?.type ?? "log"), text };
}

function exceptionEntry(params: JsonObject | undefined): CdpConsoleEntry {
  const details = objectField(params, "exceptionDetails");
  const text =
    objectField(details, "exception")?.description ?? details?.text ?? "Uncaught exception";
  return { level: "exception", text: jsonText(text) };
}

function unmodifiedKeyText(key: string): string | undefined {
  if (key.length === 1) return key;
  return key === "Enter" ? "\r" : undefined;
}

function pageActionFailureCode(error: Error): string {
  if (error instanceof CdpPageScriptError) return "page_script_exception";
  if (error instanceof CdpDetachedNodeError) return "element_detached";
  return "cdp_failed";
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Operation aborted.", "AbortError");
}

export class CdpActionError extends Error {
  readonly code: string;
  readonly effectPossible: boolean;

  constructor(message: string, code: string, effectPossible: boolean, options?: ErrorOptions) {
    super(message, options);
    this.name = "CdpActionError";
    this.code = code;
    this.effectPossible = effectPossible;
  }
}

const CDP_MODIFIER_BITS = new Map([
  ["alt", 1],
  ["option", 1],
  ["control", 2],
  ["ctrl", 2],
  ["meta", 4],
  ["command", 4],
  ["cmd", 4],
  ["shift", 8],
]);

const CDP_NAMED_KEY_CODES: ReadonlyMap<string, number> = new Map<string, number>([
  ["Enter", 13],
  ["Tab", 9],
  ["Escape", 27],
  ["Backspace", 8],
  ["Delete", 46],
  ["Insert", 45],
  ["Home", 36],
  ["End", 35],
  ["PageUp", 33],
  ["PageDown", 34],
  ["ArrowLeft", 37],
  ["ArrowUp", 38],
  ["ArrowRight", 39],
  ["ArrowDown", 40],
  ...Array.from({ length: 12 }, (_, index): [string, number] => [`F${index + 1}`, 112 + index]),
]);

interface CdpKeyIdentity {
  code?: string;
  windowsVirtualKeyCode?: number;
}

function cdpKeyIdentity(key: string): CdpKeyIdentity {
  const named = CDP_NAMED_KEY_CODES.get(key);
  if (named !== undefined) return { code: key, windowsVirtualKeyCode: named };
  if (/^[a-z]$/i.test(key)) {
    const upper = key.toUpperCase();
    return { code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0) };
  }
  if (/^[0-9]$/.test(key)) return { code: `Digit${key}`, windowsVirtualKeyCode: key.charCodeAt(0) };
  if (key === " ") return { code: "Space", windowsVirtualKeyCode: 32 };
  return {};
}

function cdpModifierBit(key: string): number | undefined {
  return CDP_MODIFIER_BITS.get(key.toLowerCase());
}

const CDP_MACOS_EDITING_LIMIT =
  'On macOS, Cmd editing shortcuts such as ["cmd","a"] (select all, copy, cut, paste, undo, redo) do not run on browser pages; use set_text to replace a field\'s text.';

export function cdpKeysProblem(keys: readonly string[]): string | undefined {
  if (keys.length === 0) return "keypress.keys must contain at least one key.";
  const unsupported = keys.filter(
    (key) => cdpModifierBit(key) === undefined && key.length !== 1 && !CDP_NAMED_KEY_CODES.has(key),
  );
  if (unsupported.length > 0)
    return `Browser keypress cannot send ${unsupported.map((key) => JSON.stringify(key)).join(", ")}: browser pages take DOM key values, either one character or a named key such as "Enter", "Tab", "Escape", "Backspace", "ArrowRight", "PageDown", or "F5", with any modifiers (shift, ctrl, alt/option, cmd/meta) as separate keys before it. ${CDP_MACOS_EDITING_LIMIT}`;
  if (keys.every((key) => cdpModifierBit(key) !== undefined))
    return `Browser keypress keys ${JSON.stringify(keys)} are only modifiers, so nothing would be pressed; add the key to press after the modifiers.`;
  return undefined;
}

function scriptExceptionMessage(details: JsonValue | undefined): string | undefined {
  if (details === undefined) return undefined;
  if (!isJsonObject(details)) return "Page script threw an exception.";
  const exception = isJsonObject(details.exception) ? details.exception : undefined;
  const description = exception && isString(exception.description) ? exception.description : "";
  const text = isString(details.text) ? details.text : "";
  return `Page script threw: ${(description || text || "unknown exception").split("\n")[0]}`;
}

function isAbortError(error: Error): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

class CdpProtocolError extends Error {}

class CdpPageScriptError extends Error {}

class CdpDetachedNodeError extends Error {}

const CDP_CONNECTED_PROBE = "function(){ return this.isConnected; }";

export interface CdpTransport {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
}
let createTransport: (url: string) => CdpTransport = (url) => new WebSocket(url);

export function replaceCdpTransportForTest(factory: (url: string) => CdpTransport): () => void {
  const previous = createTransport;
  createTransport = factory;
  return () => {
    createTransport = previous;
  };
}

export class CdpTab {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (result: CdpCommandResult) => void; reject: (error: Error) => void }
  >();
  private consoleBuffer: CdpConsoleEntry[] = [];
  private loadFired: (() => void) | undefined;
  private readonly ws: CdpTransport;
  readonly targetId: string;
  public title: string;
  private inputCommandSent = false;

  private constructor(ws: CdpTransport, targetId: string, title: string) {
    this.ws = ws;
    this.targetId = targetId;
    this.title = title;
  }

  static async connect(
    wsUrl: string,
    targetId: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<CdpTab> {
    checkAbort(signal);
    const ws = createTransport(wsUrl);
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          ws.onopen = null;
          ws.onerror = null;
        };
        const fail = (error: Error) => {
          cleanup();
          reject(error);
        };
        const abort = () => {
          fail(new DOMException("Operation aborted.", "AbortError"));
        };
        const timer = setTimeout(() => {
          fail(new Error(`Timed out connecting to CDP target at ${wsUrl}`));
        }, COMMAND_TIMEOUT_MS);
        signal?.addEventListener("abort", abort, { once: true });
        ws.onopen = () => {
          cleanup();
          resolve();
        };
        ws.onerror = () => {
          fail(new Error(`Failed to connect to CDP target at ${wsUrl}`));
        };
      });

      const tab = new CdpTab(ws, targetId, title);
      ws.onmessage = (event) => {
        tab.handleMessage(String(event.data));
      };
      ws.onclose = () => {
        tab.rejectAllPending(new Error("CDP connection closed."));
      };
      ws.onerror = () => {
        tab.rejectAllPending(new Error("CDP connection error."));
      };
      checkAbort(signal);
      await tab.send("Runtime.enable", {}, signal);
      await tab.send("Page.enable", {}, signal);
      return tab;
    } catch (error) {
      try {
        ws.close();
      } catch {}
      throw error;
    }
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  get inputSent(): boolean {
    return this.inputCommandSent;
  }

  close(): void {
    this.loadFired?.();
    this.loadFired = undefined;
    this.rejectAllPending(new Error("CDP connection closed."));
    try {
      this.ws.close();
    } catch {}
  }

  async evaluate(expression: string): Promise<JsonField> {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      timeout: COMMAND_TIMEOUT_MS,
      awaitPromise: true,
    });
    return objectField(result, "result")?.value;
  }

  async accessibilityTree(): Promise<CdpAxNode[]> {
    const result = await this.send("Accessibility.getFullAXTree");
    if (!isAxTreeResult(result)) return [];
    return result.nodes.flatMap((raw: RuntimeValue) => decodeAxNode(raw) ?? []);
  }

  async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve) => {
      this.loadFired = resolve;
    });
    try {
      await this.send("Page.navigate", { url });
      await Promise.race([
        loaded,
        new Promise<void>((resolve) => setTimeout(resolve, NAVIGATE_LOAD_TIMEOUT_MS)),
      ]);
    } finally {
      this.loadFired = undefined;
    }
  }

  async clickBackendNode(backendNodeId: number, signal?: AbortSignal): Promise<void> {
    await this.withBackendNode(
      backendNodeId,
      "function(){ this.scrollIntoView({block:'center', inline:'center'}); if (typeof this.focus === 'function') this.focus({preventScroll: true}); this.click(); }",
      [],
      signal,
    );
  }

  async typeIntoBackendNode(
    backendNodeId: number,
    text: string,
    replace: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.withBackendNode(
      backendNodeId,
      "function(text, replace){ this.scrollIntoView({block:'center', inline:'center'}); this.focus(); if (replace) { if ('value' in this) this.value = ''; else this.textContent = ''; } if ('value' in this) this.value += text; else this.textContent = (this.textContent || '') + text; this.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:text})); this.dispatchEvent(new Event('change', {bubbles:true})); }",
      [text, replace],
      signal,
    );
  }

  async scrollBy(
    deltaX: number,
    deltaY: number,
    backendNodeId?: number,
    signal?: AbortSignal,
  ): Promise<void> {
    if (backendNodeId) {
      await this.withBackendNode(
        backendNodeId,
        "function(dx, dy){ this.scrollIntoView({block:'center', inline:'center'}); this.scrollBy(dx, dy); }",
        [deltaX, deltaY],
        signal,
      );
      return;
    }
    const result = await this.deliver(
      "Runtime.evaluate",
      {
        expression: `window.scrollBy(${JSON.stringify(deltaX)}, ${JSON.stringify(deltaY)})`,
      },
      signal,
    );
    const exception = scriptExceptionMessage(result?.exceptionDetails);
    if (exception) throw new CdpPageScriptError(exception);
  }

  async typeIntoFocused(text: string, signal?: AbortSignal): Promise<void> {
    await this.deliver("Input.insertText", { text }, signal);
  }

  async focusBackendNode(backendNodeId: number, signal?: AbortSignal): Promise<void> {
    await this.withBackendNode(
      backendNodeId,
      "function(){ this.scrollIntoView({block:'center', inline:'center'}); this.focus(); const active = this.getRootNode().activeElement; if (active !== this && !(active && this.contains(active))) throw new Error('The element did not take keyboard focus.'); }",
      [],
      signal,
    );
  }

  async keypress(keys: string[], signal?: AbortSignal): Promise<void> {
    const modifiers = keys.reduce((bits, key) => bits | (cdpModifierBit(key) ?? 0), 0);
    for (const key of keys.filter((candidate) => cdpModifierBit(candidate) === undefined)) {
      checkAbort(signal);
      const identity = cdpKeyIdentity(key);
      const text = modifiers === 0 ? unmodifiedKeyText(key) : undefined;
      try {
        await this.deliver(
          "Input.dispatchKeyEvent",
          {
            type: "keyDown",
            key,
            ...identity,
            text,
            modifiers,
          },
          signal,
        );
      } finally {
        await this.deliver("Input.dispatchKeyEvent", {
          type: "keyUp",
          key,
          ...identity,
          modifiers,
        });
      }
      checkAbort(signal);
    }
  }

  async mouseAt(
    x: number,
    y: number,
    type: "mouseMoved" | "mousePressed" | "mouseReleased",
    button: "left" | "right" | "middle" = "left",
    clickCount = 1,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.deliver(
      "Input.dispatchMouseEvent",
      {
        type,
        x,
        y,
        button: type === "mouseMoved" ? "none" : button,
        clickCount,
      },
      signal,
    );
  }

  async dragPath(path: Array<{ x: number; y: number }>, signal?: AbortSignal): Promise<void> {
    if (path.length < 2) throw new Error("CDP drag requires at least two points.");
    checkAbort(signal);
    let last = path[0];
    try {
      await this.mouseAt(last.x, last.y, "mousePressed", "left", 1, signal);
      for (const point of path.slice(1)) {
        checkAbort(signal);
        last = point;
        await this.deliver(
          "Input.dispatchMouseEvent",
          {
            type: "mouseMoved",
            x: point.x,
            y: point.y,
            button: "left",
            buttons: 1,
          },
          signal,
        );
      }
    } finally {
      await this.mouseAt(last.x, last.y, "mouseReleased");
    }
    checkAbort(signal);
  }

  async clickAt(
    x: number,
    y: number,
    button: "left" | "right" | "middle",
    clickCount: number,
    signal?: AbortSignal,
  ): Promise<void> {
    checkAbort(signal);
    try {
      await this.mouseAt(x, y, "mousePressed", button, clickCount, signal);
    } finally {
      await this.mouseAt(x, y, "mouseReleased", button, clickCount);
    }
    checkAbort(signal);
  }

  private async withBackendNode(
    backendNodeId: number,
    functionDeclaration: string,
    args: JsonValue[] = [],
    signal?: AbortSignal,
  ): Promise<void> {
    const resolved = await this.send("DOM.resolveNode", { backendNodeId }, signal);
    checkAbort(signal);
    if (!isResolvedNode(resolved))
      throw new Error(`CDP could not resolve backend node ${backendNodeId}.`);
    const { objectId } = resolved.object;
    if (!(await this.isConnectedObject(objectId, signal)))
      throw new CdpDetachedNodeError(
        "The target element is no longer in the page; it was removed after the state was observed.",
      );
    const result = await this.deliver(
      "Runtime.callFunctionOn",
      {
        objectId,
        functionDeclaration,
        arguments: args.map((value) => ({ value })),
      },
      signal,
    );
    const exception = scriptExceptionMessage(result?.exceptionDetails);
    if (exception) throw new CdpPageScriptError(exception);
  }

  async unresolvedBackendNodes(
    backendNodeIds: readonly number[],
    signal?: AbortSignal,
  ): Promise<number[]> {
    const objectGroup = "pi-computer-use-preflight";
    const unresolved: number[] = [];
    try {
      for (const backendNodeId of backendNodeIds) {
        checkAbort(signal);
        if (!(await this.resolvesToConnectedNode(backendNodeId, objectGroup, signal)))
          unresolved.push(backendNodeId);
      }
    } finally {
      if (this.isOpen)
        await this.send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => undefined);
    }
    return unresolved;
  }

  private async resolvesToConnectedNode(
    backendNodeId: number,
    objectGroup: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    try {
      const resolved = await this.send("DOM.resolveNode", { backendNodeId, objectGroup }, signal);
      return (
        isResolvedNode(resolved) && (await this.isConnectedObject(resolved.object.objectId, signal))
      );
    } catch (error) {
      if (!(error instanceof CdpProtocolError)) throw error;
      return false;
    }
  }

  private async isConnectedObject(objectId: string, signal?: AbortSignal): Promise<boolean> {
    const result = await this.send(
      "Runtime.callFunctionOn",
      { objectId, functionDeclaration: CDP_CONNECTED_PROBE, returnByValue: true },
      signal,
    );
    return isConnectedProbeResult(result);
  }

  async windowBounds(): Promise<WindowFrame | undefined> {
    const result = await this.send("Browser.getWindowForTarget", { targetId: this.targetId });
    if (!isWindowBoundsResult(result)) return undefined;
    const { left, top, width, height } = result.bounds;
    return { x: left, y: top, w: width, h: height };
  }

  drainConsole(): CdpConsoleEntry[] {
    const entries = this.consoleBuffer;
    this.consoleBuffer = [];
    return entries;
  }

  private deliver(
    method: string,
    params: JsonObject = {},
    signal?: AbortSignal,
  ): Promise<CdpCommandResult> {
    checkAbort(signal);
    this.inputCommandSent = true;
    return this.send(method, params, signal);
  }

  private send(
    method: string,
    params: JsonObject = {},
    signal?: AbortSignal,
  ): Promise<CdpCommandResult> {
    checkAbort(signal);
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        this.pending.delete(id);
      };
      const fail = (error: Error) => {
        cleanup();
        reject(error);
      };
      const abort = () => {
        fail(new DOMException("Operation aborted.", "AbortError"));
      };
      const timer = setTimeout(() => {
        fail(new Error(`CDP command '${method}' timed out after ${COMMAND_TIMEOUT_MS}ms.`));
      }, COMMAND_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: fail,
      });
      signal?.addEventListener("abort", abort, { once: true });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleMessage(raw: string): void {
    const message = parseCdpMessage(raw);
    const response = checkedFields(message, isCdpResponse);
    if (response) {
      this.settleResponse(response.required.id, response.record);
      return;
    }
    const event = checkedFields(message, isCdpEvent);
    if (event) this.handleEvent(event.required.method, objectField(event.record, "params"));
  }

  private settleResponse(id: number, message: JsonObject): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    if (!message.error) {
      pending.resolve(objectField(message, "result"));
      return;
    }
    const reason = objectField(message, "error")?.message ?? "unknown";
    pending.reject(new CdpProtocolError(`CDP error: ${jsonText(reason)}`));
  }

  private handleEvent(method: string, params: JsonObject | undefined): void {
    switch (method) {
      case "Page.loadEventFired":
        this.loadFired?.();
        break;
      case "Runtime.consoleAPICalled":
        this.pushConsole(consoleApiEntry(params));
        break;
      case "Runtime.exceptionThrown":
        this.pushConsole(exceptionEntry(params));
        break;
      default:
        break;
    }
  }

  private pushConsole(entry: CdpConsoleEntry): void {
    if (!entry.text) return;
    this.consoleBuffer.push(entry);
    if (this.consoleBuffer.length > CONSOLE_BUFFER_LIMIT) {
      this.consoleBuffer.shift();
    }
  }

  private rejectAllPending(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }
}

interface CdpConnections {
  readonly managedPort: string | undefined;
  readonly connectedTabs: Map<string, CdpTab>;
  readonly connectingTabs: Map<string, Promise<CdpTab>>;
  readonly disconnect: () => void;
  lastConnectFailureAt: number;
}

const connectionsByScope = new WeakMap<SessionScope, CdpConnections>();

function openConnections(scope: SessionScope, managedPort?: string): CdpConnections {
  const connections: CdpConnections = {
    managedPort,
    connectedTabs: new Map(),
    connectingTabs: new Map(),
    disconnect: () => {
      disconnectCdp(scope);
    },
    lastConnectFailureAt: 0,
  };
  connectionsByScope.set(scope, connections);
  scope.signal.addEventListener("abort", connections.disconnect, { once: true });
  return connections;
}

export function disconnectCdp(scope: SessionScope): void {
  const connections = connectionsByScope.get(scope);
  if (!connections) return;
  connectionsByScope.delete(scope);
  scope.signal.removeEventListener("abort", connections.disconnect);
  for (const tab of connections.connectedTabs.values()) tab.close();
}

export function connectToManagedBrowser(scope: SessionScope, port: string): void {
  disconnectCdp(scope);
  openConnections(scope, port);
}

function cdpPort(): string | undefined {
  return (
    connectionsByScope.get(currentSessionScope())?.managedPort ??
    process.env.PI_COMPUTER_USE_CDP_PORT
  );
}

function cdpEnabled(): boolean {
  const rawPort = cdpPort() ?? "";
  if (!/^\d+$/.test(rawPort)) return false;
  const port = Number(rawPort);
  return Number.isInteger(port) && port > 0 && port <= 65535 && globalThis.WebSocket !== undefined;
}

export async function cdpTabForWindow(
  windowTitle: string,
  frame?: WindowFrame,
): Promise<CdpTab | undefined> {
  if (!cdpEnabled()) return undefined;
  const scope = currentSessionScope();
  if (scope.retired) return undefined;
  const connections = connectionsByScope.get(scope) ?? openConnections(scope);
  const { connectedTabs, connectingTabs } = connections;
  if (Date.now() - connections.lastConnectFailureAt < CONNECT_FAILURE_RETRY_MS) return undefined;

  for (const tab of connectedTabs.values()) {
    if (tab.isOpen && titlesMatch(tab.title, windowTitle) && (await tabMatchesFrame(tab, frame)))
      return tab;
  }

  try {
    const pages = await cdpPages();
    const match = await pickTab(pages, windowTitle, frame);
    if (!match) return undefined;

    const existing = connectedTabs.get(match.id);
    if (existing?.isOpen) {
      existing.title = match.title;
      return existing;
    }
    let connecting = connectingTabs.get(match.id);
    if (!connecting) {
      connecting = CdpTab.connect(match.webSocketDebuggerUrl!, match.id, match.title);
      connectingTabs.set(match.id, connecting);
    }
    let connected: CdpTab;
    try {
      connected = await connecting;
    } finally {
      connectingTabs.delete(match.id);
    }
    if (connectionsByScope.get(scope) !== connections) {
      connected.close();
      return undefined;
    }
    connectedTabs.set(match.id, connected);
    return connected;
  } catch {
    connections.lastConnectFailureAt = Date.now();
    return undefined;
  }
}

interface CdpPageTarget {
  id: string;
  type: string;
  title: string;
  url?: string;
  webSocketDebuggerUrl?: string;
}

export async function listCdpPageContexts(): Promise<CdpPageContext[]> {
  const pages = await cdpPages();
  return pages.map((page) => ({
    contextId: cdpContextId(page.id),
    targetId: page.id,
    title: page.title,
    url: page.url ?? "",
  }));
}

export async function cdpClickForContext(
  contextId: string,
  backendNodeId: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.clickBackendNode(backendNodeId, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpTypeForContext(
  contextId: string,
  backendNodeId: number,
  text: string,
  replace: boolean,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.typeIntoBackendNode(backendNodeId, text, replace, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpScrollForContext(
  contextId: string,
  deltaX: number,
  deltaY: number,
  backendNodeId?: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.scrollBy(deltaX, deltaY, backendNodeId, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpTypeFocusedForContext(
  contextId: string,
  text: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.typeIntoFocused(text, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpKeypressForContext(
  contextId: string,
  keys: string[],
  signal?: AbortSignal,
  focusBackendNodeId?: number,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        if (focusBackendNodeId !== undefined)
          await tab.focusBackendNode(focusBackendNodeId, signal);
        await tab.keypress(keys, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpMouseForContext(
  contextId: string,
  x: number,
  y: number,
  type: "mouseMoved" | "mousePressed" | "mouseReleased",
  button: "left" | "right" | "middle" = "left",
  clickCount = 1,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.mouseAt(x, y, type, button, clickCount, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpDragForContext(
  contextId: string,
  path: Array<{ x: number; y: number }>,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.dragPath(path, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpClickAtForContext(
  contextId: string,
  x: number,
  y: number,
  button: "left" | "right" | "middle",
  clickCount: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await withCdpContextTab(
      contextId,
      async (tab) => {
        await tab.clickAt(x, y, button, clickCount, signal);
        return true;
      },
      signal,
    )) === true
  );
}

export async function cdpNavigateContext(contextId: string, url: string): Promise<boolean> {
  return (
    (await withCdpContextTab(contextId, async (tab) => {
      await tab.navigate(url);
      return true;
    })) === true
  );
}

export async function cdpEvaluateForContext(
  contextId: string,
  expression: string,
): Promise<CdpEvaluationResult | undefined> {
  const page = await cdpPageForContext(contextId);
  if (!page?.webSocketDebuggerUrl) return undefined;
  const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title);
  try {
    return { contextId, value: await tab.evaluate(expression) };
  } finally {
    tab.close();
  }
}

export async function cdpSnapshotForContext(
  contextId: string,
): Promise<CdpPageSnapshot | undefined> {
  const page = await cdpPageForContext(contextId);
  if (!page?.webSocketDebuggerUrl) return undefined;

  const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title);
  try {
    const [textValue, nodes, viewportValue] = await Promise.all([
      tab.evaluate("document.body ? document.body.innerText : ''").catch(() => ""),
      tab.accessibilityTree().catch(() => []),
      tab.evaluate("[window.innerWidth, window.innerHeight]").catch(() => undefined),
    ]);
    const snapshotId = randomUUID();
    const { targets, outline } = cdpSnapshotOutline(snapshotId, nodes);
    return {
      contextId,
      snapshotId,
      targetId: page.id,
      title: page.title,
      url: page.url ?? "",
      capturedAt: Date.now(),
      text: isString(textValue) ? textValue : jsonText(textValue ?? ""),
      targets,
      outline,
      viewport: viewportFrom(viewportValue),
      diagnostics: { cdp: "connected", targetCount: targets.length },
    };
  } finally {
    tab.close();
  }
}

function viewportFrom(value: JsonField): { width: number; height: number } | undefined {
  if (!Array.isArray(value) || value.length !== 2) return undefined;
  const [width, height] = value;
  if (!isNumber(width) || !isNumber(height)) return undefined;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    return undefined;
  return { width, height };
}

export async function cdpPreflightForContext(
  contextId: string,
  backendNodeIds: readonly number[],
  signal?: AbortSignal,
): Promise<{ unresolved: number[] } | undefined> {
  checkAbort(signal);
  const page = await cdpPageForContext(contextId, signal);
  checkAbort(signal);
  if (!page?.webSocketDebuggerUrl) return undefined;
  if (backendNodeIds.length === 0) return { unresolved: [] };
  const tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title, signal);
  try {
    return { unresolved: await tab.unresolvedBackendNodes(backendNodeIds, signal) };
  } finally {
    tab.close();
  }
}

async function withCdpContextTab<T>(
  contextId: string,
  run: (tab: CdpTab) => Promise<T>,
  signal?: AbortSignal,
): Promise<T | undefined> {
  checkAbort(signal);
  let tab: CdpTab;
  try {
    const page = await cdpPageForContext(contextId, signal);
    checkAbort(signal);
    if (!page?.webSocketDebuggerUrl) return undefined;
    tab = await CdpTab.connect(page.webSocketDebuggerUrl, page.id, page.title, signal);
  } catch (error) {
    if (signal?.aborted || !(error instanceof Error) || isAbortError(error)) throw error;
    throw new CdpActionError(
      `Could not reach the browser page: ${error.message}`,
      "cdp_unreachable",
      false,
      { cause: error },
    );
  }
  try {
    checkAbort(signal);
    return await run(tab);
  } catch (error) {
    if (signal?.aborted || !(error instanceof Error) || isAbortError(error)) throw error;
    throw new CdpActionError(error.message, pageActionFailureCode(error), tab.inputSent, {
      cause: error,
    });
  } finally {
    tab.close();
  }
}

async function cdpPageForContext(
  contextId: string,
  signal?: AbortSignal,
): Promise<CdpPageTarget | undefined> {
  if (!contextId.startsWith(CDP_CONTEXT_PREFIX)) return undefined;
  const targetId = contextId.slice(CDP_CONTEXT_PREFIX.length);
  const pages = await cdpPages(signal);
  checkAbort(signal);
  return pages.find((candidate) => candidate.id === targetId);
}

async function cdpPages(signal?: AbortSignal): Promise<CdpPageTarget[]> {
  if (!cdpEnabled()) return [];
  const port = cdpPort();
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(2_000)])
      : AbortSignal.timeout(2_000),
  });
  const body: unknown = await response.json();
  if (!Array.isArray(body)) throw new TypeError("CDP target list is not an array.");
  const targets = body.flatMap((entry: RuntimeValue): CdpPageTarget[] => {
    const fields = checkedFields(entry, isPageTargetEntry);
    if (!fields) return [];
    const { id, type, title } = fields.required;
    const { url, webSocketDebuggerUrl } = fields.record;
    return [
      {
        id,
        type,
        title,
        url: isString(url) ? url : undefined,
        webSocketDebuggerUrl: isString(webSocketDebuggerUrl) ? webSocketDebuggerUrl : undefined,
      },
    ];
  });
  return targets.filter(
    (target) =>
      target.type === "page" &&
      target.webSocketDebuggerUrl &&
      isLocalDebuggerWebSocket(target.webSocketDebuggerUrl, port),
  );
}

function cdpContextId(targetId: string): string {
  return `${CDP_CONTEXT_PREFIX}${targetId}`;
}

function axString(raw: JsonField): string {
  const value = isJsonObject(raw) ? raw.value : raw;
  return isString(value) ? value.trim() : "";
}

function decodeAxNode(raw: RuntimeValue): CdpAxNode | undefined {
  if (!isJsonObject(raw)) return undefined;
  const { nodeId, parentId, backendDOMNodeId, childIds } = raw;
  return {
    nodeId: nodeId === undefined || nodeId === null ? undefined : jsonText(nodeId),
    parentId: parentId ? jsonText(parentId) : undefined,
    role: axString(raw.role),
    name: axString(raw.name),
    description: axString(raw.description),
    value: axString(raw.value),
    backendNodeId:
      isNumber(backendDOMNodeId) && Number.isFinite(backendDOMNodeId)
        ? Math.trunc(backendDOMNodeId)
        : undefined,
    childIds: Array.isArray(childIds) ? childIds.map(String) : [],
  };
}

interface CdpSnapshotOutline {
  targets: CdpSnapshotTarget[];
  outline: SerializedOutline;
}

interface AxOutlineContext {
  records: ReadonlyMap<string, CdpAxNode>;
  targets: CdpSnapshotTarget[];
}

function recordAxTarget(context: AxOutlineContext, raw: CdpAxNode, node: CdpRawOutlineNode): void {
  const { backendNodeId } = raw;
  const actionable = node.actions.length > 0 && node.title;
  if (!actionable || (node.actions.includes("click") && !backendNodeId)) return;
  context.targets.push({
    ref: node.ref,
    source: "browser_ax",
    role: node.role,
    name: node.title,
    value: node.value || undefined,
    actions: node.actions,
    backendNodeId,
  });
}

function isRawOutlineNode(node: CdpRawOutlineNode | undefined): node is CdpRawOutlineNode {
  return node !== undefined;
}

function axChildNodes(context: AxOutlineContext, raw: CdpAxNode): CdpAxNode[] {
  return raw.childIds
    .map((id) => context.records.get(id))
    .filter((child): child is CdpAxNode => child !== undefined);
}

function buildAxOutlineNode(
  context: AxOutlineContext,
  raw: CdpAxNode,
  seen: Set<string>,
): CdpRawOutlineNode | undefined {
  const nodeId = raw.nodeId ?? randomUUID();
  if (seen.has(nodeId)) return undefined;
  seen.add(nodeId);
  const { role } = raw;
  const actions = browserActionsForAxRole(role);
  const node: CdpRawOutlineNode = {
    ref: `cdp:${nodeId}`,
    role,
    subrole: "",
    identifier: "",
    title: raw.name,
    description: raw.description,
    value: raw.value,
    actions,
    canPress: actions.includes("click"),
    canFocus: actions.length > 0,
    canSetValue: actions.includes("set_text"),
    canScroll: false,
    canIncrement: false,
    canDecrement: false,
    isTextInput: actions.includes("set_text"),
    rect: { x: 0, y: 0, w: 0, h: 0 },
    children: [],
  };
  recordAxTarget(context, raw, node);
  node.children = axChildNodes(context, raw)
    .map((child) => buildAxOutlineNode(context, child, seen))
    .filter(isRawOutlineNode);
  return node;
}

function snapshotDocumentRoot(
  snapshotId: string,
  children: CdpRawOutlineNode[],
): CdpRawOutlineNode {
  if (children.length === 1) return children[0];
  return {
    ref: `cdp:root:${snapshotId}`,
    role: "document",
    subrole: "",
    identifier: "",
    title: "Browser page",
    description: "",
    value: "",
    actions: [],
    canPress: false,
    canFocus: false,
    canSetValue: false,
    canScroll: false,
    canIncrement: false,
    canDecrement: false,
    isTextInput: false,
    rect: { x: 0, y: 0, w: 0, h: 0 },
    children,
  };
}

function parseSnapshotOutline(snapshotId: string, rawOutline: CdpRawOutlineNode): Outline {
  return parseLookResponse({
    lookId: snapshotId,
    capturedAt: Date.now() / 1000,
    window: {
      windowId: 0,
      framePoints: { x: 0, y: 0, w: 1, h: 1 },
      scaleFactor: 1,
      isModal: false,
      role: "document",
      subrole: "",
    },
    outline: rawOutline,
    timings: {},
  }).parsedOutline!;
}

function cdpSnapshotOutline(snapshotId: string, nodes: CdpAxNode[]): CdpSnapshotOutline {
  const records = new Map<string, CdpAxNode>();
  for (const node of nodes) if (node.nodeId) records.set(node.nodeId, node);
  const context: AxOutlineContext = { records, targets: [] };
  const roots = nodes.filter((node) => !node.parentId || !records.has(node.parentId));
  const children = roots
    .map((root) => buildAxOutlineNode(context, root, new Set()))
    .filter(isRawOutlineNode);
  const parsed = parseSnapshotOutline(snapshotId, snapshotDocumentRoot(snapshotId, children));
  const modelRefByWire = parsed.wireRefToRef;
  for (const target of context.targets) target.ref = modelRefByWire.get(target.ref) ?? target.ref;
  return { targets: context.targets, outline: serializeOutline(parsed) };
}

function browserActionsForAxRole(role: string): string[] {
  const normalized = role.toLowerCase();
  if (["button", "link", "checkbox", "radio", "menuitem", "tab"].includes(normalized))
    return ["click"];
  if (["textbox", "searchbox", "combobox"].includes(normalized)) return ["click", "set_text"];
  if (["listbox", "slider", "spinbutton"].includes(normalized)) return ["click"];
  return [];
}

function isLocalDebuggerWebSocket(wsUrl: string, expectedPort: string | undefined): boolean {
  try {
    const parsed = new URL(wsUrl);
    const localHosts = new Set(["127.0.0.1", "localhost", "[::1]"]);
    return (
      (parsed.protocol === "ws:" || parsed.protocol === "wss:") &&
      localHosts.has(parsed.hostname) &&
      parsed.port === expectedPort
    );
  } catch {
    return false;
  }
}

async function pickTab(
  pages: CdpPageTarget[],
  windowTitle: string,
  frame?: WindowFrame,
): Promise<CdpPageTarget | undefined> {
  const matches = pages.filter((target) => titlesMatch(target.title, windowTitle));
  if (matches.length === 0) return pages.length === 1 ? pages[0] : undefined;
  if (matches.length === 1) return matches[0];

  const wanted = windowTitle.trim().toLowerCase();
  const exact = matches.filter((target) => target.title.trim().toLowerCase() === wanted);
  const pool = exact.length > 0 ? exact : matches;
  if (pool.length === 1) return pool[0];
  return pickVisibleTab(pool, frame);
}

interface TabProbe {
  inFrame: boolean;
  visible: boolean;
}

async function probeTab(
  candidate: CdpPageTarget,
  frame: WindowFrame | undefined,
): Promise<TabProbe | undefined> {
  try {
    const tab = await CdpTab.connect(
      candidate.webSocketDebuggerUrl!,
      candidate.id,
      candidate.title,
    );
    const inFrame = await tabMatchesFrame(tab, frame, false);
    const visibility = await tab.evaluate("document.visibilityState").catch(() => undefined);
    tab.close();
    return { inFrame, visible: visibility === "visible" };
  } catch {
    return undefined;
  }
}

async function pickVisibleTab(
  pool: CdpPageTarget[],
  frame: WindowFrame | undefined,
): Promise<CdpPageTarget> {
  let visibleFallback: CdpPageTarget | undefined;
  for (const candidate of pool) {
    const probe = await probeTab(candidate, frame);
    if (!probe) continue;
    if (!frame && probe.visible) return candidate;
    if (!frame || !probe.inFrame) continue;
    if (probe.visible) return candidate;
    visibleFallback ??= candidate;
  }
  return visibleFallback ?? pool[0];
}

async function tabMatchesFrame(
  tab: CdpTab,
  frame: WindowFrame | undefined,
  trustOnUnknown = true,
): Promise<boolean> {
  if (!frame) return true;
  const bounds = await tab.windowBounds().catch(() => undefined);
  if (!bounds) return trustOnUnknown;
  const tolerance = 50;
  return (
    Math.abs(bounds.x + bounds.w / 2 - (frame.x + frame.w / 2)) <= tolerance &&
    Math.abs(bounds.y + bounds.h / 2 - (frame.y + frame.h / 2)) <= tolerance
  );
}

function titlesMatch(tabTitle: string, windowTitle: string): boolean {
  const tab = tabTitle.trim().toLowerCase();
  const win = windowTitle.trim().toLowerCase();
  if (!tab || !win) return false;
  return tab === win || win.startsWith(tab) || tab.startsWith(win);
}
