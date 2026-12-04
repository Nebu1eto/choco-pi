import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { legacyPiFallbacks } from "@choco-pi/shared/pi-paths";
import { pathExists } from "./fs-async.ts";
import { isSymlink, isUnsafeName, safeReadFile } from "./memory.ts";

export interface PreloadedSkill {
  name: string;
  content: string;
}

export function preloadSkills(skillNames: string[], cwd: string): Promise<PreloadedSkill[]> {
  return Promise.all(
    skillNames.map(async (name) => ({ name, content: await loadSkillContent(name, cwd) })),
  );
}

async function loadSkillContent(name: string, cwd: string): Promise<string> {
  if (isUnsafeName(name)) {
    return `(Skill "${name}" skipped: name contains path traversal characters)`;
  }
  const roots = skillRoots(cwd);
  for (const root of roots) {
    const content = await findInRoot(root, name);
    if (content !== undefined) return content;
  }
  return `(Skill "${name}" not found in .pi/skills/, .agents/skills/, or global skill locations)`;
}

export function skillRoots(cwd: string): string[] {
  return [
    join(cwd, ".pi", "skills"),
    join(cwd, ".agents", "skills"),
    join(getAgentDir(), "skills"),
    join(homedir(), ".agents", "skills"),
    ...legacyPiFallbacks(process.env, homedir()).map((root) => join(root, "skills")),
  ];
}

async function findInRoot(root: string, name: string): Promise<string | undefined> {
  if (await isSymlink(root)) return undefined;
  const flat = (await safeReadFile(join(root, `${name}.md`)))?.trim();
  if (flat !== undefined) return flat;
  return findSkillDirectory(root, name);
}

interface ProbedDirectory {
  entry: Dirent;
  path: string;
  skillMd: string;
  isSkillDir: boolean;
}

function compareEntryNames(a: Dirent, b: Dirent): number {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
}

async function readSortedEntries(directory: string): Promise<Dirent[] | undefined> {
  let entries: Dirent[];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return undefined;
  }
  return entries.sort(compareEntryNames);
}

function probeSubdirectories(current: string, entries: Dirent[]): Promise<ProbedDirectory[]> {
  const directories = entries.filter(
    (entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules",
  );
  return Promise.all(
    directories.map(async (entry) => {
      const path = join(current, entry.name);
      const skillMd = join(path, "SKILL.md");
      return { entry, path, skillMd, isSkillDir: await pathExists(skillMd) };
    }),
  );
}

async function scanProbedDirectories(
  probed: ProbedDirectory[],
  name: string,
  queue: string[],
): Promise<string | undefined> {
  for (const { entry, path, skillMd, isSkillDir } of probed) {
    if (!isSkillDir) {
      queue.push(path);
      continue;
    }
    if (entry.name !== name) continue;
    const content = (await safeReadFile(skillMd))?.trim();
    if (content !== undefined) return content;
  }
  return undefined;
}

async function findSkillDirectory(root: string, name: string): Promise<string | undefined> {
  if (!(await pathExists(root))) return undefined;
  const queue: string[] = [root];

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) continue;
    const entries = await readSortedEntries(current);
    if (entries === undefined) continue;
    const probed = await probeSubdirectories(current, entries);
    const content = await scanProbedDirectories(probed, name, queue);
    if (content !== undefined) return content;
  }
  return undefined;
}
