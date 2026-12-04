import {
  installSectionSeed,
  prepareSectionSeeds,
} from "../../scripts/install-profile/section-seeds.ts";

/** Seeds one profile section the way setup does and reports the outcome with any warnings. */
export async function seedProfileSection(root: string, agentDir: string, section: string) {
  const seed = (await prepareSectionSeeds(root)).find((candidate) => candidate.section === section);
  if (seed === undefined) throw new Error(`no profile seed for section ${section}`);
  const warnings: string[] = [];
  const result = await installSectionSeed(root, agentDir, seed, warnings);
  return { ...result, warnings };
}
