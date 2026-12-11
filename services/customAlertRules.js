// Motor de Notificaciones Personalizadas por Organización (`custom_alert_rules`).
//
// Las reglas pertenecen a la organización (definen QUÉ medir y sus umbrales).
// Cada usuario decide individualmente a qué reglas suscribirse (`subscribers: [username]`),
// reutilizando su propia configuración de destinatarios de correo, WhatsApp,
// idioma y horario silencioso definida en la pestaña "Notificaciones" (`users/{username}.preferences`).
//
// Incluye trazabilidad completa de cambios (`createdBy`, `updatedBy`, `auditHistory`)
// y registro en `accessLogs` (`auditLog.js`).

const crypto = require("crypto");
const { db } = require("../firebase");
const { getApiUrl } = require("../utils/genesysRegions");
const { fetchBillableUsage, fetchCurrentPeriod } = require("./genesysBilling");
const { enqueueEmail } = require("./emailQueue");
const { enqueueWhatsapp } = require("./whatsappQueue");
const { normalizeNumbers } = require("../utils/whaibot");
const { quietHoursDelayMs } = require("../utils/quietHours");
const { normalizeLanguage } = require("../utils/emailI18n");
const { EVENT, logEvent } = require("../utils/auditLog");
const {
  extractMissingPermissions,
  reportSystemIssue,
  resolveSystemIssue,
} = require("../utils/systemStatus");

const COLLECTION = "custom_alert_rules";
const MAX_AUDIT_ENTRIES = 50;
const DEFAULT_COOLDOWN_HOURS = Number(process.env.MONITOR_ALERT_COOLDOWN_HOURS) || 24;

const RULE_TYPES = {
  division_license_quota: {
    type: "division_license_quota",
    label: "Límite de licencias por división",
    description: "Asigna cupos de licencias CX o add-ons por división y notifica al acercarse o superar el límite.",
  },
  data_actions_count_limit: {
    type: "data_actions_count_limit",
    label: "Límite de Data Actions creadas",
    description: "Monitorea cuántas Data Actions existen en la organización y avisa antes de alcanzar el tope.",
  },
};

function shortHash(text) {
  return crypto.createHash("sha1").update(String(text)).digest("hex").slice(0, 10);
}

// ── Llamadas ligeras a Genesys Cloud ─────────────────────────────────────────

