const ESC = "\x1b";
const BEL = "\x07";
const C1_DCS = "\x90";
const C1_SOS = "\x98";
const C1_CSI = "\x9b";
const C1_ST = "\x9c";
const C1_OSC = "\x9d";
const C1_PM = "\x9e";
const C1_APC = "\x9f";
const CAN = 0x18;
const SUB = 0x1a;

type ControlBoundary =
  | { kind: "terminator"; index: number; length: number; safeOsc8Terminator: boolean }
  | { kind: "start"; index: number };

type FilterOptions = {
  preserveValidOsc8: boolean;
  preserveSourceWhitespace: boolean;
  preserveSgr: boolean;
};

type FilterResult = {
  text: string;
  balancedOsc8: boolean;
};

function anyOscStartLength(text: string, index: number): number {
  if (text[index] === C1_OSC) return 1;
  return text[index] === ESC && text[index + 1] === "]" ? 2 : 0;
}

function findOscBoundary(text: string, payloadStart: number): ControlBoundary | undefined {
  for (let index = payloadStart; index < text.length; index += 1) {
    if (anyOscStartLength(text, index) > 0) return { kind: "start", index };
    if (text[index] === BEL) {
      return { kind: "terminator", index, length: 1, safeOsc8Terminator: true };
    }
    if (text[index] === C1_ST) {
      return { kind: "terminator", index, length: 1, safeOsc8Terminator: false };
    }
    if (text[index] === ESC && text[index + 1] === "\\") {
      return { kind: "terminator", index, length: 2, safeOsc8Terminator: true };
    }
  }
  return undefined;
}

const terminalControlPattern = new RegExp(String.raw`[\u0000-\u001f\u007f-\u009f]`);
const safeParameterKeyPattern = /^[A-Za-z0-9_.-]+$/;

export function isValidUserMessageOsc8Payload(payload: string): boolean {
  if (!payload.startsWith("8;")) return false;
  const uriSeparator = payload.indexOf(";", 2);
  if (uriSeparator < 0) return false;

  const params = payload.slice(2, uriSeparator);
  const uri = payload.slice(uriSeparator + 1);
  if (params === "" && uri === "") return true;
  if (uri === "" || /\s/.test(uri) || terminalControlPattern.test(uri)) return false;
  if (params === "") return true;

  return params.split(":").every((entry) => {
    const equals = entry.indexOf("=");
    if (equals <= 0) return false;
    const key = entry.slice(0, equals);
    const value = entry.slice(equals + 1);
    return (
      safeParameterKeyPattern.test(key) &&
      !terminalControlPattern.test(key) &&
      !terminalControlPattern.test(value)
    );
  });
}

function incompleteOsc133PrefixLength(payload: string): number {
  if (payload.length > 0 && "133".startsWith(payload)) return payload.length;
  if (!payload.startsWith("133;")) return 0;

  let length = 4;
  if (/^[A-D]$/.test(payload[length] ?? "")) length += 1;
  if (payload[length] === ";") length += 1;
  return length;
}

function consumeCsi(value: string, start: number): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === CAN || code === SUB) return index + 1;
    if (code >= 0x40 && code <= 0x7e) return index + 1;
  }
  return value.length;
}

function consumeControlString(value: string, start: number, allowBel: boolean): number {
  for (let index = start; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === CAN || code === SUB) return index + 1;
    if (allowBel && code === BEL.charCodeAt(0)) return index + 1;
    if (code === C1_ST.charCodeAt(0)) return index + 1;
    if (code === ESC.charCodeAt(0) && value[index + 1] === "\\") return index + 2;
  }
  return value.length;
}

function consumeEscape(value: string, start: number): number {
  if (start + 1 >= value.length) return value.length;
  const next = value[start + 1];
  if (next === "[") return consumeCsi(value, start + 2);
  if (next === "P" || next === "X" || next === "^" || next === "_") {
    return consumeControlString(value, start + 2, false);
  }

  let index = start + 1;
  while (index < value.length) {
    const code = value.charCodeAt(index);
    if (code >= 0x20 && code <= 0x2f) {
      index += 1;
      continue;
    }
    return code >= 0x30 && code <= 0x7e ? index + 1 : index;
  }
  return value.length;
}

function isSafeSgr(sequence: string): boolean {
  return new RegExp(String.raw`^\x1b\[[0-9:;]*m$`).test(sequence);
}

function isOsc8Close(payload: string): boolean {
  return payload === "8;;";
}

