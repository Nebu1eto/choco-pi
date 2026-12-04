type OsModule = { platform(): string; release(): string; arch(): string };
interface OsInfo {
  current: OsModule | null;
}

function createOsInfo(): OsInfo {
  return { current: null };
}

export const osInfo = createOsInfo();

import("node:os")
  .then((module) => {
    osInfo.current = module;
  })
  .catch(() => {
    osInfo.current = null;
  });
