// Registro centralizado de incidencias de permisos y errores de API de Genesys
// por organización (`system_issues` en Firestore).
//
// Cada incidencia se identifica de forma determinística por `${orgId}__${issueKey}`
// para evitar duplicados cuando los paneles hacen polling cada pocos segundos.
// Al detectarse una nueva incidencia (o reabrirse una resuelta), se notifica
// al administrador mediante `platformAlerts.deliverAlert`. Cuando una llamada
// posterior al mismo módulo tiene éxito, la incidencia se marca como "resolved".

const { db } = require("../firebase");
const { deliverAlert } = require("./platformAlerts");

const COLLECTION = "system_issues";

// Cache en memoria para evitar lecturas/escrituras redundantes a Firestore en
// llamadas que tienen éxito cada pocos segundos (sólo resolvemos si sabemos que
// estaba abierta o aún no se ha comprobado en esta sesión).
const knownOpenKeys = new Set();
const knownCleanKeys = new Set();

function docId(orgId, issueKey) {
  const safeOrg = String(orgId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  const safeKey = String(issueKey || "general").replace(/[^a-zA-Z0-9_-]/g, "_");
  return `${safeOrg}__${safeKey}`;
}

/**
 * Extrae los nombres de permisos de una respuesta 403 de Genesys Cloud,
 * por ejemplo: "You must have at least one of the following permissions assigned: [a, b]".
 */
function extractMissingPermissions(detailText) {
  if (!detailText) return [];
  let message = String(detailText);
  try {
    const parsed = JSON.parse(detailText);
    if (parsed?.message) message = String(parsed.message);
  } catch {
    // Texto plano
  }
  const match = message.match(/\[([^\]]+)\]/);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Registra o actualiza una incidencia de permisos / API para una organización.
 * Nunca lanza excepciones para no interrumpir el flujo principal.
 */
async function reportSystemIssue({
  orgId,
  orgname,
  issueKey,
  category = "permissions",
  endpoint = "",
  statusCode = 403,
  missingPermissions = [],
  message = "",
}) {
  if (!db || !orgId || !issueKey) return;
  const id = docId(orgId, issueKey);
  const now = Date.now();

  try {
    const ref = db.collection(COLLECTION).doc(id);
    const snap = await ref.get();
    const prev = snap.exists ? snap.data() : null;
    const isNewOrReopened = !prev || prev.status !== "open";

    const perms = Array.isArray(missingPermissions) && missingPermissions.length > 0
      ? missingPermissions
      : prev?.missingPermissions || [];

    const payload = {
      id,
      orgId: String(orgId),
      orgname: String(orgname || prev?.orgname || orgId),
      issueKey: String(issueKey),
      category,
      endpoint: String(endpoint || prev?.endpoint || ""),
      statusCode: Number(statusCode) || 403,
      missingPermissions: perms,
      message: String(message || prev?.message || "Permisos insuficientes en Genesys Cloud."),
      status: "open",
      occurrences: (prev?.occurrences || 0) + 1,
      firstSeenAt: prev?.firstSeenAt || now,
      lastSeenAt: now,
      resolvedAt: null,
    };

    // Notificar al administrador cuando aparece por primera vez o se reabre.
    if (isNewOrReopened) {
      payload.lastNotifiedAt = now;
      const orgLabel = payload.orgname !== payload.orgId
        ? `${payload.orgname} (${payload.orgId})`
        : payload.orgId;
      const permsText = perms.length > 0 ? `\nPermisos requeridos: ${perms.join(", ")}` : "";
      deliverAlert({
        source: "system-status",
        title: `Faltan permisos en ${payload.orgname} (${payload.issueKey})`,
        message:
          `La organización ${orgLabel} devolvió HTTP ${payload.statusCode} al consultar ${payload.endpoint || payload.issueKey}.\n` +
          `Detalle: ${payload.message}${permsText}\n` +
          `Revisa la vista "Status del Sistema" en el panel de administrador para corregirlo.`,
        at: now,
      }).catch(() => {});
    }

    await ref.set(payload, { merge: true });
    knownOpenKeys.add(id);
    knownCleanKeys.delete(id);
  } catch (err) {
    console.error("⚠️ [systemStatus] No se pudo guardar incidencia:", err.message);
  }
}

/**
 * Marca una incidencia como resuelta si estaba abierta.
 */
async function resolveSystemIssue(orgId, issueKey) {
  if (!db || !orgId || !issueKey) return;
  const id = docId(orgId, issueKey);
  if (knownCleanKeys.has(id) && !knownOpenKeys.has(id)) return;

  try {
    const ref = db.collection(COLLECTION).doc(id);
    const snap = await ref.get();
    if (!snap.exists || snap.data()?.status === "resolved") {
      knownOpenKeys.delete(id);
      knownCleanKeys.add(id);
      return;
    }
    await ref.set(
      {
        status: "resolved",
        resolvedAt: Date.now(),
        resolvedBy: "auto",
      },
      { merge: true },
    );
    knownOpenKeys.delete(id);
    knownCleanKeys.add(id);
  } catch (err) {
    console.error("⚠️ [systemStatus] No se pudo resolver incidencia:", err.message);
  }
}

async function listSystemIssues({ status, orgId } = {}) {
  if (!db) return [];
  const snap = await db.collection(COLLECTION).get();
  const items = [];
  snap.forEach((doc) => {
    const data = doc.data();
    if (status && status !== "all" && data.status !== status) return;
    if (orgId && data.orgId !== String(orgId)) return;
    items.push({ id: doc.id, ...data });
  });
  items.sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  return items;
}

async function countOpenSystemIssues() {
  if (!db) return 0;
  try {
    const snap = await db.collection(COLLECTION).where("status", "==", "open").get();
    return snap.size;
  } catch {
    return 0;
  }
}

async function setSystemIssueStatus(id, status, actor = "admin") {
  if (!db || !id) return null;
  const ref = db.collection(COLLECTION).doc(String(id));
  const snap = await ref.get();
  if (!snap.exists) return null;
  const nextStatus = status === "resolved" ? "resolved" : "open";
  const update = {
    status: nextStatus,
    resolvedAt: nextStatus === "resolved" ? Date.now() : null,
    resolvedBy: nextStatus === "resolved" ? actor : null,
  };
  await ref.set(update, { merge: true });
  if (nextStatus === "resolved") {
    knownOpenKeys.delete(id);
    knownCleanKeys.add(id);
  } else {
    knownOpenKeys.add(id);
    knownCleanKeys.delete(id);
  }
  return { id, ...snap.data(), ...update };
}

async function deleteSystemIssue(id) {
  if (!db || !id) return false;
  await db.collection(COLLECTION).doc(String(id)).delete();
  knownOpenKeys.delete(id);
  knownCleanKeys.delete(id);
  return true;
}

module.exports = {
  extractMissingPermissions,
  reportSystemIssue,
  resolveSystemIssue,
  listSystemIssues,
  countOpenSystemIssues,
  setSystemIssueStatus,
  deleteSystemIssue,
};
