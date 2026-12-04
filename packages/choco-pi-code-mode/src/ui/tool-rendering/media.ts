import { isString } from "../../value-guards.ts";
import { isAbsolute, resolve } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
  Container,
  getCapabilities,
  getImageDimensions,
  Image,
  type ImageOptions,
  imageFallback,
  Spacer,
  Text,
} from "@earendil-works/pi-tui";
import {
  IMAGE_MOSAIC_ENV,
  renderHalfBlockImage,
  shouldRenderHalfBlockMosaic,
} from "./halfblock-image.ts";

interface ImageContentLike {
  type: "image";
  data: string;
  mimeType: string;
}

type ToolContentLike = { type: string; text?: string | undefined } | ImageContentLike;

function isImageContent(item: ToolContentLike): item is ImageContentLike {
  return (
    item.type === "image" &&
    "data" in item &&
    isString(item.data) &&
    "mimeType" in item &&
    isString(item.mimeType)
  );
}

interface MediaRenderOptions {
  paddingX?: number | undefined;
  showImages?: boolean | undefined;
  imageWidthCells?: number | undefined;
  cwd?: string | undefined;
  imagePaths?: Array<string | undefined> | undefined;
}

function configuredImageWidthCells(cwd: string | undefined): number {
  try {
    return SettingsManager.create(cwd ?? process.cwd()).getImageWidthCells();
  } catch {
    return 60;
  }
}

function absoluteImagePath(path: string | undefined, cwd: string | undefined): string | undefined {
  if (!path) return undefined;
  const rawPath = path.startsWith("@") ? path.slice(1) : path;
  if (!rawPath) return undefined;
  return isAbsolute(rawPath) ? rawPath : resolve(cwd ?? process.cwd(), rawPath);
}

function nativeImageOptions(maxWidthCells: number, filename: string | undefined): ImageOptions {
  const options: ImageOptions = { maxWidthCells };
  if (filename) options.filename = filename;
  return options;
}

interface ImageRenderContext {
  theme: { fg(role: string, text: string): string };
  showImages: boolean;
  imageWidthCells: number;
  capabilities: ReturnType<typeof getCapabilities>;
}

export function renderTextWithImages(
  text: string,
  content: ToolContentLike[],
  theme: { fg(role: string, text: string): string },
  options: MediaRenderOptions = {},
): Text | Container {
  const images = content.filter(isImageContent);
  if (!images.length) return new Text(text, options.paddingX ?? 0, 0);

  const context: ImageRenderContext = {
    theme,
    showImages: options.showImages ?? true,
    imageWidthCells: options.imageWidthCells ?? configuredImageWidthCells(options.cwd),
    capabilities: getCapabilities(),
  };
  const box = new Container();
  box.addChild(new Text(text, options.paddingX ?? 0, 0));
  for (const [index, image] of images.entries()) {
    appendImageBlock(
      box,
      image,
      absoluteImagePath(options.imagePaths?.[index], options.cwd),
      context,
    );
  }
  return box;
}

function appendImageBlock(
  box: Container,
  image: ImageContentLike,
  path: string | undefined,
  context: ImageRenderContext,
): void {
  const fallback = imageFallback(
    image.mimeType,
    getImageDimensions(image.data, image.mimeType) ?? undefined,
    path,
  );
  const fallbackText = () => new Text(context.theme.fg("dim", fallback), 0, 0);
  box.addChild(new Spacer(1));
  if (!context.showImages) {
    box.addChild(fallbackText());
    return;
  }

  const mosaic = renderMosaic(image, context);
  if (mosaic?.length) {
    box.addChild(new Text(mosaic.join("\n"), 0, 0));
    if (path) box.addChild(fallbackText());
    return;
  }

  if (context.capabilities.images) {
    box.addChild(fallbackText());
    return;
  }

  box.addChild(
    new Image(
      image.data,
      image.mimeType,
      { fallbackColor: (value) => context.theme.fg("dim", value) },
      nativeImageOptions(context.imageWidthCells, path),
    ),
  );
}

function renderMosaic(
  image: ImageContentLike,
  context: ImageRenderContext,
): ReturnType<typeof renderHalfBlockImage> | undefined {
  const enabled = shouldRenderHalfBlockMosaic({
    imageProtocol: context.capabilities.images,
    colorterm: process.env.COLORTERM,
    showImages: context.showImages,
    stdoutIsTTY: process.stdout.isTTY,
    mosaic: process.env[IMAGE_MOSAIC_ENV],
  });
  if (!enabled) return undefined;
  return renderHalfBlockImage(image.data, image.mimeType, {
    maxWidthCells: context.imageWidthCells,
  });
}
