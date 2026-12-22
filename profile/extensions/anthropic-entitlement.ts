import { createHash } from "node:crypto";
import type { Credential, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { arr, bool, compile, obj, opt, str } from "@earendil-works/pi-schema";
import { rethrowUnlessStaleContext } from "./lib/lifecycle.ts";

const PROVIDER = "anthropic";
const GATED_MODEL_IDS: ReadonlySet<string> = new Set(["claude-mythos-5-1", "claude-mythos-5-2"]);
const MODELS_URL = "https://api.anthropic.com/v1/models";
const ANTHROPIC_VERSION = "2023-06-01";
const OAUTH_BETA = "oauth-2025-04-20";
const FETCH_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = 60_000;
const MAX_PAGES = 10;

const modelsPage = compile(
  obj(
    {
      data: arr(obj({ id: str() }, { open: true })),
      has_more: opt(bool()),
    },
    { open: true },
  ),
);

type Entitlement =
  | { readonly state: "pending" }
  | { readonly state: "known"; readonly ids: ReadonlySet<string> }
  | { readonly state: "failed"; readonly at: number };

function credentialSecret(credential: Credential): string | undefined {
  return credential.type === "oauth" ? credential.access : credential.key;
}

function credentialKey(credential: Credential | undefined): string | undefined {
  if (credential === undefined) return undefined;
  const secret = credentialSecret(credential);
  if (!secret) return undefined;
  return createHash("sha256").update(`${credential.type}\0${secret}`).digest("hex");
}

function authHeaders(credential: Credential): Record<string, string> | undefined {
  const secret = credentialSecret(credential);
  if (!secret) return undefined;
  return credential.type === "oauth"
    ? {
        authorization: `Bearer ${secret}`,
        "anthropic-beta": OAUTH_BETA,
        "anthropic-version": ANTHROPIC_VERSION,
      }
    : { "x-api-key": secret, "anthropic-version": ANTHROPIC_VERSION };
}

async function fetchModelIds(
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<ReadonlySet<string>> {
  const ids = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(MODELS_URL);
    url.searchParams.set("limit", "1000");
    if (after !== undefined) url.searchParams.set("after_id", after);
    const response = await fetch(url, { headers, signal });
    if (!response.ok) throw new Error(`Anthropic model list returned HTTP ${response.status}`);
    const body: unknown = await response.json();
    if (!modelsPage.check(body)) throw new Error("Anthropic model list has an unexpected shape");
    for (const model of body.data) ids.add(model.id);
    const last = body.data.at(-1);
    if (body.has_more !== true || last === undefined) return ids;
    after = last.id;
  }
  throw new Error("Anthropic model list exceeded the page limit");
}

type ModelAllowance = <M extends { readonly id: string }>(
  models: readonly M[],
  credential: Credential | undefined,
) => readonly M[];

type ForwardedProperty =
  | "baseUrl"
  | "headers"
  | "refreshModelsAuth"
  | "chatApis"
  | "imageApis"
  | "classifierApis";

const FORWARDED_PROPERTIES: readonly ForwardedProperty[] = [
  "baseUrl",
  "headers",
  "refreshModelsAuth",
  "chatApis",
  "imageApis",
  "classifierApis",
];

function forwardGetter(wrapper: Provider, base: Provider, key: ForwardedProperty): void {
  if (!(key in base)) return;
  Object.defineProperty(wrapper, key, {
    get: () => base[key],
    enumerable: true,
    configurable: true,
  });
}

function forwardOptionalMethods(wrapper: Provider, base: Provider, allow: ModelAllowance): void {
  if (base.getAllModels !== undefined) wrapper.getAllModels = base.getAllModels.bind(base);
  if (base.getDefaultModelId !== undefined) {
    wrapper.getDefaultModelId = base.getDefaultModelId.bind(base);
  }
  if (base.refreshModels !== undefined) wrapper.refreshModels = base.refreshModels.bind(base);
  const baseFilterAll = base.filterAllModels?.bind(base);
  if (baseFilterAll !== undefined) {
    wrapper.filterAllModels = (models, credential) =>
      allow(baseFilterAll(models, credential), credential);
  }
  if (base.fetchDeferred !== undefined) wrapper.fetchDeferred = base.fetchDeferred.bind(base);
  if (base.cancelDeferred !== undefined) wrapper.cancelDeferred = base.cancelDeferred.bind(base);
  if (base.generateImages !== undefined) wrapper.generateImages = base.generateImages.bind(base);
  if (base.classify !== undefined) wrapper.classify = base.classify.bind(base);
}

function entitlementGatedProvider(base: Provider, allow: ModelAllowance): Provider {
  const baseFilter = base.filterModels?.bind(base);
  const wrapper: Provider = {
    get id() {
      return base.id;
    },
    get name() {
      return base.name;
    },
    get auth() {
      return base.auth;
    },
    getModels: () => base.getModels(),
    stream: (model, context, options) => base.stream(model, context, options),
    streamSimple: (model, context, options) => base.streamSimple(model, context, options),
    filterModels: (models, credential) =>
      allow(baseFilter ? baseFilter(models, credential) : models, credential),
  };
  for (const key of FORWARDED_PROPERTIES) forwardGetter(wrapper, base, key);
  forwardOptionalMethods(wrapper, base, allow);
  Object.setPrototypeOf(wrapper, base);
  return wrapper;
}

class AnthropicEntitlements {
  private readonly pi: ExtensionAPI;
  private readonly entitlements = new Map<string, Entitlement>();
  private installed: Provider | undefined;
  private registry: ExtensionContext["modelRegistry"] | undefined;

  constructor(pi: ExtensionAPI) {
    this.pi = pi;
  }

  private republish(): void {
    if (this.registry === undefined) return;
    let pending: Promise<unknown>;
    try {
      pending = this.registry.refresh({ allowNetwork: false, providers: [PROVIDER] });
    } catch (error) {
      rethrowUnlessStaleContext(error);
      return;
    }
    void pending.catch(rethrowUnlessStaleContext);
  }

  private shouldFetch(entry: Entitlement | undefined): boolean {
    if (entry?.state === "known" || entry?.state === "pending") return false;
    return !(entry?.state === "failed" && Date.now() - entry.at < RETRY_AFTER_MS);
  }

  private fetchEntitlement(key: string, headers: Record<string, string>): void {
    this.entitlements.set(key, { state: "pending" });
    void fetchModelIds(headers, AbortSignal.timeout(FETCH_TIMEOUT_MS)).then(
      (ids) => {
        this.entitlements.set(key, { state: "known", ids });
        if ([...GATED_MODEL_IDS].some((id) => ids.has(id))) this.republish();
      },
      () => {
        this.entitlements.set(key, { state: "failed", at: Date.now() });
      },
    );
  }

  private entitledIds(credential: Credential | undefined): ReadonlySet<string> | undefined {
    const key = credentialKey(credential);
    if (key === undefined || credential === undefined) return undefined;
    const entry = this.entitlements.get(key);
    if (entry?.state === "known") return entry.ids;
    if (!this.shouldFetch(entry)) return undefined;
    const headers = authHeaders(credential);
    if (headers !== undefined) this.fetchEntitlement(key, headers);
    return undefined;
  }

  readonly allow: ModelAllowance = (models, credential) => {
    if (!models.some((model) => GATED_MODEL_IDS.has(model.id))) return models;
    const ids = this.entitledIds(credential);
    return models.filter((model) => !GATED_MODEL_IDS.has(model.id) || ids?.has(model.id) === true);
  };

  private inChain(native: Provider | undefined): boolean {
    const installed = this.installed;
    return (
      installed !== undefined &&
      native !== undefined &&
      (native === installed || Object.prototype.isPrototypeOf.call(installed, native))
    );
  }

  ensure(ctx: ExtensionContext): void {
    const current = ctx.modelRegistry;
    this.registry = current;
    if (this.inChain(current.getRegisteredNativeProvider(PROVIDER))) return;
    const base = current.getProvider(PROVIDER);
    if (base === undefined) return;
    this.installed = entitlementGatedProvider(base, this.allow);
    this.pi.registerProvider(this.installed);
  }
}

export default function anthropicEntitlement(pi: ExtensionAPI): void {
  const entitlements = new AnthropicEntitlements(pi);
  pi.on("session_start", (_event, ctx) => {
    entitlements.ensure(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    entitlements.ensure(ctx);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    entitlements.ensure(ctx);
  });
}
