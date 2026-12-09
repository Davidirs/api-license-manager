// Acceso a los datos de facturación de Genesys para el monitoreo.
//
// Deliberadamente NO usa el SDK (`platformClient.ApiClient.instance` es un
// singleton de proceso: región y token compartidos entre requests, lo que en
// multi-tenant puede devolver los datos de otra organización) ni el endpoint
// HTTP interno (que falla dentro de Docker). Todo por HTTP directo, con el
// token de la organización.

const { getApiUrl } = require("../utils/genesysRegions");
const { formatTrusteeBilling } = require("../utils/formatTrusteeBilling");

const DEFAULT_TIMEOUT_MS = 30000;

async function genesysFetch(url, token, { timeoutMs = DEFAULT_TIMEOUT_MS, ...init } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      const error = new Error(`Genesys ${response.status}: ${detail.slice(0, 300)}`);
      error.status = response.status;
      throw error;
    }

    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function toDateOnly(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function todayUtc() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

function isoDay(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "?";
  return d.toISOString().split("T")[0];
}

/**
 * Identificador estable de un período, para saber si su reporte final ya se envió.
 */
function periodId(facturacion) {
  return `${isoDay(facturacion?.inicio)}_${isoDay(facturacion?.final)}`;
}

/** Mismo identificador, calculado desde una entrada de /api/v2/billing/periods. */
function periodIdFromPeriod(period) {
  return `${isoDay(period?.startDate)}_${isoDay(period?.endDate)}`;
}

/**
 * Lista de períodos reales de facturación, del más reciente al más antiguo.
 * Es la única fuente fiable de las fechas de inicio/fin: el subscriptionoverview
 * no las devuelve y el endpoint las aproximaba restando un mes al timestamp.
 */
async function fetchBillingPeriods(token, region) {
  const data = await genesysFetch(`${getApiUrl(region)}/api/v2/billing/periods`, token);
  const periods = data.entities || data.periods || (Array.isArray(data) ? data : []);
  if (!Array.isArray(periods)) return [];
  return periods
    .filter((p) => p && p.startDate)
    .sort((a, b) => new Date(b.startDate) - new Date(a.startDate));
}

/**
 * Overview de facturación formateado para un timestamp dentro del período.
 * Si se conocen las fechas reales del período, se sobrescriben las que el
 * overview aproxima.
 */
async function fetchBillingOverview(token, region, timestamp, period = null) {
  const apiUrl = getApiUrl(region);

  const [overview, org] = await Promise.all([
    genesysFetch(
      `${apiUrl}/api/v2/billing/subscriptionoverview?periodEndingTimestamp=${timestamp}`,
      token,
    ),
    genesysFetch(`${apiUrl}/api/v2/organizations/me`, token).catch(() => null),
  ]);

  if (period && period.startDate && period.endDate) {
    overview.billingPeriodStartDate = new Date(period.startDate).toISOString();
    overview.billingPeriodEndDate = new Date(period.endDate).toISOString();
  } else {
    const endDateObj = new Date(timestamp);
    overview.billingPeriodEndDate = endDateObj.toISOString();
    const startDateObj = new Date(timestamp);
    startDateObj.setUTCMonth(startDateObj.getUTCMonth() - 1);
    overview.billingPeriodStartDate = startDateObj.toISOString();
  }

  overview.rampPeriodStartDate =
    overview.rampPeriodStartingTimestamp || overview.billingPeriodStartDate;
  overview.rampPeriodEndDate =
    overview.rampPeriodEndingTimestamp || overview.billingPeriodEndDate;

  if (!overview.organization && org) {
    overview.organization = { name: org.name || "", id: org.id || "" };
  }

  return formatTrusteeBilling(overview);
}

/**
 * Datos del período en curso.
 *
 * `periodClosed` indica que la fecha de fin ya pasó pero Genesys todavía no ha
 * rotado el período: pasa habitualmente durante varios días y es la razón por
 * la que no se puede asumir que "índice 0" == "período vigente".
 */
async function fetchCurrentPeriod(token, region) {
  const periods = await fetchBillingPeriods(token, region).catch(() => []);
  const current = periods[0] || null;

  const timestamp = current?.endDate
    ? Math.min(new Date(current.endDate).getTime(), Date.now())
    : Date.now();

  const client = await fetchBillingOverview(token, region, timestamp, current);
  const end = toDateOnly(client.facturacion?.final);

  return {
    client,
    period: current,
    // Se devuelve la lista completa para que el monitor decida cuál es el
    // período completado sin volver a llamar a Genesys.
    periods,
    periodId: periodId(client.facturacion),
    periodClosed: Boolean(end && end.getTime() < todayUtc().getTime()),
  };
}

/**
 * Datos del último período **completado**.
 *
 * Reemplaza al `billingPeriodIndex: 0` que se reusaba para el reporte final:
 * en lugar de asumir un índice, se decide comparando fechas. Si el período que
 * Genesys reporta como vigente ya terminó, ése *es* el período completado; si
 * no, se retrocede al anterior de la lista de períodos.
 */
async function fetchCompletedPeriod(token, region) {
  const periods = await fetchBillingPeriods(token, region);
  if (periods.length === 0) {
    throw new Error("Genesys no devolvió períodos de facturación");
  }

  const today = todayUtc().getTime();
  const completed = periods.find((p) => {
    const end = toDateOnly(p.endDate);
    return end && end.getTime() < today;
  });

  if (!completed) {
    throw new Error("No se encontró ningún período de facturación ya finalizado");
  }

  const timestamp = new Date(completed.endDate).getTime();
  const client = await fetchBillingOverview(token, region, timestamp, completed);

  return {
    client,
    period: completed,
    periodId: periodId(client.facturacion),
    daysSinceClose: Math.floor(
      (today - toDateOnly(completed.endDate).getTime()) / (24 * 60 * 60 * 1000),
    ),
  };
}

/**
 * Intentos de outbound del período (Analytics), para el KPI de Fair Use que
 * hoy no se monitorea pese a ser el que más se excede.
 */
async function fetchOutboundAttempts(token, region, startDate, endDate) {
  const interval = `${String(startDate).split("T")[0]}T00:00:00.000Z/${String(endDate).split("T")[0]}T23:59:59.999Z`;

  const body = {
    interval,
    groupBy: ["outboundCampaignId"],
    metrics: ["nOutboundAttempted"],
  };

  const data = await genesysFetch(
    `${getApiUrl(region)}/api/v2/analytics/conversations/aggregates/query`,
    token,
    { method: "POST", body: JSON.stringify(body) },
  );

  let totalAttempts = 0;
  (data.results || []).forEach((result) => {
    const metrics = result?.data?.[0]?.metrics || [];
    const metric = metrics.find((m) => m.metric === "nOutboundAttempted");
    totalAttempts += metric?.stats?.count || 0;
  });

  return { totalAttempts };
}

/** Offset UTC de `timezone` en el día `day` (YYYY-MM-DD), p. ej. "-06:00"; "Z" si es UTC o no se reconoce. */
function timezoneOffset(timezone, day) {
  if (!timezone) return "Z";
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longOffset" });
    const name = formatter.formatToParts(new Date(`${day}T12:00:00Z`)).find((p) => p.type === "timeZoneName").value;
    return name.replace("GMT", "") || "Z";
  } catch (e) {
    console.error("Error al calcular timezone offset", e);
    return "Z";
  }
}

