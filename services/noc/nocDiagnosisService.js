"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.getRunbooks = getRunbooks;
exports.diagnoseConversation = diagnoseConversation;
const promises_1 = require("node:fs/promises");
const node_path_1 = __importDefault(require("node:path"));
const env_js_1 = ({ config: { maskPii: process.env.NOC_MASK_PII !== "false", runbooksFile: "" } });
const app_error_js_1 = require("./nocErrors");
const genesys_client_js_1 = require("./nocGenesysClient");
const genesys_trunk_service_js_1 = require("./nocTrunksSrtpService");
const CONVERSATION_ID_PATTERN = /^[a-zA-Z0-9-]{8,128}$/;
function maskIdentifier(value) {
    if (!value || !env_js_1.config.maskPii)
        return value;
    const trimmed = value.trim();
    if (trimmed.length <= 4)
        return "****";
    return `${"*".repeat(Math.min(8, trimmed.length - 4))}${trimmed.slice(-4)}`;
}
function isObjectId(value) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}
async function getRunbooks(organizationId) {
    const candidates = [
        ...(env_js_1.config.runbooksFile ? [env_js_1.config.runbooksFile] : []),
        node_path_1.default.join("C:\\Proyectos", "runbooks.json"),
        node_path_1.default.resolve(process.cwd(), "..", "data", "runbooks.example.json"),
        node_path_1.default.resolve(process.cwd(), "data", "runbooks.example.json")
    ];
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(await (0, promises_1.readFile)(candidate, "utf8"));
            const configured = parsed.organizaciones?.[organizationId] ?? parsed.organizations?.[organizationId];
            if (configured)
                return configured;
        }
        catch {
            // Intenta la siguiente fuente local disponible.
        }
    }
    return {
        runbooks: [
            {
                title: "Caída de troncal SIP",
                trigger: "Trunk degradado o desconectado",
                steps: [
                    "Confirmar estado del trunk y Edge",
                    "Validar conectividad y rutas",
                    "Activar el enlace alterno si está aprobado"
                ]
            },
            {
                title: "Fallo de Data Action",
                trigger: "Errores 429/5xx o timeout",
                steps: [
                    "Revisar integración y logs",
                    "Validar credenciales y límites",
                    "Activar contingencia documentada"
                ]
            }
        ],
        escalation: {
            technicalContacts: ["Pendiente de configurar C:\\Proyectos\\runbooks.json"],
            notes: "Archivo de runbooks no encontrado o sin configuración para esta organización."
        }
    };
}
const SIP_STATUS_LABELS = {
    "100": "100 Trying",
    "180": "180 Ringing",
    "181": "181 Call Is Being Forwarded",
    "182": "182 Queued",
    "183": "183 Session Progress",
    "200": "200 OK",
    "202": "202 Accepted",
    "302": "302 Moved Temporarily",
    "400": "400 Bad Request",
    "401": "401 Unauthorized",
    "403": "403 Forbidden",
    "404": "404 Not Found",
    "407": "407 Proxy Auth Required",
    "408": "408 Request Timeout",
    "410": "410 Gone",
    "415": "415 Unsupported Media Type",
    "422": "422 Session Interval Too Small",
    "480": "480 Temporarily Unavailable",
    "481": "481 Call/Transaction Does Not Exist",
    "482": "482 Loop Detected",
    "483": "483 Too Many Hops",
    "484": "484 Address Incomplete",
    "486": "486 Busy Here",
    "487": "487 Request Terminated",
    "488": "488 Not Acceptable Here",
    "491": "491 Request Pending",
    "500": "500 Server Internal Error",
    "501": "501 Not Implemented",
    "502": "502 Bad Gateway",
    "503": "503 Service Unavailable",
    "504": "504 Server Time-out",
    "513": "513 Message Too Large",
    "600": "600 Busy Everywhere",
    "603": "603 Decline",
    "604": "604 Does Not Exist Anywhere",
    "606": "606 Not Acceptable"
};
function isGenesysUserAgent(userAgent) {
    if (!userAgent)
        return false;
    return /genesys|purecloud|inin/i.test(userAgent);
}
function isGenesysHost(host) {
    return /pure\.cloud|mypurecloud|genesys\.cloud/i.test(host);
}
function isIpv4WithOptionalPort(value) {
    return /^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?$/.test(value);
}
function extractHostFromCallId(callId) {
    if (!callId)
        return null;
    const atIdx = callId.lastIndexOf("@");
    if (atIdx < 0)
        return null;
    const host = callId.slice(atIdx + 1).trim();
    if (!host || (!isIpv4WithOptionalPort(host) && !host.includes(".")))
        return null;
    return host;
}
async function fetchSipTrace(organizationId, conversationId, startDate, endDate, trunkConfiguredIps = []) {
    const nowMs = Date.now();
    const maxRetentionMs = 21 * 24 * 60 * 60 * 1000;
    const minAllowedEndMs = nowMs - maxRetentionMs + 60_000;
    const parsedStart = startDate ? Date.parse(startDate) : nowMs - 24 * 60 * 60 * 1000;
    const parsedEnd = endDate ? Date.parse(endDate) : nowMs;
    const safeEndMs = Math.min(nowMs, (Number.isNaN(parsedEnd) ? nowMs : parsedEnd) + 60_000);
    const rawStartMs = (Number.isNaN(parsedStart) ? safeEndMs - 3_600_000 : parsedStart) - 60_000;
    const safeStartMs = Math.min(rawStartMs, safeEndMs - 60_000);
    if (safeEndMs < minAllowedEndMs) {
        return {
            available: false,
            error: "Las trazas SIP / PCAP en Genesys Cloud tienen retención máxima de 21 días; esta conversación es anterior al límite de retención.",
            endpoints: {
                externalIps: [],
                trunkConfiguredIps,
                genesysIps: [],
                genesysDomains: []
            },
            messages: []
        };
    }
    const dateStart = new Date(safeStartMs).toISOString();
    const dateEnd = new Date(safeEndMs).toISOString();
    try {
        const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/telephony/siptraces?conversationId=${encodeURIComponent(conversationId)}&dateStart=${encodeURIComponent(dateStart)}&dateEnd=${encodeURIComponent(dateEnd)}`);
        const rawList = Array.isArray(res.data) ? res.data : [];
        const requestDirectionByCseq = new Map();
        const inviteDirByCallSeq = new Map();
        const lastInviteDirByCallId = new Map();
        const externalIpsSet = new Set();
        const genesysIpsSet = new Set();
        const genesysDomainsSet = new Set();
        const parsed = rawList.map((entry, idx) => {
            const method = typeof entry.method === "string" ? entry.method.trim() : "SIP";
            const methodUpper = method.toUpperCase();
            const isResponse = /^\d{3}$/.test(method);
            const userAgent = typeof entry.userAgent === "string" && entry.userAgent.trim() ? entry.userAgent.trim() : null;
            const callId = typeof entry.callid === "string" && entry.callid.trim() ? entry.callid.trim() : null;
            const cseq = typeof entry.cseq === "string" && entry.cseq.trim() ? entry.cseq.trim() : null;
            const { seqNum } = parseCseqParts(cseq);
            const ruriUser = typeof entry.ruriUser === "string" ? entry.ruriUser.trim() : "";
            const ruriDomain = typeof entry.ruriDomain === "string" ? entry.ruriDomain.trim() : "";
            const ruri = ruriUser && ruriDomain ? `${ruriUser}@${ruriDomain}` : ruriDomain || ruriUser || null;
            const cseqKey = `${callId ?? ""}:${cseq ?? ""}`;
            const callSeqKey = `${callId ?? ""}:${seqNum}`;
            let direction;
            if (!isResponse) {
                if (userAgent) {
                    direction = isGenesysUserAgent(userAgent) ? "outbound_from_genesys" : "inbound_to_genesys";
                }
                else if (methodUpper === "ACK" || methodUpper === "CANCEL") {
                    direction =
                        inviteDirByCallSeq.get(callSeqKey) ??
                            (callId ? lastInviteDirByCallId.get(callId) : undefined) ??
                            (ruriDomain && isGenesysHost(ruriDomain) ? "inbound_to_genesys" : "outbound_from_genesys");
                }
                else if (methodUpper === "BYE" && ruriDomain && !isGenesysHost(ruriDomain) && !/^10\./.test(ruriDomain)) {
                    direction = "outbound_from_genesys";
                }
                else {
                    direction = "inbound_to_genesys";
                }
                requestDirectionByCseq.set(cseqKey, direction);
                if (methodUpper === "INVITE") {
                    inviteDirByCallSeq.set(callSeqKey, direction);
                    if (callId)
                        lastInviteDirByCallId.set(callId, direction);
                }
            }
            else if (userAgent) {
                direction = isGenesysUserAgent(userAgent) ? "outbound_from_genesys" : "inbound_to_genesys";
            }
            else {
                const reqDir = requestDirectionByCseq.get(cseqKey);
                direction = reqDir === "outbound_from_genesys" ? "inbound_to_genesys" : "outbound_from_genesys";
            }
            const callIdHost = extractHostFromCallId(callId);
            if (callIdHost) {
                if (isGenesysHost(callIdHost)) {
                    genesysDomainsSet.add(callIdHost);
                }
                else {
                    externalIpsSet.add(callIdHost);
                }
            }
            if (ruriDomain) {
                if (direction === "inbound_to_genesys") {
                    if (isIpv4WithOptionalPort(ruriDomain))
                        genesysIpsSet.add(ruriDomain);
                    else if (isGenesysHost(ruriDomain))
                        genesysDomainsSet.add(ruriDomain);
                }
                else if (!isGenesysHost(ruriDomain)) {
                    externalIpsSet.add(ruriDomain);
                }
            }
            return {
                entry,
                idx,
                method,
                isResponse,
                userAgent,
                callId,
                cseq,
                ruri,
                ruriDomain: ruriDomain || null,
                callIdHost,
                direction
            };
        });
        const externalIps = [...externalIpsSet];
        const genesysIps = [...genesysIpsSet];
        const genesysDomains = [...genesysDomainsSet];
        const primaryGenesys = genesysIps[0] ?? genesysDomains[0] ?? null;
        const primaryExternal = externalIps[0] ?? trunkConfiguredIps[0] ?? null;
        const messages = parsed.map((item) => {
            const callExternal = item.callIdHost && !isGenesysHost(item.callIdHost) ? item.callIdHost : null;
            let sourceIp;
            let destinationIp;
            if (item.direction === "inbound_to_genesys") {
                sourceIp = callExternal ?? primaryExternal;
                destinationIp = item.ruriDomain ?? primaryGenesys ?? "Genesys Cloud";
            }
            else {
                sourceIp = primaryGenesys ?? "Genesys Cloud";
                destinationIp =
                    (item.ruriDomain && !isGenesysHost(item.ruriDomain) ? item.ruriDomain : null) ??
                        callExternal ??
                        primaryExternal;
            }
            return {
                id: typeof item.entry.id === "string" ? item.entry.id : String(item.idx),
                method: item.method,
                label: item.isResponse ? (SIP_STATUS_LABELS[item.method] ?? `SIP ${item.method}`) : item.method,
                isResponse: item.isResponse,
                direction: item.direction,
                fromUser: maskIdentifier(typeof item.entry.fromUser === "string" && item.entry.fromUser.trim()
                    ? item.entry.fromUser.trim()
                    : null),
                toUser: maskIdentifier(typeof item.entry.toUser === "string" && item.entry.toUser.trim()
                    ? item.entry.toUser.trim()
                    : null),
                ruri: item.ruri,
                callId: item.callId,
                cseq: item.cseq,
                userAgent: item.userAgent,
                fromTag: typeof item.entry.fromTag === "string" && item.entry.fromTag.trim()
                    ? item.entry.fromTag.trim()
                    : null,
                correlationId: typeof item.entry.correlationId === "string" && item.entry.correlationId.trim()
                    ? item.entry.correlationId.trim()
                    : null,
                node: typeof item.entry.node === "string" && item.entry.node.trim()
                    ? item.entry.node.trim()
                    : null,
                sourceIp,
                destinationIp,
                isRetransmission: false
            };
        });
        const seenByKey = new Set();
        for (const msg of messages) {
            const key = `${msg.callId ?? ""}|${msg.cseq ?? ""}|${msg.method}|${msg.fromTag ?? ""}|${msg.ruri ?? ""}|${msg.direction}`;
            if (seenByKey.has(key)) {
                msg.isRetransmission = true;
            }
            else {
                seenByKey.add(key);
            }
        }
        return {
            available: true,
            error: null,
            endpoints: {
                externalIps,
                trunkConfiguredIps,
                genesysIps,
                genesysDomains
            },
            messages
        };
    }
    catch (error) {
        return {
            available: false,
            error: error instanceof Error ? error.message : "No se pudieron consultar las trazas SIP.",
            endpoints: {
                externalIps: [],
                trunkConfiguredIps,
                genesysIps: [],
                genesysDomains: []
            },
            messages: []
        };
    }
}
function extractRecordingChannels(mediaUris) {
    if (!mediaUris || typeof mediaUris !== "object")
        return [];
    const entries = Object.entries(mediaUris);
    const channels = [];
    for (const [channel, rawValue] of entries) {
        if (!rawValue || typeof rawValue !== "object")
            continue;
        const record = rawValue;
        const uri = typeof record.mediaUri === "string" && record.mediaUri.trim()
            ? record.mediaUri.trim()
            : typeof record.uri === "string" && record.uri.trim()
                ? record.uri.trim()
                : null;
        if (!uri)
            continue;
        const label = channel === "S"
            ? "Audio combinado (Estéreo)"
            : channel === "0"
                ? "Canal 0 (Cliente / Externo)"
                : channel === "1"
                    ? "Canal 1 (Agente / Interno)"
                    : `Canal ${channel}`;
        channels.push({ channel, label, mediaUri: uri });
    }
    const hasIndividualChannels = channels.some((c) => c.channel !== "S");
    const filtered = hasIndividualChannels ? channels.filter((c) => c.channel !== "S") : channels;
    return filtered.sort((a, b) => a.channel.localeCompare(b.channel, undefined, { numeric: true }));
}
async function fetchConversationRecordings(organizationId, conversationId) {
    try {
        const endpoint = `/api/v2/conversations/${encodeURIComponent(conversationId)}/recordings?formatId=MP3&maxWaitMs=5000`;
        let raw = await (0, genesys_client_js_1.genesysRequest)(organizationId, endpoint);
        if (!Array.isArray(raw)) {
            await new Promise((resolve) => setTimeout(resolve, 1500));
            raw = await (0, genesys_client_js_1.genesysRequest)(organizationId, endpoint);
        }
        if (!Array.isArray(raw)) {
            return { available: true, pending: true, error: null, items: [] };
        }
        const items = await Promise.all(raw.map(async (entry) => {
            const id = typeof entry.id === "string" ? entry.id : "";
            const fileState = typeof entry.fileState === "string" ? entry.fileState : null;
            let channels = extractRecordingChannels(entry.mediaUris);
            if (channels.length === 0 && id && fileState === "AVAILABLE") {
                try {
                    const detail = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/conversations/${encodeURIComponent(conversationId)}/recordings/${encodeURIComponent(id)}?formatId=MP3&download=true`);
                    channels = extractRecordingChannels(detail.mediaUris);
                }
                catch {
                    // Keep metadata even if detailed URI fetch fails
                }
            }
            const startTime = typeof entry.startTime === "string" ? entry.startTime : null;
            const endTime = typeof entry.endTime === "string" ? entry.endTime : null;
            const durationSeconds = startTime && endTime
                ? Math.max(0, Math.round((new Date(endTime).getTime() - new Date(startTime).getTime()) / 1000))
                : null;
            return {
                id,
                fileState,
                media: typeof entry.media === "string" ? entry.media : null,
                mediaSubtype: typeof entry.mediaSubtype === "string" ? entry.mediaSubtype : null,
                startTime,
                endTime,
                durationSeconds,
                recordingErrorStatus: typeof entry.recordingErrorStatus === "string" ? entry.recordingErrorStatus : null,
                channels
            };
        }));
        const validItems = items
            .filter((item) => item.id)
            .sort((a, b) => {
            const ta = a.startTime ? new Date(a.startTime).getTime() : 0;
            const tb = b.startTime ? new Date(b.startTime).getTime() : 0;
            return ta - tb;
        });
        return {
            available: true,
            pending: false,
            error: null,
            items: validItems
        };
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError) {
            if (error.statusCode === 404) {
                return { available: true, pending: false, error: null, items: [] };
            }
            if (error.statusCode === 403) {
                return {
                    available: false,
                    pending: false,
                    error: "Sin permisos en Genesys Cloud para consultar grabaciones (recording:recording:view).",
                    items: []
                };
            }
        }
        return {
            available: false,
            pending: false,
            error: error instanceof Error ? error.message : "No se pudieron consultar las grabaciones.",
            items: []
        };
    }
}
function explainSipErrorCode(code) {
    switch (code) {
        case "403":
            return {
                title: "Llamada rechazada (403 Forbidden)",
                recommendation: "Verificar lista de IPs permitidas, autenticación/ACL en SBC o bloqueos del carrier SIP."
            };
        case "404":
            return {
                title: "Destino no encontrado (404 Not Found)",
                recommendation: "Confirmar que el DID/extensión exista en Genesys Call Routing o que el formato E.164 coincida con el plan de marcación."
            };
        case "408":
        case "504":
            return {
                title: `Timeout de señalización SIP (${code})`,
                recommendation: "Validar conectividad UDP/TCP/TLS entre Genesys Edge/BYOC y el SBC destino; revisar firewall o latencia de ruta."
            };
        case "415":
        case "488":
            return {
                title: `Incompatibilidad de medios / SDP (${SIP_STATUS_LABELS[code] ?? code})`,
                recommendation: "Alinear códecs permitidos (PCMU/PCMA/G729/Opus), perfil RTP/SRTP y cifrado entre la troncal y el SBC."
            };
        case "480":
            return {
                title: "Destino temporalmente no disponible (480)",
                recommendation: "Confirmar disponibilidad del usuario/extensión destino o del enlace del carrier."
            };
        case "481":
            return {
                title: "Transacción/diálogo SIP inexistente (481)",
                recommendation: "Verificar reinicios de sesión, cambios de puerto NAT o sesiones expiradas antes del BYE/ACK."
            };
        case "482":
        case "483":
            return {
                title: `Bucle o exceso de saltos SIP (${SIP_STATUS_LABELS[code] ?? code})`,
                recommendation: "Revisar reglas de enrutamiento y Call Routes para evitar loops entre SBC y Genesys."
            };
        case "484":
            return {
                title: "Número incompleto (484 Address Incomplete)",
                recommendation: "Validar la longitud del número marcado y las reglas de transformación de dígitos."
            };
        case "486":
        case "600":
            return {
                title: `Destino ocupado (${SIP_STATUS_LABELS[code] ?? code})`,
                recommendation: "El extremo destino rechazó por línea ocupada; normal si la extensión estaba en uso."
            };
        case "500":
        case "502":
        case "503":
            return {
                title: `Fallo o saturación en servidor/troncal destino (${SIP_STATUS_LABELS[code] ?? code})`,
                recommendation: "Revisar capacidad de canales de la troncal, estado del SBC y escalar al proveedor SIP si persiste."
            };
        case "603":
            return {
                title: "Llamada declinada (603 Decline)",
                recommendation: "El carrier o destino rechazó explícitamente la llamada; verificar políticas anti-spam o permisos de salida."
            };
        default:
            return {
                title: `Error SIP ${SIP_STATUS_LABELS[code] ?? code}`,
                recommendation: "Revisar la secuencia completa de cabeceras SIP y los logs del SBC para identificar el motivo de rechazo."
            };
    }
}
function parseCseqParts(cseq) {
    if (!cseq)
        return { seqNum: "", method: "" };
    const parts = cseq.trim().split(/\s+/);
    return { seqNum: parts[0] ?? "", method: (parts[1] ?? "").toUpperCase() };
}
/**
 * Ejecuta un análisis completo sobre las trazas SIP (PCAP), métricas RTP/MOS
 * y eventos de desconexión/grabación para detectar fallas, anomalías o advertencias.
 */
