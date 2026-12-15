// Snapshot consolidado de monitoreo operativo de una organización (con degradación elegante
// ante permisos faltantes y motor automático de síntesis de alertas operativas).

const { NocError } = require("./nocErrors");
const { getTelemetrySnapshot } = require("./nocTelemetry");
const { cachedNocQuery } = require("./nocGenesysClient");
const { getRealPresence, getRealEdges, getRealAnalytics } = require("./nocMonitoringService");
const { listGenesysTrunksWithSrtp } = require("./nocTrunksSrtpService");
const { listCertificateAuthorities } = require("./nocCertificatesService");
const { getIntegrationsAlerts } = require("./nocIntegrationsOAuthService");
const { getRecentChanges } = require("./nocAuditService");

function extractNocError(result) {
  if (result.status !== "rejected") return null;
  return result.reason instanceof NocError ? result.reason : null;
}

async function getMonitoringSnapshot(org, { force = false } = {}) {
  return cachedNocQuery(
    `noc:snapshot:${org.id}`,
    8_000,
    async () => {
      const [
        presenceResult,
        analyticsResult,
        edgesResult,
        trunksResult,
        certificatesResult,
        recentChangesResult,
        integrationsAlertsResult,
      ] = await Promise.allSettled([
        getRealPresence(org),
        getRealAnalytics(org),
        getRealEdges(org),
        listGenesysTrunksWithSrtp(org),
        listCertificateAuthorities(org),
        getRecentChanges(org),
        getIntegrationsAlerts(org),
      ]);

      let agents = {
        available: 0,
        onCall: 0,
        onBreak: 0,
        acw: 0,
        onQueue: 0,
        offQueue: 0,
        interactingOffline: 0,
      };
      let presenceAvailable = false;
      if (presenceResult.status === "fulfilled") {
        agents = presenceResult.value;
        presenceAvailable = true;
      }

      let analytics = {
        offered: 0,
        answered: 0,
        abandoned: 0,
        inbound: 0,
        outbound: 0,
        inboundRealTime: null,
        outboundRealTime: null,
        realTimeCallsError: null,
        serviceLevel: null,
        serviceLevelDenominator: 0,
        averageAnswerSeconds: 0,
        averageHandleSeconds: 0,
        waiting: 0,
        interacting: 0,
        longestWaitingSeconds: 0,
        criticalQueues: [],
        mosAverage: null,
        latencyMs: null,
        packetLossPercent: null,
      };
      let analyticsAvailable = false;
      if (analyticsResult.status === "fulfilled") {
        analytics = analyticsResult.value;
        analyticsAvailable = true;
      }

      let edgesForbidden = false;
      let edges = [];
      let edgesAvailable = false;
      if (edgesResult.status === "fulfilled") {
        edges = edgesResult.value;
        edgesAvailable = true;
      } else if (edgesResult.reason instanceof NocError && edgesResult.reason.statusCode === 403) {
        edgesForbidden = true;
      }

      let trunksForbidden = false;
      let srtpTrunks = [];
      let trunksAvailable = false;
      if (trunksResult.status === "fulfilled") {
        srtpTrunks = trunksResult.value;
        trunksAvailable = true;
      } else if (
        trunksResult.reason instanceof NocError &&
        trunksResult.reason.statusCode === 403
      ) {
        trunksForbidden = true;
      }

      const allErrors = [
        extractNocError(presenceResult),
        extractNocError(analyticsResult),
        extractNocError(edgesResult),
        extractNocError(trunksResult),
        extractNocError(certificatesResult),
        extractNocError(recentChangesResult),
      ].filter(Boolean);

      const authError = allErrors.find(
        (err) =>
          err.statusCode === 401 ||
          err.statusCode === 422 ||
          err.code === "GENESYS_CREDENTIALS_NOT_FOUND" ||
          err.code === "GENESYS_AUTH_ERROR",
      );
      const rateLimitError = allErrors.find((err) => err.statusCode === 429);

      const telephonyForbidden = edgesForbidden && trunksForbidden;
      const telephonyDataSource =
        trunksAvailable || edgesAvailable
          ? "Genesys Cloud"
          : telephonyForbidden
            ? "Sin permisos"
            : "Sin datos";

      const computeTrunkMetrics = (trunk) => {
        const concurrentChannels =
          trunk.inboundCalls !== null && trunk.outboundCalls !== null
            ? trunk.inboundCalls + trunk.outboundCalls
            : null;
        const saturationPercent =
          concurrentChannels !== null &&
          trunk.maxConcurrentCalls &&
          trunk.maxConcurrentCalls > 0
            ? Math.min(100, Math.round((concurrentChannels / trunk.maxConcurrentCalls) * 100))
            : null;
        return { concurrentChannels, saturationPercent };
      };

      const resolveTrunkStatus = (trunk, saturationPercent) => {
        if (trunk.trunkType !== "EDGE") {
          if (
            !trunk.inService ||
            trunk.connected === false ||
            (saturationPercent !== null && saturationPercent >= 95)
          ) {
            return "Crítico";
          }
          if (!trunk.enabled || (saturationPercent !== null && saturationPercent >= 80)) {
            return "Degradado";
          }
          return "Operativo";
        }
        if (!trunk.enabled || !trunk.inService) return "Degradado";
        return "Operativo";
      };

      const trunkStatuses = srtpTrunks.map((trunk) => {
        const { concurrentChannels, saturationPercent } = computeTrunkMetrics(trunk);
        return {
          trunk,
          concurrentChannels,
          saturationPercent,
          status: resolveTrunkStatus(trunk, saturationPercent),
        };
      });

      const hasCriticalExternalTrunk = trunkStatuses.some(
        ({ trunk, status }) => trunk.trunkType !== "EDGE" && status === "Crítico",
      );
      const hasDegradedExternalTrunk = trunkStatuses.some(
        ({ trunk, status }) => trunk.trunkType !== "EDGE" && status === "Degradado",
      );
      const saturatedExternalTrunks = trunkStatuses.filter(
        ({ trunk, saturationPercent }) =>
          trunk.trunkType === "EXTERNAL" && saturationPercent !== null && saturationPercent >= 80,
      );

      const callFlowSaturated =
        analyticsAvailable &&
        ((analytics.waiting > 0 && presenceAvailable && agents.available === 0) ||
          analytics.longestWaitingSeconds >= 120 ||
          analytics.waiting >= 10);

      const hasCriticalEdge = edges.some((edge) => edge.status === "Crítico");
      const hasInactiveEdge = edges.some((edge) => edge.status !== "Operativo");
      const hasDegradedSla =
        analyticsAvailable &&
        analytics.serviceLevelDenominator >= 10 &&
        analytics.serviceLevel !== null &&
        analytics.serviceLevel < 60;

      const overallStatus = authError
        ? "Sin datos"
        : hasCriticalExternalTrunk || hasCriticalEdge
          ? "Crítico"
          : hasDegradedExternalTrunk || hasInactiveEdge || callFlowSaturated || hasDegradedSla
            ? "Degradado"
            : presenceAvailable || analyticsAvailable || trunksAvailable || edgesAvailable
              ? "Operativo"
              : "Sin datos";

      const alerts = [];
      const nowIso = new Date().toISOString();

      if (authError) {
        alerts.push({
          id: `${org.id}-oauth-error`,
          severity: "Crítica",
          time: nowIso,
          component: "Autenticación OAuth",
          message: authError.message,
        });
      }
      if (rateLimitError) {
        alerts.push({
          id: `${org.id}-rate-limit`,
          severity: "Advertencia",
          time: nowIso,
          component: "Genesys API",
          message: rateLimitError.message,
        });
      }

      if (certificatesResult.status === "fulfilled") {
        for (const cert of certificatesResult.value) {
          if (cert.severity === "Urgente" || cert.severity === "Expirado") {
            alerts.push({
              id: `${org.id}-certificate-${cert.id}`,
              severity: "Crítica",
              time: nowIso,
              component: "Certificados",
              message:
                cert.severity === "Expirado"
                  ? `El certificado '${cert.name}' ya expiró.`
                  : `El certificado '${cert.name}' vence en ${cert.daysRemaining} días.`,
            });
          } else if (cert.severity === "Advertencia") {
            alerts.push({
              id: `${org.id}-certificate-${cert.id}`,
              severity: "Advertencia",
              time: nowIso,
              component: "Certificados",
              message: `El certificado '${cert.name}' vence en ${cert.daysRemaining} días.`,
            });
          }
        }
      }

      if (telephonyForbidden) {
        alerts.push({
          id: `${org.id}-telephony-forbidden`,
          severity: "Advertencia",
          time: nowIso,
          component: "Telefonía",
          message:
            "El cliente OAuth no tiene el permiso 'telephony:plugin:all'. Edges y troncales no pueden consultarse.",
        });
      }

      if (hasCriticalExternalTrunk || hasDegradedExternalTrunk) {
        alerts.push({
          id: `${org.id}-trunk-service`,
          severity: hasCriticalExternalTrunk ? "Crítica" : "Advertencia",
          time: nowIso,
          component: "Telefonía",
          message: hasCriticalExternalTrunk
            ? "Una o más troncales externas están desconectadas o fuera de servicio."
            : "Una o más troncales externas están deshabilitadas o degradadas.",
        });
      }

      if (saturatedExternalTrunks.length > 0) {
        const highest = Math.max(
          ...saturatedExternalTrunks.map((item) => item.saturationPercent ?? 0),
        );
        alerts.push({
          id: `${org.id}-trunk-saturation`,
          severity: highest >= 95 ? "Crítica" : "Advertencia",
          time: nowIso,
          component: "Telefonía",
          message: `Saturación en troncal externa (${highest}% de capacidad máxima de llamadas simultáneas).`,
        });
      }

      if (callFlowSaturated) {
        alerts.push({
          id: `${org.id}-call-flow-saturation`,
          severity:
            analytics.longestWaitingSeconds >= 180 || analytics.waiting >= 20
              ? "Crítica"
              : "Advertencia",
          time: nowIso,
          component: "Flujo de llamadas",
          message: `Saturación detectada: ${analytics.waiting} llamadas en espera (máx. ${analytics.longestWaitingSeconds}s, ${agents.available} agentes disponibles).`,
        });
      }

      if (hasInactiveEdge) {
        alerts.push({
          id: `${org.id}-edge-state`,
          severity: hasCriticalEdge ? "Crítica" : "Advertencia",
          time: nowIso,
          component: "Edges",
          message: hasCriticalEdge
            ? "Uno o más Edge están desconectados (OFFLINE) o con error."
            : "Uno o más Edge están en estado degradado.",
        });
      }

      if (analyticsAvailable && analytics.abandoned > 0) {
        alerts.push({
          id: `${org.id}-abandoned`,
          severity: "Advertencia",
          time: nowIso,
          component: "Colas",
          message: `${analytics.abandoned} llamadas fueron abandonadas en las últimas 24 horas.`,
        });
      }

      if (integrationsAlertsResult.status === "fulfilled") {
        for (const item of integrationsAlertsResult.value) {
          alerts.push({ ...item, time: nowIso });
        }
      }

      const recentChangesObj =
        recentChangesResult.status === "fulfilled"
          ? recentChangesResult.value
          : { available: false, changes: [], error: null };
      const recentChanges = Array.isArray(recentChangesObj)
        ? recentChangesObj
        : recentChangesObj.changes || [];
      const recentChangesError = Array.isArray(recentChangesObj)
        ? null
        : recentChangesObj.error || null;
      const telemetry = getTelemetrySnapshot(org.id);

      const analyticsFailureMessage =
        analyticsResult.status === "rejected"
          ? analyticsResult.reason instanceof Error
            ? analyticsResult.reason.message
            : "Las consultas de Analytics de Genesys Cloud no están disponibles."
          : null;

      return {
        organizationId: org.id,
        generatedAt: nowIso,
        overallStatus,
        availability: {
          agents: presenceAvailable,
          analytics: analyticsAvailable,
          queueObservations: analyticsAvailable,
          realTimeCalls:
            analyticsAvailable &&
            analytics.inboundRealTime !== null &&
            analytics.outboundRealTime !== null,
          trunks: trunksAvailable,
          edges: edgesAvailable,
          recentChanges: !recentChangesError,
        },
        summary: {
          waitingInteractions: analyticsAvailable ? analytics.waiting : 0,
          maxWaitSeconds: analyticsAvailable ? analytics.longestWaitingSeconds : 0,
          slaPercent: analyticsAvailable ? analytics.serviceLevel : null,
          interactingCalls: analyticsAvailable ? analytics.interacting : 0,
          offeredCalls: analyticsAvailable ? analytics.offered : 0,
          answeredCalls: analyticsAvailable ? analytics.answered : 0,
          abandonedCalls: analyticsAvailable ? analytics.abandoned : 0,
          averageAnswerSeconds: analyticsAvailable ? analytics.averageAnswerSeconds : null,
          averageHandleSeconds: analyticsAvailable ? analytics.averageHandleSeconds : null,
          inboundCalls: analyticsAvailable ? analytics.inbound : 0,
          outboundCalls: analyticsAvailable ? analytics.outbound : 0,
          inboundRealTimeCalls: analyticsAvailable ? analytics.inboundRealTime : null,
          outboundRealTimeCalls: analyticsAvailable ? analytics.outboundRealTime : null,
          realTimeCallsError: analyticsAvailable
            ? analytics.realTimeCallsError
            : analyticsFailureMessage,
          agents,
        },
        criticalQueues: analyticsAvailable ? analytics.criticalQueues : [],
        telephony: {
          dataSource: telephonyDataSource,
          platformRegion: org.region,
          mosAverage: analyticsAvailable ? analytics.mosAverage : null,
          jitterMs: null,
          latencyMs: analyticsAvailable ? analytics.latencyMs : null,
          packetLossPercent: analyticsAvailable ? analytics.packetLossPercent : null,
          sipTrunks: trunkStatuses.map(
            ({ trunk, concurrentChannels, saturationPercent, status }) => ({
              trunkId: trunk.trunkId,
              name: trunk.trunkName,
              trunkType: trunk.trunkType,
              trunkBaseName: trunk.trunkBaseName,
              inherited: trunk.inherited,
              status,
              concurrentChannels,
              inboundCalls: trunk.inboundCalls,
              outboundCalls: trunk.outboundCalls,
              maxConcurrentCalls: trunk.maxConcurrentCalls,
              saturationPercent,
              qosMismatchCount: trunk.qosMismatchCount,
              connected: trunk.connected,
              sipServers: trunk.sipServers,
              transport: trunk.transport,
              maxCallRate: trunk.maxCallRate,
              terminationFqdn: trunk.terminationFqdn,
              source: "Genesys Cloud",
              prioritizedSrtpCipherSuites: trunk.prioritizedSrtpCipherSuites,
              preferredCodecs: trunk.preferredCodecs,
            }),
          ),
          edges,
        },
        integrations: {
          services: [
            {
              name: "Genesys Cloud API",
              status: authError
                ? "Crítico"
                : presenceAvailable || analyticsAvailable || trunksAvailable || edgesAvailable
                  ? "Operativo"
                  : "Sin datos",
              successPercent: telemetry.successPercent,
              latencyMs: telemetry.avgLatencyMs,
              errors429: telemetry.errors429,
              errors5xx: telemetry.errors5xx,
            },
          ],
          rateLimits: {
            requestsPerMinute: telemetry.requestsPerMinute,
            limitPerMinute: telemetry.limitPerMinute,
            errors429: telemetry.errors429,
            errors5xx: telemetry.errors5xx,
            windowStartedAt: telemetry.windowStartedAt,
          },
        },
        recentChanges,
        recentChangesError,
        alerts,
      };
    },
    { force },
  );
}

module.exports = {
  getMonitoringSnapshot,
};
