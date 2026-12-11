// Telemetría en memoria de las llamadas del NOC hacia Genesys Cloud por organización.
// Registra latencia, percentiles P95/P99, solicitudes/min y errores HTTP 429/5xx/timeouts.

const WINDOW_MS = 60_000;
const MAX_SAMPLES = 200;

const store = new Map();

function getOrInit(orgId) {
  const now = Date.now();
  const existing = store.get(orgId);
  if (existing && now - existing.windowStartedAt < WINDOW_MS) {
    return existing;
  }
  const fresh = {
    windowStartedAt: now,
    requestsInWindow: 0,
    errors429InWindow: 0,
    errors500InWindow: 0,
    errors502InWindow: 0,
    errors503InWindow: 0,
    errors504InWindow: 0,
    timeoutsInWindow: 0,
    latencySamples: [],
  };
  store.set(orgId, fresh);
  return fresh;
}

function percentile(sorted, p) {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

function recordCall(orgId, latencyMs, statusCode, timedOut = false) {
  if (!orgId) return;
  const m = getOrInit(orgId);
  m.requestsInWindow += 1;
  if (timedOut) m.timeoutsInWindow += 1;
  if (statusCode === 429) m.errors429InWindow += 1;
  else if (statusCode === 502) m.errors502InWindow += 1;
  else if (statusCode === 503) m.errors503InWindow += 1;
  else if (statusCode === 504) m.errors504InWindow += 1;
  else if (statusCode >= 500) m.errors500InWindow += 1;

  if (latencyMs >= 0) {
    m.latencySamples.push(latencyMs);
    if (m.latencySamples.length > MAX_SAMPLES) m.latencySamples.shift();
  }
}

function getTelemetrySnapshot(orgId) {
  const m = store.get(orgId);
  const now = Date.now();
  if (!m || now - m.windowStartedAt >= WINDOW_MS * 5) {
    return {
      requestsPerMinute: 0,
      limitPerMinute: 300,
      errors429: 0,
      errors5xx: 0,
      http500: 0,
      http502: 0,
      http503: 0,
      http504: 0,
      timeoutCount: 0,
      windowStartedAt: new Date(now).toISOString(),
      avgLatencyMs: null,
      p95LatencyMs: null,
      p99LatencyMs: null,
      successPercent: null,
    };
  }

  const avg =
    m.latencySamples.length > 0
      ? Math.round(m.latencySamples.reduce((a, b) => a + b, 0) / m.latencySamples.length)
      : null;

  const sorted = [...m.latencySamples].sort((a, b) => a - b);
  const p95LatencyMs = percentile(sorted, 95);
  const p99LatencyMs = percentile(sorted, 99);

  const errors5xx =
    m.errors500InWindow + m.errors502InWindow + m.errors503InWindow + m.errors504InWindow;
  const totalErrors = m.errors429InWindow + errors5xx + m.timeoutsInWindow;
  const successPercent =
    m.requestsInWindow > 0
      ? Number((((Math.max(0, m.requestsInWindow - totalErrors)) / m.requestsInWindow) * 100).toFixed(1))
      : null;

  return {
    requestsPerMinute: m.requestsInWindow,
    limitPerMinute: 300,
    errors429: m.errors429InWindow,
    errors5xx,
    http500: m.errors500InWindow,
    http502: m.errors502InWindow,
    http503: m.errors503InWindow,
    http504: m.errors504InWindow,
    timeoutCount: m.timeoutsInWindow,
    windowStartedAt: new Date(m.windowStartedAt).toISOString(),
    avgLatencyMs: avg,
    p95LatencyMs,
    p99LatencyMs,
    successPercent,
  };
}

module.exports = {
  recordCall,
  getTelemetrySnapshot,
};
