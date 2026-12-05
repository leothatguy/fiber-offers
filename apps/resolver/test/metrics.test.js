import assert from "node:assert/strict";
import test from "node:test";
import { CONTENT_TYPE, MetricsRegistry } from "../src/metrics.js";

// One sample line of the text format: a name, optional labels, a value.
const SAMPLE = /^[a-zA-Z_:][a-zA-Z0-9_:]*(\{[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*"(?:,[a-zA-Z_][a-zA-Z0-9_]*="(?:[^"\\\n]|\\["\\n])*")*\})? (?:-?[0-9.e+-]+|NaN|[+-]Inf)$/;

function assertWellFormed(text) {
  assert.ok(text.endsWith("\n"), "the exposition ends with a newline");
  for (const line of text.trimEnd().split("\n")) {
    if (line.startsWith("# HELP ") || line.startsWith("# TYPE ")) continue;
    assert.match(line, SAMPLE);
  }
}

test("counters start at zero, count by label and only go up", async () => {
  const registry = new MetricsRegistry();
  const total = registry.counter("jobs_total", "Jobs run.");
  const byKind = registry.counter("errors_total", "Errors by kind.", ["kind"]);
  byKind.inc({ kind: "timeout" });
  byKind.inc({ kind: "timeout" }, 2);
  byKind.inc({ kind: "rpc" });
  assert.throws(() => byKind.inc({ kind: "rpc" }, -1), /only goes up/);
  assert.throws(() => byKind.inc({}), /needs the label kind/);

  const text = await registry.render();
  assertWellFormed(text);
  assert.equal(
    text,
    [
      "# HELP jobs_total Jobs run.",
      "# TYPE jobs_total counter",
      "jobs_total 0",
      "# HELP errors_total Errors by kind.",
      "# TYPE errors_total counter",
      'errors_total{kind="timeout"} 3',
      'errors_total{kind="rpc"} 1',
      ""
    ].join("\n")
  );
  total.inc();
  assert.match(await registry.render(), /^jobs_total 1$/m);
});

test("histograms count each observation in every bucket it fits, cumulatively", async () => {
  const registry = new MetricsRegistry();
  const latency = registry.histogram("call_seconds", "Call time.", ["operation"], [0.1, 1, 0.5]);
  for (const seconds of [0.05, 0.3, 0.7, 2, Number.NaN]) latency.observe({ operation: "create_invoice" }, seconds);

  const text = await registry.render();
  assertWellFormed(text);
  const lines = text.split("\n").filter((line) => line.startsWith("call_seconds"));
  assert.deepEqual(lines, [
    'call_seconds_bucket{operation="create_invoice",le="0.1"} 1',
    'call_seconds_bucket{operation="create_invoice",le="0.5"} 2',
    'call_seconds_bucket{operation="create_invoice",le="1"} 3',
    'call_seconds_bucket{operation="create_invoice",le="+Inf"} 4',
    'call_seconds_sum{operation="create_invoice"} 3.05',
    'call_seconds_count{operation="create_invoice"} 4'
  ]);
  assert.throws(() => registry.histogram("bad_seconds", "x", [], [1, 1]), /distinct, finite/);
  assert.throws(() => registry.histogram("worse_seconds", "x", [], []), /distinct, finite/);
});

test("gauges are set, collected before each render, and cleared when unknown", async () => {
  const registry = new MetricsRegistry();
  const waiting = registry.gauge("waiting", "Waiting now.", ["state"]);
  let reads = 0;
  let readable = true;
  registry.beforeRender(async () => {
    reads += 1;
    if (!readable) {
      waiting.clear();
      return;
    }
    waiting.set({ state: "due" }, reads * 10);
  });

  assert.match(await registry.render(), /^waiting\{state="due"\} 10$/m);
  assert.match(await registry.render(), /^waiting\{state="due"\} 20$/m);
  readable = false;
  const text = await registry.render();
  // The family is still described; it just has no sample.
  assert.match(text, /^# TYPE waiting gauge$/m);
  assert.doesNotMatch(text, /^waiting\{/m);
});

test("label values and help text are escaped, and bad names are refused", async () => {
  const registry = new MetricsRegistry();
  const odd = registry.counter("odd_total", 'Help with a \\ backslash\nand a newline.', ["value"]);
  odd.inc({ value: 'quote " backslash \\ newline \n end' });
  const text = await registry.render();
  assertWellFormed(text);
  assert.match(text, /^# HELP odd_total Help with a \\\\ backslash\\nand a newline\.$/m);
  assert.ok(text.includes('odd_total{value="quote \\" backslash \\\\ newline \\n end"} 1'));

  assert.throws(() => registry.counter("bad-name", "x"), /not a valid metric name/);
  assert.throws(() => registry.counter("bad_labels_total", "x", ["le"]), /not a valid label name/);
  assert.throws(() => registry.counter("reserved_total", "x", ["__name"]), /not a valid label name/);
  assert.throws(() => registry.counter("odd_total", "again"), /already registered/);
  assert.equal(CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8");
});
