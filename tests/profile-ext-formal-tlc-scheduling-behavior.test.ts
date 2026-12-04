import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  type CheckResult,
  checkResult,
} from "../profile/skills/formal-verify/scripts/tlc-result.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TLC = path.join(ROOT, "profile", "skills", "formal-verify", "scripts", "tlc.ts");
const configuredJar = process.env.CHOCO_PI_TLA2TOOLS;
const JAR =
  configuredJar === undefined || configuredJar === ""
    ? path.join(ROOT, "formal", ".tools", "tla2tools.jar")
    : configuredJar;

const CYCLE_SPEC = [
  "---- MODULE Cycle ----",
  "EXTENDS Naturals",
  "VARIABLE x",
  "Init == x = 0",
  "Next == x' = (x + 1) % 3",
  "Spec == Init /\\ [][Next]_x /\\ WF_x(Next)",
  "TypeOK == x \\in 0..2",
  "Recurring == []<>(x = 1)",
  "ReachesFive == <>(x = 5)",
  "ReachesSeven == <>(x = 7)",
  "====",
  "",
].join("\n");

const CYCLE_CONFIG = [
  "SPECIFICATION Spec",
  "INVARIANT TypeOK",
  "PROPERTY Recurring ReachesFive ReachesSeven",
  "",
].join("\n");

const COUNTER_SPEC = [
  "---- MODULE Counter ----",
  "EXTENDS Naturals",
  "VARIABLE n",
  "Init == n = 0",
  "Next == n' = n + 1",
  "Spec == Init /\\ [][Next]_n",
  "NonNegative == n >= 0",
  "NeverBack == <>(n = 0 /\\ FALSE)",
  "====",
  "",
].join("\n");

const COUNTER_CONFIG = [
  "SPECIFICATION Spec",
  "INVARIANT NonNegative",
  "PROPERTY NeverBack",
  "",
].join("\n");

type Observation = {
  code: number | null;
  result: Omit<CheckResult, "tool">;
  artifacts: Record<string, string>;
};

function runTlc(args: readonly string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.CHOCO_PI_TLA2TOOLS;
    delete env.CHOCO_PI_JAVA;
    const child = spawn(process.execPath, [TLC, "check", ...args], {
      env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, stdout });
    });
  });
}

function withoutVolatileFields(stdout: string, specDir: string): Omit<CheckResult, "tool"> {
  const parsed: unknown = JSON.parse(stdout.replaceAll(specDir, "<spec-dir>"));
  if (!checkResult.check(parsed)) {
    throw new Error(
      "tlc.ts printed an invalid result: " + JSON.stringify(checkResult.errors(parsed)),
    );
  }
  const { tool: _tool, ...rest } = parsed;
  return rest;
}

async function readArtifacts(out: string, specDir: string): Promise<Record<string, string>> {
  const names = (await readdir(out)).filter((name) => name.endsWith(".cfg")).sort();
  const artifacts: Record<string, string> = {};
  for (const name of names) {
    artifacts[name] = (await readFile(path.join(out, name), "utf8")).replaceAll(
      specDir,
      "<spec-dir>",
    );
  }
  return artifacts;
}

async function probeTlc(): Promise<string | undefined> {
  try {
    await access(JAR);
  } catch {
    return "no tla2tools.jar at " + JAR;
  }
  const java = await new Promise<boolean>((resolve) => {
    const child = spawn("java", ["-version"], { stdio: "ignore" });
    child.once("error", () => {
      resolve(false);
    });
    child.once("close", (code) => {
      resolve(code === 0);
    });
  });
  return java ? undefined : "java is not on PATH";
}

const skipReason = await probeTlc();

