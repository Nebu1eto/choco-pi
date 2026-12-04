import { randomUUID } from "node:crypto";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { assertAppAllowed } from "../app-policy.ts";
import { cdpSnapshotForContext, cdpTabForWindow } from "../cdp.ts";
import { getBackgroundDelivery } from "../config.ts";
import type {
  ExpandUiParams,
  ImageMode,
  InspectUiParams,
  ObserveParams,
  ObserveTargetParams,
  SearchUiParams,
} from "../contract.ts";
import { isJsonObject, isNumber, isString } from "../json.ts";
import { noteFromLook, noteRegionKeyForRef, renderNote } from "../note.ts";
import {
  foldToBudget,
  graftScopedOutline,
  nodeByRef,
  outlineNodePath,
  searchOutlineRanked,
  serializeOutline,
  serializeOutlineNodeShallow,
  serializeOutlineSearchMatch,
  type LookResponse,
  type Outline,
  type OutlineDiff,
  type OutlineNode,
  type OutlineSearchMatch,
  type RankedOutlineMatches,
} from "../outline.ts";
import { toFiniteNumber } from "../platform/coerce.ts";
import { currentPlatformBackend } from "../platform/index.ts";
import type { CurrentCapture, CurrentTarget, OperationState } from "../state.ts";
import { changesBetween, renderChanges, stabilizeRefs } from "../view.ts";
import { browserObservationResult } from "./browser-session.ts";
import { rootDeltaLines } from "./helper-act.ts";
import {
  AUTO_IMAGE_MAX_DIMENSION,
  BROWSER_CONTEXT_PREFIX,
  EXPLICIT_IMAGE_MAX_DIMENSION,
  LOOK_TIMEOUT_MS,
  currentOutlineOrThrow,
  desktopResourceKey,
  detailsConfig,
  emptyActivation,
  executionTrace,
  formatOutlineNodeLabel,
  imageFallbackReason,
  isBrowserContextId,
  operationState,
  persistOperation,
  resourceScheduler,
  runtimeState,
  trimOrUndefined,
  wireRefForNode,
} from "./state-store.ts";
import {
  ensureTargetWindowId,
  matchesObserveSelection,
  nativeWindowRequest,
  normalizeWindowSelector,
  resolveCurrentTarget,
  resolveTargetByWindowSelector,
  resolveTargetForObserve,
  sameRootIdentity,
  setCurrentTarget,
} from "./targets.ts";
import type {
  BrowserObservationDetails,
  CaptureResult,
  ComputerUseDetails,
  ExecutionTrace,
  NoteWindowInput,
  OutlineToolDetails,
  ResolvedTarget,
} from "./types.ts";

export function captureForLook(look: LookResponse): CurrentCapture {
  return {
    stateId: randomUUID(),
    width: look.image?.width ?? 0,
    height: look.image?.height ?? 0,
    scaleFactor: look.window.scaleFactor,
    timestamp: Date.now(),
  };
}

export async function performLook(
  target: ResolvedTarget,
  options: {
    readText: "auto" | "always" | "never";
    baseLookId?: string;
    scopeRef?: string;
    maxDimension?: number;
    includeImage?: boolean;
  },
  signal?: AbortSignal,
): Promise<LookResponse> {
  assertAppAllowed(target);
  if ((!Number.isFinite(target.windowId) || target.windowId <= 0) && !target.nativeWindowRef)
    throw new Error(
      `Current platform requires a stable root id to observe '${target.windowTitle}'. Call find_roots and select a root with a stable id.`,
    );
  return currentPlatformBackend.observe(
    {
      target: nativeWindowRequest(target),
      baseLookId: options.baseLookId,
      readText: options.readText,
      scopeRef: options.scopeRef,
      maxDimension: options.maxDimension,
      includeImage: options.includeImage,
      backgroundDelivery: getBackgroundDelivery() === "extended" ? "extended" : undefined,
    },
    { signal, timeoutMs: LOOK_TIMEOUT_MS },
  );
}

