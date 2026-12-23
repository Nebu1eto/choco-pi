const SUPPORTED_MAJOR = 1;
const SUPPORTED_MINOR = 11;
const MINIMUM_PATCH = 0;

export const ROAM_RANGE = `~${SUPPORTED_MAJOR}.${SUPPORTED_MINOR}.${MINIMUM_PATCH}`;

const STABLE_RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function isSupportedRoamVersion(version: string): boolean {
  const match = STABLE_RELEASE.exec(version);
  return (
    match !== null &&
    Number(match[1]) === SUPPORTED_MAJOR &&
    Number(match[2]) === SUPPORTED_MINOR &&
    Number(match[3]) >= MINIMUM_PATCH
  );
}

export function roamVersionProblem(version: string | undefined): string | undefined {
  if (version !== undefined && isSupportedRoamVersion(version)) return undefined;
  return `choco-pi supports Pi Roam ${ROAM_RANGE}, but this Pi runs ${version ?? "an unknown version"}. Update choco-pi, or run a supported Pi Roam.`;
}