/**
 * Intentos de outbound por campaña, tal como los muestra el dashboard
 * (/api/reports/outbound-attempts): días completos en la zona horaria del
 * usuario, sólo conversaciones outbound y sólo las que tienen campaña.
 * Las campañas salen con su id como nombre; resolver los nombres queda para
 * quien los necesite.
 */
async function fetchOutboundCampaignAttempts(token, region, startDate, endDate, timezone) {
  const interval = `${startDate}T00:00:00.000${timezoneOffset(timezone, startDate)}/${endDate}T23:59:59.999${timezoneOffset(timezone, endDate)}`;

  const body = {
    interval,
    groupBy: ["outboundCampaignId"],
    metrics: ["nOutboundAttempted"],
    filter: {
      type: "and",
      predicates: [{ type: "dimension", dimension: "direction", operator: "matches", value: "outbound" }],
    },
  };

  const data = await genesysFetch(
    `${getApiUrl(region)}/api/v2/analytics/conversations/aggregates/query`,
    token,
    { method: "POST", body: JSON.stringify(body) },
  );

  let totalAttempts = 0;
  const campaigns = [];
  for (const result of data.results || []) {
    const campaignId = result.group?.outboundCampaignId;
    if (!campaignId) continue;
    const metric = (result.data?.[0]?.metrics || []).find((m) => m.metric === "nOutboundAttempted");
    const count = metric?.stats?.count || 0;
    totalAttempts += count;
    campaigns.push({ id: campaignId, name: campaignId, attempts: count });
  }

  return { totalAttempts, campaigns };
}

/**
 * Detalle de uso facturable (usuarios asignados por licencia con su fecha de primer/último uso).
 */
async function fetchBillableUsage(token, region, startDate, endDate) {
  if (!startDate || !endDate) return null;
  const startIso = new Date(startDate).toISOString();
  const endIso = new Date(endDate).toISOString();
  const url = `${getApiUrl(region)}/api/v2/billing/reports/billableusage?startDate=${encodeURIComponent(startIso)}&endDate=${encodeURIComponent(endIso)}`;
  return genesysFetch(url, token);
}

