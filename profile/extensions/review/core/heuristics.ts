import { propertiesWhen } from "../../lib/runtime-values.ts";
import type {
  DiffFile,
  DiffHunk,
  DiffModel,
  FileAssessment,
  HunkAssessment,
  ResolvedReviewConfig,
} from "./types.ts";

export type DiffAssessment = {
  files: FileAssessment[];
  hunks: HunkAssessment[];
  reviewOrder: string[];
};

type RiskSignal = { score: number; reason: string };

const FORMAT_SAFE_EXTENSIONS = new Set([
  "c",
  "cc",
  "cpp",
  "cs",
  "css",
  "go",
  "h",
  "hpp",
  "html",
  "java",
  "js",
  "json",
  "jsx",
  "kt",
  "kts",
  "less",
  "m",
  "mm",
  "php",
  "rb",
  "rs",
  "scss",
  "sql",
  "swift",
  "toml",
  "ts",
  "tsx",
  "vue",
  "xml",
]);

function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/").toLowerCase();
}

function pathSegments(path: string): string[] {
  return normalizedPath(path).split("/");
}

function hasSegment(path: string, segments: ReadonlySet<string>): boolean {
  return pathSegments(path).some((segment) => segments.has(segment));
}

function changedText(file: DiffFile): string {
  return file.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.kind !== "context")
    .map((line) => line.text)
    .join("\n")
    .toLowerCase();
}

function firstFileLines(file: DiffFile, limit = 20): string[] {
  const lines = file.hunks.flatMap((hunk) => hunk.lines);
  lines.sort(
    (left, right) =>
      (left.newLine ?? left.oldLine ?? Number.MAX_SAFE_INTEGER) -
      (right.newLine ?? right.oldLine ?? Number.MAX_SAFE_INTEGER),
  );
  return lines.slice(0, limit).map((line) => line.text);
}

function isGenerated(file: DiffFile): boolean {
  return firstFileLines(file).some((line) =>
    /(?:code generated .* do not edit|@generated\b|automatically generated|generated file.*do not edit)/i.test(
      line,
    ),
  );
}

function isMinified(file: DiffFile): boolean {
  const path = normalizedPath(file.path);
  if (/\.min\.(?:css|js|mjs|cjs)$/.test(path)) return true;
  if (!/\.(?:css|js|mjs|cjs)$/.test(path)) return false;
  const changed = file.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.kind !== "context");
  return changed.some((line) => line.text.length >= 500);
}

function isSnapshot(path: string): boolean {
  const normalized = normalizedPath(path);
  return normalized.endsWith(".snap") || normalized.includes("/__snapshots__/");
}

function isTestSource(path: string): boolean {
  if (isSnapshot(path)) return false;
  const normalized = normalizedPath(path);
  const name = normalized.split("/").at(-1) ?? normalized;
  return (
    normalized.includes("/test/") ||
    normalized.includes("/tests/") ||
    normalized.includes("/__tests__/") ||
    /(?:^|[._-])(?:test|spec)\.[^.]+$/.test(name)
  );
}

function isRenameOnly(file: DiffFile): boolean {
  return (
    file.kind === "renamed" &&
    file.hunks.length === 0 &&
    file.additions === 0 &&
    file.deletions === 0
  );
}

function extension(path: string): string | undefined {
  const name = normalizedPath(path).split("/").at(-1) ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1) : undefined;
}

