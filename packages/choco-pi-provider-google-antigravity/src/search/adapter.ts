import {
  registerSearchAdapter,
  type SearchAdapter,
  type SearchAdapterContext,
  type SearchAdapterResponse,
  type SearchAvailability,
  type SearchScope,
} from "../../../choco-pi-web-search/index.ts";
import { hasAntigravitySignIn, type AntigravitySignInRegistry } from "../auth/sign-in.ts";
import type { FetchLike } from "../client/http.ts";
import { PROVIDER_ID, SIGN_IN_HINT } from "../config.ts";
import { executeGoogleSearch } from "./execute.ts";
import {
  assertCurrent,
  GOOGLE_SEARCH_ADAPTER_ID,
  GOOGLE_SEARCH_TRANSPORT,
  registryFor,
  type GoogleSearchRegistry,
  type GoogleSearchRuntime,
} from "./runtime.ts";

const GOOGLE_SEARCH_TIMEOUT_MS = 50_000;

export interface GoogleSearchAdapterOptions {
  fetch?: FetchLike | undefined;
  endpoints?: readonly string[] | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
  getModelIds?: (() => readonly string[]) | undefined;
  getRegistry?: ((context: SearchAdapterContext) => GoogleSearchRegistry | undefined) | undefined;
}

function defaultRegistry(context: SearchAdapterContext): GoogleSearchRegistry | undefined {
  return context.context?.modelRegistry;
}

function unavailable(reason: string): SearchAvailability {
  return {
    status: "unavailable",
    reason,
    transport: GOOGLE_SEARCH_TRANSPORT,
    billing: "subscription",
  };
}

function searchRuntime(options: GoogleSearchAdapterOptions): GoogleSearchRuntime {
  return {
    timeoutMs: options.timeoutMs ?? GOOGLE_SEARCH_TIMEOUT_MS,
    now: options.now ?? Date.now,
    getModelIds: options.getModelIds,
    getRegistry: options.getRegistry ?? defaultRegistry,
    fetch: options.fetch,
    endpoints: options.endpoints,
  };
}

function searchAvailability(
  runtime: GoogleSearchRuntime,
  context: SearchAdapterContext,
): SearchAvailability {
  assertCurrent(context, context.generation);
  const registry = registryFor(runtime, context);
  if (!registry)
    return unavailable("Google search requires a Pi host context with a model registry");
  let configured: boolean;
  try {
    configured = registry.getProviderAuthStatus(PROVIDER_ID).configured;
  } catch {
    return unavailable("Google Antigravity sign-in status could not be read");
  }
  if (!configured) return unavailable(`Google Antigravity is not signed in; ${SIGN_IN_HINT}`);
  if (!hasAntigravitySignIn(registry)) {
    return unavailable(
      `Google is not signed in with Google Antigravity OAuth and a Gemini API key is not used; ${SIGN_IN_HINT}`,
    );
  }
  return { status: "available", transport: GOOGLE_SEARCH_TRANSPORT, billing: "subscription" };
}

export function createGoogleSearchAdapter(options: GoogleSearchAdapterOptions = {}): SearchAdapter {
  const runtime = searchRuntime(options);
  return {
    id: GOOGLE_SEARCH_ADAPTER_ID,
    family: "google",
    transport: GOOGLE_SEARCH_TRANSPORT,
    billing: "subscription",
    explicitOnly: true,
    capabilities: {
      actions: ["search"],
      constraints: {
        numResults: true,
        domainFilter: true,
        domainExclusions: true,
        recencyFilter: true,
        recencyDays: true,
      },
    },
    availability(context): SearchAvailability {
      return searchAvailability(runtime, context);
    },
    execute(request, context): Promise<SearchAdapterResponse> {
      return executeGoogleSearch(runtime, request, context);
    },
  };
}

interface GoogleSearchRegistrationGate {
  sync(registry: AntigravitySignInRegistry | undefined): boolean;
  dispose(): void;
}

export function createGoogleSearchRegistrationGate(
  scope: SearchScope,
  options: GoogleSearchAdapterOptions = {},
): GoogleSearchRegistrationGate {
  let unregister: (() => void) | undefined;
  const dispose = () => {
    unregister?.();
    unregister = undefined;
  };
  return {
    sync(registry) {
      if (!hasAntigravitySignIn(registry)) {
        dispose();
        return false;
      }
      unregister ??= registerSearchAdapter(scope, createGoogleSearchAdapter(options));
      return true;
    },
    dispose,
  };
}
