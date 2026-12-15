"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.calculateGlobalContainmentTotals = calculateGlobalContainmentTotals;
exports.getFlowContainment = getFlowContainment;
const app_error_js_1 = require("./nocErrors");
const genesys_client_js_1 = require("./nocGenesysClient");
const FAILURE_EXIT_REGEX = /error|fail|timeout|max_?retries|no_?match|no_?input|exception/i;
const DISCONNECT_EXIT_REGEX = /disconnect/i;
const EXIT_TO_QUEUE_REGEX = /exit|transfer|acd/i;
async function resolveMissingFlowNamesFromAnalytics(organizationId, missingFlowIds, interval, names) {
    if (!missingFlowIds.length)
        return;
    const targets = missingFlowIds.slice(0, 30);
    await Promise.all(targets.map(async (flowId) => {
        try {
            const query = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/analytics/conversations/details/query", {
                method: "POST",
                body: {
                    interval,
                    paging: { pageSize: 1, pageNumber: 1 },
                    segmentFilters: [
                        {
                            type: "and",
                            predicates: [{ dimension: "flowId", value: flowId }]
                        }
                    ]
                }
            });
            for (const conv of query.conversations ?? []) {
                for (const participant of conv.participants ?? []) {
                    for (const session of participant.sessions ?? []) {
                        if (session.flow?.flowId && session.flow?.flowName) {
                            names.set(session.flow.flowId, session.flow.flowName);
                        }
                    }
                }
            }
        }
        catch {
            // Ignore if analytics:conversationDetail:view is not granted
        }
    }));
}
async function fetchFlowNamesMap(organizationId) {
    const names = new Map();
    try {
        let page = 1;
        do {
            const body = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/flows?pageSize=100&pageNumber=${page}`);
            for (const flow of body.entities ?? []) {
                if (flow.id && flow.name) {
                    names.set(flow.id, flow.name);
                }
            }
            if (!body.pageCount || body.pageCount <= page)
                break;
            page++;
        } while (page <= 5);
    }
    catch {
        // Fallback to flowId if architect:flow:view is not granted
    }
    return names;
}
function classifyBucket(group, metricsMap) {
    const outcomeValue = (group.flowOutcomeValue ?? "").toUpperCase();
    const exitReason = group.exitReason ?? "";
    const hasOutcome = Boolean(group.flowOutcomeId || outcomeValue);
    const disconnectCount = metricsMap.get("tFlowDisconnect")?.count ?? 0;
    const exitCount = metricsMap.get("tFlowExit")?.count ?? 0;
    const outcomeCount = metricsMap.get("nFlowOutcome")?.count ?? 0;
    const outcomeFailedCount = metricsMap.get("nFlowOutcomeFailed")?.count ?? 0;
    const tFlowCount = metricsMap.get("tFlow")?.count ?? 0;
    const isFailure = outcomeValue === "FAILURE" ||
        outcomeFailedCount > 0 ||
        FAILURE_EXIT_REGEX.test(exitReason);
    const isDisconnect = disconnectCount > 0 ||
        (exitCount === 0 && DISCONNECT_EXIT_REGEX.test(exitReason));
    const isExit = exitCount > 0 ||
        (!isDisconnect && EXIT_TO_QUEUE_REGEX.test(exitReason));
    const volume = Math.max(disconnectCount, exitCount, outcomeCount, tFlowCount);
    if (volume <= 0) {
        return { effective: 0, abandonment: 0, controlledEscape: 0, failureEscape: 0, hasOutcome };
    }
    if (isExit && !isDisconnect) {
        return isFailure
            ? { effective: 0, abandonment: 0, controlledEscape: 0, failureEscape: exitCount || volume, hasOutcome }
            : { effective: 0, abandonment: 0, controlledEscape: exitCount || volume, failureEscape: 0, hasOutcome };
    }
    // Note: Genesys sometimes reports tFlowDisconnect alongside exitReason=FLOW_EXIT when outcome is FAILURE
    if (exitReason === "FLOW_EXIT" && outcomeValue) {
        return isFailure
            ? { effective: 0, abandonment: 0, controlledEscape: 0, failureEscape: volume, hasOutcome }
            : { effective: 0, abandonment: 0, controlledEscape: volume, failureEscape: 0, hasOutcome };
    }
    if (isDisconnect) {
        if (outcomeValue === "SUCCESS") {
            return { effective: disconnectCount || volume, abandonment: 0, controlledEscape: 0, failureEscape: 0, hasOutcome };
        }
        return { effective: 0, abandonment: disconnectCount || volume, controlledEscape: 0, failureEscape: 0, hasOutcome };
    }
    return { effective: 0, abandonment: 0, controlledEscape: 0, failureEscape: 0, hasOutcome };
}
function emptyContainmentSummary(error) {
    return {
        available: false,
        error,
        windowHours: 24,
        hasConfiguredOutcomes: false,
        mode: "disconnect_vs_exit",
        totalEntries: 0,
        effectiveContainment: 0,
        botAbandonment: 0,
        controlledEscape: 0,
        failureEscape: 0,
        totalExits: 0,
        netContainmentPercent: null,
        failureEscapePercent: null,
        avgFlowSeconds: 0,
        alerts: [],
        flows: []
    };
}
const FLOW_CONTAINMENT_CACHE_TTL_MS = 60_000;
const flowContainmentCache = new Map();
const inFlightFlowContainment = new Map();
function calculateGlobalContainmentTotals(flows) {
    const hasConfiguredOutcomes = flows.some((flow) => flow.mode === "flow_outcomes");
    const hasFallbackFlows = flows.some((flow) => flow.mode === "disconnect_vs_exit");
    const mode = hasConfiguredOutcomes && hasFallbackFlows
        ? "mixed"
        : hasConfiguredOutcomes
            ? "flow_outcomes"
            : "disconnect_vs_exit";
    const totalEntries = flows.reduce((sum, flow) => sum + flow.totalEntries, 0);
    const containmentCount = flows.reduce((sum, flow) => sum + (flow.mode === "flow_outcomes" ? flow.effectiveContainment : flow.botAbandonment), 0);
    return {
        mode,
        hasConfiguredOutcomes,
        totalEntries,
        containmentCount,
        netContainmentPercent: totalEntries > 0
            ? Number(Math.min(100, (containmentCount / totalEntries) * 100).toFixed(1))
            : null
    };
}
async function getFlowContainment(org) {
    const organizationId = typeof org === "string" ? org : org.id;
    const reqOrg = org;
    const cached = flowContainmentCache.get(organizationId);
    if (cached && cached.expiresAt > Date.now())
        return cached.data;
    const existing = inFlightFlowContainment.get(organizationId);
    if (existing)
        return existing;
    const pending = fetchFlowContainment(reqOrg)
        .then((data) => {
        flowContainmentCache.set(organizationId, {
            expiresAt: Date.now() + FLOW_CONTAINMENT_CACHE_TTL_MS,
            data
        });
        return data;
    })
        .finally(() => {
        inFlightFlowContainment.delete(organizationId);
    });
    inFlightFlowContainment.set(organizationId, pending);
    return pending;
}
async function fetchFlowContainment(reqOrg) {
    const organizationId = reqOrg;
    const end = new Date();
    const start = new Date(end.getTime() - 24 * 60 * 60 * 1000);
    const interval = `${start.toISOString()}/${end.toISOString()}`;
    const recentCutoffMs = end.getTime() - 60 * 60 * 1000;
    let body;
    try {
        body = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/analytics/flows/aggregates/query", {
            method: "POST",
            body: {
                interval,
                granularity: "PT30M",
                groupBy: ["flowId", "flowType", "mediaType", "flowOutcomeValue", "exitReason", "disconnectType"],
                metrics: ["nFlow", "tFlow", "tFlowDisconnect", "tFlowExit", "nFlowOutcome", "nFlowOutcomeFailed"]
            }
        });
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && error.statusCode === 403) {
            return emptyContainmentSummary("El cliente OAuth no tiene el permiso 'analytics:flowAggregate:view' para consultar Flow Outcomes.");
        }
        return emptyContainmentSummary(error instanceof Error ? error.message : "No se pudieron consultar las métricas de flujos en Genesys Cloud.");
    }
    const flowNames = await fetchFlowNamesMap(organizationId);
    const accMap = new Map();
    for (const result of body.results ?? []) {
        const group = result.group ?? {};
        const flowId = group.flowId;
        if (!flowId)
            continue;
        const flowType = group.flowType ?? "unknown";
        const mediaType = group.mediaType ?? "unknown";
        const key = `${flowId}::${flowType}::${mediaType}`;
        const acc = accMap.get(key) ?? {
            flowId,
            flowType,
            mediaType,
            hasOutcomes: false,
            nFlow: 0,
            effectiveContainment: 0,
            botAbandonment: 0,
            controlledEscape: 0,
            failureEscape: 0,
            tFlowSumMs: 0,
            tFlowCount: 0,
            recentEntries: 0,
            recentContainment: 0,
            recentTFlowSumMs: 0,
            recentTFlowCount: 0
        };
        for (const bucket of result.data ?? []) {
            const intervalParts = (bucket.interval ?? "").split("/");
            const bucketEndMs = intervalParts[1] ? Date.parse(intervalParts[1]) : 0;
            const isRecent = !Number.isNaN(bucketEndMs) && bucketEndMs >= recentCutoffMs;
            const metricsMap = new Map();
            for (const m of bucket.metrics ?? []) {
                if (!m.metric)
                    continue;
                metricsMap.set(m.metric, {
                    count: m.stats?.count ?? 0,
                    sum: m.stats?.sum ?? 0
                });
            }
            const nFlow = metricsMap.get("nFlow")?.count ?? 0;
            const tFlow = metricsMap.get("tFlow");
            acc.nFlow += nFlow;
            if (tFlow) {
                acc.tFlowSumMs += tFlow.sum;
                acc.tFlowCount += tFlow.count;
            }
            const classified = classifyBucket(group, metricsMap);
            if (classified.hasOutcome)
                acc.hasOutcomes = true;
            acc.effectiveContainment += classified.effective;
            acc.botAbandonment += classified.abandonment;
            acc.controlledEscape += classified.controlledEscape;
            acc.failureEscape += classified.failureEscape;
            if (isRecent) {
                acc.recentEntries += nFlow;
                acc.recentContainment += classified.effective;
                if (tFlow) {
                    acc.recentTFlowSumMs += tFlow.sum;
                    acc.recentTFlowCount += tFlow.count;
                }
            }
        }
        accMap.set(key, acc);
    }
    const missingFlowIds = [
        ...new Set([...accMap.values()].map((a) => a.flowId).filter((id) => !flowNames.has(id)))
    ];
    await resolveMissingFlowNamesFromAnalytics(organizationId, missingFlowIds, interval, flowNames);
    const alerts = [];
    const flows = [];
    for (const acc of accMap.values()) {
        const mode = acc.hasOutcomes ? "flow_outcomes" : "disconnect_vs_exit";
        const totalTerminal = acc.effectiveContainment + acc.botAbandonment + acc.controlledEscape + acc.failureEscape;
        const totalEntries = acc.nFlow > 0 ? acc.nFlow : totalTerminal;
        const totalExits = acc.controlledEscape + acc.failureEscape;
        // When Flow Outcomes are not configured, tFlowDisconnect (botAbandonment bucket) is the approximation for containment
        const containmentCount = acc.hasOutcomes
            ? acc.effectiveContainment
            : acc.botAbandonment;
        const netContainmentPercent = totalEntries > 0
            ? Number(Math.min(100, (containmentCount / totalEntries) * 100).toFixed(1))
            : null;
        const failureEscapePercent = totalExits > 0 ? Number(((acc.failureEscape / totalExits) * 100).toFixed(1)) : null;
        const avgFlowSeconds = acc.tFlowCount > 0 ? Math.round(acc.tFlowSumMs / acc.tFlowCount / 1000) : 0;
        const recentAvgFlowSeconds = acc.recentTFlowCount > 0 ? Math.round(acc.recentTFlowSumMs / acc.recentTFlowCount / 1000) : 0;
        const recentContainmentPercent = acc.hasOutcomes && acc.recentEntries >= 5
            ? Number(Math.min(100, (acc.recentContainment / acc.recentEntries) * 100).toFixed(1))
            : null;
        const flowName = flowNames.get(acc.flowId) ?? acc.flowId;
        let status = totalEntries > 0 ? "Operativo" : "Sin datos";
        if (failureEscapePercent !== null && failureEscapePercent >= 40 && acc.failureEscape >= 5) {
            status = "Crítico";
            alerts.push({
                severity: "Crítica",
                pattern: "FAILURE_ESCAPE_SPIKE",
                flowName,
                message: `Escape por fallo del ${failureEscapePercent}% (${acc.failureEscape}/${totalExits} salidas a cola por error o reintentos).`
            });
        }
        else if (recentContainmentPercent !== null &&
            netContainmentPercent !== null &&
            netContainmentPercent - recentContainmentPercent >= 15) {
            status = "Crítico";
            alerts.push({
                severity: "Crítica",
                pattern: "SUDDEN_DROP",
                flowName,
                message: `Caída súbita de contención en la última hora: ${recentContainmentPercent}% vs ${netContainmentPercent}% promedio 24h.`
            });
        }
        else if (avgFlowSeconds > 0 &&
            recentAvgFlowSeconds >= Math.max(90, avgFlowSeconds * 1.6) &&
            (netContainmentPercent ?? 100) < 50 &&
            acc.recentTFlowCount >= 5) {
            status = "Advertencia";
            alerts.push({
                severity: "Advertencia",
                pattern: "RETRY_LOOP",
                flowName,
                message: `Posible bucle de reintentos: duración reciente ${recentAvgFlowSeconds}s (base ${avgFlowSeconds}s) con contención baja.`
            });
        }
        else if (failureEscapePercent !== null && failureEscapePercent >= 20 && acc.failureEscape >= 3) {
            status = "Advertencia";
        }
        flows.push({
            flowId: acc.flowId,
            flowName,
            flowType: acc.flowType,
            mediaType: acc.mediaType,
            mode,
            totalEntries,
            effectiveContainment: acc.effectiveContainment,
            botAbandonment: acc.botAbandonment,
            controlledEscape: acc.controlledEscape,
            failureEscape: acc.failureEscape,
            totalExits,
            netContainmentPercent,
            recentContainmentPercent,
            failureEscapePercent,
            avgFlowSeconds,
            recentAvgFlowSeconds,
            status
        });
    }
    flows.sort((a, b) => b.totalEntries - a.totalEntries);
    const globalTotals = calculateGlobalContainmentTotals(flows);
    const hasConfiguredOutcomes = globalTotals.hasConfiguredOutcomes;
    const totalEntries = globalTotals.totalEntries;
    const effectiveContainment = flows.reduce((s, f) => s + f.effectiveContainment, 0);
    const botAbandonment = flows.reduce((s, f) => s + f.botAbandonment, 0);
    const controlledEscape = flows.reduce((s, f) => s + f.controlledEscape, 0);
    const failureEscape = flows.reduce((s, f) => s + f.failureEscape, 0);
    const totalExits = controlledEscape + failureEscape;
    const netContainmentPercent = globalTotals.netContainmentPercent;
    const failureEscapePercent = totalExits > 0 ? Number(((failureEscape / totalExits) * 100).toFixed(1)) : null;
    const weightedFlowTime = flows.reduce((s, f) => s + f.avgFlowSeconds * f.totalEntries, 0);
    const avgFlowSeconds = totalEntries > 0 ? Math.round(weightedFlowTime / totalEntries) : 0;
    if (flows.length > 0 && !hasConfiguredOutcomes) {
        alerts.push({
            severity: "Info",
            pattern: "NO_OUTCOMES",
            flowName: "Organización",
            message: "Los flujos no tienen Flow Outcomes configurados en Architect; se usa aproximación tFlowDisconnect vs tFlowExit."
        });
    }
    return {
        available: true,
        error: null,
        windowHours: 24,
        hasConfiguredOutcomes,
        mode: globalTotals.mode,
        totalEntries,
        effectiveContainment,
        botAbandonment,
        controlledEscape,
        failureEscape,
        totalExits,
        netContainmentPercent,
        failureEscapePercent,
        avgFlowSeconds,
        alerts,
        flows
    };
}
