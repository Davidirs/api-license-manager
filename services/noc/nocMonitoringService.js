// Monitoreo operativo de Contact Center: presencia de agentes, Edges/Sites,
// SLA/colas críticas en tiempo real y calidad de voz (MOS, latencia, packet loss).

const { NocError } = require("./nocErrors");
const { genesysRequest, fetchPagedEntities, cachedNocQuery } = require("./nocGenesysClient");

async function getRealPresence(org) {
  return cachedNocQuery(`noc:presence:${org.id}`, 10_000, async () => {
    const users = await fetchPagedEntities(
      org,
      "/api/v2/users?pageSize=500&expand=presence,routingStatus",
      6,
      {
        issueKey: "noc_users_presence",
        fallbackPermissions: ["directory:user:view"],
      },
    );

    const result = {
      available: 0,
      onCall: 0,
      onBreak: 0,
      acw: 0,
      onQueue: 0,
      offQueue: 0,
      interactingOffline: 0,
    };
    for (const user of users) {
      const presence = String(
        user.presence?.presenceDefinition?.systemPresence || "",
      ).toLowerCase();
      const routingStatus = String(user.routingStatus?.status || "").toLowerCase();
      if (!routingStatus) continue;
      if (
        routingStatus === "idle" ||
        routingStatus === "interacting" ||
        routingStatus === "communicating" ||
        routingStatus === "not_responding" ||
        routingStatus === "after_call_work" ||
        routingStatus === "acw"
      ) {
        result.onQueue += 1;
      }
      if (routingStatus === "off_queue") result.offQueue += 1;

      if (presence.includes("meal") || presence.includes("break") || presence.includes("away")) {
        result.onBreak += 1;
      } else if (
        routingStatus === "interacting" ||
        routingStatus === "communicating" ||
        presence.includes("communicating")
      ) {
        result.onCall += 1;
        if (presence === "offline") result.interactingOffline += 1;
      } else if (
        routingStatus === "not responding" ||
        routingStatus === "not_responding" ||
        routingStatus === "after_call_work" ||
        routingStatus === "acw"
      ) {
        result.acw += 1;
      } else if (routingStatus === "idle" || (presence === "available" && routingStatus !== "off_queue")) {
        result.available += 1;
      }
    }
    return result;
  });
}

function resolveEdgeStatus(edge) {
  const online = String(edge.onlineStatus || "").toUpperCase();
  const statusCode = String(edge.statusCode || "").toUpperCase();
  const state = String(edge.state || "").toLowerCase();

  if (online === "OFFLINE" || statusCode === "OFFLINE" || statusCode === "ERROR") {
    return "Crítico";
  }
  if (statusCode === "WARNING" || (state && state !== "active")) {
    return "Degradado";
  }
  if (online === "ONLINE" || state === "active") {
    return "Operativo";
  }
  return "Sin datos";
}

async function getRealEdges(org) {
  return cachedNocQuery(`noc:edges:${org.id}`, 30_000, async () => {
    const edges = await fetchPagedEntities(
      org,
      "/api/v2/telephony/providers/edges?pageSize=100",
      5,
      {
        issueKey: "noc_telephony_edges",
        fallbackPermissions: ["telephony:plugin:all"],
        forbiddenMessage:
          "El cliente OAuth no tiene permiso de telefonía (telephony:plugin:all) para consultar Edges.",
      },
    );

    const activeEdges = edges
      .filter((edge) => edge.state !== "deleted")
      .map((edge) => ({
        name: edge.name || "Edge sin nombre",
        status: resolveEdgeStatus(edge),
        region: edge.site?.name || org.region || "No especificada",
      }));

    if (activeEdges.length > 0) return activeEdges;

    // Organizaciones BYOC Cloud / GCV sin Edge físico usan Telephony Sites.
    const sites = await fetchPagedEntities(
      org,
      "/api/v2/telephony/providers/edges/sites?pageSize=100",
      5,
      {
        issueKey: "noc_telephony_edges",
        fallbackPermissions: ["telephony:plugin:all"],
      },
    );

    return sites
      .filter((site) => site.state !== "deleted")
      .map((site) => ({
        name: `Site: ${site.name || "Sin nombre"}`,
        status: site.state === "active" ? "Operativo" : site.state ? "Degradado" : "Sin datos",
        region: site.location?.name || org.region || "No especificada",
      }));
  });
}

