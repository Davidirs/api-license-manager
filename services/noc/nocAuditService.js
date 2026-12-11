"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.queryAuditLogs = queryAuditLogs;
exports.getRecentChanges = getRecentChanges;
const app_error_js_1 = require("./nocErrors");
const genesys_client_js_1 = require("./nocGenesysClient");
const AUDIT_CACHE_TTL_MS = 3 * 60_000;
const DIRECTORY_CACHE_TTL_MS = 5 * 60_000;
const auditCache = new Map();
const inFlightDefaultAudits = new Map();
const directoryCache = new Map();
const inFlightDirectories = new Map();
async function loadIdentityDirectory(org) {
    const organizationId = typeof org === "string" ? org : org.id;
    const cached = directoryCache.get(organizationId);
    if (cached && cached.expiresAt > Date.now()) {
        return cached;
    }
    const existing = inFlightDirectories.get(organizationId);
    if (existing)
        return existing;
    const task = (async () => {
        const users = new Map();
        const clients = new Map();
        const [usersPages, oauthClientsRes] = await Promise.all([
            (async () => {
                const allUsers = [];
                for (let pageNumber = 1; pageNumber <= 4; pageNumber++) {
                    try {
                        const res = await (0, genesys_client_js_1.genesysRequest)(organizationId, `/api/v2/users?pageSize=500&state=any&pageNumber=${pageNumber}`);
                        allUsers.push(...(res.entities ?? []));
                        if (!res.pageCount || pageNumber >= res.pageCount)
                            break;
                    }
                    catch {
                        break;
                    }
                }
                return allUsers;
            })(),
            (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/oauth/clients?pageSize=100").catch(() => ({ entities: [] }))
        ]);
        for (const u of usersPages) {
            if (u.id && u.name) {
                users.set(u.id, { name: u.name, email: typeof u.email === "string" ? u.email : null });
            }
        }
        for (const c of oauthClientsRes.entities ?? []) {
            if (c.id && c.name) {
                clients.set(c.id, c.name);
            }
        }
        const dir = {
            users,
            clients,
            expiresAt: Date.now() + DIRECTORY_CACHE_TTL_MS
        };
        directoryCache.set(organizationId, dir);
        return dir;
    })().finally(() => {
        if (inFlightDirectories.get(organizationId) === task) {
            inFlightDirectories.delete(organizationId);
        }
    });
    inFlightDirectories.set(organizationId, task);
    return task;
}
function resolveCategory(serviceName, entityType, entityName) {
    const svc = (serviceName ?? "").toLowerCase();
    const et = (entityType ?? "").toLowerCase();
    const en = (entityName ?? "").toLowerCase();
    if (svc === "oauth" || et.includes("oauth") || et === "client" || et === "token" || et === "accesstoken") {
        return "OAuth";
    }
    if (svc === "peoplepermissions" || svc === "authorization" || et === "role" || et === "mfaverifier" || et === "authuser") {
        return "Seguridad / Roles";
    }
    if (svc === "architect" || et.includes("flow")) {
        return "Architect";
    }
    if (svc === "datatables" || et.includes("datatable")) {
        return "Data Table";
    }
    if (et.includes("edge") && !et.includes("knowledge")) {
        return "Edge";
    }
    if (et.includes("trunk") || svc === "telephony") {
        return en.includes("route") || et.includes("route") || et.includes("did") ? "Call Route" : "Trunk";
    }
    if (et.includes("route") || et.includes("did")) {
        return "Call Route";
    }
    if (svc === "integrations" || et.includes("integration") || et.includes("action") || et.includes("credential")) {
        return "Integraciones";
    }
    if (svc === "directory" || et === "user" || et === "group") {
        return "Directorio";
    }
    if (svc === "contactcenter" || svc === "outbound" || et === "queue" || et === "campaign" || et === "contactlist") {
        return "Contact Center";
    }
    return "Otro";
}
function compactTextValues(values) {
    if (!Array.isArray(values))
        return [];
    return values.map((v) => {
        if (typeof v === "string") {
            const trimmed = v.replace(/\s+/g, " ").trim();
            return trimmed.length > 220 ? `${trimmed.slice(0, 217)}...` : trimmed;
        }
        try {
            const s = JSON.stringify(v);
            return s.length > 220 ? `${s.slice(0, 217)}...` : s;
        }
        catch {
            return String(v);
        }
    });
}
function evaluateSecurityRisk(params) {
    const { category, serviceName, entityType, entityName, action, propertyChanges, messageText } = params;
    const act = action.toLowerCase();
    const et = (entityType ?? "").toLowerCase();
    const en = (entityName ?? "").toLowerCase();
    const propsText = JSON.stringify(propertyChanges).toLowerCase();
    // 1) Direct OAuth changes (Client creation, secret rotation, IP removal, redirect URI, token TTL, deletion)
    if (category === "OAuth") {
        const isReadOnly = act === "read" || act === "view" || act === "list";
        if (!isReadOnly) {
            return {
                securityFlag: "Crítica",
                securityReason: `Modificación crítica en OAuth (${action} en ${entityType ?? "OAuthClient"}): verificar autorización por posible compromiso/hackeo.`
            };
        }
    }
    // 2) Privilege escalation or OAuth/Security role tampering or MFA disabling
    if (category === "Seguridad / Roles") {
        const highPrivilegeRole = /admin|master|super|developer|oauth|security|owner|pc_admin/i.test(en);
        const touchesOauthPerms = /oauth|authorization|role|secret|token|ipaddress|allow/i.test(propsText);
        if ((et === "role" || et === "policy" || et === "trust") && (highPrivilegeRole || touchesOauthPerms) && act !== "read") {
            return {
                securityFlag: "Crítica",
                securityReason: `Cambio de privilegios o permisos sensibles en rol '${entityName ?? entityType}' (${action}).`
            };
        }
        if (et === "mfaverifier" && (act.includes("delete") || act.includes("disable") || act.includes("remove"))) {
            return {
                securityFlag: "Crítica",
                securityReason: `Desactivación o eliminación de MFA (${action}) — riesgo de toma de cuenta.`
            };
        }
        if (act === "authenticationfailed") {
            return {
                securityFlag: "Advertencia",
                securityReason: `Intento fallido de autenticación${messageText ? `: ${messageText}` : ""}.`
            };
        }
        if (act !== "read") {
            return {
                securityFlag: "Advertencia",
                securityReason: `Cambio en seguridad/roles (${serviceName ?? "Seguridad"} · ${action}).`
            };
        }
    }
    // 3) Integration credentials / trunks / edges critical infra changes
    if (category === "Integraciones" && (et.includes("credential") || propsText.includes("secret") || propsText.includes("oauth"))) {
        return {
            securityFlag: "Crítica",
            securityReason: `Modificación de credenciales/OAuth en integraciones (${action}).`
        };
    }
    if ((category === "Trunk" || category === "Edge") && (act === "delete" || act === "update" || act === "create")) {
        return {
            securityFlag: "Advertencia",
            securityReason: `Cambio en infraestructura telefónica (${entityType ?? category} · ${action}).`
        };
    }
    return { securityFlag: "Normal", securityReason: null };
}
function mapAuditRecord(record, index, directory) {
    const serviceName = typeof record.serviceName === "string" && record.serviceName.trim() ? record.serviceName.trim() : null;
    const entityType = typeof record.entityType === "string" && record.entityType.trim() ? record.entityType.trim() : null;
    const action = typeof record.action === "string" && record.action.trim() ? record.action.trim() : "Sin acción reportada";
    const userId = record.user?.id && record.user.id.trim() ? record.user.id.trim() : null;
    const clientId = record.client?.id && record.client.id.trim() ? record.client.id.trim() : null;
    const userDir = userId ? directory.users.get(userId) : undefined;
    const clientDirName = clientId ? directory.clients.get(clientId) : undefined;
    const rawEntityId = record.entity && typeof record.entity === "object" && record.entity.id?.trim()
        ? record.entity.id.trim()
        : null;
    const rawEntityName = (typeof record.entityName === "string" && record.entityName.trim()) ||
        (record.entity && typeof record.entity === "object" && typeof record.entity.name === "string" && record.entity.name.trim()) ||
        (typeof record.name === "string" && record.name.trim()) ||
        (typeof record.entity === "string" && record.entity.trim()) ||
        null;
    // Resolve entity user name when Directory/User audit only includes entity.id
    const resolvedEntityUser = rawEntityId ? directory.users.get(rawEntityId) : undefined;
    const resolvedEntityClient = rawEntityId ? directory.clients.get(rawEntityId) : undefined;
    const entityName = rawEntityName ?? resolvedEntityUser?.name ?? resolvedEntityClient ?? null;
    let actorType = "system";
    let actorId = null;
    let actorName = null;
    let actorEmail = null;
    if (userId) {
        actorType = "user";
        actorId = userId;
        actorName = userDir?.name ?? record.user?.name ?? "Usuario externo / Partner";
        actorEmail = userDir?.email ?? null;
    }
    else if (clientId) {
        actorType = "oauth_client";
        actorId = clientId;
        actorName = clientDirName ?? record.client?.name ?? "Cliente OAuth";
    }
    else {
        actorType = "system";
        actorName = "Sistema / Automático";
    }
    const clientName = clientId ? (clientDirName ?? record.client?.name ?? null) : null;
    const remoteIp = Array.isArray(record.remoteIp)
        ? record.remoteIp.filter(Boolean).join(", ") || null
        : typeof record.remoteIp === "string" && record.remoteIp.trim()
            ? record.remoteIp.trim()
            : null;
    const propertyChanges = [];
    for (const pc of record.propertyChanges ?? []) {
        if (!pc?.property)
            continue;
        propertyChanges.push({
            property: pc.property,
            oldValues: compactTextValues(pc.oldValues),
            newValues: compactTextValues(pc.newValues)
        });
    }
    for (const ec of record.entityChanges ?? []) {
        if (!ec?.entityName && !ec?.entityId)
            continue;
        propertyChanges.push({
            property: `${ec.entityType ?? "Entidad"}: ${ec.entityName ?? ec.entityId}`,
            oldValues: compactTextValues(ec.oldValues),
            newValues: compactTextValues(ec.newValues)
        });
    }
    const messageText = typeof record.message?.message === "string" && record.message.message.trim()
        ? record.message.message.trim()
        : null;
    const changesSummary = propertyChanges.length > 0
        ? propertyChanges
            .slice(0, 3)
            .map((pc) => {
            const oldTxt = pc.oldValues.length ? pc.oldValues.join(", ") : "—";
            const newTxt = pc.newValues.length ? pc.newValues.join(", ") : "—";
            return `${pc.property}: ${oldTxt} → ${newTxt}`;
        })
            .join(" | ")
        : messageText;
    const category = resolveCategory(serviceName, entityType, entityName);
    const { securityFlag, securityReason } = evaluateSecurityRisk({
        category,
        serviceName,
        entityType,
        entityName,
        action,
        propertyChanges,
        messageText
    });
    const timeValue = record.eventDate ?? record.date ?? record.dateCreated ?? record.timestamp ?? null;
    const detail = entityName ??
        ([serviceName, entityType].filter(Boolean).join(" · ") || "Detalle no disponible");
    return {
        id: String(record.id ?? record.transactionId ?? `audit-${index}`),
        time: typeof timeValue === "string" && !Number.isNaN(Date.parse(timeValue)) ? timeValue : null,
        category,
        serviceName,
        entityType,
        action,
        detail,
        actorName,
        actorId,
        actorEmail,
        actorType,
        clientName,
        clientId,
        entityName,
        entityId: rawEntityId,
        remoteIp,
        status: typeof record.status === "string" && record.status.trim() ? record.status.trim() : null,
        securityFlag,
        securityReason,
        changesSummary,
        propertyChanges
    };
}
/**
 * Consulta registros de auditoría en Genesys Cloud para un rango fecha/hora,
 * resolviendo nombres e IDs reales de usuarios/clientes OAuth y detectando
 * cambios sospechosos o críticos en OAuth / privilegios.
 */
async function queryAuditLogs(org, options) {
    const organizationId = typeof org === "string" ? org : org.id;
    const nowMs = Date.now();
    const isDefaultRange = !options?.startDate && !options?.endDate;
    const endMsRaw = options?.endDate ? Date.parse(options.endDate) : nowMs;
    const startMsRaw = options?.startDate ? Date.parse(options.startDate) : nowMs - 24 * 60 * 60 * 1000;
    if (Number.isNaN(startMsRaw) || Number.isNaN(endMsRaw)) {
        throw new app_error_js_1.NocError("Formato de fecha/hora inválido para auditoría.", 400, "INVALID_AUDIT_INTERVAL");
    }
    const safeEndMs = Math.min(nowMs, endMsRaw);
    const safeStartMs = Math.min(startMsRaw, safeEndMs - 60_000);
    const startDate = new Date(safeStartMs).toISOString();
    const endDate = new Date(safeEndMs).toISOString();
    if (isDefaultRange) {
        const cached = auditCache.get(organizationId);
        if (cached && cached.expiresAt > nowMs) {
            return cached.data;
        }
        const existing = inFlightDefaultAudits.get(organizationId);
        if (existing)
            return existing;
    }
    const runQuery = async () => {
        const pageSize = Math.min(100, Math.max(10, options?.pageSize ?? 100));
        try {
            const [firstPage, directory] = await Promise.all([
                (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/audits/query/realtime", {
                    method: "POST",
                    body: { interval: `${startDate}/${endDate}`, pageSize, pageNumber: 1 }
                }),
                loadIdentityDirectory(organizationId)
            ]);
            const rawRecords = [...(firstPage.entities ?? [])];
            if (!isDefaultRange && (firstPage.pageCount ?? 1) > 1) {
                try {
                    const secondPage = await (0, genesys_client_js_1.genesysRequest)(organizationId, "/api/v2/audits/query/realtime", {
                        method: "POST",
                        body: { interval: `${startDate}/${endDate}`, pageSize, pageNumber: 2 }
                    });
                    rawRecords.push(...(secondPage.entities ?? []));
                }
                catch {
                    // Mantiene la primera página si falla la segunda.
                }
            }
            const changes = rawRecords.map((record, index) => mapAuditRecord(record, index, directory));
            // Detect bursts of failed logins (>= 5 AuthenticationFailed from same IP/user in window)
            const failedCountsByIpOrUser = new Map();
            for (const ch of changes) {
                if (ch.action.toLowerCase() === "authenticationfailed") {
                    const key = ch.actorId ?? ch.remoteIp ?? "unknown";
                    failedCountsByIpOrUser.set(key, (failedCountsByIpOrUser.get(key) ?? 0) + 1);
                }
            }
            for (const ch of changes) {
                if (ch.action.toLowerCase() === "authenticationfailed") {
                    const key = ch.actorId ?? ch.remoteIp ?? "unknown";
                    const n = failedCountsByIpOrUser.get(key) ?? 0;
                    if (n >= 5) {
                        ch.securityFlag = "Crítica";
                        ch.securityReason = `Ráfaga de ${n} fallos de autenticación detectados (${ch.remoteIp ?? ch.actorId}) — posible ataque de fuerza bruta.`;
                    }
                }
            }
            changes.sort((a, b) => {
                const ta = a.time ? Date.parse(a.time) : 0;
                const tb = b.time ? Date.parse(b.time) : 0;
                return tb - ta;
            });
            const criticalSecurityCount = changes.filter((c) => c.securityFlag === "Crítica").length;
            const warningSecurityCount = changes.filter((c) => c.securityFlag === "Advertencia").length;
            const result = {
                available: true,
                startDate,
                endDate,
                total: changes.length,
                criticalSecurityCount,
                warningSecurityCount,
                changes,
                error: null
            };
            if (isDefaultRange) {
                auditCache.set(organizationId, { expiresAt: Date.now() + AUDIT_CACHE_TTL_MS, data: result });
            }
            return result;
        }
        catch (error) {
            const result = {
                available: false,
                startDate,
                endDate,
                total: 0,
                criticalSecurityCount: 0,
                warningSecurityCount: 0,
                changes: [],
                error: error instanceof app_error_js_1.NocError ? error.message : "No se pudo consultar la auditoría de Genesys Cloud."
            };
            if (isDefaultRange) {
                const ttl = error instanceof app_error_js_1.NocError && error.statusCode === 429 ? 15_000 : 60_000;
                auditCache.set(organizationId, { expiresAt: Date.now() + ttl, data: result });
            }
            return result;
        }
    };
    if (isDefaultRange) {
        const task = runQuery().finally(() => {
            if (inFlightDefaultAudits.get(organizationId) === task) {
                inFlightDefaultAudits.delete(organizationId);
            }
        });
        inFlightDefaultAudits.set(organizationId, task);
        return task;
    }
    return runQuery();
}
async function getRecentChanges(org) {
    const result = await queryAuditLogs(org);
    return {
        available: result.available,
        changes: result.changes,
        error: result.error
    };
}
