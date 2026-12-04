import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

const MAX_DATA_URI_HEADER_CHARS = 1024;
const MAX_MIME_CHARS = 127;
const MAX_MARKER_SOURCE_CHARS = 180;

export type DataUriEncoding = "base64" | "percent-encoded";
export type DigestBasis = "decoded" | "encoded";

export interface DataUriOmission {
  ordinal: number;
  sourcePath: string;
  mimeType: string;
  encoding: DataUriEncoding;
  encodedBytes: number;
  decodedBytes: number | null;
  decodeError?: string;
  sha256: string;
  digestBasis: DigestBasis;
  retrieval: "not-retained";
}

interface SanitizeInlineDataUriResult {
  text: string;
  omissions: DataUriOmission[];
}

interface InternalDataUriOmission extends DataUriOmission {
  markerStart: number;
  markerEnd: number;
}

interface SanitizationState {
  nextOrdinal: number;
  omissions: InternalDataUriOmission[];
}

function sha256Bytes(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function asciiLowerCode(code: number): number {
  return code >= 65 && code <= 90 ? code + 32 : code;
}

function matchesDataScheme(text: string, index: number): boolean {
  return (
    index + 5 <= text.length &&
    asciiLowerCode(text.charCodeAt(index)) === 100 &&
    asciiLowerCode(text.charCodeAt(index + 1)) === 97 &&
    asciiLowerCode(text.charCodeAt(index + 2)) === 116 &&
    asciiLowerCode(text.charCodeAt(index + 3)) === 97 &&
    text.charCodeAt(index + 4) === 58
  );
}

function isSchemeBoundary(text: string, index: number): boolean {
  if (index === 0) return true;
  const code = text.charCodeAt(index - 1);
  const alphaNumeric =
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
  return !alphaNumeric && code !== 43 && code !== 45 && code !== 46;
}

function findNextDataScheme(text: string, from: number): number {
  for (let i = from; i + 5 <= text.length; i++) {
    if (matchesDataScheme(text, i) && isSchemeBoundary(text, i)) return i;
  }
  return -1;
}

type DataUriEnclosure =
  | { kind: "quote"; close: '"' | "'" | "`" }
  | { kind: "parentheses" }
  | { kind: "angle" }
  | null;

interface ScannedDataUriCandidate {
  end: number;
  comma: number;
  enclosure: DataUriEnclosure;
}

const QUOTE_OPENING_CONTEXT = new Set(["=", "(", "[", "{", ":", ","]);

function quotedEnclosure(text: string, quoteIndex: number): DataUriEnclosure {
  const quote = text[quoteIndex];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;
  if (quoteIndex === 0) return { kind: "quote", close: quote };
  const beforeQuote = text[quoteIndex - 1];
  if (!QUOTE_OPENING_CONTEXT.has(beforeQuote) && !/\s/.test(beforeQuote)) return null;
  return { kind: "quote", close: quote };
}

function bracketEnclosure(text: string, from: number): DataUriEnclosure {
  let openerIndex = from;
  while (openerIndex >= 0 && (text[openerIndex] === " " || text[openerIndex] === "\t"))
    openerIndex--;
  const opener = text[openerIndex];
  if (opener === "(") return { kind: "parentheses" };
  if (opener === "<") return { kind: "angle" };
  return null;
}

function dataUriEnclosure(text: string, start: number): DataUriEnclosure {
  if (start === 0) return null;
  return quotedEnclosure(text, start - 1) ?? bracketEnclosure(text, start - 1);
}

function isBareDataUriTerminator(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code <= 32 || code === 127 || ch === '"' || ch === "`" || ch === "<" || ch === ">";
}

interface ParenthesisDepth {
  depth: number;
}

function closesParentheses(ch: string, nesting: ParenthesisDepth): boolean {
  if (ch === "(") nesting.depth++;
  if (ch !== ")") return false;
  nesting.depth--;
  return nesting.depth === 0;
}

function endsDataUriCandidate(
  enclosure: DataUriEnclosure,
  ch: string,
  nesting: ParenthesisDepth,
): boolean {
  if (enclosure === null) return isBareDataUriTerminator(ch);
  if (enclosure.kind === "quote") return ch === enclosure.close;
  if (enclosure.kind === "angle") return ch === ">";
  return closesParentheses(ch, nesting);
}

function scanDataUriCandidate(text: string, start: number): ScannedDataUriCandidate {
  const enclosure = dataUriEnclosure(text, start);
  const nesting: ParenthesisDepth = { depth: enclosure?.kind === "parentheses" ? 1 : 0 };
  let comma = -1;
  let index = start + 5;
  for (; index < text.length; index++) {
    const ch = text[index];
    if (endsDataUriCandidate(enclosure, ch, nesting)) break;
    if (comma < 0 && ch === ",") comma = index;
  }
  return { end: index, comma, enclosure };
}

function headerEndsWithBase64(text: string, headerStart: number, comma: number): boolean {
  let end = comma;
  while (end > headerStart && (text[end - 1] === " " || text[end - 1] === "\t")) end--;
  const token = "base64";
  if (end - headerStart < token.length + 1) return false;
  const tokenStart = end - token.length;
  for (let i = 0; i < token.length; i++) {
    if (asciiLowerCode(text.charCodeAt(tokenStart + i)) !== token.charCodeAt(i)) return false;
  }
  return tokenStart > headerStart && text[tokenStart - 1] === ";";
}

const MIME_SEPARATOR_CODES = new Set([34, 40, 41, 44, 47, 58, 59, 60, 61, 62, 63, 64, 91, 92, 93]);

function isMimeTokenChar(code: number): boolean {
  return code >= 33 && code <= 126 && !MIME_SEPARATOR_CODES.has(code);
}

function normalizeMimeType(text: string, headerStart: number, comma: number): string {
  let end = headerStart;
  while (end < comma && text[end] !== ";") end++;
  if (end === headerStart) return "text/plain";
  if (end - headerStart > MAX_MIME_CHARS) return "application/octet-stream";

  let slashCount = 0;
  for (let i = headerStart; i < end; i++) {
    const code = text.charCodeAt(i);
    if (code === 47) {
      slashCount++;
      if (i === headerStart || i === end - 1) return "application/octet-stream";
      continue;
    }
    if (!isMimeTokenChar(code)) return "application/octet-stream";
  }
  if (slashCount !== 1) return "application/octet-stream";
  return text.slice(headerStart, end).toLowerCase();
}

function hexValue(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

function decodePercentEncoded(payload: string): { bytes: Buffer } | { error: string } {
  const output = Buffer.allocUnsafe(Buffer.byteLength(payload, "utf8"));
  let outputOffset = 0;
  let cursor = 0;

  while (cursor < payload.length) {
    const percent = payload.indexOf("%", cursor);
    const runEnd = percent < 0 ? payload.length : percent;
    if (runEnd > cursor) {
      const run = Buffer.from(payload.slice(cursor, runEnd), "utf8");
      run.copy(output, outputOffset);
      outputOffset += run.length;
    }
    if (percent < 0) break;
    if (percent + 2 >= payload.length) return { error: "invalid-percent-escape" };
    const high = hexValue(payload.charCodeAt(percent + 1));
    const low = hexValue(payload.charCodeAt(percent + 2));
    if (high < 0 || low < 0) return { error: "invalid-percent-escape" };
    output[outputOffset++] = (high << 4) | low;
    cursor = percent + 3;
  }

  return { bytes: output.subarray(0, outputOffset) };
}

function isBase64AlphabetByte(byte: number): boolean {
  return (
    (byte >= 65 && byte <= 90) ||
    (byte >= 97 && byte <= 122) ||
    (byte >= 48 && byte <= 57) ||
    byte === 43 ||
    byte === 47
  );
}

interface Base64Padding {
  start: number;
  count: number;
}

function scanBase64Padding(encoded: Buffer): Base64Padding | { error: string } {
  const padding: Base64Padding = { start: encoded.length, count: 0 };
  for (let i = 0; i < encoded.length; i++) {
    const byte = encoded[i];
    if (byte > 127) return { error: "non-ascii-base64" };
    if (byte === 61) {
      if (padding.start === encoded.length) padding.start = i;
      padding.count++;
      continue;
    }
    if (padding.start !== encoded.length) return { error: "invalid-base64-padding" };
    if (!isBase64AlphabetByte(byte)) return { error: "invalid-base64-character" };
  }
  return padding;
}

function base64LayoutError(length: number, padding: Base64Padding): string | null {
  if (padding.count === 0) return length % 4 === 1 ? "invalid-base64-length" : null;
  if (padding.count > 2 || length % 4 !== 0) return "invalid-base64-padding";
  const expectedOffset = padding.count === 1 ? 3 : 2;
  return padding.start % 4 === expectedOffset ? null : "invalid-base64-padding";
}

function decodeBase64Payload(payload: string): { bytes: Buffer } | { error: string } {
  const percentDecoded = decodePercentEncoded(payload);
  if ("error" in percentDecoded) return percentDecoded;
  const encoded = percentDecoded.bytes;
  const padding = scanBase64Padding(encoded);
  if ("error" in padding) return padding;
  const layoutError = base64LayoutError(encoded.length, padding);
  if (layoutError) return { error: layoutError };
  return { bytes: Buffer.from(encoded.toString("ascii"), "base64") };
}

const MARKER_SAFE_CHARACTER = /^[0-9A-Za-z._\-[\]*$]$/;

function safeMarkerSource(sourcePath: string): string {
  const source = sourcePath || "value";
  let safe = "";
  for (const ch of source) safe += MARKER_SAFE_CHARACTER.test(ch) ? ch : "_";
  if (safe.length <= MAX_MARKER_SOURCE_CHARS) return safe;
  const suffix = sha256Bytes(source).slice(0, 12);
  return `${safe.slice(0, MAX_MARKER_SOURCE_CHARS - suffix.length - 1)}~${suffix}`;
}

function buildDataUriMarker(omission: DataUriOmission): string {
  const decoded = omission.decodedBytes === null ? "unknown" : String(omission.decodedBytes);
  const decodeError = omission.decodeError ? `; decodeError=${omission.decodeError}` : "";
  return `[pi-web-access inline data URI omitted; ordinal=${omission.ordinal}; source=${omission.sourcePath}; mime=${omission.mimeType}; encoding=${omission.encoding}; encodedBytes=${omission.encodedBytes}; decodedBytes=${decoded}${decodeError}; sha256=${omission.sha256}; digestBasis=${omission.digestBasis}; retrieval=not-retained]`;
}

type DataUriDetails = Omit<DataUriOmission, "ordinal" | "sourcePath">;

interface PayloadDigest {
  decodedBytes: number | null;
  decodeError?: string;
  digestBasis: DigestBasis;
  sha256: string;
}

function encodedPayloadDigest(payload: string, decodeError: string): PayloadDigest {
  return { decodedBytes: null, decodeError, digestBasis: "encoded", sha256: sha256Bytes(payload) };
}

function digestPayload(
  payload: string,
  encoding: DataUriEncoding,
  missingComma: boolean,
  headerLength: number,
): PayloadDigest {
  if (missingComma) return encodedPayloadDigest(payload, "missing-comma");
  if (headerLength > MAX_DATA_URI_HEADER_CHARS) {
    return encodedPayloadDigest(payload, "header-too-long");
  }
  const decoded =
    encoding === "base64" ? decodeBase64Payload(payload) : decodePercentEncoded(payload);
  if ("error" in decoded) return encodedPayloadDigest(payload, decoded.error);
  return {
    decodedBytes: decoded.bytes.length,
    digestBasis: "decoded",
    sha256: sha256Bytes(decoded.bytes),
  };
}

function dataUriDetails(
  text: string,
  start: number,
  candidate: ScannedDataUriCandidate,
): DataUriDetails {
  const headerStart = start + 5;
  const missingComma = candidate.comma < 0;
  const headerEnd = missingComma ? candidate.end : candidate.comma;
  const encoding: DataUriEncoding = headerEndsWithBase64(text, headerStart, headerEnd)
    ? "base64"
    : "percent-encoded";
  const payload = text.slice(missingComma ? headerStart : candidate.comma + 1, candidate.end);
  const digest = digestPayload(payload, encoding, missingComma, headerEnd - headerStart);
  const details: DataUriDetails = {
    mimeType: normalizeMimeType(text, headerStart, headerEnd),
    encoding,
    encodedBytes: Buffer.byteLength(payload, "utf8"),
    decodedBytes: digest.decodedBytes,
    sha256: digest.sha256,
    digestBasis: digest.digestBasis,
    retrieval: "not-retained",
  };
  if (digest.decodeError) details.decodeError = digest.decodeError;
  return details;
}

function isEmptyBareCandidate(candidate: ScannedDataUriCandidate, start: number): boolean {
  return candidate.comma < 0 && candidate.end === start + 5 && candidate.enclosure === null;
}

function sanitizeTextInternal(text: string, sourcePath: string, state: SanitizationState): string {
  let scanFrom = 0;
  let retainedFrom = 0;
  let outputLength = 0;
  const pieces: string[] = [];

  while (scanFrom < text.length) {
    const start = findNextDataScheme(text, scanFrom);
    if (start < 0) break;
    const candidate = scanDataUriCandidate(text, start);
    scanFrom = candidate.end;
    if (isEmptyBareCandidate(candidate, start)) continue;
    const omission: DataUriOmission = {
      ordinal: state.nextOrdinal++,
      sourcePath: safeMarkerSource(sourcePath),
      ...dataUriDetails(text, start, candidate),
    };
    const marker = buildDataUriMarker(omission);
    const prefix = text.slice(retainedFrom, start);
    pieces.push(prefix, marker);
    outputLength += prefix.length;
    const markerStart = outputLength;
    outputLength += marker.length;
    state.omissions.push({ ...omission, markerStart, markerEnd: outputLength });
    retainedFrom = candidate.end;
  }

  if (state.omissions.length === 0 && retainedFrom === 0) return text;
  pieces.push(text.slice(retainedFrom));
  return pieces.join("");
}

export function sanitizeInlineDataUris(
  text: string,
  sourcePath: string,
): SanitizeInlineDataUriResult {
  const state: SanitizationState = { nextOrdinal: 1, omissions: [] };
  const sanitized = sanitizeTextInternal(text, sourcePath, state);
  return {
    text: sanitized,
    omissions: state.omissions.map(
      ({ markerStart: _start, markerEnd: _end, ...omission }) => omission,
    ),
  };
}