export function noteWindowForTarget(
  target: ResolvedTarget | CurrentTarget,
  look?: LookResponse,
): NoteWindowInput {
  const rawPairing = look?.window.metadata?.pairing;
  const pairing = isJsonObject(rawPairing) ? rawPairing : undefined;
  const confidence = pairing?.confidence;
  return {
    windowRef: target.windowRef,
    title: target.windowTitle,
    pairing:
      confidence === "exact" || confidence === "high" || confidence === "low"
        ? confidence
        : undefined,
    pairingScore: isNumber(pairing?.score) ? pairing.score : undefined,
  };
}

export async function captureCurrentTarget(
  signal?: AbortSignal,
  readText: "auto" | "always" | "never" = "auto",
  maxDimension = AUTO_IMAGE_MAX_DIMENSION,
  targetOverride?: ResolvedTarget,
  includeImage = true,
): Promise<CaptureResult> {
  const state = operationState();
  const baseOutline = state.currentOutline;
  const baseTarget = state.currentTarget;
  let target = targetOverride ?? (await resolveCurrentTarget(signal));
  target = await ensureTargetWindowId(target, signal);
  const look = await performLook(target, { maxDimension, readText, includeImage }, signal);
  const outline = stabilizeRefs(
    baseTarget && sameRootIdentity(baseTarget, target) ? baseOutline : undefined,
    look.parsedOutline!,
  );
  look.parsedOutline = outline;
  look.outline = outline.root;
  const capture = captureForLook(look);

  setCurrentTarget(target);
  state.currentCapture = capture;
  state.currentStateTarget = {
    pid: target.pid,
    windowId: target.windowId,
    windowRef: target.windowRef,
  };
  state.currentLook = look;
  state.currentOutline = outline;
  state.currentNote = noteFromLook(state.currentNote, outline, noteWindowForTarget(target, look));
  state.resourceKey = desktopResourceKey(target);
  state.epoch ??= resourceScheduler.epoch(state.resourceKey);

  return {
    target,
    capture,
    look,
    outline,
    activation: emptyActivation(),
  };
}

export interface ObservationBase {
  stateId: string;
  outline: Outline;
}

export interface ObservationResultRequest {
  tool: string;
  summary: string;
  result: CaptureResult;
  execution: ExecutionTrace;
  imageMode?: ImageMode;
  base?: ObservationBase;
}

type ObservationView =
  | { kind: "full"; baseStateId?: string; reason?: OutlineDiff["reason"] }
  | { kind: "diff"; baseStateId: string; transition: OutlineDiff };

interface ObservationRender {
  tool: string;
  result: CaptureResult;
  execution: ExecutionTrace;
  view: ObservationView;
  folded: ReturnType<typeof foldToBudget>;
  fallbackReason: ReturnType<typeof imageFallbackReason>;
}

function observationView(base: ObservationBase | undefined, outline: Outline): ObservationView {
  if (!base) return { kind: "full" };
  const transition = changesBetween(base.outline, outline);
  if (transition.useFullView)
    return { kind: "full", baseStateId: base.stateId, reason: transition.reason };
  return { kind: "diff", baseStateId: base.stateId, transition };
}

function observedTarget(
  result: CaptureResult,
  state: OperationState,
): ComputerUseDetails["target"] {
  return {
    app: result.target.appName,
    bundleId: result.target.bundleId,
    pid: result.target.pid,
    windowTitle: result.target.windowTitle,
    windowId: result.target.windowId,
    windowRef: result.target.windowRef ?? state.currentTarget?.windowRef,
    nativeWindowRef: result.target.nativeWindowRef ?? state.currentTarget?.nativeWindowRef,
  };
}

