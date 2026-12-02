// GitHub Actions OIDC tokens (docs/ACCOUNTS.md, "Run a bot from GitHub Actions"). A workflow with
// `permissions: id-token: write` can ask GitHub for a JWT that says which repository, workflow and
// ref it runs; POST /api/bots/token (bots.ts) trades one for a short-lived key of the bot bound to
// that workflow, so the operator stores no secret. Here: checking the JWT. RS256 only, keys from
// GitHub's JWKS (kept for an hour; fetched again for a key id we don't know, at most once a minute).

export const GITHUB_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_JWKS = `${GITHUB_ISSUER}/.well-known/jwks`;
const JWKS_TTL_MS = 3600_000;
const REFETCH_MIN_MS = 60_000; // an unknown key id fetches the keys again, at most this often
const SKEW_S = 60; // clock skew allowed on exp / nbf / iat

export interface GithubClaims {
  iss: string;
  aud: string | string[];
  exp: number;
  nbf?: number;
  iat?: number;
  repository: string; // 'owner/name'
  repository_id?: string;
  job_workflow_ref: string; // 'owner/name/.github/workflows/file.yml@refs/heads/main'
  [k: string]: unknown;
}

type Jwk = JsonWebKey & { kid?: string };
let cache: { at: number; keys: Jwk[] } | null = null;

async function jwks(force: boolean): Promise<Jwk[]> {
  if (!force && cache && Date.now() - cache.at < JWKS_TTL_MS) return cache.keys;
  const r = await fetch(GITHUB_JWKS, { headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`GitHub JWKS: HTTP ${r.status}`);
  const keys = ((await r.json()) as { keys?: Jwk[] }).keys ?? [];
  cache = { at: Date.now(), keys };
  return keys;
}

/** Tests: forget the cached keys, or make them older. */
export const resetJwksCache = () => void (cache = null);
export const ageJwksCache = (ms: number) => void (cache && (cache.at -= ms));

const b64url = (s: string): Uint8Array => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};
const jsonPart = (s: string): Record<string, unknown> | null => {
  try {
    const v = JSON.parse(new TextDecoder().decode(b64url(s)));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** The claims of a valid GitHub Actions OIDC token for `audience`, or why it isn't one. */
export async function verifyGithubOidc(jwt: string, audience: string): Promise<GithubClaims | { error: string }> {
  const parts = jwt.split(".");
  if (parts.length !== 3) return { error: "not a JWT" };
  const header = jsonPart(parts[0]);
  const claims = jsonPart(parts[1]) as GithubClaims | null;
  if (!header || !claims) return { error: "not a JWT" };
  if (header.alg !== "RS256" || typeof header.kid !== "string") return { error: "unexpected algorithm" };
  let key = (await jwks(false)).find((k) => k.kid === header.kid);
  if (!key && cache && Date.now() - cache.at >= REFETCH_MIN_MS) key = (await jwks(true)).find((k) => k.kid === header.kid);
  if (!key || key.kty !== "RSA") return { error: "unknown signing key" };
  const pub = await crypto.subtle.importKey("jwk", { kty: "RSA", n: key.n, e: key.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  let sig: Uint8Array;
  try {
    sig = b64url(parts[2]);
  } catch {
    return { error: "bad signature" };
  }
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pub, sig, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  if (!ok) return { error: "bad signature" };
  const now = Date.now() / 1000;
  if (claims.iss !== GITHUB_ISSUER) return { error: "wrong issuer" };
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(audience)) return { error: `audience must be ${audience}` };
  if (typeof claims.exp !== "number" || claims.exp < now - SKEW_S) return { error: "expired" };
  if (typeof claims.nbf === "number" && claims.nbf > now + SKEW_S) return { error: "not valid yet" };
  if (typeof claims.iat === "number" && claims.iat > now + SKEW_S) return { error: "issued in the future" };
  if (typeof claims.repository !== "string" || typeof claims.job_workflow_ref !== "string") return { error: "no repository or workflow" };
  return claims;
}

/** 'owner/name/.github/workflows/x.yml@refs/heads/main' -> its parts, or null. */
export function parseWorkflowRef(s: string): { repository: string; workflow: string; ref: string } | null {
  const m = /^([^/@]+\/[^/@]+)\/([^@]+)@(.+)$/.exec(s);
  return m ? { repository: m[1], workflow: m[2], ref: m[3] } : null;
}
