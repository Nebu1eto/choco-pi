import { VERSION, getPackageDir } from "@earendil-works/pi-coding-agent";

type RuntimeVersionSource = "active-host" | "imported-sdk" | "launcher";

export type RuntimeVersionObservation = {
  source: RuntimeVersionSource;
  version?: string;
  path?: string;
  authoritative: boolean;
  error?: string;
};

export type CommandResult = {
  status: number;
  stdout: string;
  stderr: string;
};

export type RunCommand = (
  executable: string,
  args: readonly string[],
  options: { signal?: AbortSignal; timeoutMs: number },
) => Promise<CommandResult>;

type HostIdentityOwner = {
  sessionId: string;
  generation: number;
};

export type CapturedHostIdentity = {
  runtime: RuntimeVersionObservation;
  nodeVersion: string;
  owner: HostIdentityOwner;
};

export function captureHostIdentity(input: {
  version: string;
  packageDir: string;
  nodeVersion: string;
  owner: HostIdentityOwner;
}): CapturedHostIdentity {
  return {
    runtime: {
      source: "active-host",
      version: input.version,
      path: input.packageDir,
      authoritative: true,
    },
    nodeVersion: input.nodeVersion,
    owner: { ...input.owner },
  };
}

export function readImportedSdkVersion(): Promise<RuntimeVersionObservation> {
  return new Promise((resolve) => {
    resolve({
      source: "imported-sdk",
      version: VERSION,
      path: getPackageDir(),
      authoritative: true,
    });
  });
}

export async function probeLauncherVersion(options: {
  runCommand: RunCommand;
  executable?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<RuntimeVersionObservation> {
  const launcher = (options.env ?? process.env).CHOCO_PI_LAUNCHER;
  const executable =
    options.executable ?? (launcher === undefined || launcher === "" ? "pi" : launcher);
  try {
    const result = await options.runCommand(executable, ["--version"], {
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? 10_000,
    });
    if (result.status !== 0) {
      return {
        source: "launcher",
        path: executable,
        authoritative: false,
        error: result.stderr.trim() || `launcher exited with status ${result.status}`,
      };
    }
    const version = result.stdout.trim();
    return version.length > 0
      ? { source: "launcher", version, path: executable, authoritative: false }
      : {
          source: "launcher",
          path: executable,
          authoritative: false,
          error: "launcher returned an empty version",
        };
  } catch (error: unknown) {
    return {
      source: "launcher",
      path: executable,
      authoritative: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
