// Metrics in the Prometheus text exposition format (version 0.0.4), which
// Prometheus and the collectors built to read it, such as VictoriaMetrics,
// Grafana Alloy and the OpenTelemetry collector, all scrape. Only what the
// resolver uses is here: counters, gauges and histograms, with labels. It is
// written out rather than taken from a library, so serving metrics adds no
// dependency.

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

// Seconds, from a quick read to a Fiber RPC call that ran out its deadline.
export const DEFAULT_BUCKETS = Object.freeze([0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]);

export const CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

export class MetricsRegistry {
  #metrics = new Map();
  #collectors = [];

  counter(name, help, labelNames = []) {
    return this.#add(new Counter(name, help, labelNames));
  }

  gauge(name, help, labelNames = []) {
    return this.#add(new Gauge(name, help, labelNames));
  }

  histogram(name, help, labelNames = [], buckets = DEFAULT_BUCKETS) {
    return this.#add(new Histogram(name, help, labelNames, buckets));
  }

  // `collect` runs before each render, to read values that are not counted
  // as they happen, such as what is waiting in the store.
  beforeRender(collect) {
    this.#collectors.push(collect);
  }

  async render() {
    for (const collect of this.#collectors) await collect();
    return [...this.#metrics.values()].map((metric) => metric.render()).join("");
  }

  #add(metric) {
    if (this.#metrics.has(metric.name)) throw new Error(`metric ${metric.name} is already registered`);
    this.#metrics.set(metric.name, metric);
    return metric;
  }
}

class Metric {
  constructor(type, name, help, labelNames) {
    if (!METRIC_NAME.test(name)) throw new Error(`${name} is not a valid metric name`);
    for (const label of labelNames) {
      if (!LABEL_NAME.test(label) || label.startsWith("__") || label === "le") {
        throw new Error(`${label} is not a valid label name for ${name}`);
      }
    }
    this.type = type;
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    // One entry per combination of label values.
    this.series = new Map();
  }

  // The series for these label values, made on first use.
  entry(labels, create) {
    const values = this.labelNames.map((label) => {
      const value = labels?.[label];
      if (value === undefined || value === null) throw new Error(`${this.name} needs the label ${label}`);
      return String(value);
    });
    const key = JSON.stringify(values);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { labels: values, ...create() };
      this.series.set(key, entry);
    }
    return entry;
  }

  header() {
    return `# HELP ${this.name} ${escapeHelp(this.help)}\n# TYPE ${this.name} ${this.type}\n`;
  }

  labelText(values, extra = "") {
    const pairs = values.map((value, index) => `${this.labelNames[index]}="${escapeLabelValue(value)}"`);
    if (extra) pairs.push(extra);
    return pairs.length === 0 ? "" : `{${pairs.join(",")}}`;
  }
}

class Counter extends Metric {
  constructor(name, help, labelNames) {
    super("counter", name, help, labelNames);
    // A counter without labels reads 0 until it is first counted.
    if (labelNames.length === 0) this.entry({}, () => ({ value: 0 }));
  }

  inc(labels = {}, amount = 1) {
    if (!(amount >= 0)) throw new Error(`${this.name} is a counter and only goes up`);
    this.entry(labels, () => ({ value: 0 })).value += amount;
  }

  render() {
    let text = this.header();
    for (const entry of this.series.values()) text += `${this.name}${this.labelText(entry.labels)} ${formatValue(entry.value)}\n`;
    return text;
  }
}

class Gauge extends Metric {
  constructor(name, help, labelNames) {
    super("gauge", name, help, labelNames);
  }

  set(labels, value) {
    this.entry(labels, () => ({ value: 0 })).value = Number(value);
  }

  // Forgets every series, for a gauge whose value cannot be read right now:
  // no sample is better than a stale one.
  clear() {
    this.series.clear();
  }

  render() {
    let text = this.header();
    for (const entry of this.series.values()) text += `${this.name}${this.labelText(entry.labels)} ${formatValue(entry.value)}\n`;
    return text;
  }
}

class Histogram extends Metric {
  constructor(name, help, labelNames, buckets) {
    super("histogram", name, help, labelNames);
    const sorted = [...buckets].sort((left, right) => left - right);
    if (sorted.length === 0 || sorted.some((bound, index) => !Number.isFinite(bound) || bound === sorted[index - 1])) {
      throw new Error(`${name} needs distinct, finite bucket bounds`);
    }
    this.buckets = sorted;
  }

  observe(labels, value) {
    const observed = Number(value);
    if (!Number.isFinite(observed)) return;
    const entry = this.entry(labels, () => ({ counts: this.buckets.map(() => 0), sum: 0, count: 0 }));
    this.buckets.forEach((bound, index) => {
      if (observed <= bound) entry.counts[index] += 1;
    });
    entry.sum += observed;
    entry.count += 1;
  }

  render() {
    let text = this.header();
    for (const entry of this.series.values()) {
      this.buckets.forEach((bound, index) => {
        text += `${this.name}_bucket${this.labelText(entry.labels, `le="${formatValue(bound)}"`)} ${entry.counts[index]}\n`;
      });
      text += `${this.name}_bucket${this.labelText(entry.labels, 'le="+Inf"')} ${entry.count}\n`;
      text += `${this.name}_sum${this.labelText(entry.labels)} ${formatValue(entry.sum)}\n`;
      text += `${this.name}_count${this.labelText(entry.labels)} ${entry.count}\n`;
    }
    return text;
  }
}

function formatValue(value) {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}

function escapeLabelValue(value) {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function escapeHelp(value) {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}
