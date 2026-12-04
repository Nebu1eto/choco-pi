import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { SETTINGS_PREVIEW_MAX_WIDTH } from "../settings-previews.ts";
import {
  buildWorkingLinePreviewFrames,
  remapWorkingLineTextTick,
  type WorkingLineFrames,
} from "../working-line.ts";
import type { SettingsCommandDeps } from "./types.ts";

export type WorkingLinePreviewHost = {
  readonly deps: SettingsCommandDeps;
  readonly theme: ExtensionContext["ui"]["theme"];
  readonly requestRender: () => void;
  readonly isShowing: () => boolean;
  readonly isDisposed: () => boolean;
};

export class WorkingLinePreviewPlayer {
  readonly #host: WorkingLinePreviewHost;
  #frames: WorkingLineFrames | undefined;
  #frameIndex = 0;
  #cancel: () => void = () => {};

  constructor(host: WorkingLinePreviewHost) {
    this.#host = host;
  }

  stop(reset = true): void {
    this.#cancel();
    this.#cancel = () => {};
    if (reset) {
      this.#frames = undefined;
      this.#frameIndex = 0;
    }
  }

  start(): void {
    if (this.#host.isDisposed()) return;
    const previous = this.#frames;
    const previousState = previous?.frameStates[this.#frameIndex];
    this.stop(false);
    if (!this.#host.isShowing()) return;
    try {
      const generated = this.#buildFrames(previous, previousState);
      this.#frames = generated;
      this.#frameIndex = 0;
      this.#cancel = this.#host.deps.sessionLifecycle.defer(() => {
        this.#advance();
      }, generated.intervalMs);
    } catch {
      this.stop();
    }
  }

  frameRows(previewWidth: number): string[] {
    const frames = this.#frames;
    if (!frames || frames.frames.length === 0) return [];
    const frame = frames.frames[this.#frameIndex] ?? frames.frames[0];
    return [truncateToWidth(frame, Math.min(SETTINGS_PREVIEW_MAX_WIDTH, previewWidth), "")];
  }

  #buildFrames(
    previous: WorkingLineFrames | undefined,
    previousState: WorkingLineFrames["frameStates"][number] | undefined,
  ): WorkingLineFrames {
    const config = this.#host.deps.getConfig();
    const spinnerTick = previousState?.spinnerTick ?? 0;
    const build = (textTick: number) =>
      buildWorkingLinePreviewFrames(
        config.components.workingLine,
        config.colors,
        this.#host.theme,
        spinnerTick,
        textTick,
      );
    const generated = build(previousState?.textTick ?? 0);
    if (!previous || !previousState) return generated;
    return build(
      remapWorkingLineTextTick(
        previous.textAnimation,
        previous.textWidth,
        previousState.textTick,
        generated.textAnimation,
        generated.textWidth,
        previous.textOrigin,
        generated.textOrigin,
      ),
    );
  }

  #advance(): void {
    const frames = this.#frames;
    if (!this.#host.isShowing() || !frames || frames.frames.length === 0) return;
    this.#frameIndex = (this.#frameIndex + 1) % frames.frames.length;
    this.#host.requestRender();
    this.#cancel = this.#host.deps.sessionLifecycle.defer(() => {
      this.#advance();
    }, frames.intervalMs);
  }
}