async function genesysGetJson(region, token, path, { orgId, orgname, issueKey, fallbackPerms = [] } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const response = await fetch(`${getApiUrl(region)}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      if (response.status === 403 && orgId && issueKey) {
        const perms = extractMissingPermissions(detail);
        reportSystemIssue({
          orgId,
          orgname: orgname || orgId,
          issueKey,
          category: "permissions",
          endpoint: `GET ${path.split("?")[0]}`,
          statusCode: 403,
          missingPermissions: perms.length > 0 ? perms : fallbackPerms,
          message: `Permisos insuficientes para evaluar notificación personalizada (${issueKey}).`,
        });
      }
      const err = new Error(`Genesys ${response.status} en ${path}`);
      err.status = response.status;
      throw err;
    }
    if (orgId && issueKey) resolveSystemIssue(orgId, issueKey);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function loadOrgDivisionsAndUsers({ region, token, orgId, orgname }) {
  const divisionsMap = new Map();
  for (let page = 1; page <= 10; page++) {
    const data = await genesysGetJson(region, token, `/api/v2/authorization/divisions?pageSize=100&pageNumber=${page}`, {
      orgId,
      orgname,
      issueKey: "custom_alerts_divisions",
      fallbackPerms: ["authorization:division:view"],
    }).catch(() => null);
    if (!data) break;
    for (const div of data.entities || []) {
      divisionsMap.set(div.id, { id: div.id, name: div.name || div.id, assignedUsers: 0 });
    }
    if (!data.pageCount || page >= data.pageCount) break;
  }

  const emailToDivision = new Map();
  for (let page = 1; page <= 50; page++) {
    const data = await genesysGetJson(region, token, `/api/v2/users?pageSize=100&pageNumber=${page}&state=active`, {
      orgId,
      orgname,
      issueKey: "custom_alerts_users",
      fallbackPerms: ["directory:user:view"],
    });
    for (const u of data.entities || []) {
      const email = String(u.email || u.username || "").trim().toLowerCase();
      const divId = u.division?.id || "unassigned";
      const divName = u.division?.name || divisionsMap.get(divId)?.name || "Sin división";
      if (!divisionsMap.has(divId)) {
        divisionsMap.set(divId, { id: divId, name: divName, assignedUsers: 0 });
      }
      divisionsMap.get(divId).assignedUsers += 1;
      if (email) {
        emailToDivision.set(email, { divisionId: divId, divisionName: divisionsMap.get(divId).name });
      }
    }
    if (!data.pageCount || page >= data.pageCount) break;
  }

  const divisions = [...divisionsMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { divisions, emailToDivision };
}

async function loadDataActionsInventory({ region, token, orgId, orgname }) {
  let totalCount = 0;
  let customCount = 0;
  let staticCount = 0;
  const byCategory = new Map();

  for (let page = 1; page <= 30; page++) {
    const data = await genesysGetJson(
      region,
      token,
      `/api/v2/integrations/actions?pageSize=100&pageNumber=${page}&includeAuthActions=false`,
      {
        orgId,
        orgname,
        issueKey: "custom_alerts_data_actions",
        fallbackPerms: ["integrations:action:view"],
      },
    );
    const entities = data.entities || [];
    for (const a of entities) {
      totalCount += 1;
      const isCustom = String(a.id || "").startsWith("custom_-_");
      if (isCustom) customCount += 1;
      else staticCount += 1;

      const cat = a.category || a.integration?.name || "Sin categoría";
      const entry = byCategory.get(cat) || { category: cat, total: 0, custom: 0 };
      entry.total += 1;
      if (isCustom) entry.custom += 1;
      byCategory.set(cat, entry);
    }
    if (!data.pageCount || page >= data.pageCount) break;
  }

  return {
    totalCount,
    customCount,
    staticCount,
    categories: [...byCategory.values()].sort((a, b) => b.custom - a.custom || b.total - a.total),
  };
}

// ── Contexto compartido por evaluación de organización ───────────────────────

function createEvaluationContext({ orgId, orgname, region, token, client }) {
  let cachedClientPromise = client ? Promise.resolve(client) : null;
  let divisionsPromise = null;
  let billablePromise = null;
  let actionsPromise = null;

  return {
    orgId,
    orgname,
    region,
    token,
    async getClient() {
      if (!cachedClientPromise) {
        cachedClientPromise = fetchCurrentPeriod(token, region).then((r) => r.client);
      }
      return cachedClientPromise;
    },
    async getDivisionsAndUsers() {
      if (!divisionsPromise) {
        divisionsPromise = loadOrgDivisionsAndUsers({ region, token, orgId, orgname });
      }
      return divisionsPromise;
    },
    async getBillableUsage() {
      if (!billablePromise) {
        billablePromise = (async () => {
          const c = await this.getClient();
          return fetchBillableUsage(token, region, c?.facturacion?.inicio, c?.facturacion?.final);
        })();
      }
      return billablePromise;
    },
    async getDataActionsInventory() {
      if (!actionsPromise) {
        actionsPromise = loadDataActionsInventory({ region, token, orgId, orgname });
      }
      return actionsPromise;
    },
  };
}

// ── Evaluadores por tipo de regla (`RULE_EVALUATORS`) ────────────────────────

const RULE_EVALUATORS = {
  async division_license_quota(ctx, config = {}) {
    const mode = config.mode === "assigned" ? "assigned" : "consumed";
    const warningPct = Number.isFinite(Number(config.warningPct)) ? Number(config.warningPct) : 90;
    const quotas = Array.isArray(config.quotas) ? config.quotas : [];

    const [{ divisions, emailToDivision }, billable] = await Promise.all([
      ctx.getDivisionsAndUsers(),
      mode === "consumed" ? ctx.getBillableUsage() : Promise.resolve(null),
    ]);

    const usages = Array.isArray(billable?.usages) ? billable.usages : [];
    const divById = new Map(divisions.map((d) => [d.id, d]));
    const divByName = new Map(divisions.map((d) => [d.name.toLowerCase(), d]));

    const items = [];
    for (const q of quotas) {
      const limit = Math.max(0, Number(q.limit || 0));
      const divRecord =
        divById.get(q.divisionId) ||
        (q.divisionName ? divByName.get(String(q.divisionName).toLowerCase()) : null);
      const resolvedDivId = divRecord?.id || q.divisionId;
      const resolvedDivName = divRecord?.name || q.divisionName || resolvedDivId;
      const assignedInDiv = divRecord?.assignedUsers ?? 0;

      let used = 0;
      let recentUsers = [];

      if (mode === "assigned") {
        used = assignedInDiv;
      } else {
        const usageEntry = usages.find((u) => u.name === q.licenseName);
        const resources = Array.isArray(usageEntry?.resources) ? usageEntry.resources : [];
        const matched = resources.filter((r) => {
          const email = String(r?.name || "").trim().toLowerCase();
          const uDiv = emailToDivision.get(email);
          if (!uDiv) return false;
          return (
            uDiv.divisionId === resolvedDivId ||
            uDiv.divisionName.toLowerCase() === String(resolvedDivName).toLowerCase()
          );
        });
        used = matched.length;
        if (used > limit && limit >= 0) {
          const overCount = used - limit;
          recentUsers = [...matched]
            .sort((a, b) => (Date.parse(b?.date || "") || 0) - (Date.parse(a?.date || "") || 0))
            .slice(0, overCount)
            .map((r) => ({ name: r.name, date: r.date || null }));
        }
      }

      const pct = limit > 0 ? Math.round((used / limit) * 100) : used > 0 ? 100 : 0;
      let status = "ok";
      if (used > limit) status = "exceeded";
      else if (warningPct > 0 && limit > 0 && pct >= warningPct) status = "warning";

      items.push({
        divisionId: resolvedDivId,
        divisionName: resolvedDivName,
        licenseName: q.licenseName || "Usuarios en división",
        mode,
        label:
          mode === "assigned"
            ? `${resolvedDivName} · Usuarios creados`
            : `${resolvedDivName} · ${q.licenseName}`,
        used,
        limit,
        pct,
        assignedUsers: assignedInDiv,
        status,
        detail:
          mode === "consumed"
            ? `${used} consumiendo ${q.licenseName} (de ${assignedInDiv} usuarios creados en ${resolvedDivName})`
            : `${used} usuarios activos creados en ${resolvedDivName}`,
        recentUsers,
      });
    }

    const exceeded = items.filter((i) => i.status === "exceeded");
    const warnings = items.filter((i) => i.status === "warning");
    const overallStatus = exceeded.length > 0 ? "exceeded" : warnings.length > 0 ? "warning" : "ok";
    const breachItems = overallStatus === "ok" ? [] : [...exceeded, ...warnings];
    const signature = breachItems
      .map((i) => `${i.divisionId}:${i.licenseName}:${i.status}:${i.limit}`)
      .sort()
      .join("|");

    let summaryMessage = "Todas las divisiones están dentro de los cupos asignados.";
    if (overallStatus === "exceeded") {
      summaryMessage = `${exceeded.length} cupo${exceeded.length === 1 ? "" : "s"} de licencia por división superó el límite configurado.`;
    } else if (overallStatus === "warning") {
      summaryMessage = `${warnings.length} cupo${warnings.length === 1 ? "" : "s"} de división alcanzó el umbral preventivo (${warningPct}%).`;
    }

    return {
      status: overallStatus,
      items,
      breachItems,
      signature,
      summaryMessage,
    };
  },

  async data_actions_count_limit(ctx, config = {}) {
    const scope = config.scope === "all" ? "all" : "custom";
    const maxLimit = Math.max(1, Number(config.maxLimit || 100));
    const warningPct = Number.isFinite(Number(config.warningPct)) ? Number(config.warningPct) : 85;

    const inv = await ctx.getDataActionsInventory();
    const used = scope === "all" ? inv.totalCount : inv.customCount;
    const pct = Math.round((used / maxLimit) * 100);

    let status = "ok";
    if (used >= maxLimit) status = "exceeded";
    else if (warningPct > 0 && pct >= warningPct) status = "warning";

    const scopeLabel = scope === "all" ? "Data Actions totales" : "Custom Data Actions";
    const remaining = Math.max(0, maxLimit - used);
    const item = {
      label: scopeLabel,
      scope,
      used,
      limit: maxLimit,
      pct,
      status,
      detail: `${inv.customCount} personalizadas (custom) y ${inv.staticCount} predefinidas · Restantes antes del tope: ${remaining}`,
      recentUsers: [],
    };

    const summaryMessage =
      status === "exceeded"
        ? `La organización alcanzó o superó el límite configurado de ${scopeLabel} (${used} / ${maxLimit}).`
        : status === "warning"
          ? `La organización está al ${pct}% del límite de ${scopeLabel} (${used} / ${maxLimit}, quedan ${remaining}).`
          : `Uso dentro de rango: ${used} de ${maxLimit} ${scopeLabel} (${pct}%).`;

    return {
      status,
      items: [item],
      breachItems: status === "ok" ? [] : [item],
      signature: status === "ok" ? "" : `da:${scope}:${status}:${maxLimit}`,
      summaryMessage,
    };
  },
};

// ── Metadata en vivo para construir reglas en el frontend ────────────────────

async function getOrgCustomAlertMetadata({ orgId, orgname, region, token }) {
  const ctx = createEvaluationContext({ orgId, orgname, region, token });
  const [client, divData, billable, actionsInv] = await Promise.all([
    ctx.getClient(),
    ctx.getDivisionsAndUsers(),
    ctx.getBillableUsage().catch(() => null),
    ctx.getDataActionsInventory().catch(() => ({
      totalCount: 0,
      customCount: 0,
      staticCount: 0,
      categories: [],
    })),
  ]);

  const licenses = [
    ...(client?.licencias || []).map((l) => ({
      name: l.name,
      kind: "license",
      prepay: Number(l.prepayQuantity || 0),
      usage: Number(l.usageQuantity || 0),
    })),
    ...(client?.addons || []).map((a) => ({
      name: a.name,
      kind: "addon",
      prepay: Number(a.prepayQuantity || 0),
      usage: Number(a.usageQuantity || 0),
    })),
  ];

  const consumedByDivision = {};
  for (const d of divData.divisions) {
    consumedByDivision[d.id] = {};
  }
  for (const u of billable?.usages || []) {
    for (const r of u.resources || []) {
      const email = String(r?.name || "").trim().toLowerCase();
      const div = divData.emailToDivision.get(email);
      if (!div) continue;
      if (!consumedByDivision[div.divisionId]) consumedByDivision[div.divisionId] = {};
      consumedByDivision[div.divisionId][u.name] =
        (consumedByDivision[div.divisionId][u.name] || 0) + 1;
    }
  }

  return {
    ruleTypes: Object.values(RULE_TYPES),
    divisions: divData.divisions.map((d) => ({
      ...d,
      consumedByLicense: consumedByDivision[d.id] || {},
    })),
    licenses,
    dataActions: actionsInv,
  };
}

// ── Validación y Trazabilidad (Auditoría) ────────────────────────────────────

function sanitizeConfig(type, raw = {}) {
  if (type === "division_license_quota") {
    const mode = raw.mode === "assigned" ? "assigned" : "consumed";
    const warningPct = Math.min(99, Math.max(0, Number.isFinite(Number(raw.warningPct)) ? Number(raw.warningPct) : 90));
    const quotas = (Array.isArray(raw.quotas) ? raw.quotas : [])
      .map((q) => ({
        divisionId: String(q.divisionId || "").trim(),
        divisionName: String(q.divisionName || "").trim(),
        licenseName: String(q.licenseName || "").trim(),
        limit: Math.max(0, Math.floor(Number(q.limit || 0))),
      }))
      .filter((q) => (q.divisionId || q.divisionName) && (mode === "assigned" || q.licenseName));

    if (quotas.length === 0) {
      throw new Error("Debes configurar al menos un cupo de división.");
    }
    return { mode, warningPct, quotas };
  }

  if (type === "data_actions_count_limit") {
    const scope = raw.scope === "all" ? "all" : "custom";
    const maxLimit = Math.max(1, Math.floor(Number(raw.maxLimit || 100)));
    const warningPct = Math.min(99, Math.max(0, Number.isFinite(Number(raw.warningPct)) ? Number(raw.warningPct) : 85));
    return { scope, maxLimit, warningPct };
  }

  throw new Error(`Tipo de regla no soportado: ${type}`);
}

function summarizeChanges(prev, next) {
  if (!prev) {
    if (next.type === "division_license_quota") {
      return `Creó la regla (${next.config.quotas.length} cupo${next.config.quotas.length === 1 ? "" : "s"} de división).`;
    }
    return `Creó la regla (tope ${next.config.maxLimit} Data Actions, preventivo ${next.config.warningPct}%).`;
  }

  const diffs = [];
  if (prev.name !== next.name) diffs.push(`nombre "${prev.name}" → "${next.name}"`);
  if (prev.enabled !== next.enabled) diffs.push(next.enabled ? "activó la regla" : "pausó la regla");

  if (next.type === "division_license_quota" && prev.type === "division_license_quota") {
    if (prev.config?.mode !== next.config?.mode) diffs.push(`modo ${prev.config?.mode} → ${next.config?.mode}`);
    if (prev.config?.warningPct !== next.config?.warningPct) {
      diffs.push(`umbral preventivo ${prev.config?.warningPct}% → ${next.config?.warningPct}%`);
    }
    const prevMap = new Map((prev.config?.quotas || []).map((q) => [`${q.divisionId}|${q.licenseName}`, q]));
    const nextMap = new Map((next.config?.quotas || []).map((q) => [`${q.divisionId}|${q.licenseName}`, q]));
    for (const [k, nq] of nextMap) {
      const pq = prevMap.get(k);
      const label = `${nq.divisionName || nq.divisionId}${nq.licenseName ? " · " + nq.licenseName : ""}`;
      if (!pq) diffs.push(`añadió cupo ${label} (${nq.limit})`);
      else if (pq.limit !== nq.limit) diffs.push(`cupo ${label}: ${pq.limit} → ${nq.limit}`);
    }
    for (const [k, pq] of prevMap) {
      if (!nextMap.has(k)) {
        const label = `${pq.divisionName || pq.divisionId}${pq.licenseName ? " · " + pq.licenseName : ""}`;
        diffs.push(`quitó cupo ${label}`);
      }
    }
  } else if (next.type === "data_actions_count_limit" && prev.type === "data_actions_count_limit") {
    if (prev.config?.maxLimit !== next.config?.maxLimit) {
      diffs.push(`límite ${prev.config?.maxLimit} → ${next.config?.maxLimit}`);
    }
    if (prev.config?.warningPct !== next.config?.warningPct) {
      diffs.push(`preventivo ${prev.config?.warningPct}% → ${next.config?.warningPct}%`);
    }
    if (prev.config?.scope !== next.config?.scope) {
      diffs.push(`alcance ${prev.config?.scope} → ${next.config?.scope}`);
    }
  }

  return diffs.length > 0 ? `Actualizó: ${diffs.join("; ")}.` : "Guardó la regla sin cambios estructurales.";
}

// ── CRUD y Suscripciones por Usuario ─────────────────────────────────────────

async function listCustomRules(orgId) {
  if (!db || !orgId) return [];
  const snap = await db.collection(COLLECTION).where("orgId", "==", String(orgId)).get();
  const list = [];
  snap.forEach((doc) => {
    const d = doc.data();
    list.push({
      id: doc.id,
      ...d,
      subscribers: Array.isArray(d.subscribers) ? d.subscribers : [],
    });
  });
  list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
  return list;
}

async function listOrgIdsWithActiveCustomRules() {
  if (!db) return new Set();
  const snap = await db.collection(COLLECTION).where("enabled", "==", true).get();
  const orgIds = new Set();
  snap.forEach((doc) => {
    const d = doc.data();
    if (d?.orgId && Array.isArray(d.subscribers) && d.subscribers.length > 0) {
      orgIds.add(String(d.orgId));
    }
  });
  return orgIds;
}

async function getCustomRuleById(id) {
  if (!db || !id) return null;
  const doc = await db.collection(COLLECTION).doc(String(id)).get();
  if (!doc.exists) return null;
  const d = doc.data();
  return {
    id: doc.id,
    ...d,
    subscribers: Array.isArray(d.subscribers) ? d.subscribers : [],
  };
}

async function saveCustomRule({ id, orgId, orgname, payload, actor, req }) {
  if (!db) throw new Error("Base de datos no disponible.");
  if (!orgId) throw new Error("orgId requerido.");

  const type = String(payload?.type || "").trim();
  if (!RULE_TYPES[type]) {
    throw new Error("Tipo de notificación personalizada no válido.");
  }

  const name = String(payload?.name || RULE_TYPES[type].label).trim();
  if (!name) throw new Error("El nombre de la regla es obligatorio.");

  const enabled = payload?.enabled !== false;
  const config = sanitizeConfig(type, payload?.config || {});

  const now = Date.now();
  const actorInfo = {
    username: String(actor?.username || "desconocido"),
    role: String(actor?.role || "client"),
  };

  let prev = null;
  let ref;
  if (id) {
    ref = db.collection(COLLECTION).doc(String(id));
    const snap = await ref.get();
    if (!snap.exists) throw new Error("La regla no existe.");
    prev = snap.data();
    if (String(prev.orgId) !== String(orgId)) {
      throw new Error("La regla no pertenece a esta organización.");
    }
  } else {
    ref = db.collection(COLLECTION).doc();
  }

  const draftNext = { name, type, enabled, config };
  const changeSummary = summarizeChanges(prev, draftNext);

  const auditEntry = {
    at: now,
    by: actorInfo.username,
    role: actorInfo.role,
    action: prev ? (prev.enabled !== enabled && Object.keys(payload || {}).length <= 2 ? "toggled" : "updated") : "created",
    summary: changeSummary,
  };

  const prevHistory = Array.isArray(prev?.auditHistory) ? prev.auditHistory : [];
  const auditHistory = [auditEntry, ...prevHistory].slice(0, MAX_AUDIT_ENTRIES);

  // Al crear la regla, suscribimos por defecto a quien la creó; al editar, preservamos los suscriptores actuales.
  const subscribers = prev
    ? Array.isArray(prev.subscribers)
      ? prev.subscribers
      : []
    : [actorInfo.username];

  const record = {
    id: ref.id,
    orgId: String(orgId),
    orgname: String(orgname || prev?.orgname || orgId),
    name,
    type,
    enabled,
    config,
    subscribers,
    createdAt: prev?.createdAt || now,
    createdBy: prev?.createdBy || actorInfo,
    updatedAt: now,
    updatedBy: actorInfo,
    auditHistory,
    state: prev?.state || {
      status: "ok",
      lastSignature: "",
      lastAlertAt: 0,
      lastEvaluatedAt: null,
      lastSummary: null,
      lastItems: [],
    },
  };

  await ref.set(record);

  logEvent({
    type: EVENT.CUSTOM_RULE_SAVED,
    req,
    username: actorInfo.username,
    role: actorInfo.role,
    orgname: record.orgname,
    target: `${record.orgname}:${record.name}`,
    message: `${prev ? "Actualizó" : "Creó"} notificación personalizada "${record.name}" (${record.orgname}).`,
    detail: { ruleId: ref.id, ruleType: type, summary: changeSummary },
  });

  return record;
}

/**
 * Activa o desactiva la suscripción del usuario (`actor.username`) a una regla de la organización.
 */
async function setRuleSubscription({ id, orgId, subscribed, actor }) {
  if (!db || !id) throw new Error("Regla requerida.");
  const ref = db.collection(COLLECTION).doc(String(id));
  const snap = await ref.get();
  if (!snap.exists) throw new Error("La regla no existe.");
  const data = snap.data();
  if (orgId && String(data.orgId) !== String(orgId)) {
    throw new Error("La regla no pertenece a esta organización.");
  }

  const username = String(actor?.username || "").trim();
  if (!username) throw new Error("Usuario no identificado.");

  const currentSet = new Set(Array.isArray(data.subscribers) ? data.subscribers : []);
  if (subscribed) currentSet.add(username);
  else currentSet.delete(username);

  const subscribers = [...currentSet];
  await ref.set({ subscribers }, { merge: true });
  return { id: snap.id, ...data, subscribers };
}

async function deleteCustomRule({ id, orgId, actor, req }) {
  const existing = await getCustomRuleById(id);
  if (!existing) throw new Error("La regla no existe.");
  if (orgId && String(existing.orgId) !== String(orgId)) {
    throw new Error("La regla no pertenece a esta organización.");
  }
  await db.collection(COLLECTION).doc(String(id)).delete();

  logEvent({
    type: EVENT.CUSTOM_RULE_DELETED,
    req,
    username: actor?.username,
    role: actor?.role,
    orgname: existing.orgname,
    target: `${existing.orgname}:${existing.name}`,
    message: `Eliminó notificación personalizada "${existing.name}" (${existing.orgname}).`,
    detail: { ruleId: id, ruleType: existing.type },
  });

  return true;
}

// ── Despacho usando las preferencias de cada usuario suscrito ────────────────

function buildCustomRuleWhatsappText({ orgname, ruleName, evaluation, isRecovery, isTest }) {
  const prefix = isTest ? "[PRUEBA] " : "";
  const icon = isRecovery ? "✅" : evaluation.status === "warning" ? "⚠️" : "🚨";
  const lines = [
    `*${prefix}${icon} License Manager · ${orgname}*`,
    `*Regla:* ${ruleName}`,
    evaluation.summaryMessage,
  ];
  const list = isRecovery ? evaluation.items : evaluation.breachItems.length > 0 ? evaluation.breachItems : evaluation.items;
  for (const it of (list || []).slice(0, 12)) {
    lines.push(`• ${it.label}: *${it.used}/${it.limit}* (${it.pct}%)`);
    if (Array.isArray(it.recentUsers) && it.recentUsers.length > 0) {
      const sample = it.recentUsers.slice(0, 8).map((u) => u.name).join(", ");
      const extra = it.recentUsers.length > 8 ? ` (+${it.recentUsers.length - 8} más)` : "";
      lines.push(`  _Últimos en sobreuso:_ ${sample}${extra}`);
    }
  }
  return lines.join("\n");
}

async function loadSubscribedUsers(usernames = []) {
  if (!db || !Array.isArray(usernames) || usernames.length === 0) return [];
  const unique = [...new Set(usernames.map((u) => String(u).trim()).filter(Boolean))];
  const snaps = await Promise.all(unique.map((u) => db.collection("users").doc(u).get()));
  const activeUsers = [];
  for (const s of snaps) {
    if (!s.exists) continue;
    const u = s.data();
    if (u?.active === false) continue;
    activeUsers.push({ username: s.id, ...u });
  }
  return activeUsers;
}

/**
 * Despacha la notificación a cada usuario objetivo usando SU propia configuración
 * (`preferences.emailNotifications`, `preferences.recipients`, `preferences.whatsappNotifications`, etc.).
 */
async function dispatchRuleNotifications({
  rule,
  evaluation,
  isRecovery = false,
  isTest = false,
  testUsername = null,
  orgWhatsappEnabled = false,
}) {
  const targetUsernames = isTest && testUsername
    ? [testUsername]
    : Array.isArray(rule.subscribers)
      ? rule.subscribers
      : [];

  const users = await loadSubscribedUsers(targetUsernames);
  const ruleTypeLabel = RULE_TYPES[rule.type]?.label || rule.type;
  const dedupeWindow = isTest
    ? `test:${Date.now()}`
    : `${Math.floor(Date.now() / (DEFAULT_COOLDOWN_HOURS * 3600 * 1000))}:${shortHash(evaluation.signature || "ok")}`;
  const baseDedupe = `custom:${rule.id}:${isRecovery ? "rec" : evaluation.status}:${dedupeWindow}`;

  let emailsSent = 0;
  let whatsappSent = 0;

  for (const user of users) {
    const prefs = user.preferences || {};
    const lang = normalizeLanguage(prefs.language);

    // 1. Correo según la configuración personal del usuario
    const userEmails = prefs.emailNotifications ? (prefs.recipients || []).filter(Boolean) : [];
    if (userEmails.length > 0) {
      await enqueueEmail(
        "custom_rule",
        {
          orgname: rule.orgname,
          ruleName: rule.name,
          ruleTypeLabel,
          status: evaluation.status,
          isRecovery,
          isTest,
          lang,
          summaryMessage: isRecovery
            ? `Los indicadores de la regla "${rule.name}" volvieron a estar dentro de los límites configurados.`
            : evaluation.summaryMessage,
          items: isRecovery ? evaluation.items : evaluation.breachItems.length > 0 ? evaluation.breachItems : evaluation.items,
        },
        userEmails,
        true,
        { dedupeKey: `${baseDedupe}:email:${user.username}` },
      );
      emailsSent += userEmails.length;
    }

    // 2. WhatsApp según la configuración personal verificada del usuario y el permiso de la org
    if (orgWhatsappEnabled && prefs.whatsappNotifications && prefs.whatsappVerifiedAt) {
      const waNumbers = normalizeNumbers(prefs.whatsappRecipients || []).slice(0, 1);
      if (waNumbers.length > 0) {
        const delayMs = isTest ? 0 : quietHoursDelayMs(prefs.whatsappQuietHours, prefs.timezone);
        const message = buildCustomRuleWhatsappText({
          orgname: rule.orgname,
          ruleName: rule.name,
          evaluation,
          isRecovery,
          isTest,
        });
        const { enqueued } = await enqueueWhatsapp(
          "alert",
          { message, orgId: rule.orgId, orgname: rule.orgname },
          waNumbers,
          { dedupeKey: `${baseDedupe}:wa:${user.username}`, delayMs },
        );
        whatsappSent += enqueued;
      }
    }
  }

  return { emailsSent, whatsappSent, subscribersEvaluated: users.length };
}

async function evaluateSingleRule({
  rule,
  ctx,
  orgWhatsappEnabled = false,
  sendTest = false,
  testUsername = null,
  persistState = true,
}) {
  const evaluator = RULE_EVALUATORS[rule.type];
  if (!evaluator) {
    throw new Error(`No existe evaluador para el tipo "${rule.type}".`);
  }

  const evaluation = await evaluator(ctx, rule.config);
  const now = Date.now();
  const prevState = rule.state || {};
  const prevStatus = prevState.status || "ok";
  const cooldownMs = DEFAULT_COOLDOWN_HOURS * 3600 * 1000;

  let notified = { emailsSent: 0, whatsappSent: 0, action: "none" };

  if (sendTest) {
    const sent = await dispatchRuleNotifications({
      rule,
      evaluation,
      isRecovery: false,
      isTest: true,
      testUsername,
      orgWhatsappEnabled,
    });
    notified = { ...sent, action: "test_sent" };
  } else if (rule.enabled !== false && Array.isArray(rule.subscribers) && rule.subscribers.length > 0) {
    const signatureChanged = evaluation.signature !== (prevState.lastSignature || "");
    const cooldownElapsed = now - (prevState.lastAlertAt || 0) >= cooldownMs;
    const escalated = prevStatus === "warning" && evaluation.status === "exceeded";

    if (
      evaluation.status !== "ok" &&
      (prevStatus === "ok" || escalated || (signatureChanged && cooldownElapsed) || cooldownElapsed)
    ) {
      const sent = await dispatchRuleNotifications({
        rule,
        evaluation,
        isRecovery: false,
        isTest: false,
        orgWhatsappEnabled,
      });
      notified = { ...sent, action: "alert" };
    } else if (evaluation.status === "ok" && prevStatus !== "ok") {
      const sent = await dispatchRuleNotifications({
        rule,
        evaluation,
        isRecovery: true,
        isTest: false,
        orgWhatsappEnabled,
      });
      notified = { ...sent, action: "recovered" };
    }
  }

  const nextState = {
    status: evaluation.status,
    lastSignature: evaluation.signature,
    lastEvaluatedAt: now,
    lastAlertAt: notified.action === "alert" ? now : prevState.lastAlertAt || 0,
    lastSummary: evaluation.summaryMessage,
    lastItems: evaluation.items.map(({ recentUsers, ...rest }) => ({
      ...rest,
      recentUsersCount: Array.isArray(recentUsers) ? recentUsers.length : 0,
    })),
  };

  if (persistState && db && rule.id) {
    await db.collection(COLLECTION).doc(String(rule.id)).set({ state: nextState }, { merge: true });
  }

  return { evaluation, state: nextState, notified };
}

async function processOrgCustomRules({ orgId, orgname, region, token, client, orgWhatsappEnabled = false }) {
  const rules = (await listCustomRules(orgId)).filter((r) => r.enabled !== false);
  if (rules.length === 0) return { evaluated: 0, alerts: 0, recovered: 0 };

  const ctx = createEvaluationContext({ orgId, orgname, region, token, client });
  let alerts = 0;
  let recovered = 0;

  for (const rule of rules) {
    try {
      const { notified } = await evaluateSingleRule({
        rule,
        ctx,
        orgWhatsappEnabled,
        sendTest: false,
        persistState: true,
      });
      if (notified.action === "alert") alerts += 1;
      if (notified.action === "recovered") recovered += 1;
    } catch (err) {
      console.error(`❌ [CustomRules] Error evaluando regla "${rule.name}" (${orgname}):`, err.message);
    }
  }

  return { evaluated: rules.length, alerts, recovered };
}

module.exports = {
  RULE_TYPES,
  RULE_EVALUATORS,
  createEvaluationContext,
  getOrgCustomAlertMetadata,
  listCustomRules,
  listOrgIdsWithActiveCustomRules,
  getCustomRuleById,
  saveCustomRule,
  setRuleSubscription,
  deleteCustomRule,
  evaluateSingleRule,
  processOrgCustomRules,
};
