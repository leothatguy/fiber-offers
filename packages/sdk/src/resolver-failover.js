// Trying an offer's other resolvers when one is down.
//
// An offer may list fallback resolvers beside resolver_url (specification 2.8).
// Each is run by the offer's merchant against the same node and the same
// records, so a request one of them cannot serve can be sent to the next one
// unchanged, idempotency key and all.

// Whether a failed resolver request may go to the offer's next resolver: the
// resolver could not be reached, did not answer in time, or failed with a 5xx.
// A 4xx is the resolver's answer to the request itself. Every listed resolver
// shares the same records, so another one would give the same answer, and
// moving on could turn a refusal into a second attempt at the same payment.
export function isResolverOutage(error) {
  if (error?.code === "RESOLVER_TIMEOUT" || error?.code === "RESOLVER_UNREACHABLE") return true;
  return Number.isInteger(error?.status) && error.status >= 500 && error.status <= 599;
}

// Runs requests against a list of resolvers, one at a time, until one answers.
// Each entry is { url, client }. The first request starts at the first entry;
// later ones start at the resolver that answered last, then go through the
// others in list order, leaving those that were down for last. A resolver that
// answers with a refusal has answered: it is up, and the request goes no
// further.
export class ResolverFailover {
  constructor(entries) {
    if (!Array.isArray(entries) || entries.length === 0) throw new Error("ResolverFailover needs at least one resolver");
    this.entries = entries;
    this.current = 0;
    this.failed = new Set();
    // What each skipped resolver answered: { resolver_url, code, status?, request_id? }.
    this.failures = [];
  }

  get canFailOver() {
    return this.entries.length > 1;
  }

  // The resolver that answered last, or the first one before any has.
  get resolverUrl() {
    return this.entries[this.current].url;
  }

  // Calls `operation(client)` for each resolver in turn. Throws the first error
  // that is not an outage. When every resolver is down, throws the last outage.
  // Either way, once any resolver has been skipped, the error carries
  // `resolver_failures` listing each one.
  async run(operation) {
    const rank = (index) => (this.failed.has(index) ? 2 : 0) + (index === this.current ? 0 : 1);
    const order = this.entries.map((_, index) => index).sort((a, b) => rank(a) - rank(b) || a - b);
    let outage;
    for (const index of order) {
      const entry = this.entries[index];
      try {
        const result = await operation(entry.client);
        this.#answered(index);
        return result;
      } catch (error) {
        if (!this.canFailOver || !isResolverOutage(error)) {
          if (Number.isInteger(error?.status)) this.#answered(index);
          if (this.failures.length > 0 && error && typeof error === "object") {
            error.resolver_failures = [...this.failures];
          }
          throw error;
        }
        this.failed.add(index);
        this.failures.push({
          resolver_url: entry.url,
          code: error.code ?? "RESOLVER_ERROR",
          ...(Number.isInteger(error.status) ? { status: error.status } : {}),
          ...(error.request_id ? { request_id: error.request_id } : {})
        });
        outage = error;
      }
    }
    outage.resolver_failures = [...this.failures];
    throw outage;
  }

  #answered(index) {
    this.current = index;
    this.failed.delete(index);
  }
}

// A fresh idempotency key: 32 hex characters behind a short prefix, within the
// 1 to 128 characters of [A-Za-z0-9._:-] a resolver accepts.
export function newIdempotencyKey() {
  const crypto = globalThis.crypto;
  if (typeof crypto?.randomUUID === "function") return `pay-${crypto.randomUUID().replaceAll("-", "")}`;
  if (typeof crypto?.getRandomValues !== "function") {
    throw new Error("an idempotency key needs crypto.getRandomValues; pass options.idempotencyKey instead");
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `pay-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