function updateOsc8Balance(payload: string, state: { open: boolean; invalid: boolean }): void {
  if (isOsc8Close(payload)) {
    if (!state.open) state.invalid = true;
    state.open = false;
    return;
  }
  if (state.open) state.invalid = true;
  state.open = true;
}

const C1_CONTROL_STRING_STARTS = new Set([C1_DCS, C1_SOS, C1_PM, C1_APC]);

type OscTerminator = Extract<ControlBoundary, { kind: "terminator" }>;

class TerminalTextFilter {
  readonly #text: string;
  readonly #options: FilterOptions;
  readonly #osc8 = { open: false, invalid: false };
  #output = "";
  #index = 0;

  constructor(text: string, options: FilterOptions) {
    this.#text = text;
    this.#options = options;
  }

  run(): FilterResult {
    while (this.#index < this.#text.length) this.#step();
    return { text: this.#output, balancedOsc8: !this.#osc8.open && !this.#osc8.invalid };
  }

  #step(): void {
    const text = this.#text;
    const oscStartLength = anyOscStartLength(text, this.#index);
    if (oscStartLength > 0) {
      this.#consumeOsc(oscStartLength);
      return;
    }
    const character = text[this.#index] ?? "";
    if (character === ESC) {
      this.#consumeEscapeSequence();
      return;
    }
    if (character === C1_CSI) {
      this.#index = consumeCsi(text, this.#index + 1);
      return;
    }
    if (C1_CONTROL_STRING_STARTS.has(character)) {
      this.#index = consumeControlString(text, this.#index + 1, false);
      return;
    }
    this.#consumeCharacter(character);
  }

  #consumeOsc(oscStartLength: number): void {
    const payloadStart = this.#index + oscStartLength;
    const boundary = findOscBoundary(this.#text, payloadStart);
    if (boundary?.kind === "terminator") {
      this.#consumeTerminatedOsc(boundary, payloadStart, oscStartLength);
      return;
    }
    const payloadEnd = boundary?.index ?? this.#text.length;
    const payload = this.#text.slice(payloadStart, payloadEnd);
    this.#index = payloadStart + incompleteOsc133PrefixLength(payload);
  }

  #consumeTerminatedOsc(
    boundary: OscTerminator,
    payloadStart: number,
    oscStartLength: number,
  ): void {
    const end = boundary.index + boundary.length;
    const payload = this.#text.slice(payloadStart, boundary.index);
    const keep =
      this.#options.preserveValidOsc8 &&
      oscStartLength === 2 &&
      boundary.safeOsc8Terminator &&
      isValidUserMessageOsc8Payload(payload);
    if (keep) {
      updateOsc8Balance(payload, this.#osc8);
      this.#output += this.#text.slice(this.#index, end);
    }
    this.#index = end;
  }

  #consumeEscapeSequence(): void {
    const text = this.#text;
    if (text[this.#index + 1] !== "[") {
      this.#index = consumeEscape(text, this.#index);
      return;
    }
    const end = consumeCsi(text, this.#index + 2);
    const sequence = text.slice(this.#index, end);
    if (this.#options.preserveSgr && isSafeSgr(sequence)) this.#output += sequence;
    this.#index = end;
  }

  #consumeCharacter(character: string): void {
    const code = character.charCodeAt(0);
    this.#index += 1;
    if (code === 0x09 || code === 0x0a) {
      if (this.#options.preserveSourceWhitespace) this.#output += character;
      return;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return;
    this.#output += character;
  }
}

function filterUserMessageTerminalText(text: string, options: FilterOptions): FilterResult {
  return new TerminalTextFilter(text, options).run();
}

function filterBalancedUserMessageTerminalText(text: string, options: FilterOptions): string {
  const filtered = filterUserMessageTerminalText(text, options);
  if (!options.preserveValidOsc8 || filtered.balancedOsc8) return filtered.text;
  return filterUserMessageTerminalText(text, { ...options, preserveValidOsc8: false }).text;
}

export function sanitizeUserMessageSourceText(text: string): string {
  return filterBalancedUserMessageTerminalText(text, {
    preserveValidOsc8: false,
    preserveSourceWhitespace: true,
    preserveSgr: false,
  });
}

export function sanitizeRenderedUserMessageText(text: string): string {
  return filterBalancedUserMessageTerminalText(text, {
    preserveValidOsc8: true,
    preserveSourceWhitespace: true,
    preserveSgr: true,
  });
}

export function sanitizeRenderedUserMessageLines(lines: string[]): string[] {
  return sanitizeRenderedUserMessageText(lines.join("\n")).split("\n");
}
