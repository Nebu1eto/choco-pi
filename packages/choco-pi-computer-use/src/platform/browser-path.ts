import path from "node:path";

export function executableCandidatesOnPath(names: readonly string[]): string[] {
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .flatMap((directory) => names.map((name) => path.join(directory, name)));
}
