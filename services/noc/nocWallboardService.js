// Wallboard multi-organización consolidado, acotado estrictamente a las
// organizaciones permitidas para el supervisor o administrador que consulta.

const { NocError } = require("./nocErrors");
const { cachedNocQuery } = require("./nocGenesysClient");
const { getMonitoringSnapshot } = require("./nocSnapshotService");

const WALLBOARD_CARD_TTL_MS = 45_000;
const WALLBOARD_CONCURRENCY = 12;
const WALLBOARD_CARD_TIMEOUT_MS = 10_000;

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new NocError(
          `Tiempo agotado consultando ${label}`,
          504,
          "WALLBOARD_ORG_TIMEOUT",
        ),
      );
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(concurrency, items.length) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor;
        cursor += 1;
        const item = items[idx];
        if (item !== undefined) {
          results[idx] = await worker(item);
        }
      }
    },
  );
  await Promise.all(runners);
  return results;
}

function statusRank(status) {
  if (status === "Crítico") return 0;
  if (status === "Sin datos") return 1;
  if (status === "Degradado") return 2;
  return 3;
}

async function loadOrgWallboardCard(org, force) {
  if (!org.credentialConfigured) {
    return {
      organizationId: org.id,
      organizationName: org.nombre,
      region: org.region,
      ambiente: org.ambiente,
      overallStatus: "Sin datos",
      slaPercent: null,
      waitingInteractions: 0,
      alertsCount: 0,
      alerts: [],
      error: "Sin credenciales OAuth configuradas",
    };
  }

  return cachedNocQuery(
    `noc:wb-card:${org.id}`,
    WALLBOARD_CARD_TTL_MS,
    async () => {
      try {
        const snapshot = await withTimeout(
          getMonitoringSnapshot(org, { force }),
          WALLBOARD_CARD_TIMEOUT_MS,
          org.nombre || org.id,
        );
        return {
          organizationId: org.id,
          organizationName: org.nombre,
          region: org.region,
          ambiente: org.ambiente,
          overallStatus: snapshot.overallStatus,
          slaPercent: snapshot.summary.slaPercent,
          waitingInteractions: snapshot.summary.waitingInteractions,
          interactingCalls: snapshot.summary.interactingCalls ?? 0,
          offeredCalls: snapshot.summary.offeredCalls ?? 0,
          answeredCalls: snapshot.summary.answeredCalls ?? 0,
          abandonedCalls: snapshot.summary.abandonedCalls ?? 0,
          agents: snapshot.summary.agents,
          mosAverage: snapshot.telephony.mosAverage ?? null,
          criticalAlertsCount: snapshot.alerts.filter(
            (a) => a.severity === "Crítica",
          ).length,
          alertsCount: snapshot.alerts.length,
          alerts: snapshot.alerts,
        };
      } catch (error) {
        return {
          organizationId: org.id,
          organizationName: org.nombre,
          region: org.region,
          ambiente: org.ambiente,
          overallStatus: "Sin datos",
          slaPercent: null,
          waitingInteractions: 0,
          alertsCount: 0,
          alerts: [],
          error:
            error instanceof NocError ? error.message : "Datos no disponibles",
        };
      }
    },
    { force },
  );
}

async function getWallboardCards(accessibleOrgs, { force = false } = {}) {
  const cards = await mapWithConcurrency(
    accessibleOrgs,
    WALLBOARD_CONCURRENCY,
    (org) => loadOrgWallboardCard(org, force),
  );

  cards.sort(
    (a, b) =>
      statusRank(a.overallStatus) - statusRank(b.overallStatus) ||
      b.alertsCount - a.alertsCount ||
      a.organizationName.localeCompare(b.organizationName, "es"),
  );

  return { cards, generatedAt: new Date().toISOString() };
}

module.exports = {
  getWallboardCards,
};
