import path from "node:path";
import {
  isObject,
  isString,
  type RuntimeRecord,
  type RuntimeValue,
} from "@choco-pi/shared/runtime-values";

export interface NavigationHintCall {
  readonly toolName: string;
  readonly input: RuntimeRecord;
  readonly cwd: string;
}

const SOURCE_FILE = /\.(?:tsx?|jsx?|py|rs|go|java|c|cpp|h)$/i;
const SOURCE_TARGET =
  /\.(?:tsx?|jsx?|py|rs|go|java|c|cpp|h)\b|(?:--type[= ]|-t\s*)(?:ts|typescript|js|py|python|rust|go|java|c|cpp)\b/i;
const SHELL_SEARCH = /(?:^|[\s;&|(])(?:rg|grep)\s/;
const SHELL_DUMP = /(?:^|[\s;&|(])(?:cat|head|tail|sed)\s/;
const COMMAND_FIELDS = new Map([
  ["bash", "command"],
  ["exec_command", "cmd"],
]);
const READ_TOOLS = ["ast_grep_outline", "read_symbol", "read_enclosing"];
const SEARCH_TOOLS = ["symbol_search", "ast_grep_search"];
const REPEATED_READS = 2;
const CODE_EXPLORATION_GATE_MARKER = Symbol.for("choco-pi.code-exploration-gate");

function isGatePredicate(value: RuntimeValue): value is () => RuntimeValue {
  return value instanceof Function;
}

function gateEntryActive(entry: RuntimeValue): boolean {
  if (isGatePredicate(entry)) return entry() === true;
  if (!isObject(entry) || entry === null) return false;
  const isActive: unknown = Object.getOwnPropertyDescriptor(entry, "isActive")?.value;
  return isGatePredicate(isActive) && isActive() === true;
}

function isGateRegistry(value: RuntimeValue): value is Set<RuntimeValue> {
  return value instanceof Set;
}

function codeExplorationGateActive(): boolean {
  const marker: unknown = Object.getOwnPropertyDescriptor(
    globalThis,
    CODE_EXPLORATION_GATE_MARKER,
  )?.value;
  if (!isGateRegistry(marker)) return gateEntryActive(marker);
  for (const entry of marker) if (gateEntryActive(entry)) return true;
  return false;
}

function readTarget(input: RuntimeRecord, cwd: string): string | undefined {
  const target = [input.path, input.file_path].find(isString);
  if (!target || input.offset === undefined || !SOURCE_FILE.test(target)) return undefined;
  return path.resolve(cwd, target);
}

function searchesSource(toolName: string, input: RuntimeRecord): boolean {
  const field = COMMAND_FIELDS.get(toolName);
  const command = field ? input[field] : undefined;
  if (!isString(command) || !SHELL_SEARCH.test(command) || command.includes("--files"))
    return false;
  return SOURCE_TARGET.test(command);
}

function dumpsSource(toolName: string, input: RuntimeRecord): boolean {
  const field = COMMAND_FIELDS.get(toolName);
  const command = field ? input[field] : undefined;
  if (!isString(command) || !SHELL_DUMP.test(command)) return false;
  return SOURCE_FILE.test(command) || /\.(?:tsx?|jsx?|py|rs|go|java|c|cpp|h)\b/i.test(command);
}

function toolList(names: readonly string[]): string {
  return names.map((name) => `\`${name}\``).join(", ");
}

export class NavigationHint {
  #available = new Set<string>();
  readonly #reads = new Map<string, number>();
  #readHinted = false;
  #searchHinted = false;

  setTools(names: readonly string[]): void {
    this.#available = new Set(names);
  }

  check(call: NavigationHintCall): string[] {
    if (codeExplorationGateActive()) return [];
    const target = call.toolName === "read" ? readTarget(call.input, call.cwd) : undefined;
    if (target && !this.#readHinted) {
      const count = (this.#reads.get(target) ?? 0) + 1;
      this.#reads.set(target, count);
      const tools = READ_TOOLS.filter((name) => this.#available.has(name));
      if (count >= REPEATED_READS && tools.length) {
        this.#readHinted = true;
        return [
          `Navigation hint: this source file was paged with \`read\` offsets ${count} times. To reach specific code, outline it or read the symbol directly with ${toolList(tools)}.`,
        ];
      }
    }
    if (!this.#readHinted && dumpsSource(call.toolName, call.input)) {
      const tools = READ_TOOLS.filter((name) => this.#available.has(name));
      if (tools.length) {
        this.#readHinted = true;
        return [
          `Navigation hint: this shell command dumps source files. For large or unfamiliar source files, inspect structure or targeted symbols with ${toolList(tools)}.`,
        ];
      }
    }
    if (!this.#searchHinted && searchesSource(call.toolName, call.input)) {
      const tools = SEARCH_TOOLS.filter((name) => this.#available.has(name));
      if (tools.length) {
        this.#searchHinted = true;
        return [
          `Navigation hint: this shell rg/grep targets source files. For definitions, call sites, and symbols, prefer ${toolList(tools)}; keep rg/grep for plain text, logs, and configs.`,
        ];
      }
    }
    return [];
  }

  reset(): void {
    this.#reads.clear();
    this.#readHinted = false;
    this.#searchHinted = false;
  }
}
