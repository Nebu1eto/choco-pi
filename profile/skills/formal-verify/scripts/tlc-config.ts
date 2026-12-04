const KEYWORDS: ReadonlySet<string> = new Set([
  "CONSTANT",
  "CONSTANTS",
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
  "INVARIANT",
  "INVARIANTS",
  "INIT",
  "NEXT",
  "VIEW",
  "SYMMETRY",
  "SPECIFICATION",
  "PROPERTY",
  "PROPERTIES",
  "TYPE",
  "TYPE_CONSTRAINT",
  "ALIAS",
  "POSTCONDITION",
  "CHECK_DEADLOCK",
]);

type Token = { text: string; start: number; end: number };

export type ModelConfig = {
  kept: string;
  invariants: string[];
  properties: string[];
  checkDeadlock: boolean | undefined;
  constrained: boolean;
};

export class ConfigError extends Error {}

type Scanned = { end: number; token?: Token };

type Section = { keyword: string; start: number; items: Token[] };

type ConfigReading = {
  invariants: string[];
  properties: string[];
  checkDeadlock: boolean | undefined;
  constrained: boolean;
  removed: [number, number][];
};

const INVARIANT_KEYWORDS: ReadonlySet<string> = new Set(["INVARIANT", "INVARIANTS"]);
const PROPERTY_KEYWORDS: ReadonlySet<string> = new Set(["PROPERTY", "PROPERTIES"]);
const CONSTRAINT_KEYWORDS: ReadonlySet<string> = new Set([
  "CONSTRAINT",
  "CONSTRAINTS",
  "ACTION_CONSTRAINT",
  "ACTION_CONSTRAINTS",
]);

function lineCommentEnd(text: string, start: number): number {
  const end = text.indexOf("\n", start);
  return end === -1 ? text.length : end + 1;
}

function blockCommentEnd(text: string, start: number): number {
  let depth = 0;
  for (let j = start; j < text.length; j++) {
    if (text.startsWith("(*", j)) {
      depth++;
      j++;
      continue;
    }
    if (!text.startsWith("*)", j)) continue;
    depth--;
    j++;
    if (depth === 0) return j + 1;
  }
  throw new ConfigError("the config has an unclosed (* comment");
}

function stringEnd(text: string, start: number): number {
  let j = start + 1;
  for (; j < text.length && text.charAt(j) !== '"'; j++) if (text.charAt(j) === "\\") j++;
  if (j >= text.length) throw new ConfigError("the config has an unclosed string");
  return j + 1;
}

function wordEnd(text: string, start: number): number {
  let j = start;
  while (j < text.length && /\w/.test(text.charAt(j))) j++;
  return j;
}

function tokenAt(text: string, start: number, end: number): Scanned {
  return { end, token: { text: text.slice(start, end), start, end } };
}

function scanToken(text: string, i: number): Scanned {
  const c = text.charAt(i);
  if (/\s/.test(c)) return { end: i + 1 };
  if (text.startsWith("\\*", i)) return { end: lineCommentEnd(text, i) };
  if (text.startsWith("(*", i)) return { end: blockCommentEnd(text, i) };
  if (c === '"') return tokenAt(text, i, stringEnd(text, i));
  if (/\w/.test(c)) return tokenAt(text, i, wordEnd(text, i));
  return tokenAt(text, i, i + 1);
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const scanned = scanToken(text, i);
    if (scanned.token) tokens.push(scanned.token);
    i = scanned.end;
  }
  return tokens;
}

const NAME = /^\w*[A-Za-z]\w*$/;

function splitSections(tokens: readonly Token[]): Section[] {
  const sections: Section[] = [];
  for (const token of tokens) {
    if (KEYWORDS.has(token.text)) {
      sections.push({ keyword: token.text, start: token.start, items: [] });
      continue;
    }
    const current = sections.at(-1);
    if (!current) throw new ConfigError(`the config starts with "${token.text}", not a keyword`);
    current.items.push(token);
  }
  return sections;
}

function sectionNames(section: Section): string[] {
  if (section.items.length === 0)
    throw new ConfigError(`${section.keyword} in the config names nothing`);
  return section.items.map((item) => {
    if (!NAME.test(item.text))
      throw new ConfigError(
        `${section.keyword} in the config contains "${item.text}"; list operator names separated by spaces`,
      );
    return item.text;
  });
}

function readCheckDeadlock(section: Section, current: boolean | undefined): boolean {
  const value = section.items.length === 1 ? section.items[0]?.text : undefined;
  if (value !== "TRUE" && value !== "FALSE")
    throw new ConfigError("CHECK_DEADLOCK in the config must be followed by TRUE or FALSE");
  if (current !== undefined) throw new ConfigError("the config sets CHECK_DEADLOCK more than once");
  return value === "TRUE";
}

function applySection(reading: ConfigReading, section: Section, end: number): void {
  const { keyword } = section;
  if (INVARIANT_KEYWORDS.has(keyword)) {
    reading.invariants.push(...sectionNames(section));
    reading.removed.push([section.start, end]);
    return;
  }
  if (PROPERTY_KEYWORDS.has(keyword)) {
    reading.properties.push(...sectionNames(section));
    reading.removed.push([section.start, end]);
    return;
  }
  if (keyword === "CHECK_DEADLOCK") {
    reading.checkDeadlock = readCheckDeadlock(section, reading.checkDeadlock);
    reading.removed.push([section.start, end]);
    return;
  }
  if (CONSTRAINT_KEYWORDS.has(keyword)) reading.constrained = true;
}

function assertNoDuplicates(names: readonly string[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) throw new ConfigError(`the config lists ${name} twice`);
    seen.add(name);
  }
}

function withoutRanges(text: string, removed: readonly [number, number][]): string {
  let kept = "";
  let from = 0;
  for (const [start, end] of removed) {
    kept += text.slice(from, start);
    from = end;
  }
  return kept + text.slice(from);
}

export function readModelConfig(text: string): ModelConfig {
  if (text.charCodeAt(0) === 0xfeff)
    throw new ConfigError("the config starts with a byte-order mark");
  const sections = splitSections(tokenize(text));
  const reading: ConfigReading = {
    invariants: [],
    properties: [],
    checkDeadlock: undefined,
    constrained: false,
    removed: [],
  };
  sections.forEach((section, k) => {
    applySection(reading, section, sections[k + 1]?.start ?? text.length);
  });
  assertNoDuplicates(reading.invariants);
  assertNoDuplicates(reading.properties);
  const { invariants, properties, checkDeadlock, constrained } = reading;
  return {
    kept: withoutRanges(text, reading.removed),
    invariants,
    properties,
    checkDeadlock,
    constrained,
  };
}

export function runConfig(
  config: ModelConfig,
  invariants: readonly string[],
  properties: readonly string[],
  boundConstraint: string,
): string {
  const lines = [config.kept.trimEnd(), ""];
  if (invariants.length) lines.push(`INVARIANT ${invariants.join(" ")}`);
  if (properties.length) lines.push(`PROPERTY ${properties.join(" ")}`);
  lines.push(`CONSTRAINT ${boundConstraint}`, "");
  return lines.join("\n");
}
