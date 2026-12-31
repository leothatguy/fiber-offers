import { fetchText, normalizeTimeoutMs } from "./http.js";

export const DEFAULT_FIBER_RPC_TIMEOUT_MS = 15000;

// What a Fiber node answers when it ran out of time checking the caller's
// token. It allows a check 10 ms of real time, and has no setting for it (seen
// on v0.10.1), so a node that is held up for a moment, as a container at its
// CPU limit is, refuses a token that is good. This is not the plain
// "Unauthorized" of a token that is missing, wrong or insufficient.
const TOKEN_REFUSED_CODE = -32999;
const TOKEN_CHECK_TIMED_OUT = "Unauthorized: Biscuit authorization timed out";

// How long to wait before asking again, after the first, second and third time
// that happens to one call. A CPU limit is counted over periods of 100 ms, so
// the first wait already reaches the next one.
const TOKEN_CHECK_RETRY_DELAYS_MS = [100, 200, 400];

// The one JSON-RPC client used by the SDK and the resolver. Every failure is
// thrown as an Error carrying:
//   kind       "transport" | "timeout" | "http" | "rpc" | "invalid_response"
//   retryable  whether repeating the same call could succeed
//   code       the node's JSON-RPC error code for kind "rpc", otherwise a
//              FIBER_RPC_* string
// so callers can tell "the node is unreachable, try again" apart from "the node
// refused this request".
//
// Authentication: `token` is a Fiber Biscuit token, sent as a bearer token. A
// node started with `rpc.biscuit_public_key` requires one, and the token names
// the RPC methods its holder may call. `username`/`password` send HTTP Basic
// credentials instead, for a node behind a proxy that checks them. A token wins
// when both are given, since a request carries one Authorization header.
//
// A call the node refused because its token check timed out is sent again, up
// to three times and within `timeoutMs`. That is safe for every method: the
// node checks the token before it runs the method, so a new_invoice refused
// this way made no invoice. Nothing else is repeated here.
export class FiberRpcClient {
  constructor(options = {}) {
    if (!options.url) throw new Error("FiberRpcClient requires a url");

    this.url = trimTrailingSlash(options.url);
    this.token = typeof options.token === "string" && options.token.trim() !== "" ? options.token.trim() : undefined;
    this.username = options.username;
    this.password = options.password;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs, DEFAULT_FIBER_RPC_TIMEOUT_MS);

    if (typeof this.fetchImpl !== "function") {
      throw new Error("FiberRpcClient requires a fetch implementation");
    }
  }

  async call(method, params = []) {
    // Zero disables the timeout. Otherwise all attempts share it.
    const deadline = this.timeoutMs > 0 ? Date.now() + this.timeoutMs : Infinity;
    let timeoutMs = this.timeoutMs;

    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.#request(method, params, timeoutMs);
      } catch (error) {
        const delayMs = TOKEN_CHECK_RETRY_DELAYS_MS[attempt];
        if (!tokenCheckTimedOut(error) || delayMs === undefined || Date.now() + delayMs >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        // Never zero, which would mean no timeout at all.
        if (this.timeoutMs > 0) timeoutMs = Math.max(1, deadline - Date.now());
      }
    }
  }

  async #request(method, params, timeoutMs) {
    let response;
    let text;
    try {
      ({ response, text } = await fetchText(
        this.fetchImpl,
        this.url,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            ...authHeaders(this)
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId(),
            method,
            params
          })
        },
        timeoutMs
      ));
    } catch (error) {
      const timedOut = error?.kind === "timeout";
      throw this.#failure(method, {
        kind: timedOut ? "timeout" : "transport",
        code: timedOut ? "FIBER_RPC_TIMEOUT" : "FIBER_RPC_UNREACHABLE",
        message: timedOut
          ? `Fiber RPC ${method} timed out after ${this.timeoutMs}ms`
          : `Fiber RPC ${method} could not reach the node: ${error?.message ?? "request failed"}`,
        retryable: true,
        cause: error,
        details: { cause_code: error?.cause?.code ?? error?.code }
      });
    }

    let body;
    let parsed = true;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = false;
    }

    if (body?.error) {
      throw this.#failure(method, {
        kind: "rpc",
        code: body.error.code ?? "FIBER_RPC_ERROR",
        message: body.error.message ?? `Fiber RPC ${method} returned an error`,
        retryable: tokenCheckTimedOut(body.error),
        details: { error: body.error }
      });
    }

    if (!response.ok) {
      throw this.#failure(method, {
        kind: "http",
        code: "FIBER_RPC_HTTP_ERROR",
        message: `Fiber RPC ${method} failed with HTTP ${response.status}`,
        retryable: response.status >= 500 || response.status === 429,
        httpStatus: response.status,
        details: { http_status: response.status, error: body }
      });
    }

    if (!parsed || body === null || typeof body !== "object" || !("result" in body)) {
      throw this.#failure(method, {
        kind: "invalid_response",
        code: "FIBER_RPC_INVALID_RESPONSE",
        message: `Fiber RPC ${method} did not return a JSON-RPC result`,
        retryable: false,
        details: {}
      });
    }

    return body.result;
  }

  #failure(method, fields) {
    const error = new Error(fields.message);
    error.name = "FiberRpcError";
    error.kind = fields.kind;
    error.code = fields.code;
    error.retryable = fields.retryable;
    // 502 keeps the long-standing "bad gateway" meaning for servers that
    // surface this error directly.
    error.status = 502;
    if (fields.httpStatus !== undefined) error.http_status = fields.httpStatus;
    if (fields.cause) error.cause = fields.cause;
    error.details = { method, url: this.url, ...fields.details };
    return error;
  }
}

// Takes the node's error object, or the error thrown for it.
function tokenCheckTimedOut(error) {
  return error?.code === TOKEN_REFUSED_CODE && error.message === TOKEN_CHECK_TIMED_OUT;
}

function authHeaders({ token, username, password }) {
  if (token) return { authorization: `Bearer ${token}` };
  if (!username && !password) return {};
  return {
    authorization: `Basic ${base64Encode(`${username ?? ""}:${password ?? ""}`)}`
  };
}

function trimTrailingSlash(value) {
  return String(value).replace(/\/+$/, "");
}

function requestId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function base64Encode(value) {
  if (typeof globalThis.btoa === "function") return globalThis.btoa(value);
  if (typeof globalThis.Buffer?.from === "function") return globalThis.Buffer.from(value).toString("base64");
  throw new Error("base64 encoding is not available in this runtime");
}