function whitespaceNormalized(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function isFormatOnlyHunk(path: string, hunk: DiffHunk): boolean {
  const ext = extension(path);
  if (!ext || !FORMAT_SAFE_EXTENSIONS.has(ext)) return false;
  const changedLines = hunk.lines.filter((line) => line.kind !== "context");
  if (changedLines.some((line) => /["'`]/.test(line.text))) return false;
  const removed = changedLines
    .filter((line) => line.kind === "del")
    .map((line) => whitespaceNormalized(line.text));
  const added = changedLines
    .filter((line) => line.kind === "add")
    .map((line) => whitespaceNormalized(line.text));
  return (
    removed.length > 0 &&
    added.length > 0 &&
    removed.length === added.length &&
    removed.every((line, index) => line === added[index])
  );
}

function builtInCollapseReason(file: DiffFile): string | undefined {
  const path = normalizedPath(file.path);
  const name = path.split("/").at(-1) ?? path;
  if (file.kind === "binary") return "Binary file has no reviewable text";
  if (isRenameOnly(file)) return "Rename-only change has no textual edits";
  if (
    /^(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|cargo\.lock|composer\.lock|gemfile\.lock|poetry\.lock|pdm\.lock|uv\.lock|go\.sum|pubspec\.lock|mix\.lock)$/.test(
      name,
    )
  ) {
    return "Dependency lockfile is generated resolution output";
  }
  if (isGenerated(file)) return "File carries a standard generated-code header";
  if (isMinified(file)) return "Minified bundle is not practical to review line by line";
  if (hasSegment(path, new Set(["vendor", "vendored", "third_party", "node_modules"])))
    return "Vendored dependency path";
  if (hasSegment(path, new Set(["dist", "build", "out", "target", "coverage"])))
    return "Build output path";
  if (isSnapshot(path)) return "Test snapshot output";
  return undefined;
}

type RiskContext = { file: DiffFile; path: string; name: string; text: string; haystack: string };

type RiskRule = {
  score: number;
  applies: (context: RiskContext) => boolean;
  reason: (context: RiskContext) => string;
};

const AUTH_CHANGE =
  /\b(?:auth|authentication|authorization|authorisation|oauth|sso|login|session|permission|permissions|rbac|acl)\b/;
const SECRET_CHANGE =
  /\b(?:crypto|cryptography|cipher|encrypt|decrypt|hashing|hmac|jwt|secret|secrets|credential|credentials|private[_ -]?key|api[_ -]?key)\b/;
const MIGRATION_PATH = /(?:^|\/)(?:migrations?|schema)(?:\/|\.|$)/;
const MIGRATION_TEXT = /\b(?:alter table|create table|drop table|schema migration)\b/;
const PAYMENT_CHANGE =
  /\b(?:payment|payments|billing|checkout|invoice|stripe|refund|subscription)\b/;
const DEPENDENCY_MANIFEST =
  /^(?:package\.json|deno\.jsonc?|pyproject\.toml|requirements(?:-[^.]+)?\.txt|pipfile|cargo\.toml|go\.mod|composer\.json|gemfile|pubspec\.yaml|mix\.exs)$/;
const ENVIRONMENT_FILE =
  /^(?:dockerfile(?:\..+)?|compose\.ya?ml|docker-compose\.ya?ml|\.env(?:\..+)?|\.gitlab-ci\.ya?ml)$/;
const ENVIRONMENT_DIRECTORY = /(?:^|\/)(?:ci|containers?|k8s|kubernetes)(?:\/|$)/;

function isEmptiedTest({ file, path }: RiskContext): boolean {
  return (
    isTestSource(path) && (file.kind === "deleted" || (file.deletions > 0 && file.additions === 0))
  );
}

function isEnvironmentConfiguration({ path, name }: RiskContext): boolean {
  return (
    path.startsWith(".github/workflows/") ||
    path.includes("/.github/workflows/") ||
    ENVIRONMENT_FILE.test(name) ||
    ENVIRONMENT_DIRECTORY.test(path)
  );
}

const RISK_RULES: readonly RiskRule[] = [
  {
    score: 45,
    applies: ({ haystack }) => AUTH_CHANGE.test(haystack),
    reason: () => "Authentication, authorization, or permission logic changed",
  },
  {
    score: 45,
    applies: ({ haystack }) => SECRET_CHANGE.test(haystack),
    reason: () => "Cryptography or secret-handling code changed",
  },
  {
    score: 40,
    applies: ({ path, text }) => MIGRATION_PATH.test(path) || MIGRATION_TEXT.test(text),
    reason: () => "Database migration or schema changed",
  },
  {
    score: 40,
    applies: ({ haystack }) => PAYMENT_CHANGE.test(haystack),
    reason: () => "Payment or billing path changed",
  },
  {
    score: 40,
    applies: isEmptiedTest,
    reason: ({ file }) =>
      file.kind === "deleted" ? "Test file was deleted" : "Test file may have been emptied",
  },
  {
    score: 25,
    applies: ({ name }) => DEPENDENCY_MANIFEST.test(name),
    reason: () => "Dependency manifest changed",
  },
  {
    score: 25,
    applies: isEnvironmentConfiguration,
    reason: () => "CI, container, or environment configuration changed",
  },
  {
    score: 30,
    applies: ({ file }) => file.deletions >= 250 && file.deletions >= file.additions * 2,
    reason: ({ file }) => `Unusually large deletion (${file.deletions} lines removed)`,
  },
];

function riskSignals(file: DiffFile): RiskSignal[] {
  const path = normalizedPath(file.path);
  const name = path.split("/").at(-1) ?? path;
  const text = changedText(file);
  const context: RiskContext = { file, path, name, text, haystack: `${path}\n${text}` };
  return RISK_RULES.filter((rule) => rule.applies(context)).map((rule) => ({
    score: rule.score,
    reason: rule.reason(context),
  }));
}

export function assessDiff(model: DiffModel, config: ResolvedReviewConfig): DiffAssessment {
  const hunks: HunkAssessment[] = [];
  const files = model.files.map((file) => {
    const signals = riskSignals(file);
    const path = normalizedPath(file.path);
    for (const pattern of config.heuristics.riskPatterns) {
      const normalizedPattern = normalizedPath(pattern.trim());
      if (normalizedPattern && path.includes(normalizedPattern)) {
        signals.push({ score: 35, reason: `Matched user risk pattern: ${pattern}` });
      }
    }

    const formatOnly = file.hunks.map((hunk) => isFormatOnlyHunk(file.path, hunk));
    file.hunks.forEach((hunk, index) =>
      hunks.push(
        formatOnly[index]
          ? {
              hunkId: hunk.id,
              collapsed: true,
              reason: "Added and removed text differs only by normalized whitespace",
            }
          : { hunkId: hunk.id, collapsed: false },
      ),
    );

    let collapseReason = builtInCollapseReason(file);
    if (!collapseReason) {
      const matched = config.heuristics.collapsePatterns.find((pattern) => {
        const normalizedPattern = normalizedPath(pattern.trim());
        return normalizedPattern.length > 0 && path.includes(normalizedPattern);
      });
      if (matched !== undefined) collapseReason = `Matched user collapse pattern: ${matched}`;
    }
    if (!collapseReason && formatOnly.length > 0 && formatOnly.every(Boolean)) {
      collapseReason = "Every textual hunk differs only by normalized whitespace";
    }

    const riskScore = signals.reduce((total, signal) => total + signal.score, 0);
    const inherentlyUnreviewable = file.kind === "binary" || isRenameOnly(file);
    const collapsed = Boolean(collapseReason) && (riskScore === 0 || inherentlyUnreviewable);
    return {
      path: file.path,
      riskScore,
      reasons: signals.map((signal) => signal.reason),
      collapsed,
      ...propertiesWhen(collapsed, () => ({ collapseReason })),
    } satisfies FileAssessment;
  });

  const reviewOrder = files
    .map((file, index) => ({ path: file.path, score: file.riskScore, index }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ path }) => path);
  return { files, hunks, reviewOrder };
}
