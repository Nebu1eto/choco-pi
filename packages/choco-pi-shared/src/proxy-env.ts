/** Environment variables as `process.env` exposes them. */
export interface ProxyEnvironment {
  [name: string]: string | undefined;
}

const ALIASED_PROTOCOLS = ["http", "https"] as const;

/**
 * Copy of `env` whose standard proxy variables (`http_proxy`, `https_proxy`, `all_proxy`, `no_proxy`, each in lower
 * and upper case) hold the values proxy-from-env 1.1.0 resolved, including its `npm_config_*` aliases. Proxy
 * resolvers that read only the standard names then behave as proxy-from-env 1.1.0 did for http and https URLs.
 */
export function withNpmConfigProxyAliases(env: Readonly<ProxyEnvironment>): ProxyEnvironment {
  const aliased: ProxyEnvironment = { ...env };
  const assign = (name: string, value: string | undefined): void => {
    if (value === undefined) return;
    aliased[name.toLowerCase()] = value;
    aliased[name.toUpperCase()] = value;
  };
  for (const protocol of ALIASED_PROTOCOLS) {
    assign(
      `${protocol}_proxy`,
      firstProxyValue(env, [
        `npm_config_${protocol}_proxy`,
        `${protocol}_proxy`,
        "npm_config_proxy",
        "all_proxy",
      ]),
    );
  }
  assign("all_proxy", firstProxyValue(env, ["npm_config_proxy", "all_proxy"]));
  assign("no_proxy", firstProxyValue(env, ["npm_config_no_proxy", "no_proxy"]));
  return aliased;
}

function firstProxyValue(
  env: Readonly<ProxyEnvironment>,
  names: readonly string[],
): string | undefined {
  for (const name of names) {
    const value = proxyEnvValue(env, name);
    if (value !== undefined) return value;
  }
  return undefined;
}

function proxyEnvValue(env: Readonly<ProxyEnvironment>, name: string): string | undefined {
  for (const key of [name.toLowerCase(), name.toUpperCase()]) {
    const value = env[key];
    if (value !== undefined && value !== "") return value;
  }
  return undefined;
}
