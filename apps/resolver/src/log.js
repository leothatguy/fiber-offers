import { currentRequestId } from "./request-id.js";

// The resolver's log: one JSON object per line, written through the logger
// the server was given (console by default). Each line starts with
//   at          when, as an ISO time
//   level       "info", "warn" or "error"
//   event       what happened, such as "operator_action" or "request_failed"
//   request_id  the request it was written for, when there is one
// followed by the event's own fields. An error's line carries `error`: its
// name, code, kind, message and stack.

export function logEvent(logger, level, event, fields = {}) {
  const write = logger?.[level];
  if (typeof write !== "function") return;
  const { request_id: givenRequestId, ...rest } = fields;
  const requestId = givenRequestId ?? currentRequestId();
  const head = { at: new Date().toISOString(), level, event, ...(requestId ? { request_id: requestId } : {}) };
  let line;
  try {
    line = JSON.stringify({ ...head, ...rest });
  } catch {
    // A field that cannot be written as JSON costs the fields, not the line.
    line = JSON.stringify({ ...head, unserializable_fields: true });
  }
  write.call(logger, line);
}

export function logError(logger, error, fields = {}) {
  const { event = "error", ...rest } = fields;
  logEvent(logger, "error", event, { ...rest, error: describeError(error) });
}

function describeError(error) {
  if (!(error instanceof Error)) return { message: String(error) };
  const described = { name: error.name };
  if (error.code !== undefined) described.code = error.code;
  if (error.kind !== undefined) described.kind = error.kind;
  described.message = error.message;
  if (error.stack) described.stack = error.stack;
  if (error.cause instanceof Error) {
    described.cause = { name: error.cause.name, code: error.cause.code, message: error.cause.message };
  }
  return described;
}
