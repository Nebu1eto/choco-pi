import { createHash } from "node:crypto";
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import { compile, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";
import { SIGN_IN_HINT } from "../config.ts";
import { AntigravityError } from "../errors.ts";

export const EMAIL = { minLength: 3, maxLength: 320, pattern: "^[^\\s@]+@[^\\s@]+$" };

const StoredCredentialSchema = obj(
  {
    refresh: str({ minLength: 1 }),
    access: str({ minLength: 1 }),
    expires: num(),
    project_id: opt(str({ minLength: 1 })),
    tier_id: opt(str()),
    tier_name: opt(str()),
    paid_tier_id: opt(str()),
    paid_tier_name: opt(str()),
    client_source: opt(oneOf(["env", "config", "agy"])),
    client_id: opt(str({ minLength: 1 })),
    client_secret: opt(str({ minLength: 1 })),
    email: opt(str(EMAIL)),
  },
  { open: true },
);
const isStoredCredential = compile(StoredCredentialSchema).check;
export type StoredAntigravityCredential = Static<typeof StoredCredentialSchema>;

const PRINTABLE = "^[\\x21-\\x7e]+$";
const ApiKeySchema = obj({
  token: str({ minLength: 1, pattern: PRINTABLE }),
  project_id: str({ minLength: 1, pattern: PRINTABLE }),
  account_key: opt(str({ pattern: "^[0-9a-f]{32}$" })),
});
const isApiKey = compile(ApiKeySchema).check;

export interface AntigravityApiKey {
  token: string;
  projectId: string;
  accountKey?: string | undefined;
}

export interface AntigravityAccountIdentity {
  refresh: string;
  email?: string | undefined;
}

export function antigravityAccountKey(identity: AntigravityAccountIdentity): string {
  const email = identity.email?.trim().toLowerCase();
  const material = email
    ? `google-antigravity-account-email:${email}`
    : `google-antigravity-account:${identity.refresh}`;
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

export function readAntigravityApiKey(apiKey: string): AntigravityApiKey | undefined {
  let value: unknown;
  try {
    value = JSON.parse(apiKey);
  } catch {
    return undefined;
  }
  if (!isApiKey(value)) return undefined;
  return { token: value.token, projectId: value.project_id, accountKey: value.account_key };
}

export function parseAntigravityApiKey(apiKey: string): AntigravityApiKey {
  const parsed = readAntigravityApiKey(apiKey);
  if (parsed === undefined) {
    throw new AntigravityError({
      kind: "auth",
      detail: `this provider signs in with Google Antigravity OAuth and does not accept a Gemini API key; ${SIGN_IN_HINT}`,
    });
  }
  return parsed;
}

export function storedCredential(credentials: OAuthCredentials): StoredAntigravityCredential {
  if (!isStoredCredential(credentials)) {
    throw new AntigravityError({
      kind: "auth",
      detail: `the stored Google Antigravity credential is incomplete; ${SIGN_IN_HINT}`,
    });
  }
  return credentials;
}

export function antigravityApiKey(credentials: OAuthCredentials): string {
  const stored = storedCredential(credentials);
  if (!stored.project_id) {
    throw new AntigravityError({
      kind: "auth",
      detail: `the Google Antigravity credential has no project; ${SIGN_IN_HINT}`,
    });
  }
  return JSON.stringify({
    token: stored.access,
    project_id: stored.project_id,
    account_key: antigravityAccountKey({ refresh: stored.refresh, email: stored.email }),
  });
}