function observationDetails(render: ObservationRender, state: OperationState): ComputerUseDetails {
  const { tool, result, execution, view, folded, fallbackReason } = render;
  const details: ComputerUseDetails = {
    tool,
    target: observedTarget(result, state),
    capture: {
      stateId: result.capture.stateId,
      width: result.capture.width,
      height: result.capture.height,
      scaleFactor: result.capture.scaleFactor,
      timestamp: result.capture.timestamp,
      coordinateSpace: "window-relative-screenshot-pixels",
    },
    lookId: result.look.lookId,
    view: view.kind,
    baseStateId: view.baseStateId,
    changes: view.kind === "diff" ? view.transition.changes : undefined,
    viewReason: view.kind === "full" ? view.reason : undefined,
    renderedOutline: folded.text,
    outline: serializeOutline(result.outline),
    note: state.currentNote,
    activation: result.activation,
    execution,
    status: "ok",
    config: detailsConfig(),
    helper: runtimeState.helperDiagnostics,
    imageReason: fallbackReason?.reason,
  };
  const offSpace = result.look.offSpace;
  if (offSpace) {
    details.off_space = { discovery_activation: offSpace.discoveryActivation };
    if (offSpace.resolvedBy) details.off_space.resolved_by = offSpace.resolvedBy;
    if (offSpace.spacesUnchanged !== undefined)
      details.off_space.spaces_unchanged = offSpace.spacesUnchanged;
  }
  return details;
}

async function drainBrowserConsole(
  result: CaptureResult,
  details: ComputerUseDetails,
): Promise<string> {
  const tab = await cdpTabForWindow(result.target.windowTitle, result.target.framePoints);
  const entries = tab?.drainConsole() ?? [];
  if (entries.length === 0) return "";
  details.console = entries;
  return `\n\nBrowser console since the last action:\n${entries.map((entry) => `[${entry.level}] ${entry.text}`).join("\n")}`;
}

function outlineSectionText(render: ObservationRender): string {
  const { result, view, folded } = render;
  const stateId = result.capture.stateId;
  if (view.kind === "diff") {
    const renderedChanges = renderChanges(view.transition.changes);
    return `\n\nChanges (${view.transition.changedNodeCount}, ${view.baseStateId} → ${stateId}):\n${renderedChanges || "(no element changes)"}\nUse state_id ${stateId} for subsequent actions and queries.`;
  }
  const fullViewReason = view.reason ? `, full view: ${view.reason}` : "";
  const truncated = folded.truncated ? ", folded output truncated" : "";
  return `\n\nOutline (${folded.nodeCount} nodes, state_id ${stateId}${fullViewReason}${truncated}):\n${folded.text}`;
}

function offSpaceNotice(offSpace: LookResponse["offSpace"]): string {
  if (!offSpace) return "";
  const discovery = offSpace.discoveryActivation
    ? " after a one-time discovery activation (the app was told it was active for a moment, then inactive)"
    : "";
  return `\nThe window is on a Space no display shows; it was read without switching Spaces${discovery}. Foreground input to it is refused, because it would switch the user's Space.`;
}

export async function buildToolResult(
  request: ObservationResultRequest,
): Promise<AgentToolResult<ComputerUseDetails>> {
  const { tool, summary, result, execution, base } = request;
  const state = operationState();
  const imageMode = request.imageMode ?? state.currentImageMode ?? "auto";
  const fallbackReason = imageFallbackReason(tool, result, imageMode);
  const render: ObservationRender = {
    tool,
    result,
    execution,
    view: observationView(base, result.outline),
    folded: foldToBudget(result.outline),
    fallbackReason,
  };
  const renderedNote = renderNote(state.currentNote);
  const details = observationDetails(render, state);
  const consoleText = currentPlatformBackend.isChromeFamilyApp(
    result.target.appName,
    result.target.bundleId,
  )
    ? await drainBrowserConsole(result, details)
    : "";
  const noteText = renderedNote ? `\n\n${renderedNote}` : "";
  const fallbackText = fallbackReason ? `\n\n${fallbackReason.message}` : "";
  const deltaText = rootDeltaLines(execution).join("\n");
  const deltaSection = deltaText ? `\n${deltaText}` : "";
  const content: AgentToolResult<ComputerUseDetails>["content"] = [
    {
      type: "text",
      text: `${summary}${offSpaceNotice(result.look.offSpace)}${deltaSection}${consoleText}${noteText}${outlineSectionText(render)}${fallbackText}`,
    },
  ];
  if (fallbackReason && result.look.image?.jpegBase64) {
    content.push({
      type: "image",
      data: result.look.image.jpegBase64,
      mimeType: result.look.image.mimeType ?? "image/jpeg",
    });
  }
  return { content, details };
}

