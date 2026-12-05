import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

// Every request the resolver answers gets an ID. It goes back to the caller in
// the x-request-id response header, and every line the resolver logs while
// handling the request carries it, however deep the code that writes the
// line. A payer or an operator who quotes the ID can then be matched to what
// the resolver did.
//
// A proxy in front of the resolver may assign the ID itself, as Nginx does
// with $request_id (deploy/nginx.conf), so that its access log and the
// resolver's log share it. Like the forwarding headers, X-Request-Id is
// believed only when RESOLVER_TRUSTED_PROXY_HOPS says a trusted proxy is there
// to set it, and only in a plain form: 8 to 128 letters, digits and the
// characters . _ : = + / -. Otherwise the resolver makes its own.

const scope = new AsyncLocalStorage();
const PRESENTED_ID = /^[A-Za-z0-9._:=+/-]{8,128}$/;

export function requestIdFor(request, { trustedProxyHops = 0 } = {}) {
  const presented = request.headers["x-request-id"];
  if (trustedProxyHops > 0 && typeof presented === "string" && PRESENTED_ID.test(presented)) return presented;
  return randomUUID();
}

// Runs `handle` as the handling of the request with this ID.
export function withRequestId(requestId, handle) {
  return scope.run({ requestId }, handle);
}

// The ID of the request being handled; undefined outside a request, such as
// in a background pass.
export function currentRequestId() {
  return scope.getStore()?.requestId;
}