async function getRealAnalytics(org) {
  return cachedNocQuery(`noc:analytics:${org.id}`, 10_000, async () => {
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);

    const body = await genesysRequest(org, "/api/v2/analytics/conversations/aggregates/query", {
      method: "POST",
      body: {
        interval: `${start.toISOString()}/${end.toISOString()}`,
        granularity: "P1D",
        groupBy: ["mediaType", "direction", "queueId"],
        metrics: [
          "nOffered",
          "nConnected",
          "tAnswered",
          "tAbandon",
          "tAcd",
          "oServiceLevel",
          "tHandle",
        ],
      },
      issueKey: "noc_conversation_aggregates",
      fallbackPermissions: ["analytics:conversationAggregate:view"],
    });

    let offered = 0;
    let answered = 0;
    let abandoned = 0;
    let answerSum = 0;
    let answerCount = 0;
    let handleSum = 0;
    let handleCount = 0;
    let voiceServiceNumerator = 0;
    let voiceServiceDenominator = 0;
    let inbound = 0;
    let outbound = 0;
    const queueSlaMap = new Map();

    for (const result of body.results || []) {
      const isVoice = result.group?.mediaType === "voice";
      const queueId = typeof result.group?.queueId === "string" ? result.group.queueId : "";
      const direction = typeof result.group?.direction === "string" ? result.group.direction : "";

      for (const data of result.data || []) {
        for (const metric of data.metrics || []) {
          const stats = metric.stats || {};
          if (metric.metric === "nOffered") offered += stats.count || 0;
          if (metric.metric === "nConnected") {
            const count = stats.count || 0;
            answered += count;
            if (isVoice && direction === "inbound") inbound += count;
            if (isVoice && direction === "outbound") outbound += count;
          }
          if (metric.metric === "tAnswered") {
            answerSum += stats.sum || 0;
            answerCount += stats.count || 0;
          }
          if (metric.metric === "tAbandon") abandoned += stats.count || 0;
          if (metric.metric === "tHandle") {
            handleSum += stats.sum || 0;
            handleCount += stats.count || 0;
          }
          if (isVoice && metric.metric === "oServiceLevel") {
            const num = stats.numerator || 0;
            const den = stats.denominator || 0;
            voiceServiceNumerator += num;
            voiceServiceDenominator += den;
            if (queueId && den > 0) {
              const existing = queueSlaMap.get(queueId) || { numerator: 0, denominator: 0 };
              existing.numerator += num;
              existing.denominator += den;
              queueSlaMap.set(queueId, existing);
            }
          }
        }
      }
    }

    let waiting = 0;
    let interacting = 0;
    let longestWaitingSeconds = 0;
    let criticalQueues = [];

    try {
      const queues = await cachedNocQuery(`noc:queues-catalog:${org.id}`, 120_000, () =>
        fetchPagedEntities(org, "/api/v2/routing/queues?pageSize=100", 5, {
          issueKey: "noc_routing_queues",
          fallbackPermissions: ["routing:queue:view"],
        }),
      );
      const queueNames = new Map(queues.filter((q) => q.id).map((q) => [q.id, q.name || q.id]));
      const queueIds = [...queueNames.keys()];

      if (queueIds.length > 0) {
        const chunks = [];
        for (let i = 0; i < queueIds.length; i += 50) {
          chunks.push(queueIds.slice(i, i + 50));
        }

        const chunkResponses = await Promise.all(
          chunks.map((chunk) =>
            genesysRequest(org, "/api/v2/analytics/queues/observations/query", {
              method: "POST",
              body: {
                filter: {
                  type: "and",
                  clauses: [
                    {
                      type: "or",
                      predicates: chunk.map((queueId) => ({
                        dimension: "queueId",
                        operator: "matches",
                        value: queueId,
                      })),
                    },
                    {
                      type: "or",
                      predicates: [
                        {
                          dimension: "mediaType",
                          operator: "matches",
                          value: "voice",
                        },
                      ],
                    },
                  ],
                },
                metrics: ["oWaiting", "oInteracting", "oUserRoutingStatuses"],
                detailMetrics: ["oWaiting"],
              },
              issueKey: "noc_queue_observations",
              fallbackPermissions: ["analytics:queueObservation:view"],
            }),
          ),
        );

        const nowMs = Date.now();
        const queueMetrics = new Map();

        for (const observations of chunkResponses) {
          for (const observation of observations.results || []) {
            if (observation.group?.mediaType !== "voice") continue;
            const queueId =
              typeof observation.group.queueId === "string" ? observation.group.queueId : "";
            if (!queueId) continue;

            const slaEntry = queueSlaMap.get(queueId);
            const slaPercent =
              slaEntry && slaEntry.denominator > 0
                ? Number(((slaEntry.numerator / slaEntry.denominator) * 100).toFixed(1))
                : null;

            const current = queueMetrics.get(queueId) || {
              queueId,
              name: queueNames.get(queueId) || queueId,
              waiting: 0,
              longestWaitingSeconds: 0,
              slaPercent,
              availableAgents: 0,
              interactingAgents: 0,
              onBreakAgents: 0,
              acwAgents: 0,
            };

            let idleFromStatus = 0;
            let interactingFromStatus = 0;
            let hasRoutingStatuses = false;

            for (const metric of observation.data || []) {
              const count = metric.stats?.count || 0;
              if (metric.metric === "oWaiting") {
                waiting += count;
                current.waiting += count;
                let maxObsSeconds = 0;
                for (const detail of metric.observations || []) {
                  if (detail.observationDate) {
                    const obsTime = Date.parse(detail.observationDate);
                    if (!Number.isNaN(obsTime)) {
                      maxObsSeconds = Math.max(
                        maxObsSeconds,
                        Math.max(0, Math.round((nowMs - obsTime) / 1000)),
                      );
                    }
                  }
                }
                current.longestWaitingSeconds = Math.max(
                  current.longestWaitingSeconds,
                  maxObsSeconds,
                );
                longestWaitingSeconds = Math.max(longestWaitingSeconds, maxObsSeconds);
              } else if (metric.metric === "oInteracting") {
                interacting += count;
                current.interactingAgents = Math.max(current.interactingAgents, count);
              } else if (metric.metric === "oUserRoutingStatuses") {
                hasRoutingStatuses = true;
                const qualifier = String(metric.qualifier || "").toUpperCase();
                if (qualifier === "IDLE") {
                  idleFromStatus += count;
                } else if (qualifier === "INTERACTING" || qualifier === "COMMUNICATING") {
                  interactingFromStatus += count;
                } else if (qualifier === "NOT_RESPONDING" || qualifier === "ACW") {
                  current.acwAgents = Math.max(current.acwAgents, count);
                }
              }
            }

            if (hasRoutingStatuses) {
              current.availableAgents = idleFromStatus;
              current.interactingAgents = Math.max(
                current.interactingAgents,
                interactingFromStatus,
              );
            }

            queueMetrics.set(queueId, current);
          }
        }

        criticalQueues = [...queueMetrics.values()]
          .filter((q) => q.waiting > 0 || q.interactingAgents > 0)
          .sort(
            (a, b) =>
              b.waiting - a.waiting ||
              b.longestWaitingSeconds - a.longestWaitingSeconds ||
              b.interactingAgents - a.interactingAgents,
          );
      }
    } catch (error) {
      if (error instanceof NocError && (error.statusCode === 401 || error.statusCode === 429)) {
        throw error;
      }
      // Si faltan routing:queue:view o analytics:queueObservation:view (403), continúa sin bloquear el resto.
    }

    let inboundRealTime = null;
    let outboundRealTime = null;
    let realTimeCallsError = null;
    let mosAverage = null;
    let latencyMs = null;
    let packetLossPercent = null;

    try {
      const now = new Date();
      const startWindow = new Date(now.getTime() - 2 * 60 * 60 * 1000);
      const pageSize = 100;
      const maxDetailPages = 3;
      const allConversations = [];

      for (let pageNumber = 1; pageNumber <= maxDetailPages; pageNumber += 1) {
        const page = await genesysRequest(org, "/api/v2/analytics/conversations/details/query", {
          method: "POST",
          body: {
            interval: `${startWindow.toISOString()}/${now.toISOString()}`,
            order: "desc",
            orderBy: "conversationStart",
            paging: { pageSize, pageNumber },
            segmentFilters: [
              {
                type: "and",
                predicates: [
                  {
                    type: "dimension",
                    dimension: "mediaType",
                    operator: "matches",
                    value: "voice",
                  },
                ],
              },
            ],
          },
          issueKey: "noc_conversation_details",
          fallbackPermissions: ["analytics:conversationDetail:view"],
        });

        const batch = page.conversations || [];
        allConversations.push(...batch);
        if (
          batch.length < pageSize ||
          (page.totalHits !== undefined && allConversations.length >= page.totalHits)
        ) {
          break;
        }
      }

      let activeInbound = 0;
      let activeOutbound = 0;
      const mosValues = [];
      const latencyValues = [];
      let totalReceivedPackets = 0;
      let totalDiscardedPackets = 0;

      for (const conversation of allConversations) {
        let hasEndpointMos = false;
        for (const participant of conversation.participants || []) {
          for (const session of participant.sessions || []) {
            for (const stat of session.mediaEndpointStats || []) {
              if (typeof stat.minMos === "number" && stat.minMos > 0) {
                mosValues.push(stat.minMos);
                hasEndpointMos = true;
              }
              if (typeof stat.maxLatencyMs === "number" && stat.maxLatencyMs >= 0) {
                latencyValues.push(stat.maxLatencyMs);
              }
              if (typeof stat.receivedPackets === "number" && stat.receivedPackets >= 0) {
                totalReceivedPackets += stat.receivedPackets;
              }
              if (typeof stat.discardedPackets === "number" && stat.discardedPackets >= 0) {
                totalDiscardedPackets += stat.discardedPackets;
              }
            }
          }
        }

        if (
          !hasEndpointMos &&
          typeof conversation.mediaStatsMinConversationMos === "number" &&
          conversation.mediaStatsMinConversationMos > 0
        ) {
          mosValues.push(conversation.mediaStatsMinConversationMos);
        }

        if (conversation.conversationEnd != null) continue;
        const hasActiveVoiceSegment = (conversation.participants || []).some((p) =>
          (p.sessions || []).some(
            (s) =>
              s.mediaType === "voice" &&
              (s.segments || []).some((seg) => seg.segmentEnd == null),
          ),
        );
        if (!hasActiveVoiceSegment) continue;
        if (conversation.originatingDirection === "inbound") activeInbound += 1;
        if (conversation.originatingDirection === "outbound") activeOutbound += 1;
      }

      inboundRealTime = activeInbound;
      outboundRealTime = activeOutbound;
      mosAverage =
        mosValues.length > 0
          ? Number((mosValues.reduce((a, b) => a + b, 0) / mosValues.length).toFixed(2))
          : null;
      latencyMs =
        latencyValues.length > 0
          ? Math.round(latencyValues.reduce((a, b) => a + b, 0) / latencyValues.length)
          : null;
      const totalPackets = totalReceivedPackets + totalDiscardedPackets;
      packetLossPercent =
        totalPackets > 0
          ? Number(((totalDiscardedPackets / totalPackets) * 100).toFixed(2))
          : null;
    } catch (error) {
      if (error instanceof NocError && (error.statusCode === 401 || error.statusCode === 429)) {
        throw error;
      }
      realTimeCallsError =
        error instanceof Error ? error.message : "No se pudieron consultar llamadas activas.";
    }

    return {
      offered,
      answered,
      abandoned,
      inbound,
      outbound,
      inboundRealTime,
      outboundRealTime,
      realTimeCallsError,
      serviceLevel:
        voiceServiceDenominator > 0
          ? Number(((voiceServiceNumerator / voiceServiceDenominator) * 100).toFixed(1))
          : null,
      serviceLevelDenominator: voiceServiceDenominator,
      averageAnswerSeconds: answerCount ? Math.round(answerSum / answerCount / 1000) : 0,
      averageHandleSeconds: handleCount ? Math.round(handleSum / handleCount / 1000) : 0,
      waiting,
      interacting,
      longestWaitingSeconds,
      criticalQueues,
      mosAverage,
      latencyMs,
      packetLossPercent,
    };
  });
}

module.exports = {
  getRealPresence,
  getRealEdges,
  getRealAnalytics,
};
