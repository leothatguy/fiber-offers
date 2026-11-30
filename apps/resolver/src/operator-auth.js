// Who an operator request comes from, and what it may do.
//
// RESOLVER_API_KEY is the root key: it has every scope, is never stored, and
// while it is unset the resolver is open (local development: every caller is
// the operator). With it set, its holder can make named keys, each with one
// scope, and any key can open a sign-in session for the browser workspace.
//
//   read    every operator read: lists, history, reconciliation, diagnostics
//   manage  read, plus changing offers, Fiber Addresses, webhooks and invoices
//   admin   manage, plus keys and sessions, and marking an invoice paid by hand
//
// A named key looks like fok_<16 base32 characters>_<43 base64url characters>.
// The first part is its ID, so it is found by primary key; only a SHA-256 hash
// of the whole key is stored. A session cookie is ses_<16>.<43>, checked the
// same way. Both are matched exactly before the store is asked, so a malformed
// value costs nothing.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SCOPES = Object.freeze(["read", "manage", "admin"]);
const RANK = { read: 1, manage: 2, admin: 3 };

export const ENV_KEY_ID = "key_env";
export const ENV_KEY_NAME = "RESOLVER_API_KEY";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const KEY_TOKEN = /^fok_([a-z2-7]{16})_([A-Za-z0-9_-]{43})$/;
const SESSION_TOKEN = /^(ses_[a-z2-7]{16})\.([A-Za-z0-9_-]{43})$/;
export const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export function scopeAllows(granted, required) {
  return Boolean(RANK[granted]) && RANK[granted] >= RANK[required];
}

function randomId() {
  return Array.from(randomBytes(16), (byte) => BASE32[byte & 31]).join("");
}

export function hashSecret(value) {
  return createHash("sha256").update(value).digest("hex");
}

// A new named key: the token is shown once; the record keeps its hash.
export function newApiKeyToken() {
  const suffix = randomId();
  const token = `fok_${suffix}_${randomBytes(32).toString("base64url")}`;
  return { id: `key_${suffix}`, token, secret_hash: hashSecret(token) };
}

export function parseApiKeyToken(value) {
  const match = typeof value === "string" ? KEY_TOKEN.exec(value) : null;
  return match ? { id: `key_${match[1]}`, hash: hashSecret(value) } : undefined;
}

export function newSessionToken() {
  const id = `ses_${randomId()}`;
  const secret = randomBytes(32).toString("base64url");
  return { id, value: `${id}.${secret}`, secret_hash: hashSecret(secret) };
}

export function parseSessionToken(value) {
  const match = typeof value === "string" ? SESSION_TOKEN.exec(value) : null;
  return match ? { id: match[1], hash: hashSecret(match[2]) } : undefined;
}

// Ties a session opened with RESOLVER_API_KEY to the value it was opened with,
// so changing the variable ends those sessions. Keyed by the value itself, so
// the stored fingerprint says nothing about it.
export function envKeyFingerprint(envKey, sessionId) {
  return createHmac("sha256", envKey).update(sessionId).digest("hex");
}

// Whether a stored key can be used now.
export function keyUsable(key, now = Date.now()) {
  return Boolean(key) && !key.revoked_at && !(key.expires_at && Date.parse(key.expires_at) <= now);
}

export function safeSecretEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false;
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

// The browser workspace's cookie. On https it carries the __Host- prefix, so a
// page on a sibling subdomain cannot set one for this resolver.
export function sessionCookieName(secure) {
  return secure ? "__Host-fiber_offers_operator" : "fiber_offers_operator";
}

export function sessionCookieHeader(value, maxAgeSeconds, secure) {
  return `${sessionCookieName(secure)}=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

export function parseCookies(header) {
  if (typeof header !== "string") return {};
  return Object.fromEntries(
    header.split(";").map((item) => {
      const separator = item.indexOf("=");
      if (separator < 0) return [item.trim(), ""];
      return [item.slice(0, separator).trim(), item.slice(separator + 1).trim()];
    })
  );
}

// The key a request presents in a header, if any: `Authorization: Bearer` or
// `x-api-key`.
export function presentedKey(request) {
  const authorization = request.headers.authorization;
  if (typeof authorization === "string" && authorization.startsWith("Bearer ")) {
    return authorization.slice("Bearer ".length);
  }
  const header = request.headers["x-api-key"];
  return Array.isArray(header) ? header[0] : header;
}

// What this process has learnt about the credentials it was shown, by a hash
// of the whole value (never the ID alone, which others may know):
//  - one that failed is refused again without asking the store, and is not
//    counted against its client a second time;
//  - one that worked is still checked against the store on every request, so
//    a revocation applies at once, but a client address blocked for bad
//    credentials does not shut it out.
// Both are bounded, and forgotten after a while.
export class CredentialMemory {
  constructor(options = {}) {
    this.maxEntries = options.maxEntries ?? 10000;
    this.failedTtlMs = options.failedTtlMs ?? 60_000;
    this.validTtlMs = options.validTtlMs ?? 3_600_000;
    this.failed = new Map();
    this.valid = new Map();
  }

  static fingerprint(kind, value) {
    return hashSecret(`${kind}:${value}`);
  }

  hasFailed(fingerprint, now = Date.now()) {
    return live(this.failed, fingerprint, now);
  }

  wasValid(fingerprint, now = Date.now()) {
    return live(this.valid, fingerprint, now);
  }

  rememberFailure(fingerprint, now = Date.now()) {
    this.valid.delete(fingerprint);
    remember(this.failed, fingerprint, now + this.failedTtlMs, this.maxEntries);
  }

  rememberValid(fingerprint, now = Date.now()) {
    this.failed.delete(fingerprint);
    remember(this.valid, fingerprint, now + this.validTtlMs, this.maxEntries);
  }
}

function live(map, fingerprint, now) {
  const until = map.get(fingerprint);
  if (until === undefined) return false;
  if (until > now) return true;
  map.delete(fingerprint);
  return false;
}

// Insertion order is age order: the oldest entries go first when full.
function remember(map, fingerprint, until, maxEntries) {
  map.delete(fingerprint);
  map.set(fingerprint, until);
  while (map.size > maxEntries) map.delete(map.keys().next().value);
}

// A browser sends a cookie on a form post from any page of the same site, so a
// write made with the session cookie must come from this resolver's own pages.
// Fetch metadata says so directly; without it, the Origin header must match.
export function sameOriginRequest(request, origin) {
  const site = request.headers["sec-fetch-site"];
  if (typeof site === "string") return site === "same-origin";
  const requestOrigin = request.headers.origin;
  return typeof requestOrigin === "string" && requestOrigin === origin;
}