/**
 * Para cada licencia/addon en sobreuso, extrae los últimos N usuarios (por fecha
 * descendente) que causaron el excedente.
 */
function extractOveruseUsersByLicense(client, billableUsage) {
  const usages = Array.isArray(billableUsage?.usages) ? billableUsage.usages : [];
  if (!client || usages.length === 0) return [];

  const allLicenses = [...(client.licencias || []), ...(client.addons || [])];
  const result = [];

  for (const lic of allLicenses) {
    const prepay = Number(lic.prepayQuantity || 0);
    const usage = Number(lic.usageQuantity || 0);
    const overage = Number(lic.overageQuantity ?? Math.max(0, usage - prepay));
    if (!Number.isFinite(overage) || overage <= 0) continue;

    const match = usages.find((u) => u.name === lic.name);
    const resources = Array.isArray(match?.resources) ? match.resources : [];
    const sorted = [...resources].sort(
      (a, b) => (Date.parse(b?.date || "") || 0) - (Date.parse(a?.date || "") || 0),
    );
    const users = sorted.slice(0, overage).map((r) => ({
      name: r?.name || "—",
      date: r?.date || null,
    }));

    result.push({
      licenseName: lic.name,
      prepay,
      usage,
      overageCount: overage,
      users,
    });
  }

  return result;
}

/**
 * Estima los minutos de voz BYOC Cloud del período en curso mediante Analytics
 * (cuando la API de Billing aún devuelve el mínimo 1 antes del cierre).
 */
async function fetchByocCloudEstimate({ token, region, startDate, endDate }) {
  const now = new Date();
  const start = startDate ? new Date(startDate) : new Date(now.getFullYear(), now.getMonth(), 1);
  const rawEnd = endDate ? new Date(endDate) : now;
  const end = rawEnd.getTime() > now.getTime() ? now : rawEnd;

  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    return { estimatedMinutes: 0, totalCalls: 0, breakdown: { talkMinutes: 0, ivrMinutes: 0, waitMinutes: 0, dialingMinutes: 0, heldMinutes: 0 } };
  }

  const MAX_CHUNK_MS = 30 * 24 * 60 * 60 * 1000;
  let totalCalls = 0;
  let tTalk = 0;
  let tIvr = 0;
  let tWait = 0;
  let tDialing = 0;
  let tHeld = 0;
  let tContacting = 0;

  let cursor = start.getTime();
  while (cursor < end.getTime()) {
    const chunkEnd = Math.min(cursor + MAX_CHUNK_MS, end.getTime());
    const interval = `${new Date(cursor).toISOString()}/${new Date(chunkEnd).toISOString()}`;
    const body = {
      interval,
      metrics: ["nConnected", "tIvr", "tWait", "tTalk", "tHeld", "tDialing", "tContacting"],
      filter: {
        type: "and",
        predicates: [{ type: "dimension", dimension: "mediaType", operator: "matches", value: "voice" }],
      },
    };
    const data = await genesysFetch(
      `${getApiUrl(region)}/api/v2/analytics/conversations/aggregates/query`,
      token,
      { method: "POST", body: JSON.stringify(body) },
    );
    for (const r of data.results || []) {
      for (const bucket of r.data || []) {
        for (const m of bucket.metrics || []) {
          const sum = Number(m.stats?.sum || 0);
          const count = Number(m.stats?.count || 0);
          if (m.metric === "nConnected") totalCalls += count;
          else if (m.metric === "tTalk") tTalk += sum;
          else if (m.metric === "tIvr") tIvr += sum;
          else if (m.metric === "tWait") tWait += sum;
          else if (m.metric === "tDialing") tDialing += sum;
          else if (m.metric === "tHeld") tHeld += sum;
          else if (m.metric === "tContacting") tContacting += sum;
        }
      }
    }
    cursor = chunkEnd;
  }

  const totalMs = tTalk + tIvr + tWait + tDialing + tHeld + tContacting;
  return {
    estimatedMinutes: Math.round(totalMs / 60000),
    totalCalls,
    breakdown: {
      talkMinutes: Math.round(tTalk / 60000),
      ivrMinutes: Math.round(tIvr / 60000),
      waitMinutes: Math.round(tWait / 60000),
      dialingMinutes: Math.round(tDialing / 60000),
      heldMinutes: Math.round(tHeld / 60000),
    },
    interval: `${start.toISOString()}/${end.toISOString()}`,
  };
}

module.exports = {
  genesysFetch,
  fetchBillingPeriods,
  fetchBillingOverview,
  fetchCurrentPeriod,
  fetchCompletedPeriod,
  fetchOutboundAttempts,
  fetchOutboundCampaignAttempts,
  fetchBillableUsage,
  extractOveruseUsersByLicense,
  fetchByocCloudEstimate,
  periodId,
  periodIdFromPeriod,
  isoDay,
  toDateOnly,
  todayUtc,
};