export function normalizeImageMode(value: ImageMode): ImageMode {
  return value === "always" || value === "never" ? value : "auto";
}

async function observeBrowserRoot(
  browserContextId: string,
): Promise<AgentToolResult<BrowserObservationDetails>> {
  const targetId = browserContextId.slice(BROWSER_CONTEXT_PREFIX.length);
  const resourceKey = `cdp:${targetId}`;
  const scheduled = await resourceScheduler.read(resourceKey, async () =>
    cdpSnapshotForContext(browserContextId),
  );
  const browser = scheduled.value;
  if (!browser)
    throw new Error(
      `Browser context '${browserContextId}' is no longer available. Call find_roots again.`,
    );
  return browserObservationResult(browser, resourceKey, scheduled.epoch, "observe_ui");
}

function observeModeSetting(mode: NonNullable<ObserveParams["mode"]>): "never" | "always" | "auto" {
  if (mode === "semantic") return "never";
  if (mode === "visual") return "always";
  return "auto";
}

export async function performObserve(
  params: ObserveParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<ComputerUseDetails | BrowserObservationDetails>> {
  const requestedRoot = isString(params.root) ? params.root : undefined;
  if (requestedRoot && !/^@r\d+$/.test(requestedRoot))
    throw new Error("observe_ui.root must be an exact @r ref issued by find_roots.");
  const browserContextId = requestedRoot
    ? runtimeState.browserContextByRoot.get(requestedRoot)
    : undefined;
  if (isBrowserContextId(browserContextId)) return observeBrowserRoot(browserContextId);
  const state = operationState();
  const mode = params.mode ?? "fused";
  const image = observeModeSetting(mode);
  const readText = params.readText ?? observeModeSetting(mode);
  state.currentImageMode = normalizeImageMode(image);
  const selection: ObserveTargetParams = { root: normalizeWindowSelector(params.root) };
  const requestedTarget = selection.root
    ? await resolveTargetByWindowSelector(params.root!, signal)
    : await resolveTargetForObserve(signal);
  const imageMode = normalizeImageMode(image);
  const resourceKey = desktopResourceKey(requestedTarget);
  const scheduled = await resourceScheduler.read(resourceKey, async (epoch) => {
    state.resourceKey = resourceKey;
    state.epoch = epoch;
    return captureCurrentTarget(
      signal,
      readText,
      imageMode === "always" ? EXPLICIT_IMAGE_MAX_DIMENSION : AUTO_IMAGE_MAX_DIMENSION,
      requestedTarget,
      imageMode !== "never",
    );
  });
  const captureResult = scheduled.value;
  if (
    !matchesObserveSelection(captureResult.target, selection) &&
    !sameRootIdentity(captureResult.target, requestedTarget)
  ) {
    throw new Error(
      `Observation target drifted from the requested selection. Requested ${requestedTarget.appName} — ${requestedTarget.windowTitle}, captured ${captureResult.target.appName} — ${captureResult.target.windowTitle}. Call observe_ui again or specify a more exact window title.`,
    );
  }
  const windowRef = captureResult.target.windowRef ? `${captureResult.target.windowRef} ` : "";
  const summary = `Observed ${mode} ${windowRef}${captureResult.target.appName} — ${captureResult.target.windowTitle}. Returned the latest outline state.`;
  return buildToolResult({
    tool: "observe_ui",
    summary,
    result: captureResult,
    execution: executionTrace("look", "stealth"),
    imageMode,
  });
}

export function matchIsNonActionableStatic(match: OutlineSearchMatch): boolean {
  const node = match.node;
  return (
    !node.canPress &&
    !node.canFocus &&
    !node.canSetValue &&
    node.actions.length === 0 &&
    !node.pictureOnly
  );
}

export function shouldEscalateSearchOCR(matches: OutlineSearchMatch[], _text?: string): boolean {
  return matches.every(matchIsNonActionableStatic);
}

function shouldEscalateToOcr(
  state: OperationState,
  matches: OutlineSearchMatch[],
  text: string | undefined,
): LookResponse | undefined {
  const look = state.currentLook;
  if (!shouldEscalateSearchOCR(matches, text) || !look) return undefined;
  if (look.readText?.requested === "never" || look.readText?.executed) return undefined;
  return state.lastSearchOcrEscalatedLookId === look.lookId ? undefined : look;
}

async function recaptureWithOcr(state: OperationState, signal?: AbortSignal): Promise<Outline> {
  const currentTarget = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
  if (!state.resourceKey || state.epoch === undefined)
    throw new Error("The observation has no live resource identity. Observe again.");
  const captureResult = (
    await resourceScheduler.readAt(state.resourceKey, state.epoch, async () =>
      captureCurrentTarget(signal, "always", AUTO_IMAGE_MAX_DIMENSION, currentTarget),
    )
  ).value;
  return captureResult.outline;
}

function searchMatchLine(match: OutlineSearchMatch): string {
  const fuzzyScore = match.matchReason === "fuzzy" ? ` ${match.score?.toFixed(2)}` : "";
  return `${match.ref} ${match.role || "Unknown"} ${JSON.stringify(match.label || "(unlabeled)")} [${match.matchReason}${fuzzyScore}]\n  path: ${match.path}`;
}

function searchUiText(
  state: OperationState,
  ranked: RankedOutlineMatches,
  escalatedOCR: boolean,
): string {
  const matches = ranked.matches;
  const noteHeader = renderNote(state.currentNote);
  const noteText = noteHeader ? `${noteHeader}\n\n` : "";
  const escalationText = escalatedOCR
    ? " OCR text was escalated for this search after the cached outline had no matches."
    : "";
  const moreText =
    ranked.totalMatches > matches.length
      ? ` Refine the query to inspect ${ranked.totalMatches - matches.length} additional matches.`
      : "";
  const plural = ranked.totalMatches === 1 ? "" : "es";
  return `${noteText}Found ${ranked.totalMatches} outline match${plural}; returned ${matches.length}.${moreText}${escalationText}\n${matches.map(searchMatchLine).join("\n")}`;
}

export async function performSearchUi(
  params: SearchUiParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<OutlineToolDetails>> {
  const state = operationState();
  let outline = currentOutlineOrThrow(params.stateId);
  const text = trimOrUndefined(params.text);
  const role = trimOrUndefined(params.role);
  const capability = trimOrUndefined(params.capability);
  if (!text && !role && !capability)
    throw new Error(
      "search_ui requires text, role, or capability. Use observe_ui for a bounded overview.",
    );
  const limit = 12;
  let ranked = searchOutlineRanked(outline, text, role, capability, limit);
  let escalatedOCR = false;
  const look = shouldEscalateToOcr(state, ranked.matches, text);
  if (look) {
    state.lastSearchOcrEscalatedLookId = look.lookId;
    outline = await recaptureWithOcr(state, signal);
    ranked = searchOutlineRanked(outline, text, role, capability, limit);
    escalatedOCR = true;
  }
  const matches = ranked.matches;
  const details: OutlineToolDetails = {
    tool: "search_ui",
    stateId: state.currentCapture?.stateId,
    lookId: outline.lookId,
    matches: matches.map(serializeOutlineSearchMatch),
    totalMatches: ranked.totalMatches,
    returned: matches.length,
    hasMore: ranked.totalMatches > matches.length,
    note: state.currentNote,
  };
  return {
    content: [{ type: "text", text: searchUiText(state, ranked, escalatedOCR) }],
    details,
  };
}

export async function performExpandUi(
  params: ExpandUiParams,
  signal?: AbortSignal,
): Promise<AgentToolResult<OutlineToolDetails>> {
  const state = operationState();
  const outline = currentOutlineOrThrow(params.stateId);
  const ref = trimOrUndefined(params.ref);
  if (!ref) throw new Error("expand_ui.ref is required.");
  const initialTarget = nodeByRef(outline, ref);
  if (!initialTarget)
    throw new Error(`Outline ref '${ref}' is not available in the current outline.`);
  let target: OutlineNode = initialTarget;
  const depth = Math.max(1, Math.min(8, Math.trunc(toFiniteNumber(params.depth, 3))));
  const regionKey = noteRegionKeyForRef(outline, ref);
  const regionChanged = Boolean(
    regionKey &&
    state.currentNote?.regions.some(
      (region) => region.key === regionKey && region.status === "changed",
    ),
  );
  if (target.truncated || regionChanged) {
    const currentTarget = await ensureTargetWindowId(await resolveCurrentTarget(signal), signal);
    const targetWireRef = wireRefForNode(target);
    if (!state.resourceKey || state.epoch === undefined)
      throw new Error("The observation has no live resource identity. Observe again.");
    const scoped = (
      await resourceScheduler.readAt(state.resourceKey, state.epoch, async () =>
        performLook(
          currentTarget,
          {
            readText: "auto",
            baseLookId: outline.lookId,
            scopeRef: targetWireRef,
            maxDimension: 1,
            includeImage: false,
          },
          signal,
        ),
      )
    ).value;
    target = graftScopedOutline(outline, target.ref, scoped.parsedOutline!);
    outline.lookId = scoped.lookId;
    state.currentOutline = outline;
    state.currentLook = {
      ...scoped,
      image: state.currentLook?.image,
      outline: outline.root,
      parsedOutline: outline,
    };
    persistOperation(state);
  }
  const folded = foldToBudget(outline, { maxDepth: depth, maxNodes: 150 }, [target.ref]);
  const details: OutlineToolDetails = {
    tool: "expand_ui",
    stateId: state.currentCapture?.stateId,
    lookId: outline.lookId,
    target: serializeOutlineNodeShallow(target),
    renderedOutline: folded.text,
    note: state.currentNote,
  };
  return {
    content: [
      {
        type: "text",
        text: `${formatOutlineNodeLabel(target)}\npath: ${outlineNodePath(target)}\n\n${folded.text}`,
      },
    ],
    details,
  };
}

export function performInspectUi(
  params: InspectUiParams,
): Promise<AgentToolResult<OutlineToolDetails>> {
  return new Promise((resolve) => {
    resolve(inspectUiResult(params));
  });
}

function nodeCapabilities(target: OutlineNode): string {
  return (
    [
      target.canPress ? "press" : undefined,
      target.canFocus ? "focus" : undefined,
      target.canSetValue ? "set_value" : undefined,
      target.canScroll ? "scroll" : undefined,
      target.canIncrement ? "increment" : undefined,
      target.canDecrement ? "decrement" : undefined,
      target.isTextInput ? "text_input" : undefined,
    ]
      .filter(Boolean)
      .join(",") || "none"
  );
}

function nodeAnnotations(target: OutlineNode): string {
  return (
    [
      target.offscreen ? "offscreen" : undefined,
      target.pictureOnly ? "picture_only" : undefined,
      target.truncated ? "truncated" : undefined,
      target.scrollExtent
        ? `scrollable ${target.scrollExtent.seen}/${target.scrollExtent.total}`
        : undefined,
    ]
      .filter(Boolean)
      .join(",") || "none"
  );
}

function inspectUiResult(params: InspectUiParams): AgentToolResult<OutlineToolDetails> {
  const state = operationState();
  const outline = currentOutlineOrThrow(params.stateId);
  const ref = trimOrUndefined(params.ref);
  if (!ref) throw new Error("inspect_ui.ref is required.");
  const target = nodeByRef(outline, ref);
  if (!target) throw new Error(`Outline ref '${ref}' is not available in the current outline.`);
  const details: OutlineToolDetails = {
    tool: "inspect_ui",
    stateId: state.currentCapture?.stateId,
    lookId: outline.lookId,
    target: serializeOutlineNodeShallow(target),
    note: state.currentNote,
  };
  const fields = [
    formatOutlineNodeLabel(target),
    `path: ${outlineNodePath(target)}`,
    `rect: ${JSON.stringify(target.rect)}`,
    `actions: ${target.actions.join(",") || "none"}`,
    `capabilities: ${nodeCapabilities(target)}`,
    `annotations: ${nodeAnnotations(target)}`,
  ];
  return { content: [{ type: "text", text: fields.join("\n") }], details };
}
