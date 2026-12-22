import { appendFile, readFile } from "node:fs/promises";

const FIELD_SEPARATOR = "\u001f";
const ENTRY_SEPARATOR = "\u001e\n";
const STDIN_SEPARATOR = "\u001d";

interface FakeRule {
  delayMs: number;
  exitCode: number;
  match: string[];
  stdout: string;
}

function parseRule(line: string): FakeRule | undefined {
  const [match = "", exitCode = "0", delayMs = "0", ...stdoutParts] = line.split("\t");
  if (match.length === 0) return undefined;
  return {
    delayMs: Number(delayMs),
    exitCode: Number(exitCode),
    match: match.split(" "),
    stdout: stdoutParts.join("\t"),
  };
}

async function readRules(scenarioPath: string | undefined): Promise<FakeRule[]> {
  if (!scenarioPath) return [];
  const content = await readFile(scenarioPath, "utf8");
  return content.split("\n").flatMap((line) => parseRule(line) ?? []);
}

function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    let content = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      content += chunk;
    });
    process.stdin.on("end", () => {
      resolve(content);
    });
    process.stdin.on("error", reject);
  });
}

function matches(rule: FakeRule, argv: readonly string[]): boolean {
  return rule.match.every((token) => argv.includes(token));
}

const argv = process.argv.slice(2);
const stdin = await readStdin();
const logPath = process.env.FAKE_AGENT_BROWSER_LOG;
if (logPath)
  await appendFile(
    logPath,
    `${argv.join(FIELD_SEPARATOR)}${STDIN_SEPARATOR}${stdin}${ENTRY_SEPARATOR}`,
  );
const rules = await readRules(process.env.FAKE_AGENT_BROWSER_SCENARIO);
const rule = rules.find((candidate) => matches(candidate, argv));
if (rule && rule.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, rule.delayMs));
const output = Buffer.from(rule?.stdout ?? JSON.stringify({ success: true, data: {} }));
const pieceBytes = Number(process.env.FAKE_AGENT_BROWSER_PIECE_BYTES ?? output.length);
for (let offset = 0; offset < output.length; offset += pieceBytes) {
  const piece = output.subarray(offset, offset + pieceBytes);
  await new Promise<void>((resolve) => {
    process.stdout.write(piece, () => {
      resolve();
    });
  });
}
process.exitCode = rule?.exitCode ?? 0;