describe("tlc.ts rule scheduling against real TLC", { skip: skipReason ?? false }, () => {
  let root = "";

  before(async () => {
    root = await mkdtemp(path.join(tmpdir(), "tlc-scheduling-test-"));
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function observe(
    name: string,
    spec: string,
    config: string,
    extraArgs: readonly string[],
  ): Promise<Observation> {
    const specDir = await mkdtemp(path.join(root, name + "-"));
    const out = path.join(specDir, "out");
    await writeFile(path.join(specDir, name + ".tla"), spec);
    await writeFile(path.join(specDir, name + ".cfg"), config);
    const { code, stdout } = await runTlc([
      "--spec",
      path.join(specDir, name + ".tla"),
      "--config",
      path.join(specDir, name + ".cfg"),
      "--jar",
      JAR,
      "--out",
      out,
      ...extraArgs,
    ]);
    return {
      code,
      result: withoutVolatileFields(stdout, specDir),
      artifacts: await readArtifacts(out, specDir),
    };
  }

  test("a failing property group splits into one run per property", async () => {
    const observation = await observe("Cycle", CYCLE_SPEC, CYCLE_CONFIG, []);
    assert.deepEqual(observation, EXPECTED_CYCLE);
  });

  test("a liveness violation at the state bound is discarded and the rest stays open", async () => {
    const observation = await observe("Counter", COUNTER_SPEC, COUNTER_CONFIG, [
      "--max-states",
      "40",
    ]);
    assert.deepEqual(observation, EXPECTED_COUNTER);
  });
});

const EXPECTED_CYCLE = {
  code: 3,
  result: {
    schema: 1,
    spec: "<spec-dir>/Cycle.tla",
    config: "<spec-dir>/Cycle.cfg",
    bounds: {
      maxStates: 1000000,
      timeoutMs: 120000,
    },
    status: "violated",
    stats: {
      generated: 4,
      distinct: 3,
      depth: 3,
    },
    invariants: [
      {
        name: "TypeOK",
        status: "holds",
      },
    ],
    properties: [
      {
        name: "Recurring",
        status: "holds",
      },
      {
        name: "ReachesFive",
        status: "violated",
        trace: [
          {
            index: 1,
            action: "Initial predicate",
            state: {
              x: 0,
            },
          },
          {
            index: 2,
            action: "Next",
            state: {
              x: 1,
            },
          },
          {
            index: 3,
            action: "Next",
            state: {
              x: 2,
            },
          },
        ],
        loop: {
          kind: "back",
          toIndex: 1,
          action: "Next",
        },
      },
      {
        name: "ReachesSeven",
        status: "violated",
        trace: [
          {
            index: 1,
            action: "Initial predicate",
            state: {
              x: 0,
            },
          },
          {
            index: 2,
            action: "Next",
            state: {
              x: 1,
            },
          },
          {
            index: 3,
            action: "Next",
            state: {
              x: 2,
            },
          },
        ],
        loop: {
          kind: "back",
          toIndex: 1,
          action: "Next",
        },
      },
    ],
    deadlock: {
      checked: true,
      found: false,
    },
    errors: [],
    notes: [
      "Liveness results depend on the fairness assumptions (WF_/SF_ conjuncts) in the spec: without fairness, a property can fail only because the model may stop taking steps, and with too much fairness it can hold only because the model is forced to act.",
    ],
  },
  artifacts: {
    "run-1.cfg":
      "SPECIFICATION Spec\n\nINVARIANT TypeOK\nPROPERTY Recurring ReachesFive ReachesSeven\nCONSTRAINT ChocoPiTlcStateBound\n",
    "run-2.cfg": "SPECIFICATION Spec\n\nINVARIANT TypeOK\nCONSTRAINT ChocoPiTlcStateBound\n",
    "run-3.cfg": "SPECIFICATION Spec\n\nPROPERTY Recurring\nCONSTRAINT ChocoPiTlcStateBound\n",
    "run-4.cfg": "SPECIFICATION Spec\n\nPROPERTY ReachesFive\nCONSTRAINT ChocoPiTlcStateBound\n",
    "run-5.cfg": "SPECIFICATION Spec\n\nPROPERTY ReachesSeven\nCONSTRAINT ChocoPiTlcStateBound\n",
  },
};

const EXPECTED_COUNTER = {
  code: 4,
  result: {
    schema: 1,
    spec: "<spec-dir>/Counter.tla",
    config: "<spec-dir>/Counter.cfg",
    bounds: {
      maxStates: 40,
      timeoutMs: 120000,
    },
    status: "inconclusive",
    stats: {
      generated: 41,
      distinct: 40,
      depth: 40,
    },
    invariants: [
      {
        name: "NonNegative",
        status: "not_checked",
      },
    ],
    properties: [
      {
        name: "NeverBack",
        status: "not_checked",
      },
    ],
    deadlock: {
      checked: false,
      found: false,
    },
    errors: [],
    notes: [
      "Liveness results depend on the fairness assumptions (WF_/SF_ conjuncts) in the spec: without fairness, a property can fail only because the model may stop taking steps, and with too much fairness it can hold only because the model is forced to act.",
      "A liveness violation found in a run that reached the state bound was discarded: cutting the state space can create false liveness counterexamples.",
      "TLC reached the bound of 40 distinct states; rules marked not_checked were not checked on the whole model. Shrink the constants or raise --max-states.",
      "Deadlock checking was on but did not finish, so the absence of deadlock is not shown.",
    ],
  },
  artifacts: {
    "run-1.cfg":
      "SPECIFICATION Spec\n\nINVARIANT NonNegative\nPROPERTY NeverBack\nCONSTRAINT ChocoPiTlcStateBound\n",
    "run-2.cfg": "SPECIFICATION Spec\n\nINVARIANT NonNegative\nCONSTRAINT ChocoPiTlcStateBound\n",
  },
};
