"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.getTelephonyDiagnostics = getTelephonyDiagnostics;
const app_error_js_1 = require("./nocErrors");
const genesys_client_js_1 = require("./nocGenesysClient");
const genesys_monitoring_service_js_1 = require("./nocMonitoringService");
const genesys_trunk_service_js_1 = require("./nocTrunksSrtpService");
const DIAG_TTL_MS = 4_000;
const USER_DIR_TTL_MS = 5 * 60 * 1000;
const OUTBOUND_ROUTES_TTL_MS = 3 * 60 * 1000;
const SITE_PLANS_TTL_MS = 3 * 60 * 1000;
const ROUTE_TRUNK_CACHE_TTL_MS = 2 * 60 * 1000;
const SIPTRACE_FORBIDDEN_TTL_MS = 5 * 60 * 1000;
const diagCache = new Map();
const inFlightDiag = new Map();
const userDirCache = new Map();
const outboundRoutesCache = new Map();
const sitePlansCache = new Map();
const routeTrunkCache = new Map();
const siptraceForbiddenUntil = new Map();
const COUNTRY_CALLING_CODES = {
    CR: "506",
    PA: "507",
    MX: "52",
    CO: "57",
    PE: "51",
    GT: "502",
    HN: "504",
    SV: "503",
    NI: "505",
    VE: "58",
    AR: "54",
    CL: "56",
    EC: "593",
    DO: "1",
    PR: "1",
    US: "1",
    CA: "1",
    ES: "34",
    BR: "55"
};
function normalizeDigits(value) {
    if (!value)
        return "";
    const cleaned = value
        .trim()
        .replace(/^tel:/i, "")
        .replace(/^sip:/i, "")
        .split("@")[0]
        ?.split(";")[0] ?? "";
    return cleaned.replace(/\D/g, "");
}
function inferCountryPrefixFromDigits(digits) {
    if (!digits)
        return null;
    for (const code of ["506", "507", "502", "503", "504", "505", "593", "52", "57", "51", "58", "54", "56", "55", "34", "1"]) {
        if (digits.startsWith(code) && digits.length >= code.length + 7) {
            return code;
        }
    }
    return null;
}
async function loadOutboundRoutesCached(organizationId, signal) {
    const orgKey = typeof organizationId === "string" ? organizationId : organizationId.id;
    const cached = outboundRoutesCache.get(orgKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.routes;
    }
    const routes = [];
    try {
        const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/telephony/providers/edges/outboundroutes?pageSize=50", { signal });
        for (const r of res.entities ?? []) {
            routes.push({
                enabled: r.enabled !== false,
                siteId: typeof r.site?.id === "string" ? r.site.id : null,
                classificationTypes: (r.classificationTypes ?? []).filter((c) => typeof c === "string" && c.length > 0),
                externalTrunkBaseIds: (r.externalTrunkBases ?? [])
                    .map((t) => t.id)
                    .filter((id) => typeof id === "string" && id.length > 0)
            });
        }
        outboundRoutesCache.set(orgKey, {
            expiresAt: Date.now() + OUTBOUND_ROUTES_TTL_MS,
            routes
        });
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429 || error.statusCode === 499)) {
            throw error;
        }
    }
    return routes;
}
async function loadSiteNumberPlansCached(organizationId, signal) {
    const orgKey = typeof organizationId === "string" ? organizationId : organizationId.id;
    const cached = sitePlansCache.get(orgKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.sites;
    }
    const contexts = [];
    try {
        const sitesRes = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/telephony/providers/edges/sites?pageSize=50", { signal });
        const customerSites = (sitesRes.entities ?? []).filter((s) => s.id && s.managed !== true);
        const planResults = await Promise.allSettled(customerSites.map(async (site) => {
            const plans = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/telephony/providers/edges/sites/${encodeURIComponent(site.id)}/numberplans`, { signal });
            const inboundExactNumbers = new Set();
            const inboundRanges = [];
            const outboundPatterns = [];
            let inferredPrefix = null;
            for (const plan of plans ?? []) {
                const classification = (plan.classification ?? "").trim();
                const planName = (plan.name ?? "").trim().toLowerCase();
                const hasNumbers = Array.isArray(plan.numbers) && plan.numbers.length > 0;
                if (hasNumbers && classification.toLowerCase() !== "emergency") {
                    for (const rng of plan.numbers ?? []) {
                        const s = normalizeDigits(rng.start);
                        const e = normalizeDigits(rng.end || rng.start);
                        if (!s)
                            continue;
                        if (!inferredPrefix)
                            inferredPrefix = inferCountryPrefixFromDigits(s);
                        if (!e || s === e) {
                            inboundExactNumbers.add(s);
                        }
                        else {
                            inboundRanges.push({ start: s <= e ? s : e, end: s <= e ? e : s });
                        }
                    }
                }
                if (plan.match &&
                    classification &&
                    classification.toLowerCase() !== "emergency" &&
                    classification.toLowerCase() !== "suicide prevention" &&
                    classification.toLowerCase() !== "network" &&
                    !planName.includes("emergency")) {
                    try {
                        outboundPatterns.push({ regex: new RegExp(plan.match), classification });
                    }
                    catch {
                        // ignore malformed regex from Genesys
                    }
                }
            }
            const callerIdDigits = normalizeDigits(site.callerId);
            const countryCode = site.location?.address?.country?.toUpperCase() ?? "";
            const countryPrefix = inferCountryPrefixFromDigits(callerIdDigits) ??
                inferredPrefix ??
                (COUNTRY_CALLING_CODES[countryCode] ?? null);
            return {
                siteId: site.id,
                siteName: site.name ?? site.id,
                countryPrefix,
                callerIdDigits: callerIdDigits || null,
                inboundExactNumbers,
                inboundRanges,
                outboundPatterns
            };
        }));
        for (const res of planResults) {
            if (res.status === "fulfilled") {
                contexts.push(res.value);
            }
            else if (res.reason instanceof app_error_js_1.NocError &&
                (res.reason.statusCode === 401 || res.reason.statusCode === 429 || res.reason.statusCode === 499)) {
                throw res.reason;
            }
        }
        sitePlansCache.set(orgKey, {
            expiresAt: Date.now() + SITE_PLANS_TTL_MS,
            sites: contexts
        });
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429 || error.statusCode === 499)) {
            throw error;
        }
    }
    return contexts;
}
async function loadUserNamesDirectory(organizationId, signal) {
    const orgKey = typeof organizationId === "string" ? organizationId : organizationId.id;
    const cached = userDirCache.get(orgKey);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.names;
    }
    const names = new Map();
    try {
        for (let page = 1; page <= 10; page++) {
            const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/users?pageSize=500&state=any&pageNumber=${page}`, { signal });
            for (const u of res.entities ?? []) {
                if (u.id && u.name)
                    names.set(u.id, u.name.trim());
            }
            if (!res.pageCount || page >= res.pageCount)
                break;
        }
        userDirCache.set(orgKey, { expiresAt: Date.now() + USER_DIR_TTL_MS, names });
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429 || error.statusCode === 499)) {
            throw error;
        }
        // 403 or unavailable -> fallback cleanly to userId
    }
    return names;
}
function createLegAccumulator(label) {
    return {
        label,
        sampleSessions: 0,
        mosValues: [],
        latencyValues: [],
        receivedPackets: 0,
        discardedPackets: 0,
        invalidPackets: 0,
        underrunPackets: 0,
        overrunPackets: 0,
        zeroRtpSessions: 0
    };
}
function percentile(values, p) {
    if (values.length === 0)
        return null;
    const sorted = [...values].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx] ?? null;
}
function round(value, decimals = 2) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}
function evaluateMediaStatus(mosAvg, latencyAvg, lossPct, samples) {
    if (samples === 0 && mosAvg === null && latencyAvg === null && lossPct === null) {
        return "Sin datos";
    }
    if ((mosAvg !== null && mosAvg < 3.6) ||
        (lossPct !== null && lossPct > 3) ||
        (latencyAvg !== null && latencyAvg > 300)) {
        return "Crítico";
    }
    if ((mosAvg !== null && mosAvg < 4.0) ||
        (lossPct !== null && lossPct > 1) ||
        (latencyAvg !== null && latencyAvg > 150)) {
        return "Degradado";
    }
    return "Operativo";
}
function finalizeLeg(acc) {
    const mosAverage = acc.mosValues.length > 0
        ? round(acc.mosValues.reduce((a, b) => a + b, 0) / acc.mosValues.length, 2)
        : null;
    const mosMin = acc.mosValues.length > 0 ? round(Math.min(...acc.mosValues), 2) : null;
    const mosP10Raw = percentile(acc.mosValues, 10);
    const mosP10 = mosP10Raw !== null ? round(mosP10Raw, 2) : null;
    const latencyAvgMs = acc.latencyValues.length > 0
        ? Math.round(acc.latencyValues.reduce((a, b) => a + b, 0) / acc.latencyValues.length)
        : null;
    const latencyP95Raw = percentile(acc.latencyValues, 95);
    const latencyP95Ms = latencyP95Raw !== null ? Math.round(latencyP95Raw) : null;
    const latencyMaxMs = acc.latencyValues.length > 0 ? Math.round(Math.max(...acc.latencyValues)) : null;
    const totalPackets = acc.receivedPackets + acc.discardedPackets;
    const packetLossPercent = totalPackets > 0 ? round((acc.discardedPackets / totalPackets) * 100, 2) : null;
    const status = evaluateMediaStatus(mosAverage, latencyAvgMs, packetLossPercent, acc.sampleSessions);
    return {
        label: acc.label,
        sampleSessions: acc.sampleSessions,
        mosAverage,
        mosMin,
        mosP10,
        latencyAvgMs,
        latencyP95Ms,
        latencyMaxMs,
        packetLossPercent,
        receivedPackets: acc.receivedPackets,
        discardedPackets: acc.discardedPackets,
        invalidPackets: acc.invalidPackets,
        underrunPackets: acc.underrunPackets,
        overrunPackets: acc.overrunPackets,
        zeroRtpSessions: acc.zeroRtpSessions,
        status
    };
}
function resolvePddStatus(pddP95Ms, pddAvgMs) {
    const metric = pddP95Ms ?? pddAvgMs;
    if (metric === null)
        return "Sin datos";
    if (metric > 4000)
        return "Crítico";
    if (metric > 2000)
        return "Degradado";
    return "Operativo";
}
function buildEmptyDiagnostics(organizationId, windowHours, options) {
    const orgKey = typeof organizationId === "string" ? organizationId : organizationId.id;
    return {
        organizationId: orgKey,
        generatedAt: new Date().toISOString(),
        windowHours,
        available: options.available,
        forbidden: options.forbidden,
        error: options.error,
        note: "Genesys Analytics mediaEndpointStats no expone jitterMs nativo; usa maxLatencyMs, minMos, packetLoss, invalid/underrun/overrun packets y correlación por tramo.",
        activeVoiceTotal: 0,
        activeVoiceInbound: 0,
        activeVoiceOutbound: 0,
        activeVoiceTruncated: false,
        sampledConversations: 0,
        totalHits: 0,
        truncated: false,
        agentLeg: finalizeLeg(createLegAccumulator("Tramo Agente (WebRTC / Estación)")),
        externalLeg: finalizeLeg(createLegAccumulator("Tramo Externo (Carrier / Troncal)")),
        signaling: {
            totalConversations: 0,
            endedVoiceSessions: 0,
            pddSamples: 0,
            pddAvgMs: null,
            pddP95Ms: null,
            pddStatus: "Sin datos",
            connectedCalls: 0,
            shortDropsCount: 0,
            shortDropsPercent: null,
            zeroRtpCallsCount: 0,
            zeroRtpCallsPercent: null,
            transportFailureCount: 0,
            transportFailurePercent: null,
            errorDisconnectCount: 0,
            peerDisconnectCount: 0,
            disconnectBreakdown: [],
            errorCodes: []
        },
        affectedAgents: [],
        edgeMediaHealth: [],
        trunkTraffic: [],
        incidentSamples: [],
        isolation: {
            verdict: "INSUFFICIENT_DATA",
            severity: "Sin datos",
            confidence: "Baja",
            title: options.forbidden ? "Sin permisos OAuth para analítica de llamadas" : "Sin datos suficientes de llamadas recientes",
            summary: options.error ?? "No se encontraron conversaciones recientes de voz en la ventana consultada.",
            evidence: [],
            recommendedActions: options.forbidden
                ? ["Asignar el permiso 'analytics:conversationDetail:view' al cliente OAuth para habilitar el diagnóstico por tramo."]
                : ["Ampliar la ventana de análisis o verificar tráfico de voz reciente."]
        }
    };
}
async function getTelephonyDiagnostics(orgOrId, options) {
    const orgObj = typeof orgOrId === "string" ? { id: orgOrId } : orgOrId;
    const orgKey = orgObj?.id || String(orgOrId || "");
    if (!orgKey) {
        throw new app_error_js_1.NocError("Organización no especificada.", 400, "ORGANIZATION_NOT_FOUND");
    }
    const windowHours = Math.min(6, Math.max(1, Math.round(options?.windowHours ?? 2)));
    const cacheKey = `${orgKey}:${windowHours}`;
    if (!options?.force) {
        const cached = diagCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.data;
        }
    }
    const existing = inFlightDiag.get(cacheKey);
    if (existing && !options?.signal) {
        return existing;
    }
    const task = computeTelephonyDiagnostics(orgObj, windowHours, options?.signal).then((data) => {
        if (!options?.signal?.aborted) {
            diagCache.set(cacheKey, { expiresAt: Date.now() + DIAG_TTL_MS, data });
        }
        return data;
    }).finally(() => {
        if (inFlightDiag.get(cacheKey) === task) {
            inFlightDiag.delete(cacheKey);
        }
    });
    if (!options?.signal) {
        inFlightDiag.set(cacheKey, task);
    }
    return task;
}
async function computeTelephonyDiagnostics(orgObj, windowHours, signal) {
    const organizationId = orgObj;
    const orgKey = typeof orgObj === "string" ? orgObj : orgObj.id;
    const now = new Date();
    const start = new Date(now.getTime() - windowHours * 60 * 60 * 1000);
    const interval = `${start.toISOString()}/${now.toISOString()}`;
    const activeStart = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const activeInterval = `${activeStart.toISOString()}/${now.toISOString()}`;
    const pageSize = 100;
    const maxPages = 3; // Up to 300 recent voice conversations — safe for rate limits & latency
    const maxActivePages = 10;
    const voiceSegmentFilter = [
        {
            type: "and",
            predicates: [
                {
                    type: "dimension",
                    dimension: "mediaType",
                    operator: "matches",
                    value: "voice"
                }
            ]
        }
    ];
    const conversations = [];
    let totalHits = null;
    const activeConversations = [];
    let activeTotalHits = null;
    try {
        const fetchWindowTask = (async () => {
            for (let pageNumber = 1; pageNumber <= maxPages; pageNumber++) {
                const page = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/analytics/conversations/details/query", {
                    method: "POST",
                    signal,
                    body: {
                        interval,
                        order: "desc",
                        orderBy: "conversationStart",
                        paging: { pageSize, pageNumber },
                        segmentFilters: voiceSegmentFilter
                    }
                });
                const batch = page.conversations ?? [];
                if (typeof page.totalHits === "number")
                    totalHits = page.totalHits;
                conversations.push(...batch);
                if (batch.length < pageSize || (totalHits !== null && conversations.length >= totalHits)) {
                    break;
                }
            }
        })();
        const fetchActiveTask = (async () => {
            for (let pageNumber = 1; pageNumber <= maxActivePages; pageNumber++) {
                const page = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/analytics/conversations/details/query", {
                    method: "POST",
                    signal,
                    body: {
                        interval: activeInterval,
                        order: "desc",
                        orderBy: "conversationStart",
                        paging: { pageSize, pageNumber },
                        conversationFilters: [
                            {
                                type: "and",
                                predicates: [
                                    {
                                        type: "dimension",
                                        dimension: "conversationEnd",
                                        operator: "notExists"
                                    }
                                ]
                            }
                        ],
                        segmentFilters: voiceSegmentFilter
                    }
                });
                const batch = page.conversations ?? [];
                if (typeof page.totalHits === "number")
                    activeTotalHits = page.totalHits;
                activeConversations.push(...batch);
                if (batch.length < pageSize || (activeTotalHits !== null && activeConversations.length >= activeTotalHits)) {
                    break;
                }
            }
        })();
        await Promise.all([fetchWindowTask, fetchActiveTask]);
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429 || error.statusCode === 499)) {
            throw error;
        }
        const forbidden = error instanceof app_error_js_1.NocError && error.statusCode === 403;
        return buildEmptyDiagnostics(organizationId, windowHours, {
            available: false,
            forbidden,
            error: error instanceof app_error_js_1.NocError ? error.message : "No se pudieron consultar detalles de conversaciones de voz."
        });
    }
    // Gather Edge, Trunk, Outbound Routes, Site Number Plans & User directory context (cached, graceful if 403)
    const [edgesRes, trunksRes, userNamesRes, outboundRoutesRes, sitePlansRes] = await Promise.allSettled([
        (0, genesys_monitoring_service_js_1.getRealEdges)(organizationId, signal),
        (0, genesys_trunk_service_js_1.listGenesysTrunksWithSrtp)(organizationId, undefined, signal),
        loadUserNamesDirectory(organizationId, signal),
        loadOutboundRoutesCached(organizationId, signal),
        loadSiteNumberPlansCached(organizationId, signal)
    ]);
    const edgesList = edgesRes.status === "fulfilled" ? edgesRes.value : [];
    const trunksList = trunksRes.status === "fulfilled" ? trunksRes.value : [];
    const userNamesById = userNamesRes.status === "fulfilled" ? userNamesRes.value : new Map();
    const outboundRoutes = outboundRoutesRes.status === "fulfilled" ? outboundRoutesRes.value : [];
    const sitePlans = sitePlansRes.status === "fulfilled" ? sitePlansRes.value : [];
    const edgeNameById = new Map();
    for (const edge of edgesList) {
        if (edge.id)
            edgeNameById.set(edge.id, edge.name);
    }
    const agentAcc = createLegAccumulator("Tramo Agente (WebRTC / Estación)");
    const externalAcc = createLegAccumulator("Tramo Externo (Carrier / Troncal)");
    const pddValuesMs = [];
    let endedVoiceSessions = 0;
    let connectedCalls = 0;
    let shortDropsCount = 0;
    let zeroRtpCallsCount = 0;
    const disconnectCounts = new Map();
    const errorCodeCounts = new Map();
    const agentMap = new Map();
    const edgeMap = new Map();
    const edgeActiveMap = new Map();
    const incidentSamples = [];
    const seenIncidentIds = new Set();
    const externalCallRecords = [];
    const activeRecords = [];
    let activeVoiceInbound = 0;
    let activeVoiceOutbound = 0;
    const activeVoiceTruncated = activeTotalHits !== null
        ? activeTotalHits > activeConversations.length
        : activeConversations.length === pageSize * maxActivePages;
    for (const conv of activeConversations) {
        if (conv.conversationEnd != null)
            continue;
        const convId = conv.conversationId ?? "";
        const hasActiveVoice = (conv.participants ?? []).some((p) => (p.sessions ?? []).some((s) => s.mediaType === "voice" && (s.segments ?? []).some((seg) => seg.segmentEnd == null)));
        if (!hasActiveVoice)
            continue;
        const dir = conv.originatingDirection === "outbound" ? "outbound" : "inbound";
        if (conv.originatingDirection === "outbound")
            activeVoiceOutbound++;
        else if (conv.originatingDirection === "inbound")
            activeVoiceInbound++;
        let extDnis = "";
        let extAni = "";
        let extDir = dir;
        let hasExternal = false;
        const activeEdgeIds = new Set();
        for (const p of conv.participants ?? []) {
            const purpose = (p.purpose ?? "").toLowerCase();
            const isExt = purpose === "external" || purpose === "customer";
            for (const s of p.sessions ?? []) {
                if (s.mediaType !== "voice")
                    continue;
                const isSessActive = (s.segments ?? []).some((seg) => seg.segmentEnd == null);
                if (isSessActive && s.edgeId) {
                    activeEdgeIds.add(s.edgeId);
                }
                if (isExt) {
                    hasExternal = true;
                    const rawDnis = (s.sessionDnis ?? s.dnis ?? "").trim();
                    if (rawDnis && !extDnis)
                        extDnis = rawDnis.replace(/^tel:/i, "");
                    const rawAni = (s.ani ?? "").trim();
                    if (rawAni && !extAni)
                        extAni = rawAni.replace(/^tel:/i, "");
                    if (s.direction === "outbound")
                        extDir = "outbound";
                }
            }
        }
        for (const eid of activeEdgeIds) {
            edgeActiveMap.set(eid, (edgeActiveMap.get(eid) ?? 0) + 1);
        }
        if (hasExternal && convId) {
            activeRecords.push({
                conversationId: convId,
                start: conv.conversationStart ?? null,
                end: null,
                direction: extDir,
                dnis: extDnis || "Sin DNIS",
                ani: extAni,
                mosMin: null,
                receivedPackets: 0,
                discardedPackets: 0,
                isShortDrop: false,
                isTransportFail: false
            });
        }
    }
    const activeVoiceTotal = activeVoiceInbound + activeVoiceOutbound;
    for (const conv of conversations) {
        const convId = conv.conversationId ?? "";
        const convCompleted = conv.conversationEnd != null;
        let convInteractMs = 0;
        let convHasInteract = false;
        let convHasEndedZeroRtp = false;
        let convExtDnis = "";
        let convExtAni = "";
        let convExtDir = conv.originatingDirection === "outbound" ? "outbound" : "inbound";
        let convExtMosMin = null;
        let convExtRecv = 0;
        let convExtDisc = 0;
        let convExtTransportFail = false;
        let convHasExternalVoice = false;
        for (const participant of conv.participants ?? []) {
            const purpose = (participant.purpose ?? "").toLowerCase();
            const isAgentLeg = purpose === "agent" || purpose === "user";
            const isExternalLeg = purpose === "external" || purpose === "customer";
            const targetAcc = isAgentLeg ? agentAcc : isExternalLeg ? externalAcc : null;
            const resolvedAgentName = participant.userId
                ? (userNamesById.get(participant.userId) ?? participant.participantName?.trim() ?? participant.userId)
                : (participant.participantName?.trim() ?? null);
            for (const session of participant.sessions ?? []) {
                if (session.mediaType !== "voice")
                    continue;
                const segments = session.segments ?? [];
                let firstContactMs = null;
                let firstDialStartMs = null;
                let sessionInteractDurationMs = 0;
                let sessionInteractEnded = false;
                let sessionHasEnded = false;
                let sessionDisconnectType = null;
                let sessionErrorCode = null;
                for (const seg of segments) {
                    const segType = (seg.segmentType ?? "").toLowerCase();
                    const segStart = seg.segmentStart ? Date.parse(seg.segmentStart) : NaN;
                    const segEnd = seg.segmentEnd ? Date.parse(seg.segmentEnd) : NaN;
                    if (segEnd && !Number.isNaN(segEnd)) {
                        sessionHasEnded = true;
                    }
                    if (segType === "contacting" && !Number.isNaN(segStart) && firstContactMs === null) {
                        firstContactMs = segStart;
                    }
                    if ((segType === "dialing" || segType === "alerting") && !Number.isNaN(segStart) && firstDialStartMs === null) {
                        firstDialStartMs = segStart;
                    }
                    // Inbound SIP/Edge initial setup segment duration (excludes human ring wait)
                    if (segType === "system" && isExternalLeg && !Number.isNaN(segStart) && !Number.isNaN(segEnd) && segEnd >= segStart) {
                        const sysSetup = segEnd - segStart;
                        if (sysSetup <= 15_000)
                            pddValuesMs.push(sysSetup);
                    }
                    if (segType === "interact") {
                        convHasInteract = true;
                        if (!Number.isNaN(segStart) && !Number.isNaN(segEnd) && segEnd >= segStart) {
                            sessionInteractEnded = true;
                            const dur = segEnd - segStart;
                            sessionInteractDurationMs += dur;
                            convInteractMs += dur;
                        }
                    }
                    if (seg.disconnectType) {
                        const dt = seg.disconnectType;
                        sessionDisconnectType = dt;
                        disconnectCounts.set(dt, (disconnectCounts.get(dt) ?? 0) + 1);
                    }
                    const errPieces = [];
                    if (typeof seg.sipResponseCode === "number" && seg.sipResponseCode >= 400) {
                        errPieces.push(`SIP ${seg.sipResponseCode}`);
                    }
                    if (typeof seg.q850ResponseCode === "number" && seg.q850ResponseCode > 0) {
                        errPieces.push(`Q.850 ${seg.q850ResponseCode}`);
                    }
                    if (typeof seg.errorCode === "string" && seg.errorCode.trim()) {
                        errPieces.push(seg.errorCode.trim());
                    }
                    for (const code of errPieces) {
                        sessionErrorCode = sessionErrorCode ?? code;
                        errorCodeCounts.set(code, (errorCodeCounts.get(code) ?? 0) + 1);
                    }
                }
                if (sessionHasEnded)
                    endedVoiceSessions++;
                // Outbound signaling setup delay (contacting -> dialing, before customer phone rings)
                if (firstContactMs !== null && firstDialStartMs !== null && firstDialStartMs >= firstContactMs) {
                    const setupDelay = firstDialStartMs - firstContactMs;
                    if (setupDelay <= 15_000)
                        pddValuesMs.push(setupDelay);
                }
                // Media endpoint stats for this session
                const stats = session.mediaEndpointStats ?? [];
                let sessMosMin = null;
                let sessLatMax = null;
                let sessRecv = 0;
                let sessDisc = 0;
                let sessHasAnyStats = false;
                for (const stat of stats) {
                    sessHasAnyStats = true;
                    if (typeof stat.minMos === "number" && stat.minMos > 0) {
                        sessMosMin = sessMosMin === null ? stat.minMos : Math.min(sessMosMin, stat.minMos);
                        targetAcc?.mosValues.push(stat.minMos);
                    }
                    if (typeof stat.maxLatencyMs === "number" && stat.maxLatencyMs >= 0) {
                        sessLatMax = sessLatMax === null ? stat.maxLatencyMs : Math.max(sessLatMax, stat.maxLatencyMs);
                        targetAcc?.latencyValues.push(stat.maxLatencyMs);
                    }
                    if (typeof stat.receivedPackets === "number" && stat.receivedPackets >= 0) {
                        sessRecv += stat.receivedPackets;
                        if (targetAcc)
                            targetAcc.receivedPackets += stat.receivedPackets;
                    }
                    if (typeof stat.discardedPackets === "number" && stat.discardedPackets >= 0) {
                        sessDisc += stat.discardedPackets;
                        if (targetAcc)
                            targetAcc.discardedPackets += stat.discardedPackets;
                    }
                    if (targetAcc) {
                        if (typeof stat.invalidPackets === "number" && stat.invalidPackets >= 0) {
                            targetAcc.invalidPackets += stat.invalidPackets;
                        }
                        if (typeof stat.underrunPackets === "number" && stat.underrunPackets >= 0) {
                            targetAcc.underrunPackets += stat.underrunPackets;
                        }
                        if (typeof stat.overrunPackets === "number" && stat.overrunPackets >= 0) {
                            targetAcc.overrunPackets += stat.overrunPackets;
                        }
                    }
                }
                const zeroRtp = convCompleted &&
                    (isAgentLeg || isExternalLeg) &&
                    sessionInteractEnded &&
                    sessionInteractDurationMs >= 3000 &&
                    (!sessHasAnyStats || sessRecv === 0);
                if (zeroRtp) {
                    if (targetAcc)
                        targetAcc.zeroRtpSessions++;
                    convHasEndedZeroRtp = true;
                }
                if (targetAcc && (sessHasAnyStats || zeroRtp)) {
                    targetAcc.sampleSessions++;
                }
                const sessLossPct = sessRecv + sessDisc > 0 ? round((sessDisc / (sessRecv + sessDisc)) * 100, 2) : null;
                const isTransportFail = sessionDisconnectType === "transportFailure";
                const isErrorDisconnect = sessionDisconnectType === "error";
                const isDegradedSession = isTransportFail ||
                    isErrorDisconnect ||
                    zeroRtp ||
                    (sessMosMin !== null && sessMosMin < 3.6) ||
                    (sessLatMax !== null && sessLatMax > 250) ||
                    (sessLossPct !== null && sessLossPct > 2);
                // Agent correlation
                if (isAgentLeg && participant.userId && (sessHasAnyStats || isTransportFail || isErrorDisconnect)) {
                    const agg = agentMap.get(participant.userId) ?? {
                        userId: participant.userId,
                        name: resolvedAgentName ?? participant.userId,
                        sessions: 0,
                        degradedSessions: 0,
                        mosValues: [],
                        receivedPackets: 0,
                        discardedPackets: 0,
                        latencyMaxMs: null,
                        transportFailures: 0,
                        sampleConversationId: convId
                    };
                    agg.sessions++;
                    if (isDegradedSession) {
                        agg.degradedSessions++;
                        if (convId)
                            agg.sampleConversationId = convId;
                    }
                    if (sessMosMin !== null)
                        agg.mosValues.push(sessMosMin);
                    agg.receivedPackets += sessRecv;
                    agg.discardedPackets += sessDisc;
                    if (sessLatMax !== null) {
                        agg.latencyMaxMs = agg.latencyMaxMs === null ? sessLatMax : Math.max(agg.latencyMaxMs, sessLatMax);
                    }
                    if (isTransportFail)
                        agg.transportFailures++;
                    agentMap.set(participant.userId, agg);
                }
                // Edge correlation
                if (session.edgeId) {
                    const edgeAgg = edgeMap.get(session.edgeId) ?? {
                        edgeId: session.edgeId,
                        sessions: 0,
                        mosValues: [],
                        receivedPackets: 0,
                        discardedPackets: 0,
                        transportFailures: 0,
                        errorDisconnects: 0
                    };
                    edgeAgg.sessions++;
                    if (sessMosMin !== null)
                        edgeAgg.mosValues.push(sessMosMin);
                    edgeAgg.receivedPackets += sessRecv;
                    edgeAgg.discardedPackets += sessDisc;
                    if (isTransportFail)
                        edgeAgg.transportFailures++;
                    if (isErrorDisconnect)
                        edgeAgg.errorDisconnects++;
                    edgeMap.set(session.edgeId, edgeAgg);
                }
                // Incident sample capture
                if (isDegradedSession && convId && !seenIncidentIds.has(`${convId}:${purpose}`) && incidentSamples.length < 12) {
                    seenIncidentIds.add(`${convId}:${purpose}`);
                    let reason = "Degradación RTP";
                    let severity = "Advertencia";
                    if (isTransportFail) {
                        reason = "Fallo de transporte (transportFailure)";
                        severity = "Crítica";
                    }
                    else if (zeroRtp) {
                        reason = "Llamada conectada sin paquetes RTP (posible bloqueo UDP/NAT)";
                        severity = "Crítica";
                    }
                    else if (sessMosMin !== null && sessMosMin < 3.6) {
                        reason = `MOS crítico (${round(sessMosMin, 2)})`;
                        severity = "Crítica";
                    }
                    else if (sessLossPct !== null && sessLossPct > 3) {
                        reason = `Pérdida RTP alta (${sessLossPct}%)`;
                        severity = "Crítica";
                    }
                    else if (sessLatMax !== null && sessLatMax > 300) {
                        reason = `Latencia elevada (${Math.round(sessLatMax)} ms)`;
                        severity = "Crítica";
                    }
                    else if (isErrorDisconnect) {
                        reason = `Desconexión por error (${sessionErrorCode ?? "error"})`;
                    }
                    incidentSamples.push({
                        conversationId: convId,
                        time: conv.conversationStart ?? null,
                        direction: conv.originatingDirection ?? session.direction ?? null,
                        leg: isAgentLeg ? "agent" : isExternalLeg ? "external" : "mixed",
                        reason,
                        severity,
                        mos: sessMosMin !== null ? round(sessMosMin, 2) : null,
                        latencyMs: sessLatMax !== null ? Math.round(sessLatMax) : null,
                        packetLossPercent: sessLossPct,
                        disconnectType: sessionDisconnectType,
                        errorCode: sessionErrorCode,
                        edgeName: session.edgeId ? (edgeNameById.get(session.edgeId) ?? session.edgeId) : null,
                        agentName: isAgentLeg ? resolvedAgentName : null
                    });
                }
                if (isExternalLeg) {
                    convHasExternalVoice = true;
                    const rawDnis = (session.sessionDnis ?? session.dnis ?? "").trim();
                    if (rawDnis && !convExtDnis)
                        convExtDnis = rawDnis.replace(/^tel:/i, "");
                    const rawAni = (session.ani ?? "").trim();
                    if (rawAni && !convExtAni)
                        convExtAni = rawAni.replace(/^tel:/i, "");
                    if (session.direction === "outbound")
                        convExtDir = "outbound";
                    if (sessMosMin !== null) {
                        convExtMosMin = convExtMosMin === null ? sessMosMin : Math.min(convExtMosMin, sessMosMin);
                    }
                    convExtRecv += sessRecv;
                    convExtDisc += sessDisc;
                    if (isTransportFail)
                        convExtTransportFail = true;
                }
            }
        }
        const isShortDrop = convHasInteract && conv.conversationEnd != null && convInteractMs > 0 && convInteractMs <= 10_000;
        if (convHasInteract && conv.conversationEnd != null) {
            connectedCalls++;
            if (isShortDrop) {
                shortDropsCount++;
            }
        }
        if (convHasEndedZeroRtp) {
            zeroRtpCallsCount++;
        }
        if (convHasExternalVoice && convId) {
            externalCallRecords.push({
                conversationId: convId,
                start: conv.conversationStart ?? null,
                end: conv.conversationEnd ?? null,
                direction: convExtDir,
                dnis: convExtDnis || "Sin DNIS",
                ani: convExtAni,
                mosMin: convExtMosMin,
                receivedPackets: convExtRecv,
                discardedPackets: convExtDisc,
                isShortDrop,
                isTransportFail: convExtTransportFail
            });
        }
    }
    const agentLeg = finalizeLeg(agentAcc);
    const externalLeg = finalizeLeg(externalAcc);
    const pddAvgMs = pddValuesMs.length > 0
        ? Math.round(pddValuesMs.reduce((a, b) => a + b, 0) / pddValuesMs.length)
        : null;
    const pddP95Raw = percentile(pddValuesMs, 95);
    const pddP95Ms = pddP95Raw !== null ? Math.round(pddP95Raw) : null;
    const totalDisconnects = [...disconnectCounts.values()].reduce((a, b) => a + b, 0);
    const transportFailureCount = disconnectCounts.get("transportFailure") ?? 0;
    const errorDisconnectCount = disconnectCounts.get("error") ?? 0;
    const peerDisconnectCount = disconnectCounts.get("peer") ?? 0;
    const disconnectBreakdown = [...disconnectCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([type, count]) => ({
        type,
        count,
        percent: totalDisconnects > 0 ? round((count / totalDisconnects) * 100, 1) : 0
    }));
    const errorCodes = [...errorCodeCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([code, count]) => ({ code, count }));
    const signaling = {
        totalConversations: conversations.length,
        endedVoiceSessions,
        pddSamples: pddValuesMs.length,
        pddAvgMs,
        pddP95Ms,
        pddStatus: resolvePddStatus(pddP95Ms, pddAvgMs),
        connectedCalls,
        shortDropsCount,
        shortDropsPercent: connectedCalls > 0 ? round((shortDropsCount / connectedCalls) * 100, 1) : null,
        zeroRtpCallsCount,
        zeroRtpCallsPercent: connectedCalls > 0 ? round((zeroRtpCallsCount / connectedCalls) * 100, 1) : null,
        transportFailureCount,
        transportFailurePercent: totalDisconnects > 0 ? round((transportFailureCount / totalDisconnects) * 100, 1) : null,
        errorDisconnectCount,
        peerDisconnectCount,
        disconnectBreakdown,
        errorCodes
    };
    const affectedAgents = [...agentMap.values()]
        .filter((a) => a.degradedSessions > 0)
        .sort((a, b) => b.degradedSessions - a.degradedSessions || b.transportFailures - a.transportFailures)
        .slice(0, 8)
        .map((a) => {
        const tot = a.receivedPackets + a.discardedPackets;
        return {
            userId: a.userId,
            name: a.name,
            sessions: a.sessions,
            degradedSessions: a.degradedSessions,
            mosAvg: a.mosValues.length > 0 ? round(a.mosValues.reduce((x, y) => x + y, 0) / a.mosValues.length, 2) : null,
            packetLossPercent: tot > 0 ? round((a.discardedPackets / tot) * 100, 2) : null,
            latencyMaxMs: a.latencyMaxMs !== null ? Math.round(a.latencyMaxMs) : null,
            transportFailures: a.transportFailures,
            sampleConversationId: a.sampleConversationId
        };
    });
    for (const [eid] of edgeActiveMap) {
        if (!edgeMap.has(eid)) {
            edgeMap.set(eid, {
                edgeId: eid,
                sessions: 0,
                mosValues: [],
                receivedPackets: 0,
                discardedPackets: 0,
                transportFailures: 0,
                errorDisconnects: 0
            });
        }
    }
    const edgeMediaHealth = [...edgeMap.values()]
        .sort((a, b) => (edgeActiveMap.get(b.edgeId) ?? 0) - (edgeActiveMap.get(a.edgeId) ?? 0) ||
        b.transportFailures + b.errorDisconnects - (a.transportFailures + a.errorDisconnects) ||
        b.sessions - a.sessions)
        .map((e) => {
        const tot = e.receivedPackets + e.discardedPackets;
        const lossPct = tot > 0 ? round((e.discardedPackets / tot) * 100, 2) : null;
        const mosAvg = e.mosValues.length > 0 ? round(e.mosValues.reduce((x, y) => x + y, 0) / e.mosValues.length, 2) : null;
        const baseStatus = evaluateMediaStatus(mosAvg, null, lossPct, e.sessions);
        const status = e.transportFailures >= 3 || baseStatus === "Crítico"
            ? "Crítico"
            : e.transportFailures > 0 || baseStatus === "Degradado"
                ? "Degradado"
                : baseStatus;
        return {
            edgeId: e.edgeId,
            edgeName: edgeNameById.get(e.edgeId) ?? e.edgeId,
            activeSessions: edgeActiveMap.get(e.edgeId) ?? 0,
            sessions: e.sessions,
            mosAvg,
            packetLossPercent: lossPct,
            transportFailures: e.transportFailures,
            errorDisconnects: e.errorDisconnects,
            status
        };
    });
    const isolation = computeIsolationVerdict({
        conversationsCount: conversations.length,
        agentLeg,
        externalLeg,
        signaling,
        affectedAgents,
        edges: edgesList,
        trunks: trunksList
    });
    const externalTrunks = trunksList.filter((t) => t.trunkType === "EXTERNAL");
    const trunkTraffic = await resolveTrunkTraffic({
        organizationId,
        activeRecords,
        records: externalCallRecords,
        externalTrunks,
        outboundRoutes,
        sitePlans,
        signal
    });
    // When BYOC Cloud sessions omit session.edgeId, attribute Site RTP/traffic via trunk->site mapping
    if (edgeMediaHealth.length === 0 && trunkTraffic.length > 0) {
        const bySite = new Map();
        for (const tt of trunkTraffic) {
            if (!tt.siteName || (tt.totalCalls === 0 && tt.activeTotal === 0))
                continue;
            const cur = bySite.get(tt.siteName) ?? {
                activeSessions: 0,
                sessions: 0,
                mosWeighted: 0,
                mosWeight: 0,
                lossWeighted: 0,
                lossWeight: 0,
                tf: 0
            };
            cur.activeSessions += tt.activeTotal;
            cur.sessions += tt.totalCalls;
            if (tt.mosAvg !== null && tt.totalCalls > 0) {
                cur.mosWeighted += tt.mosAvg * tt.totalCalls;
                cur.mosWeight += tt.totalCalls;
            }
            if (tt.packetLossPercent !== null && tt.totalCalls > 0) {
                cur.lossWeighted += tt.packetLossPercent * tt.totalCalls;
                cur.lossWeight += tt.totalCalls;
            }
            cur.tf += tt.transportFailures;
            bySite.set(tt.siteName, cur);
        }
        for (const edge of edgesList) {
            const siteKey = edge.name.replace(/^Site:\s*/i, "");
            const siteAgg = bySite.get(siteKey);
            if (!siteAgg || (siteAgg.sessions === 0 && siteAgg.activeSessions === 0))
                continue;
            const mosAvg = siteAgg.mosWeight > 0 ? round(siteAgg.mosWeighted / siteAgg.mosWeight, 2) : null;
            const lossPct = siteAgg.lossWeight > 0 ? round(siteAgg.lossWeighted / siteAgg.lossWeight, 2) : null;
            edgeMediaHealth.push({
                edgeId: edge.id ?? edge.name,
                edgeName: edge.name,
                activeSessions: siteAgg.activeSessions,
                sessions: siteAgg.sessions,
                mosAvg,
                packetLossPercent: lossPct,
                transportFailures: siteAgg.tf,
                errorDisconnects: 0,
                status: evaluateMediaStatus(mosAvg, null, lossPct, siteAgg.sessions)
            });
        }
    }
    const truncated = totalHits !== null ? totalHits > conversations.length : conversations.length === pageSize * maxPages;
    return {
        organizationId: orgKey,
        generatedAt: now.toISOString(),
        windowHours,
        available: true,
        forbidden: false,
        error: null,
        note: "Genesys Analytics mediaEndpointStats no expone jitterMs nativo; usa maxLatencyMs, minMos, packetLoss, invalid/underrun/overrun packets y correlación por tramo.",
        activeVoiceTotal,
        activeVoiceInbound,
        activeVoiceOutbound,
        activeVoiceTruncated,
        sampledConversations: conversations.length,
        totalHits,
        truncated,
        agentLeg,
        externalLeg,
        signaling,
        affectedAgents,
        edgeMediaHealth,
        trunkTraffic,
        incidentSamples: incidentSamples.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "Crítica" ? -1 : 1)),
        isolation
    };
}
function normalizeHostList(items) {
    return items
        .map((item) => item.trim().toLowerCase().replace(/\/\d+$/, "").replace(/:\d+$/, ""))
        .filter(Boolean);
}
function matchTrunkFromTracePackets(packets, externalTrunks) {
    const ruriDomains = packets
        .map((p) => (typeof p.ruriDomain === "string" ? p.ruriDomain.trim().toLowerCase() : ""))
        .filter(Boolean);
    const callIdHosts = packets
        .map((p) => {
        const cid = typeof p.callid === "string" ? p.callid.trim() : "";
        const atIdx = cid.lastIndexOf("@");
        return atIdx > -1 ? cid.slice(atIdx + 1).toLowerCase().replace(/:\d+$/, "") : "";
    })
        .filter(Boolean);
    // Pass 1: exact BYOC termination URI prefix (e.g. SHDProduccion.byoc.usw2.pure.cloud / bancaribepdn.byoc...)
    for (const trunk of externalTrunks) {
        const uri = trunk.inboundTerminationUri?.trim().toLowerCase();
        const outFqdn = trunk.terminationFqdn?.trim().toLowerCase();
        for (const dom of ruriDomains) {
            const bareDom = dom.replace(/:\d+$/, "");
            if (uri && (bareDom === uri || bareDom.startsWith(`${uri}.`))) {
                return trunk;
            }
            if (outFqdn && (bareDom === outFqdn || bareDom.includes(outFqdn))) {
                return trunk;
            }
        }
    }
    // Pass 2: exact SBC IP / Proxy host / FQDN match
    const traceHosts = new Set([...ruriDomains.map((d) => d.replace(/:\d+$/, "")), ...callIdHosts]);
    for (const trunk of externalTrunks) {
        const hosts = new Set([
            ...normalizeHostList(trunk.aclAllowIps),
            ...normalizeHostList(trunk.sipServers)
        ]);
        for (const h of traceHosts) {
            if (hosts.has(h))
                return trunk;
        }
    }
    return null;
}
function resolveByNumberPlanOrRoute(params) {
    const { direction, dnis, ani, externalTrunks, outboundRoutes, sitePlans } = params;
    const enabledTrunks = externalTrunks.filter((t) => t.enabled);
    const enabledById = new Map(enabledTrunks.map((t) => [t.trunkId, t]));
    const trunksBySiteId = new Map();
    for (const t of enabledTrunks) {
        if (!t.siteId)
            continue;
        const list = trunksBySiteId.get(t.siteId) ?? [];
        list.push(t);
        trunksBySiteId.set(t.siteId, list);
    }
    for (const route of outboundRoutes) {
        if (!route.enabled || !route.siteId || !sitePlans.some((sp) => sp.siteId === route.siteId))
            continue;
        for (const trunkId of route.externalTrunkBaseIds) {
            const trunk = enabledById.get(trunkId);
            if (!trunk)
                continue;
            const existing = trunksBySiteId.get(route.siteId) ?? [];
            if (!existing.some((x) => x.trunkId === trunk.trunkId)) {
                existing.push(trunk);
                trunksBySiteId.set(route.siteId, existing);
            }
        }
    }
    // Map unique countryPrefix -> siteId when each site represents a distinct country/carrier prefix
    const sitesByPrefix = new Map();
    for (const sp of sitePlans) {
        if (!sp.countryPrefix)
            continue;
        if (!(trunksBySiteId.get(sp.siteId)?.length))
            continue;
        const list = sitesByPrefix.get(sp.countryPrefix) ?? [];
        list.push(sp);
        sitesByPrefix.set(sp.countryPrefix, list);
    }
    const dnisDigits = normalizeDigits(dnis);
    const aniDigits = normalizeDigits(ani);
    const aniPrefix = inferCountryPrefixFromDigits(aniDigits);
    if (direction === "inbound") {
        // 1) Exact Inbound NumberPlan range/number match per Site
        if (dnisDigits) {
            const matchedSites = [];
            for (const sp of sitePlans) {
                if (!(trunksBySiteId.get(sp.siteId)?.length))
                    continue;
                const exactHit = sp.inboundExactNumbers.has(dnisDigits);
                const rangeHit = sp.inboundRanges.some((r) => dnisDigits.length === r.start.length &&
                    dnisDigits >= r.start &&
                    dnisDigits <= r.end);
                if (exactHit || rangeHit)
                    matchedSites.push(sp);
            }
            if (matchedSites.length === 1) {
                const siteTrunks = trunksBySiteId.get(matchedSites[0].siteId) ?? [];
                if (siteTrunks.length === 1) {
                    return { trunkId: siteTrunks[0].trunkId, method: "Plan de Numeración" };
                }
            }
            // 2) Country prefix match when Sites with enabled trunks map uniquely by country code (+506 vs +507, etc.)
            const dnisPrefix = inferCountryPrefixFromDigits(dnisDigits);
            if (dnisPrefix) {
                const prefixSites = sitesByPrefix.get(dnisPrefix) ?? [];
                if (prefixSites.length === 1) {
                    const siteTrunks = trunksBySiteId.get(prefixSites[0].siteId) ?? [];
                    if (siteTrunks.length === 1) {
                        return { trunkId: siteTrunks[0].trunkId, method: "Plan de Numeración" };
                    }
                }
            }
        }
    }
    else {
        // Outbound: match NumberPlan classification regexes + OutboundRoutes
        const enabledRoutes = outboundRoutes.filter((r) => r.enabled);
        const matchingRoutes = [];
        for (const route of enabledRoutes) {
            const sp = route.siteId ? sitePlans.find((s) => s.siteId === route.siteId) : undefined;
            if (!sp)
                continue;
            if (dnisDigits) {
                const matchedClassifications = new Set();
                for (const pat of sp.outboundPatterns) {
                    if (pat.regex.test(dnisDigits) || (dnis && pat.regex.test(dnis))) {
                        matchedClassifications.add(pat.classification.toLowerCase());
                    }
                }
                if (matchedClassifications.size > 0) {
                    const hits = route.classificationTypes.some((c) => matchedClassifications.has(c.toLowerCase()));
                    if (hits) {
                        matchingRoutes.push(route);
                    }
                }
            }
        }
        // Narrow down by caller ANI site if available (e.g. +50622128298 -> Oficinas BCT)
        const candidateRoutes = matchingRoutes.length > 0 ? matchingRoutes : enabledRoutes;
        const aniSiteIds = new Set(aniDigits
            ? sitePlans
                .filter((sp) => sp.callerIdDigits === aniDigits ||
                sp.inboundExactNumbers.has(aniDigits) ||
                (aniPrefix && (sitesByPrefix.get(aniPrefix)?.length ?? 0) === 1 && sp.countryPrefix === aniPrefix))
                .map((sp) => sp.siteId)
            : []);
        const aniScopedRoutes = aniSiteIds.size > 0
            ? candidateRoutes.filter((r) => r.siteId && aniSiteIds.has(r.siteId))
            : candidateRoutes;
        const effectiveRoutes = aniScopedRoutes.length > 0 ? aniScopedRoutes : candidateRoutes;
        const candidateTrunkIds = [
            ...new Set(effectiveRoutes
                .flatMap((r) => r.externalTrunkBaseIds)
                .filter((id) => enabledById.has(id)))
        ];
        if (candidateTrunkIds.length === 1) {
            return { trunkId: candidateTrunkIds[0], method: "Ruta Saliente" };
        }
        if (matchingRoutes.length > 0 && candidateTrunkIds.length > 1) {
            // Multiple routes matched without ANI disambiguation -> pick first matching enabled trunk
            return { trunkId: candidateTrunkIds[0], method: "Ruta Saliente" };
        }
    }
    // Fallback when org has only one enabled external trunk
    if (enabledTrunks.length === 1) {
        return { trunkId: enabledTrunks[0].trunkId, method: "Única troncal" };
    }
    return null;
}
const METHOD_PRIORITY = {
    "Traza SIP (Exacta)": 5,
    "Métricas Edge": 4,
    "Plan de Numeración": 3,
    "Ruta Saliente": 2,
    "Única troncal": 1,
    "Sin tráfico detectado": 0
};
async function resolveTrunkTraffic(params) {
    const { organizationId, activeRecords, records, externalTrunks, outboundRoutes, sitePlans, signal } = params;
    const orgKey = typeof organizationId === "string" ? organizationId : organizationId.id;
    if (externalTrunks.length === 0)
        return [];
    const routeKeyOf = (rec) => {
        const aniPref = inferCountryPrefixFromDigits(normalizeDigits(rec.ani)) ?? "";
        return `${rec.direction}|${rec.dnis}|${aniPref}`;
    };
    // Group both active (priority) and historical records by routeKey to probe uncached SIP routes once
    const groupMap = new Map();
    for (const rec of activeRecords) {
        const key = routeKeyOf(rec);
        const entry = groupMap.get(key) ?? { weight: 0, samples: [] };
        entry.weight += 1000; // strongly prioritize active routes for SIP trace lookup
        entry.samples.push(rec);
        groupMap.set(key, entry);
    }
    for (const rec of records) {
        const key = routeKeyOf(rec);
        const entry = groupMap.get(key) ?? { weight: 0, samples: [] };
        entry.weight += 1;
        entry.samples.push(rec);
        groupMap.set(key, entry);
    }
    const routeResolution = new Map();
    const nowMs = Date.now();
    const uncachedGroups = [];
    for (const [key, entry] of [...groupMap.entries()].sort((a, b) => b[1].weight - a[1].weight)) {
        const cached = routeTrunkCache.get(`${orgKey}|${key}`);
        if (cached && cached.expiresAt > nowMs) {
            routeResolution.set(key, { trunkId: cached.trunkId, method: cached.method });
        }
        else if (uncachedGroups.length < 10) {
            uncachedGroups.push([key, entry.samples]);
        }
    }
    // Probe SIP traces for uncached groups unless siptraces recently returned 403 for this org
    let sipForbidden = (siptraceForbiddenUntil.get(orgKey) ?? 0) > nowMs;
    if (!sipForbidden && uncachedGroups.length > 0) {
        let cursor = 0;
        const workers = Array.from({ length: Math.min(5, uncachedGroups.length) }, async () => {
            while (cursor < uncachedGroups.length && !sipForbidden) {
                const item = uncachedGroups[cursor++];
                if (!item)
                    continue;
                const [key, groupRecs] = item;
                for (const sample of groupRecs.slice(0, 2)) {
                    if (sipForbidden)
                        break;
                    try {
                        const baseStart = sample.start ? Date.parse(sample.start) : Date.now() - 3600_000;
                        const baseEnd = sample.end ? Date.parse(sample.end) : Date.now();
                        const dateStart = new Date(baseStart - 60_000).toISOString();
                        const dateEnd = new Date(baseEnd + 60_000).toISOString();
                        const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/telephony/siptraces?conversationId=${encodeURIComponent(sample.conversationId)}&dateStart=${encodeURIComponent(dateStart)}&dateEnd=${encodeURIComponent(dateEnd)}`, { signal });
                        const matched = matchTrunkFromTracePackets(res.data ?? [], externalTrunks);
                        if (matched) {
                            const resolved = { trunkId: matched.trunkId, method: "Traza SIP (Exacta)" };
                            routeResolution.set(key, resolved);
                            if (routeTrunkCache.size >= 1500)
                                routeTrunkCache.clear();
                            routeTrunkCache.set(`${orgKey}|${key}`, {
                                expiresAt: Date.now() + ROUTE_TRUNK_CACHE_TTL_MS,
                                ...resolved
                            });
                            break;
                        }
                    }
                    catch (error) {
                        if (error instanceof app_error_js_1.NocError && (error.statusCode === 401 || error.statusCode === 429 || error.statusCode === 499)) {
                            throw error;
                        }
                        if (error instanceof app_error_js_1.NocError && error.statusCode === 403) {
                            sipForbidden = true;
                            siptraceForbiddenUntil.set(orgKey, Date.now() + SIPTRACE_FORBIDDEN_TTL_MS);
                            break;
                        }
                    }
                }
            }
        });
        await Promise.all(workers);
    }
    const aggByTrunkId = new Map();
    for (const trunk of externalTrunks) {
        aggByTrunkId.set(trunk.trunkId, {
            activeInbound: 0,
            activeOutbound: 0,
            activeDnisCounts: new Map(),
            inboundCalls: 0,
            outboundCalls: 0,
            mosValues: [],
            receivedPackets: 0,
            discardedPackets: 0,
            shortDropsCount: 0,
            transportFailures: 0,
            dnisCounts: new Map(),
            method: "Sin tráfico detectado"
        });
    }
    const resolveRecord = (rec) => {
        const key = routeKeyOf(rec);
        let resolved = routeResolution.get(key) ?? null;
        if (!resolved) {
            resolved = resolveByNumberPlanOrRoute({
                direction: rec.direction,
                dnis: rec.dnis,
                ani: rec.ani,
                externalTrunks,
                outboundRoutes,
                sitePlans
            });
            if (resolved) {
                routeResolution.set(key, resolved);
            }
        }
        return resolved;
    };
    const hasEdgeLiveMetrics = externalTrunks.some((t) => t.inboundCalls !== null || t.outboundCalls !== null);
    if (hasEdgeLiveMetrics) {
        for (const trunk of externalTrunks) {
            const agg = aggByTrunkId.get(trunk.trunkId);
            if (!agg)
                continue;
            if (trunk.inboundCalls !== null || trunk.outboundCalls !== null) {
                agg.activeInbound = trunk.inboundCalls ?? 0;
                agg.activeOutbound = trunk.outboundCalls ?? 0;
                if (agg.activeInbound + agg.activeOutbound > 0) {
                    agg.method = "Métricas Edge";
                }
            }
        }
    }
    else {
        for (const rec of activeRecords) {
            const resolved = resolveRecord(rec);
            if (!resolved)
                continue;
            const agg = aggByTrunkId.get(resolved.trunkId);
            if (!agg)
                continue;
            if (rec.direction === "outbound")
                agg.activeOutbound++;
            else
                agg.activeInbound++;
            if (rec.dnis && rec.dnis !== "Sin DNIS") {
                agg.activeDnisCounts.set(rec.dnis, (agg.activeDnisCounts.get(rec.dnis) ?? 0) + 1);
            }
            if (METHOD_PRIORITY[resolved.method] > METHOD_PRIORITY[agg.method]) {
                agg.method = resolved.method;
            }
        }
    }
    let attributedTotal = 0;
    for (const rec of records) {
        const resolved = resolveRecord(rec);
        if (!resolved)
            continue;
        const agg = aggByTrunkId.get(resolved.trunkId);
        if (!agg)
            continue;
        attributedTotal++;
        if (rec.direction === "outbound")
            agg.outboundCalls++;
        else
            agg.inboundCalls++;
        if (rec.mosMin !== null)
            agg.mosValues.push(rec.mosMin);
        agg.receivedPackets += rec.receivedPackets;
        agg.discardedPackets += rec.discardedPackets;
        if (rec.isShortDrop)
            agg.shortDropsCount++;
        if (rec.isTransportFail)
            agg.transportFailures++;
        if (rec.dnis && rec.dnis !== "Sin DNIS") {
            agg.dnisCounts.set(rec.dnis, (agg.dnisCounts.get(rec.dnis) ?? 0) + 1);
        }
        if (METHOD_PRIORITY[resolved.method] > METHOD_PRIORITY[agg.method]) {
            agg.method = resolved.method;
        }
    }
    return externalTrunks
        .map((trunk) => {
        const agg = aggByTrunkId.get(trunk.trunkId);
        const activeTotal = agg.activeInbound + agg.activeOutbound;
        const activeSaturationPercent = trunk.maxConcurrentCalls && trunk.maxConcurrentCalls > 0
            ? round((activeTotal / trunk.maxConcurrentCalls) * 100, 1)
            : null;
        const activeTopDnis = [...agg.activeDnisCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([dnis, count]) => `${dnis} (${count})`);
        const totalCalls = agg.inboundCalls + agg.outboundCalls;
        const totPkts = agg.receivedPackets + agg.discardedPackets;
        const topDnis = [...agg.dnisCounts.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 4)
            .map(([dnis, count]) => `${dnis} (${count})`);
        const sbcDisplay = trunk.sipServers[0] ?? trunk.terminationFqdn ?? (trunk.inboundTerminationUri ? `${trunk.inboundTerminationUri}.byoc` : null);
        return {
            trunkId: trunk.trunkId,
            trunkName: trunk.trunkBaseName || trunk.trunkName,
            siteName: trunk.siteName,
            sbcDisplay,
            activeInbound: agg.activeInbound,
            activeOutbound: agg.activeOutbound,
            activeTotal,
            maxConcurrentCalls: trunk.maxConcurrentCalls,
            activeSaturationPercent,
            activeTopDnis,
            inboundCalls: agg.inboundCalls,
            outboundCalls: agg.outboundCalls,
            totalCalls,
            sharePercent: attributedTotal > 0 ? round((totalCalls / attributedTotal) * 100, 1) : null,
            mosAvg: agg.mosValues.length > 0
                ? round(agg.mosValues.reduce((a, b) => a + b, 0) / agg.mosValues.length, 2)
                : null,
            packetLossPercent: totPkts > 0 ? round((agg.discardedPackets / totPkts) * 100, 2) : null,
            shortDropsCount: agg.shortDropsCount,
            transportFailures: agg.transportFailures,
            topDnis,
            attributionMethod: activeTotal > 0 || totalCalls > 0 ? agg.method : "Sin tráfico detectado"
        };
    })
        .sort((a, b) => b.activeTotal - a.activeTotal || b.totalCalls - a.totalCalls || a.trunkName.localeCompare(b.trunkName));
}
function computeIsolationVerdict(params) {
    const { conversationsCount, agentLeg, externalLeg, signaling, affectedAgents, edges, trunks } = params;
    const externalTrunks = trunks.filter((t) => t.trunkType !== "EDGE");
    const downTrunks = externalTrunks.filter((t) => !t.inService || t.connected === false || !t.enabled);
    const saturatedTrunks = externalTrunks.filter((t) => {
        if (t.inboundCalls === null || t.outboundCalls === null || !t.maxConcurrentCalls)
            return false;
        return ((t.inboundCalls + t.outboundCalls) / t.maxConcurrentCalls) * 100 >= 90;
    });
    const qosTrunks = externalTrunks.filter((t) => (t.qosMismatchCount ?? 0) > 0);
    const criticalEdges = edges.filter((e) => e.status === "Crítico" || e.status === "Degradado");
    const evidence = [];
    const recommendedActions = [];
    if (criticalEdges.length > 0) {
        evidence.push(`Edges/Sites con alerta: ${criticalEdges.map((e) => `${e.name} (${e.status})`).join(", ")}`);
    }
    if (downTrunks.length > 0) {
        evidence.push(`Troncales fuera de servicio o desconectadas: ${downTrunks.map((t) => t.trunkName).join(", ")}`);
    }
    if (saturatedTrunks.length > 0) {
        evidence.push(`Troncales ≥90% ocupación: ${saturatedTrunks.map((t) => t.trunkName).join(", ")}`);
    }
    if (qosTrunks.length > 0) {
        evidence.push(`Discrepancias QoS en troncales: ${qosTrunks.map((t) => `${t.trunkName} (${t.qosMismatchCount})`).join(", ")}`);
    }
    if (agentLeg.sampleSessions > 0) {
        evidence.push(`Tramo Agente: MOS ${agentLeg.mosAverage ?? "—"} · Latencia ${agentLeg.latencyAvgMs ?? "—"} ms · Pérdida ${agentLeg.packetLossPercent ?? "—"}% (${agentLeg.sampleSessions} ses.)`);
    }
    if (externalLeg.sampleSessions > 0) {
        evidence.push(`Tramo Externo/Carrier: MOS ${externalLeg.mosAverage ?? "—"} · Latencia ${externalLeg.latencyAvgMs ?? "—"} ms · Pérdida ${externalLeg.packetLossPercent ?? "—"}% (${externalLeg.sampleSessions} ses.)`);
    }
    if (signaling.transportFailureCount > 0) {
        evidence.push(`Desconexiones transportFailure: ${signaling.transportFailureCount} (${signaling.transportFailurePercent ?? 0}%)`);
    }
    if (signaling.zeroRtpCallsCount > 0) {
        evidence.push(`Llamadas conectadas sin paquetes RTP (0 pkts): ${signaling.zeroRtpCallsCount} (${signaling.zeroRtpCallsPercent ?? 0}%)`);
    }
    if (signaling.pddP95Ms !== null) {
        evidence.push(`PDD promedio / P95: ${signaling.pddAvgMs ?? "—"} ms / ${signaling.pddP95Ms} ms`);
    }
    // 1) Critical Infra / Edge down
    if (edges.some((e) => e.status === "Crítico") || downTrunks.length > 0) {
        return {
            verdict: "EDGE_INFRA",
            severity: "Crítico",
            confidence: "Alta",
            title: "Falla de conectividad en Edge / Troncal SIP",
            summary: "Se detectaron Edges fuera de línea o troncales externas desconectadas/fuera de servicio.",
            evidence,
            recommendedActions: [
                "Verificar alcance SIP OPTIONS y túnel/SBC hacia el carrier en la troncal afectada.",
                "Revisar en Diagnóstico (SIP/PCAP) si las invitaciones reciben timeout 408 o no obtienen respuesta."
            ]
        };
    }
    if (conversationsCount === 0 && externalTrunks.length === 0) {
        return {
            verdict: "INSUFFICIENT_DATA",
            severity: "Sin datos",
            confidence: "Baja",
            title: "Sin tráfico de voz suficiente en la ventana",
            summary: "No hay suficientes llamadas recientes para correlacionar degradación por tramo.",
            evidence,
            recommendedActions: ["Ampliar la ventana de análisis a 6 horas o verificar actividad en colas."]
        };
    }
    const agentBad = agentLeg.status === "Crítico" || agentLeg.status === "Degradado";
    const extBad = externalLeg.status === "Crítico" || externalLeg.status === "Degradado";
    const highTransportOrZeroRtp = signaling.transportFailureCount >= 3 ||
        (signaling.transportFailurePercent ?? 0) >= 3 ||
        signaling.zeroRtpCallsCount >= 3 ||
        (signaling.zeroRtpCallsPercent ?? 0) >= 5;
    // 2) Transport / Firewall UDP / NAT pattern (without firewall visibility)
    if (highTransportOrZeroRtp && !saturatedTrunks.length && !(extBad && !agentBad)) {
        recommendedActions.push("Solicitar al equipo de red/firewall revisar reglas UDP RTP (puertos 16384–32768 / rango TURN-WebRTC) y desactivar SIP ALG.", "Abrir un Conversation ID afectado en la pestaña Diagnóstico para validar si el BYE ocurre sin respuesta o sin audio.");
        return {
            verdict: "TRANSPORT_FIREWALL_NAT",
            severity: (signaling.transportFailurePercent ?? 0) >= 5 || signaling.zeroRtpCallsCount >= 5 ? "Crítico" : "Degradado",
            confidence: signaling.zeroRtpCallsCount >= 2 || signaling.transportFailureCount >= 3 ? "Alta" : "Media",
            title: "Posible bloqueo de transporte, NAT o Firewall perimetral",
            summary: "Se observan fallos de transporte (transportFailure) o llamadas establecidas sin recepción de paquetes RTP, patrón típico de inspección SIP ALG, NAT simétrico o puertos UDP bloqueados.",
            evidence,
            recommendedActions
        };
    }
    // 3) Isolated Agent / Home ISP / Workstation WebRTC issue
    if (agentBad && !extBad) {
        const concentrated = affectedAgents.length > 0 && affectedAgents.length <= 3;
        recommendedActions.push(concentrated
            ? `Aislar puesto/ISP de agente(s) específico(s): ${affectedAgents.slice(0, 3).map((a) => a.name).join(", ")}.`
            : "Validar conectividad WebRTC (TURN/STUN TCP 443/UDP 3478) o VPN corporativa de los agentes afectados.", "Verificar si el agente usa Wi-Fi saturado, VPN con split-tunnel ausente o extensión WebRTC sin acceso UDP.");
        return {
            verdict: "AGENT_ISP",
            severity: agentLeg.status === "Crítico" ? "Crítico" : "Degradado",
            confidence: concentrated ? "Alta" : "Media",
            title: concentrated
                ? "Degradación localizada en puesto / ISP de agente(s)"
                : "Degradación en tramo de Agentes (WebRTC / Red interna)",
            summary: "El tramo externo/carrier mantiene calidad saludable mientras la pérdida RTP, latencia o MOS caen únicamente del lado de los agentes.",
            evidence,
            recommendedActions
        };
    }
    // 4) Isolated Carrier / Trunk issue
    if (extBad || saturatedTrunks.length > 0 || qosTrunks.length > 0 || signaling.pddStatus === "Crítico") {
        recommendedActions.push("Inspeccionar trazas SIP en la pestaña Diagnóstico para validar códigos 4xx/5xx/6xx del carrier o demora en 180/183.", "Si el PDD > 5 s o hay saturación ≥ 90%, escalar al proveedor SIP con Call-ID de muestra.");
        return {
            verdict: "CARRIER_TRUNK",
            severity: externalLeg.status === "Crítico" || saturatedTrunks.length > 0 || signaling.pddStatus === "Crítico"
                ? "Crítico"
                : "Degradado",
            confidence: !agentBad && extBad ? "Alta" : "Media",
            title: "Degradación o saturación en Carrier / Troncal SIP",
            summary: "Los síntomas de calidad RTP, PDD elevado, QoS mismatch o congestión de canales se concentran en el tramo externo hacia el carrier.",
            evidence,
            recommendedActions
        };
    }
    // 5) Mixed both legs degraded
    if (agentBad && extBad) {
        return {
            verdict: "MIXED",
            severity: agentLeg.status === "Crítico" || externalLeg.status === "Crítico" ? "Crítico" : "Degradado",
            confidence: "Media",
            title: "Degradación simultánea en ambos tramos (Agente y Carrier)",
            summary: "Tanto el tramo WebRTC de agentes como el tramo externo muestran degradación de medios; suele indicar enlace WAN/MPLS compartido o congestión en Edge.",
            evidence,
            recommendedActions: [
                "Comparar métricas por Edge en la tabla inferior para descartar un sitio único afectado.",
                "Revisar enlace WAN corporativo o gateway de salida común entre agentes y Edges."
            ]
        };
    }
    if (conversationsCount === 0) {
        return {
            verdict: "INSUFFICIENT_DATA",
            severity: "Sin datos",
            confidence: "Baja",
            title: "Sin llamadas recientes en la ventana",
            summary: "No se registraron conversaciones de voz recientes en la ventana seleccionada.",
            evidence,
            recommendedActions: ["Seleccionar ventana de 6 horas si el horario actual es de bajo tráfico."]
        };
    }
    return {
        verdict: "HEALTHY",
        severity: "Operativo",
        confidence: "Alta",
        title: "Telefonía, medios RTP y señalización operando con normalidad",
        summary: "Los tramos de agente y carrier mantienen MOS, latencia, pérdida RTP, PDD y tasas de desconexión dentro de umbrales operativos.",
        evidence,
        recommendedActions: []
    };
}
