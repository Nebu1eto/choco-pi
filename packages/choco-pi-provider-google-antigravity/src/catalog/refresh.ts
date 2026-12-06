import { createHash } from "node:crypto";
import type { ModelsStoreEntry, RefreshModelsContext } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { compile, lit, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import type { FetchLike } from "../client/http.ts";
import type { FetchAvailableModelsResponse } from "./fetch.ts";
import {
  AntigravityCatalogSchema,
  FALLBACK_CATALOG,
  buildAntigravityCatalog,
  catalogToProviderModels,
  setActiveCatalog,
  withoutHiddenModels,
  type AntigravityCatalog,
} from "./group.ts";

export const CATALOG_TTL_MS = 4 * 60 * 60 * 1000;
export const STORE_KEY = "google_antigravity";

let fetchModule: Promise<typeof import("./fetch.ts")> | undefined;

function loadFetch(): Promise<typeof import("./fetch.ts")> {
  fetchModule ??= import("./fetch.ts");
  return fetchModule;
}

const StoredCatalogSchema = obj(
  {
    google_antigravity: obj({
      schema_version: lit(2),
      credential_key: str(),
      checked_at: num(),
      catalog: AntigravityCatalogSchema,
    }),
  },
  { open: true },
);
const isStoredCatalog = compile(StoredCatalogSchema).check;
type StoredCatalog = Static<typeof StoredCatalogSchema>["google_antigravity"];

const isLegacyStoredCatalog = compile(
  obj(
    {
      google_antigravity: obj({
        schema_version: lit(1),
        credential_key: str(),
        catalog: AntigravityCatalogSchema,
      }),
    },
    { open: true },
  ),
).check;

export interface AntigravityStoreEntry extends ModelsStoreEntry {
  google_antigravity: StoredCatalog;
}

const isOAuthCredential = compile(
  obj(
    {
      type: lit("oauth"),
      access: str({ minLength: 1 }),
      refresh: str({ minLength: 1 }),
      project_id: opt(str()),
    },
    { open: true },
  ),
).check;

export type FetchCatalog = (
  token: string,
  projectId: string,
  signal: AbortSignal,
) => Promise<FetchAvailableModelsResponse>;

export interface AntigravityRefreshDeps {
  fetchCatalog?: FetchCatalog | undefined;
  fetch?: FetchLike | undefined;
  now?: (() => number) | undefined;
  ttlMs?: number | undefined;
}

export function catalogCredentialKey(refreshToken: string): string {
  return createHash("sha256")
    .update(`google-antigravity:${refreshToken}`)
    .digest("hex")
    .slice(0, 32);
}

interface CachedCatalog {
  catalog: AntigravityCatalog;
  credentialKey: string;
  checkedAt: number | undefined;
}

function readCache(context: RefreshModelsContext): CachedCatalog | undefined {
  const stored = context.stored;
  let cached: CachedCatalog;
  if (isStoredCatalog(stored)) {
    cached = {
      catalog: stored.google_antigravity.catalog,
      credentialKey: stored.google_antigravity.credential_key,
      checkedAt: stored.google_antigravity.checked_at,
    };
  } else if (isLegacyStoredCatalog(stored)) {
    cached = {
      catalog: stored.google_antigravity.catalog,
      credentialKey: stored.google_antigravity.credential_key,
      checkedAt: undefined,
    };
  } else {
    return undefined;
  }
  const catalog = withoutHiddenModels(cached.catalog);
  if (catalog.models.length === 0) return undefined;
  return { ...cached, catalog };
}

function isAbort(context: RefreshModelsContext, cause: unknown): boolean {
  return context.signal.aborted || (cause instanceof DOMException && cause.name === "AbortError");
}

interface RefreshTarget {
  access: string;
  projectId: string;
  credentialKey: string;
}

function credentialKeyOf(credential: RefreshModelsContext["credential"]): string | undefined {
  return isOAuthCredential(credential) ? catalogCredentialKey(credential.refresh) : undefined;
}

function fallbackCatalogFor(
  cached: CachedCatalog | undefined,
  credentialKey: string | undefined,
): AntigravityCatalog {
  if (cached && (credentialKey === undefined || cached.credentialKey === credentialKey))
    return cached.catalog;
  return FALLBACK_CATALOG;
}

function refreshTargetOf(
  context: RefreshModelsContext,
  credentialKey: string | undefined,
): RefreshTarget | undefined {
  const credential = context.credential;
  if (!context.allowNetwork || credentialKey === undefined) return undefined;
  if (!isOAuthCredential(credential) || !credential.project_id) return undefined;
  return { access: credential.access, projectId: credential.project_id, credentialKey };
}

function freshCachedCatalog(
  cached: CachedCatalog | undefined,
  context: RefreshModelsContext,
  credentialKey: string,
  isWithinTtl: (checkedAt: number) => boolean,
): AntigravityCatalog | undefined {
  if (!cached || context.force || cached.credentialKey !== credentialKey) return undefined;
  if (cached.checkedAt === undefined || !isWithinTtl(cached.checkedAt)) return undefined;
  return cached.catalog;
}

async function fetchLiveCatalog(
  fetchCatalog: FetchCatalog,
  context: RefreshModelsContext,
  target: RefreshTarget,
): Promise<AntigravityCatalog | undefined> {
  try {
    const catalog = buildAntigravityCatalog(
      await fetchCatalog(target.access, target.projectId, context.signal),
    );
    return catalog.models.length === 0 ? undefined : catalog;
  } catch (cause) {
    if (isAbort(context, cause)) throw cause;
    return undefined;
  }
}

async function publishCatalog(
  context: RefreshModelsContext,
  catalog: AntigravityCatalog,
  credentialKey: string,
  checkedAt: number,
): Promise<void> {
  const entry: AntigravityStoreEntry = {
    models: [],
    ...context.stored,
    [STORE_KEY]: {
      schema_version: 2,
      credential_key: credentialKey,
      checked_at: checkedAt,
      catalog,
    },
  };
  try {
    await context.publish({
      persist: entry,
      update: () => {
        setActiveCatalog(catalog);
      },
    });
  } catch (cause) {
    if (isAbort(context, cause)) throw cause;
    setActiveCatalog(catalog);
  }
}

export function createAntigravityRefreshModels(
  deps: AntigravityRefreshDeps = {},
): (context: RefreshModelsContext) => Promise<ProviderModelConfig[]> {
  const now = deps.now ?? Date.now;
  const ttl = deps.ttlMs ?? CATALOG_TTL_MS;
  const fetchCatalog: FetchCatalog =
    deps.fetchCatalog ??
    (async (token, projectId, signal) =>
      (await loadFetch()).fetchAvailableModels({ token, projectId, signal, fetch: deps.fetch }));
  const isWithinTtl = (checkedAt: number): boolean => now() - checkedAt < ttl;

  const use = (catalog: AntigravityCatalog): ProviderModelConfig[] => {
    setActiveCatalog(catalog === FALLBACK_CATALOG ? undefined : catalog);
    return catalogToProviderModels(catalog);
  };

  return async (context) => {
    const cached = readCache(context);
    const credentialKey = credentialKeyOf(context.credential);
    const fallback = fallbackCatalogFor(cached, credentialKey);
    const target = refreshTargetOf(context, credentialKey);
    if (!target) return use(fallback);
    const fresh = freshCachedCatalog(cached, context, target.credentialKey, isWithinTtl);
    if (fresh) return use(fresh);
    const catalog = await fetchLiveCatalog(fetchCatalog, context, target);
    if (!catalog) return use(fallback);
    context.signal.throwIfAborted();
    await publishCatalog(context, catalog, target.credentialKey, now());
    return catalogToProviderModels(catalog);
  };
}
