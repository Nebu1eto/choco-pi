import type { RuntimeValue } from "@choco-pi/shared/runtime-values";
import { logExtension } from "./extension-log.ts";
import type { AgentBehaviorClient } from "./agent-behavior-client.ts";
import type { BiomeClient } from "./biome-client.ts";
import type { ComplexityClient } from "./complexity-client.ts";
import type { GoClient } from "./go-client.ts";
import type { MetricsClient } from "./metrics-client.ts";
import type { OpengrepClient } from "./opengrep-client.ts";
import type { RuffClient } from "./ruff-client.ts";
import type { RustClient } from "./rust-client.ts";
import type { TestRunnerClient } from "./test-runner-client.ts";
import type { TodoScanner } from "./todo-scanner.ts";

export interface ReadyClientSlot<T> {
  readonly kind: "ready";
  readonly client: T;
}

export interface DegradedClientSlot {
  readonly kind: "degraded";
  readonly error: RuntimeValue;
}

export type ClientSlot<T> = ReadyClientSlot<T> | DegradedClientSlot;

export function readyClient<T>(client: T): ReadyClientSlot<T> {
  return { kind: "ready", client };
}

export function degradedClient(error: RuntimeValue): DegradedClientSlot {
  return { kind: "degraded", error };
}

export function callClient<T, R>(slot: ClientSlot<T>, call: (client: T) => R): R | undefined {
  if (slot.kind === "degraded") return undefined;
  return call(slot.client);
}

export interface BootstrapClients {
  ruffClient: ClientSlot<RuffClient>;
  biomeClient: ClientSlot<BiomeClient>;
  todoScanner: ClientSlot<TodoScanner>;
  testRunnerClient: ClientSlot<TestRunnerClient>;
  metricsClient: ClientSlot<MetricsClient>;
  complexityClient: ClientSlot<ComplexityClient>;
  goClient: ClientSlot<GoClient>;
  opengrepClient: ClientSlot<OpengrepClient>;
  rustClient: ClientSlot<RustClient>;
  agentBehaviorClient: ClientSlot<AgentBehaviorClient>;
}

export interface BootstrapClientFactories {
  ruffClient: () => Promise<RuffClient>;
  biomeClient: () => Promise<BiomeClient>;
  todoScanner: () => Promise<TodoScanner>;
  testRunnerClient: () => Promise<TestRunnerClient>;
  metricsClient: () => Promise<MetricsClient>;
  complexityClient: () => Promise<ComplexityClient>;
  goClient: () => Promise<GoClient>;
  opengrepClient: () => Promise<OpengrepClient>;
  rustClient: () => Promise<RustClient>;
  agentBehaviorClient: () => Promise<AgentBehaviorClient>;
}

export const BOOTSTRAP_CLIENT_FACTORIES: BootstrapClientFactories = {
  ruffClient: async () => new (await import("./ruff-client.ts")).RuffClient(),
  biomeClient: async () => new (await import("./biome-client.ts")).BiomeClient(),
  todoScanner: async () => new (await import("./todo-scanner.ts")).TodoScanner(),
  testRunnerClient: async () => new (await import("./test-runner-client.ts")).TestRunnerClient(),
  metricsClient: async () => new (await import("./metrics-client.ts")).MetricsClient(),
  complexityClient: async () => new (await import("./complexity-client.ts")).ComplexityClient(),
  goClient: async () => new (await import("./go-client.ts")).GoClient(),
  opengrepClient: async () => new (await import("./opengrep-client.ts")).OpengrepClient(),
  rustClient: async () => new (await import("./rust-client.ts")).RustClient(),
  agentBehaviorClient: async () =>
    new (await import("./agent-behavior-client.ts")).AgentBehaviorClient(),
};

interface BootstrapFailure {
  name: string;
  err: unknown;
}

let bootstrapPromise: Promise<BootstrapClients> | null = null;

async function logBootstrapFailures(failures: BootstrapFailure[]): Promise<void> {
  for (const { name, err } of failures) {
    logExtension({
      subsystem: "bootstrap",
      message: `analyzer "${name}" disabled (degraded mode): ${
        err instanceof Error ? err.message : String(err)
      }`,
      metadata: { analyzer: name },
    });
  }
  try {
    const { collectInstallDiagnostics, formatInstallDiagnostics } =
      await import("./install-diagnostics.ts");
    logExtension({
      subsystem: "bootstrap",
      message: formatInstallDiagnostics(await collectInstallDiagnostics(), failures[0]?.err),
      metadata: { kind: "install_diagnostics" },
    });
  } catch {}
}

async function loadClientSlot<T>(
  name: string,
  make: () => Promise<T>,
  failures: BootstrapFailure[],
): Promise<ClientSlot<T>> {
  try {
    return readyClient(await make());
  } catch (err) {
    failures.push({ name, err });
    return degradedClient(err);
  }
}

export async function loadClientSlots(
  factories: BootstrapClientFactories,
): Promise<BootstrapClients> {
  const failures: BootstrapFailure[] = [];
  const [
    ruffClient,
    biomeClient,
    todoScanner,
    testRunnerClient,
    metricsClient,
    complexityClient,
    goClient,
    opengrepClient,
    rustClient,
    agentBehaviorClient,
  ] = await Promise.all([
    loadClientSlot("ruff", factories.ruffClient, failures),
    loadClientSlot("biome", factories.biomeClient, failures),
    loadClientSlot("todo", factories.todoScanner, failures),
    loadClientSlot("test-runner", factories.testRunnerClient, failures),
    loadClientSlot("metrics", factories.metricsClient, failures),
    loadClientSlot("complexity", factories.complexityClient, failures),
    loadClientSlot("go", factories.goClient, failures),
    loadClientSlot("opengrep", factories.opengrepClient, failures),
    loadClientSlot("rust", factories.rustClient, failures),
    loadClientSlot("agent-behavior", factories.agentBehaviorClient, failures),
  ]);

  if (failures.length > 0) await logBootstrapFailures(failures);

  return {
    ruffClient,
    biomeClient,
    todoScanner,
    testRunnerClient,
    metricsClient,
    complexityClient,
    goClient,
    opengrepClient,
    rustClient,
    agentBehaviorClient,
  };
}

export function loadBootstrapClients(): Promise<BootstrapClients> {
  bootstrapPromise ??= loadClientSlots(BOOTSTRAP_CLIENT_FACTORIES).catch((cause: unknown) => {
    bootstrapPromise = null;
    throw cause;
  });

  return bootstrapPromise;
}
