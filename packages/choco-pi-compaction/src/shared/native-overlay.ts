import type { Provider } from "@earendil-works/pi-ai";

/** Stream entry points an overlay replaces on a native provider. */
export type NativeOverlayStreams = Pick<Provider, "stream" | "streamSimple">;

/**
 * Wrap a native provider so only its stream entry points change. Every other member,
 * including `generateImages` and `classify`, delegates to the native provider.
 */
export function overlayNativeProvider(native: Provider, streams: NativeOverlayStreams): Provider {
  const wrapper: Provider = {
    get id() {
      return native.id;
    },
    get name() {
      return native.name;
    },
    get auth() {
      return native.auth;
    },
    getModels: () => native.getModels(),
    stream: streams.stream,
    streamSimple: streams.streamSimple,
  };
  if ("baseUrl" in native) {
    Object.defineProperty(wrapper, "baseUrl", {
      get: () => native.baseUrl,
      enumerable: true,
      configurable: true,
    });
  }
  if ("headers" in native) {
    Object.defineProperty(wrapper, "headers", {
      get: () => native.headers,
      enumerable: true,
      configurable: true,
    });
  }
  if (native.getAllModels !== undefined) wrapper.getAllModels = native.getAllModels.bind(native);
  if (native.refreshModels !== undefined) wrapper.refreshModels = native.refreshModels.bind(native);
  if (native.filterModels !== undefined) wrapper.filterModels = native.filterModels.bind(native);
  if (native.filterAllModels !== undefined) {
    wrapper.filterAllModels = native.filterAllModels.bind(native);
  }
  if (native.fetchDeferred !== undefined) wrapper.fetchDeferred = native.fetchDeferred.bind(native);
  if (native.cancelDeferred !== undefined) {
    wrapper.cancelDeferred = native.cancelDeferred.bind(native);
  }
  if (native.generateImages !== undefined) {
    wrapper.generateImages = native.generateImages.bind(native);
  }
  if (native.classify !== undefined) wrapper.classify = native.classify.bind(native);
  Object.setPrototypeOf(wrapper, native);
  return wrapper;
}