function analyzePcapAndMedia(params) {
    const { sipTrace, minMos, minRFactor, maxLatencyMs, packetLossPercent, mediaCodecs, durationSeconds, conversationEnd, disconnect, recordings } = params;
    const messages = sipTrace.messages;
    const findings = [];
    const callIds = new Set(messages.map((m) => m.callId).filter((id) => Boolean(id)));
    const requestsCount = messages.filter((m) => !m.isResponse).length;
    const responsesCount = messages.filter((m) => m.isResponse).length;
    // Conteo de retransmisiones agrupadas por firma de mensaje
    const groupCounts = new Map();
    for (const msg of messages) {
        const key = `${msg.callId ?? ""}|${msg.cseq ?? ""}|${msg.method}|${msg.fromTag ?? ""}|${msg.ruri ?? ""}|${msg.direction}`;
        const current = groupCounts.get(key);
        if (current) {
            current.count += 1;
        }
        else {
            groupCounts.set(key, { sample: msg, count: 1 });
        }
    }
    const retransmissions = [...groupCounts.values()].filter((g) => g.count > 1);
    const retransmissionsCount = retransmissions.reduce((sum, g) => sum + (g.count - 1), 0);
    // Analizar transacciones INVITE, CANCEL, BYE y respuestas
    const inviteMsgs = messages.filter((m) => !m.isResponse && m.method.toUpperCase() === "INVITE");
    const ackMsgs = messages.filter((m) => !m.isResponse && m.method.toUpperCase() === "ACK");
    const byeMsgs = messages.filter((m) => !m.isResponse && m.method.toUpperCase() === "BYE");
    const cancelMsgs = messages.filter((m) => !m.isResponse && m.method.toUpperCase() === "CANCEL");
    const errorResponses = messages.filter((m) => m.isResponse && /^[456]\d{2}$/.test(m.method));
    const authChallenges = errorResponses.filter((m) => m.method === "401" || m.method === "407");
    const cancelledResponses = errorResponses.filter((m) => m.method === "487");
    const fatalSipErrors = errorResponses.filter((m) => m.method !== "401" && m.method !== "407" && m.method !== "487");
    const invite200s = messages.filter((m) => m.isResponse && m.method === "200" && parseCseqParts(m.cseq).method === "INVITE");
    const bye200s = messages.filter((m) => m.isResponse && m.method === "200" && parseCseqParts(m.cseq).method === "BYE");
    const handshakeComplete = invite200s.length > 0 && ackMsgs.some((a) => invite200s.some((ok) => ok.callId === a.callId && parseCseqParts(ok.cseq).seqNum === parseCseqParts(a.cseq).seqNum));
    const cleanBye = byeMsgs.length > 0 &&
        byeMsgs.every((b) => bye200s.some((ok) => ok.callId === b.callId && parseCseqParts(ok.cseq).seqNum === parseCseqParts(b.cseq).seqNum));
    // 1) Disponibilidad de trazas PCAP/SIP
    if (!sipTrace.available) {
        const errText = sipTrace.error ?? "No fue posible consultar el detalle SIP en Genesys Cloud.";
        const isPermError = /permiso|403|forbidden/i.test(errText);
        const isRetentionOrBadReq = /21 d[ií]as|beyond 21 days|retenci[oó]n|400/i.test(errText);
        const recommendation = isPermError
            ? "Verificar que el cliente OAuth tenga el permiso de telefonía para consultar trazas SIP."
            : isRetentionOrBadReq
                ? "Genesys Cloud solo conserva trazas SIP/PCAP de los últimos 21 días; las métricas RTP (MOS/latencia/códecs) y la línea de tiempo siguen visibles desde Analytics."
                : "Validar el intervalo o estado de la conversación y reintentar la consulta.";
        findings.push({
            id: "pcap-unavailable",
            severity: "Advertencia",
            category: "Trazas",
            title: "Trazas SIP/PCAP no disponibles",
            detail: errText,
            recommendation
        });
    }
    else if (messages.length === 0) {
        findings.push({
            id: "pcap-empty",
            severity: "Advertencia",
            category: "Trazas",
            title: "Sin paquetes SIP registrados para esta conversación",
            detail: "Genesys Cloud no devolvió mensajes SIP en la ventana de la llamada (posible llamada interna WebRTC/estación sin tramo SIP externo, aún en curso o fuera de retención).",
            recommendation: "Confirmar si la llamada cruzó una troncal SIP externa o consultar nuevamente tras finalizar."
        });
    }
    // 2) Errores SIP 4xx / 5xx / 6xx (excluyendo 401/407 y 487 evaluados aparte)
    const seenFatalCodes = new Set();
    for (const err of fatalSipErrors) {
        const key = `${err.method}|${err.cseq ?? ""}`;
        if (seenFatalCodes.has(key))
            continue;
        seenFatalCodes.add(key);
        const info = explainSipErrorCode(err.method);
        const dirText = err.direction === "outbound_from_genesys" ? "enviado por Genesys Cloud" : "recibido desde SBC/Carrier";
        findings.push({
            id: `sip-err-${err.method}-${seenFatalCodes.size}`,
            severity: "Falla",
            category: "Señalización SIP",
            title: info.title,
            detail: `Código ${err.label} ${dirText}${err.cseq ? ` (CSeq: ${err.cseq})` : ""}${err.ruri ? ` · R-URI: ${err.ruri}` : ""}.`,
            recommendation: info.recommendation
        });
    }
    // 3) Desafíos de autenticación SIP (401 / 407)
    if (authChallenges.length > 0) {
        const hasPostAuthProgress = handshakeComplete ||
            messages.some((m) => m.isResponse && (m.method === "180" || m.method === "183" || m.method === "200") && parseCseqParts(m.cseq).method === "INVITE");
        findings.push({
            id: "sip-auth-challenge",
            severity: hasPostAuthProgress ? "Advertencia" : "Falla",
            category: "Autenticación SIP",
            title: hasPostAuthProgress
                ? `Desafío de autenticación SIP (${authChallenges.map((a) => a.method).join(", ")}) resuelto`
                : `Fallo tras desafío de autenticación SIP (${authChallenges.map((a) => a.method).join(", ")})`,
            detail: hasPostAuthProgress
                ? "El extremo remoto solicitó autenticación (Proxy-Auth / Unauthorized) y Genesys reintentó el INVITE con credenciales."
                : "Se recibió rechazo de autenticación 401/407 y el INVITE posterior no logró establecer señalización.",
            recommendation: hasPostAuthProgress
                ? "Comportamiento esperado en troncales con digest auth; monitorear si aumenta el tiempo de establecimiento (PDD)."
                : "Verificar usuario, contraseña y realm configurados en la troncal SIP externa."
        });
    }
    // 4) CANCEL / 487 Request Terminated
    if (cancelledResponses.length > 0 || cancelMsgs.length > 0) {
        const pairedCancel = cancelledResponses.length > 0 && cancelMsgs.length > 0;
        findings.push({
            id: "sip-cancel-487",
            severity: pairedCancel || cancelMsgs.length > 0 ? "Advertencia" : "Anomalía",
            category: "Desconexión",
            title: "Llamada cancelada antes de ser contestada (CANCEL / 487)",
            detail: `Se registró ${cancelMsgs.length} CANCEL y ${cancelledResponses.length} respuesta(s) 487 Request Terminated antes de recibir 200 OK al INVITE.`,
            recommendation: "Validar tiempos de timbrado o si el llamante cortó antes de ser atendido."
        });
    }
    // 5) Retransmisiones SIP detectadas
    for (const rt of retransmissions) {
        const { sample, count } = rt;
        const { seqNum, method: cseqMethod } = parseCseqParts(sample.cseq);
        const reqMethodUpper = sample.method.toUpperCase();
        const targetDomain = sample.ruri?.split("@")[1] ?? sample.ruri ?? "extremo remoto";
        let recovered = false;
        let detail;
        let recommendation = "Posible pérdida de paquetes UDP, latencia SIP (>500 ms T1), asimetría de rutas o firewall bloqueando mensajes SIP.";
        if (reqMethodUpper === "ACK") {
            recovered = invite200s.some((ok) => ok.callId === sample.callId && parseCseqParts(ok.cseq).seqNum === seqNum);
            detail = `ACK (CSeq: ${sample.cseq ?? "—"}) se envió ${count} veces hacia ${targetDomain} (generalmente en respuesta a un 200 OK retransmitido o doble nodo SIP).`;
            recommendation = "Revisar latencia de señalización SIP en el SBC para evitar expiración del timer T1 (500 ms).";
        }
        else if (sample.isResponse && /^1\d{2}$/.test(sample.method)) {
            recovered = messages.some((m) => m.isResponse &&
                m.callId === sample.callId &&
                parseCseqParts(m.cseq).seqNum === seqNum &&
                parseCseqParts(m.cseq).method === cseqMethod &&
                /^[23456]\d{2}$/.test(m.method));
            detail = `Respuesta provisional ${sample.label} (CSeq: ${sample.cseq ?? "—"}) registrada ${count} veces${recovered ? " antes de la respuesta final" : " sin respuesta final posterior"}.`;
        }
        else if (sample.isResponse && sample.method === "200" && cseqMethod === "INVITE") {
            recovered = ackMsgs.some((a) => a.callId === sample.callId && parseCseqParts(a.cseq).seqNum === seqNum);
            detail = `${sample.label} (CSeq: ${sample.cseq ?? "—"}) se transmitió ${count} veces${recovered ? " esperando el ACK del extremo remoto" : " sin recibir ACK de confirmación"}.`;
            recommendation = recovered
                ? "El extremo remoto tardó >500 ms en devolver el ACK o hubo doble captura SIP; revisar latencia/NAT en SBC."
                : "El extremo remoto no envió ACK al 200 OK; revisar cabeceras Contact / Record-Route y firewall/NAT.";
        }
        else if (sample.isResponse) {
            recovered = ackMsgs.some((a) => a.callId === sample.callId && parseCseqParts(a.cseq).seqNum === seqNum);
            detail = `Respuesta ${sample.label} (CSeq: ${sample.cseq ?? "—"}) repetida ${count} veces.`;
        }
        else {
            recovered = messages.some((m) => m.isResponse &&
                m.callId === sample.callId &&
                parseCseqParts(m.cseq).seqNum === seqNum &&
                parseCseqParts(m.cseq).method === reqMethodUpper &&
                /^[23456]\d{2}$/.test(m.method));
            detail = `${sample.label} (CSeq: ${sample.cseq ?? "—"}) se repitió ${count} veces hacia ${targetDomain}${recovered ? " antes de recibir respuesta final" : " sin recibir respuesta final (200 OK)"}.`;
        }
        const severity = !recovered || count >= 3 ? "Anomalía" : "Advertencia";
        findings.push({
            id: `sip-retrans-${sample.id}`,
            severity,
            category: "Retransmisión / Red",
            title: `Retransmisión de ${sample.label} (${count} envíos idénticos)`,
            detail,
            recommendation
        });
    }
    // 6) INVITE sin respuesta o 200 OK sin ACK o BYE sin 200 OK (no duplicar si ya se reportó en retransmisiones)
    if (inviteMsgs.length > 0) {
        const anyResponseToInvite = messages.some((m) => m.isResponse && parseCseqParts(m.cseq).method === "INVITE");
        if (!anyResponseToInvite) {
            findings.push({
                id: "sip-invite-no-resp",
                severity: "Falla",
                category: "Señalización SIP",
                title: "INVITE sin respuesta del destino",
                detail: "Se envió INVITE pero no se recibió ningún mensaje 100 Trying ni respuesta posterior.",
                recommendation: "Verificar alcanzabilidad IP/puerto SIP del SBC, estado de la troncal y reglas de firewall."
            });
        }
    }
    for (const ok of invite200s) {
        const okSeq = parseCseqParts(ok.cseq).seqNum;
        const hasAck = ackMsgs.some((a) => a.callId === ok.callId && parseCseqParts(a.cseq).seqNum === okSeq);
        if (!hasAck) {
            findings.push({
                id: `sip-missing-ack-${ok.id}`,
                severity: "Falla",
                category: "Retransmisión / Red",
                title: "200 OK sin ACK de confirmación",
                detail: `Se recibió 200 OK para CSeq ${ok.cseq ?? "INVITE"} pero no se observó el ACK correspondiente.`,
                recommendation: "Revisar cabeceras Contact / Record-Route y NAT en el SBC; la falta de ACK provoca caída automática a los 32 s."
            });
        }
    }
    if (conversationEnd && byeMsgs.length > 0 && !cleanBye && retransmissions.every((r) => r.sample.method.toUpperCase() !== "BYE")) {
        findings.push({
            id: "sip-bye-unacked",
            severity: "Anomalía",
            category: "Desconexión",
            title: "BYE sin confirmación 200 OK",
            detail: "Se envió BYE de cierre pero no se registró la respuesta 200 OK del extremo remoto.",
            recommendation: "Verificar conectividad hacia el extremo que no confirmó el cierre de sesión."
        });
    }
    // 7) Redirecciones / llamadas ultra-cortas
    const redirectMsgs = messages.filter((m) => m.isResponse && (m.method === "181" || m.method === "302"));
    if (redirectMsgs.length > 0) {
        findings.push({
            id: "sip-redirect",
            severity: "Advertencia",
            category: "Señalización SIP",
            title: `Desvío / redirección SIP (${[...new Set(redirectMsgs.map((r) => r.label))].join(", ")})`,
            detail: "La llamada experimentó un reenvío o redirección durante el establecimiento.",
            recommendation: "Confirmar si el desvío responde a un flujo esperado (forwarding / carrier redirect)."
        });
    }
    if (handshakeComplete && durationSeconds !== null && durationSeconds <= 3 && cancelMsgs.length === 0) {
        findings.push({
            id: "sip-short-call",
            severity: "Advertencia",
            category: "Desconexión",
            title: `Llamada conectada ultra-corta (${durationSeconds} s)`,
            detail: "La llamada completó INVITE → 200 OK → ACK pero se desconectó en ≤ 3 segundos.",
            recommendation: "Posible falla de RTP/audio unidireccional, rechazo inmediato tras conectar o problema de códecs/re-INVITE."
        });
    }
    // 8) Código de error SIP reportado por Analytics si no apareció en trazas
    if (disconnect.sipCode !== null && disconnect.sipCode >= 400 && fatalSipErrors.length === 0 && authChallenges.length === 0 && cancelledResponses.length === 0) {
        const info = explainSipErrorCode(String(disconnect.sipCode));
        findings.push({
            id: `analytics-sip-${disconnect.sipCode}`,
            severity: "Falla",
            category: "Desconexión",
            title: `${info.title} (reportado por Analytics)`,
            detail: `El segmento de desconexión registró sipResponseCode=${disconnect.sipCode}${disconnect.reason ? ` (${disconnect.reason})` : ""}.`,
            recommendation: info.recommendation
        });
    }
    // 9) Calidad de voz / RTP / Media
    if (minMos !== null && minMos < 3.5) {
        findings.push({
            id: "rtp-mos-crit",
            severity: "Falla",
            category: "Calidad RTP / Media",
            title: `Calidad de voz crítica (MOS ${minMos.toFixed(2)})`,
            detail: `El MOS mínimo cayó por debajo de 3.50${minRFactor !== null ? ` · R-Factor: ${minRFactor.toFixed(1)}` : ""}${maxLatencyMs !== null ? ` · Latencia máx.: ${maxLatencyMs} ms` : ""}.`,
            recommendation: "Revisar pérdida de paquetes RTP, saturación de enlace WAN, jitter buffer y QoS DSCP."
        });
    }
    else if (minMos !== null && minMos < 4.0) {
        findings.push({
            id: "rtp-mos-warn",
            severity: "Advertencia",
            category: "Calidad RTP / Media",
            title: `Calidad de voz moderada/degradada (MOS ${minMos.toFixed(2)})`,
            detail: `MOS entre 3.50 y 3.99${minRFactor !== null ? ` · R-Factor: ${minRFactor.toFixed(1)}` : ""}.`,
            recommendation: "Monitorear enlace y latencia hacia el SBC o estación del agente."
        });
    }
    if (maxLatencyMs !== null && maxLatencyMs > 300) {
        findings.push({
            id: "rtp-lat-crit",
            severity: "Falla",
            category: "Calidad RTP / Media",
            title: `Latencia RTP crítica (${maxLatencyMs} ms)`,
            detail: "La latencia máxima superó los 300 ms, generando retardo perceptible o eco en la conversación.",
            recommendation: "Verificar ruteo de medios (Media Bypass / Edge región) y congestión de red."
        });
    }
    else if (maxLatencyMs !== null && maxLatencyMs >= 150) {
        findings.push({
            id: "rtp-lat-warn",
            severity: "Advertencia",
            category: "Calidad RTP / Media",
            title: `Latencia RTP elevada (${maxLatencyMs} ms)`,
            detail: "Latencia entre 150 ms y 300 ms.",
            recommendation: "Evaluar proximidad de Edge / Media Tier respecto al proveedor SIP y agentes."
        });
    }
    if (packetLossPercent !== null && packetLossPercent >= 3) {
        findings.push({
            id: "rtp-loss-crit",
            severity: "Falla",
            category: "Calidad RTP / Media",
            title: `Pérdida de paquetes RTP crítica (${packetLossPercent}%)`,
            detail: "Más del 3% de paquetes descartados o perdidos en la sesión de voz.",
            recommendation: "Revisar firewall/SBC, microcortes en el enlace WAN o saturación de ancho de banda."
        });
    }
    else if (packetLossPercent !== null && packetLossPercent >= 1) {
        findings.push({
            id: "rtp-loss-warn",
            severity: "Advertencia",
            category: "Calidad RTP / Media",
            title: `Pérdida de paquetes RTP moderada (${packetLossPercent}%)`,
            detail: "Entre 1% y 3% de paquetes descartados.",
            recommendation: "Monitorear calidad del enlace y políticas QoS."
        });
    }
    // 10) Error de grabación
    const recErrors = recordings.items.map((r) => r.recordingErrorStatus).filter((s) => Boolean(s));
    if (recErrors.length > 0) {
        findings.push({
            id: "rec-error",
            severity: "Advertencia",
            category: "Calidad RTP / Media",
            title: "Error reportado en grabación de audio",
            detail: `Genesys registró el estado de error: ${[...new Set(recErrors)].join(", ")}.`,
            recommendation: "Verificar políticas de grabación, media retention y conectividad del Media Server."
        });
    }
    // 11) Estado Normal si hay trazas y cero hallazgos negativos
    if (messages.length > 0 && findings.length === 0) {
        findings.push({
            id: "pcap-normal",
            severity: "Normal",
            category: "Señalización SIP",
            title: "Señalización SIP y medios sin anomalías",
            detail: `Se analizaron ${messages.length} mensajes SIP en ${callIds.size || 1} diálogo(s) sin retransmisiones ni códigos de error.${handshakeComplete ? " Handshake completo (200 OK + ACK)." : ""}${cleanBye ? " Cierre limpio (BYE → 200 OK)." : ""}`,
            recommendation: "No se requieren acciones correctivas."
        });
    }
    const hasFalla = findings.some((f) => f.severity === "Falla");
    const hasAnomalia = findings.some((f) => f.severity === "Anomalía");
    const hasAdvertencia = findings.some((f) => f.severity === "Advertencia");
    const overallStatus = hasFalla
        ? "Falla"
        : hasAnomalia
            ? "Anomalía"
            : hasAdvertencia
                ? messages.length === 0 && !findings.some((f) => f.category !== "Trazas")
                    ? "Sin trazas"
                    : "Advertencia"
                : messages.length > 0
                    ? "Normal"
                    : "Sin trazas";
    const fallasCount = findings.filter((f) => f.severity === "Falla").length;
    const anomaliasCount = findings.filter((f) => f.severity === "Anomalía").length;
    const advCount = findings.filter((f) => f.severity === "Advertencia").length;
    const summary = overallStatus === "Normal"
        ? `Análisis limpio: ${messages.length} paquetes SIP sin errores ni retransmisiones.`
        : overallStatus === "Sin trazas"
            ? findings[0]?.title ?? "Sin trazas SIP disponibles para analizar."
            : [
                fallasCount ? `${fallasCount} falla(s)` : null,
                anomaliasCount ? `${anomaliasCount} anomalía(s)` : null,
                advCount ? `${advCount} advertencia(s)` : null
            ]
                .filter(Boolean)
                .join(", ") + ` detectadas sobre ${messages.length} mensajes SIP.`;
    return {
        overallStatus,
        summary,
        stats: {
            totalMessages: messages.length,
            callIdsCount: callIds.size,
            requestsCount,
            responsesCount,
            retransmissionsCount,
            errorResponsesCount: fatalSipErrors.length,
            authChallengesCount: authChallenges.length,
            mediaCodecs,
            maxLatencyMs,
            packetLossPercent,
            handshakeComplete,
            cleanBye
        },
        findings
    };
}
async function diagnoseConversation(organizationId, conversationId) {
    if (!CONVERSATION_ID_PATTERN.test(conversationId)) {
        throw new app_error_js_1.NocError("Formato de Conversation ID inválido.", 400, "INVALID_CONVERSATION_ID");
    }
    let details;
    try {
        details = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/analytics/conversations/${encodeURIComponent(conversationId)}/details`);
    }
    catch (error) {
        if (error instanceof app_error_js_1.NocError && error.statusCode === 404) {
            throw new app_error_js_1.NocError("Conversation ID no encontrado.", 404, "CONVERSATION_NOT_FOUND");
        }
        throw error;
    }
    const participants = Array.isArray(details.participants)
        ? details.participants
        : [];
    const segments = participants.flatMap((participant) => Array.isArray(participant.sessions)
        ? participant.sessions.flatMap((session) => Array.isArray(session.segments) ? session.segments : [])
        : []);
    const disconnectSegment = segments.find((segment) => segment.disconnectType || segment.disconnectReason || segment.sipResponseCode);
    const flows = segments
        .map((segment) => segment.flowId)
        .filter((flow) => typeof flow === "string");
    const queueIds = [
        ...new Set(segments
            .map((segment) => segment.queueId)
            .filter((queueId) => typeof queueId === "string"))
    ];
    const userIds = [
        ...new Set(participants
            .map((participant) => participant.userId)
            .filter((userId) => typeof userId === "string" && Boolean(userId)))
    ];
    const startDate = typeof details.conversationStart === "string" ? details.conversationStart : null;
    const endDate = typeof details.conversationEnd === "string" ? details.conversationEnd : null;
    const trunkIpsPromise = (0, genesys_trunk_service_js_1.listGenesysTrunksWithSrtp)(organizationId)
        .then((trunks) => {
        const ips = new Set();
        for (const trunk of trunks) {
            if (trunk.trunkType !== "EXTERNAL")
                continue;
            for (const s of trunk.sipServers ?? []) {
                if (s.trim())
                    ips.add(s.trim());
            }
            if (trunk.terminationFqdn && !isGenesysHost(trunk.terminationFqdn)) {
                ips.add(trunk.terminationFqdn.trim());
            }
        }
        return [...ips];
    })
        .catch(() => []);
    const [queueNames, userNames, flowNames, trunkConfiguredIps, recordings] = await Promise.all([
        Promise.all(queueIds.slice(0, 15).map(async (queueId) => {
            try {
                const queue = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/routing/queues/${encodeURIComponent(queueId)}`);
                return queue.name?.trim() || null;
            }
            catch (error) {
                if (error instanceof app_error_js_1.NocError && (error.statusCode === 403 || error.statusCode === 404)) {
                    return null;
                }
                throw error;
            }
        })),
        Promise.all(userIds.slice(0, 15).map(async (userId) => {
            try {
                const user = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/users/${encodeURIComponent(userId)}`);
                return user.name?.trim() || null;
            }
            catch (error) {
                if (error instanceof app_error_js_1.NocError && (error.statusCode === 403 || error.statusCode === 404)) {
                    return null;
                }
                throw error;
            }
        })),
        Promise.all([...new Set(flows)].slice(0, 15).map(async (flowId) => {
            try {
                const flow = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/flows/${encodeURIComponent(flowId)}`);
                return flow.name?.trim() || null;
            }
            catch (error) {
                if (error instanceof app_error_js_1.NocError && (error.statusCode === 403 || error.statusCode === 404)) {
                    return null;
                }
                throw error;
            }
        })),
        trunkIpsPromise,
        fetchConversationRecordings(organizationId, conversationId)
    ]);
    const queueNameById = new Map();
    queueIds.slice(0, 15).forEach((qid, idx) => {
        const qname = queueNames[idx];
        if (qname)
            queueNameById.set(qid, qname);
    });
    const userNameById = new Map();
    userIds.slice(0, 15).forEach((userId, idx) => {
        const name = userNames[idx];
        if (name)
            userNameById.set(userId, name);
    });
    const flowNameById = new Map();
    [...new Set(flows)].slice(0, 15).forEach((flowId, idx) => {
        const name = flowNames[idx];
        if (name)
            flowNameById.set(flowId, name);
    });
    const sipTrace = await fetchSipTrace(organizationId, conversationId, startDate, endDate, trunkConfiguredIps);
    const duration = startDate && endDate
        ? Math.max(0, Math.round((new Date(endDate).getTime() - new Date(startDate).getTime()) / 1000))
        : null;
    const minMos = typeof details.mediaStatsMinConversationMos === "number"
        ? details.mediaStatsMinConversationMos
        : null;
    const minRFactor = typeof details.mediaStatsMinConversationRFactor === "number"
        ? details.mediaStatsMinConversationRFactor
        : null;
    let totalReceivedPackets = 0;
    let totalDiscardedPackets = 0;
    let maxLatencyMs = null;
    const codecsSet = new Set();
    const mappedParticipants = participants.map((participant) => {
        const sessions = Array.isArray(participant.sessions)
            ? participant.sessions
            : [];
        const userId = typeof participant.userId === "string" ? participant.userId : null;
        const participantId = typeof participant.participantId === "string" ? participant.participantId : null;
        const participantNames = [participant.participantName, participant.name]
            .filter((name) => typeof name === "string")
            .map((name) => name.trim())
            .filter((name) => Boolean(name) && !isObjectId(name) && name !== userId && name !== participantId);
        const purpose = typeof participant.purpose === "string" ? participant.purpose : "Desconocido";
        return {
            name: participantNames[0] ?? (userId ? userNameById.get(userId) : undefined) ?? purpose,
            type: purpose,
            participantId,
            sessions: sessions.map((session) => {
                const endpointStats = Array.isArray(session.mediaEndpointStats)
                    ? session.mediaEndpointStats
                    : [];
                for (const stat of endpointStats) {
                    if (typeof stat.receivedPackets === "number" && stat.receivedPackets >= 0) {
                        totalReceivedPackets += stat.receivedPackets;
                    }
                    if (typeof stat.discardedPackets === "number" && stat.discardedPackets >= 0) {
                        totalDiscardedPackets += stat.discardedPackets;
                    }
                    if (typeof stat.maxLatencyMs === "number" && stat.maxLatencyMs >= 0) {
                        maxLatencyMs = maxLatencyMs === null ? stat.maxLatencyMs : Math.max(maxLatencyMs, stat.maxLatencyMs);
                    }
                    if (Array.isArray(stat.codecs)) {
                        for (const c of stat.codecs)
                            codecsSet.add(String(c));
                    }
                }
                const primaryStats = endpointStats[0] ?? {};
                const sessionSegments = Array.isArray(session.segments)
                    ? session.segments
                    : [];
                return {
                    sessionId: typeof session.sessionId === "string" ? session.sessionId : null,
                    direction: typeof session.direction === "string" ? session.direction : null,
                    mediaType: typeof session.mediaType === "string" ? session.mediaType : null,
                    provider: typeof session.provider === "string" ? session.provider : null,
                    ani: maskIdentifier(typeof session.ani === "string" ? session.ani : null),
                    dnis: maskIdentifier(typeof session.dnis === "string" ? session.dnis : null),
                    remoteName: typeof session.remoteNameDisplayable === "string"
                        ? session.remoteNameDisplayable
                        : null,
                    minMos: typeof primaryStats.minMos === "number" ? primaryStats.minMos : null,
                    minRFactor: typeof primaryStats.minRFactor === "number" ? primaryStats.minRFactor : null,
                    maxLatencyMs: typeof primaryStats.maxLatencyMs === "number" ? primaryStats.maxLatencyMs : null,
                    codecs: Array.isArray(primaryStats.codecs)
                        ? primaryStats.codecs.map(String)
                        : [],
                    segments: sessionSegments.map((segment) => ({
                        segmentType: typeof segment.segmentType === "string" ? segment.segmentType : "Desconocido",
                        start: typeof segment.segmentStart === "string" ? segment.segmentStart : null,
                        end: typeof segment.segmentEnd === "string" ? segment.segmentEnd : null,
                        queueId: typeof segment.queueId === "string" ? segment.queueId : null,
                        queueName: typeof segment.queueId === "string"
                            ? (queueNameById.get(segment.queueId) ?? null)
                            : null,
                        disconnectType: typeof segment.disconnectType === "string" ? segment.disconnectType : null,
                        wrapUpCode: typeof segment.wrapUpCode === "string" ? segment.wrapUpCode : null
                    }))
                };
            })
        };
    });
    const totalPackets = totalReceivedPackets + totalDiscardedPackets;
    const packetLossPercent = totalPackets > 0 ? Number(((totalDiscardedPackets / totalPackets) * 100).toFixed(2)) : null;
    const disconnect = {
        reason: typeof disconnectSegment?.disconnectReason === "string"
            ? disconnectSegment.disconnectReason
            : typeof disconnectSegment?.disconnectType === "string"
                ? disconnectSegment.disconnectType
                : null,
        sipCode: typeof disconnectSegment?.sipResponseCode === "number"
            ? disconnectSegment.sipResponseCode
            : null,
        party: typeof disconnectSegment?.disconnectBy === "string" ? disconnectSegment.disconnectBy : null
    };
    const pcapAnalysis = analyzePcapAndMedia({
        sipTrace,
        participants: mappedParticipants,
        minMos,
        minRFactor,
        maxLatencyMs,
        packetLossPercent,
        mediaCodecs: [...codecsSet],
        durationSeconds: duration,
        conversationEnd: endDate,
        disconnect,
        recordings
    });
    return {
        conversationId,
        source: "Genesys Cloud",
        conversationStart: startDate,
        conversationEnd: endDate,
        originatingDirection: typeof details.originatingDirection === "string" ? details.originatingDirection : null,
        divisionIds: Array.isArray(details.divisionIds)
            ? details.divisionIds.map(String)
            : [],
        minMos,
        minRFactor,
        queues: [...new Set(queueNames.filter((name) => name !== null))],
        participants: mappedParticipants,
        durationSeconds: duration,
        architectFlow: flows[0] ? flowNameById.get(flows[0]) ?? null : null,
        disconnect,
        sipTrace,
        pcapAnalysis,
        recordings,
        rawAvailable: true
    };
}
