const CACHE_RETENTION_ENV = "PI_CACHE_RETENTION";
const DEFAULT_RETENTION = "long";

export function applyDefaultCacheRetention(
  env: Record<string, string | undefined> = process.env,
): void {
  const configured = env[CACHE_RETENTION_ENV];
  if (configured === undefined || configured === "") {
    env[CACHE_RETENTION_ENV] = DEFAULT_RETENTION;
  }
}

export default function cacheRetention(): void {
  applyDefaultCacheRetention();
}
