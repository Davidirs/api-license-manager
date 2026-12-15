// Adaptador desacoplado de acceso a organizaciones y alcance por rol para /api/soporte.
//
// Objetivos clave:
//  1. Evitar lecturas repetidas a Firestore durante el polling continuo (15s/30s)
//     y el Wallboard multi-organización mediante caché en memoria de corta duración (60s).
//  2. Centralizar todas las lecturas de usuarios/organizaciones del NOC en un único
//     módulo para que una futura migración a PostgreSQL solo toque este archivo.

const { db } = require("../../firebase");
const { REGION_API_HOSTS, DEFAULT_REGION } = require("../../utils/genesysRegions");
const { NocError } = require("./nocErrors");

const ORG_CATALOG_TTL_MS = 60_000;
const USER_CACHE_TTL_MS = 30_000;

let orgCatalogCache = null; // { expiresAt, items }
let orgCatalogInFlight = null;
const userCache = new Map(); // username -> { expiresAt, user }

// Mapa inverso por si alguna organización guardó el dominio ("mypurecloud.com") en vez de "us-east-1".
const DOMAIN_TO_REGION = Object.entries(REGION_API_HOSTS).reduce((acc, [code, apiUrl]) => {
  const domain = apiUrl.replace(/^https:\/\/api\./i, "").toLowerCase();
  acc[domain] = code;
  return acc;
}, {});

function normalizeRegionCode(rawRegion) {
  if (!rawRegion || typeof rawRegion !== "string") return DEFAULT_REGION;
  const trimmed = rawRegion.trim().toLowerCase();
  if (REGION_API_HOSTS[trimmed]) return trimmed;
  const withoutPrefix = trimmed.replace(/^https?:\/\/(api|login)\./, "").replace(/\/.*$/, "");
  if (DOMAIN_TO_REGION[withoutPrefix]) return DOMAIN_TO_REGION[withoutPrefix];
  return DEFAULT_REGION;
}

function getRegionDomain(regionCode) {
  const apiUrl = REGION_API_HOSTS[regionCode] || REGION_API_HOSTS[DEFAULT_REGION];
  return apiUrl.replace(/^https:\/\/api\./i, "");
}

function normalizeThrustedList(thrusted) {
  if (Array.isArray(thrusted)) {
    return thrusted.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof thrusted === "string" && thrusted.trim()) {
    return thrusted
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

async function loadUserCached(username) {
  const key = String(username || "").trim();
  if (!key) return null;

  const hit = userCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.user;

  const snap = await db.collection("users").doc(key).get();
  const user = snap.exists ? { id: snap.id, ...snap.data() } : null;
  userCache.set(key, { expiresAt: Date.now() + USER_CACHE_TTL_MS, user });
  return user;
}

async function loadAllOrgsCached(forceRefresh = false) {
  if (!forceRefresh && orgCatalogCache && orgCatalogCache.expiresAt > Date.now()) {
    return orgCatalogCache.items;
  }
  if (!forceRefresh && orgCatalogInFlight) {
    return orgCatalogInFlight;
  }

  orgCatalogInFlight = (async () => {
    const snapshot = await db.collection("organizations").get();
    const items = snapshot.docs.map((doc) => {
      const raw = doc.data() || {};
      const regionCode = normalizeRegionCode(raw.region);
      const id = String(raw.orgId || doc.id).trim();
      return {
        docId: doc.id,
        id,
        orgId: id,
        nombre: String(raw.orgname || raw.nombre || doc.id).trim(),
        orgname: String(raw.orgname || raw.nombre || doc.id).trim(),
        region: regionCode,
        regionDomain: getRegionDomain(regionCode),
        ambiente: String(raw.thrusted || raw.ambiente || "General").trim() || "General",
        thrusted: String(raw.thrusted || "").trim(),
        active: raw.active !== false,
        clientId: raw.clientId ? String(raw.clientId).trim() : null,
        clientSecret: raw.clientSecret ? String(raw.clientSecret).trim() : null,
        credentialConfigured: Boolean(raw.clientId && raw.clientSecret),
      };
    });

    items.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
    orgCatalogCache = { expiresAt: Date.now() + ORG_CATALOG_TTL_MS, items };
    return items;
  })().finally(() => {
    orgCatalogInFlight = null;
  });

  return orgCatalogInFlight;
}

function toPublicOrganization(org) {
  return {
    id: org.id,
    orgId: org.orgId,
    nombre: org.nombre,
    region: org.region,
    regionDomain: org.regionDomain,
    ambiente: org.ambiente,
    thrusted: org.thrusted,
    active: org.active,
    credentialConfigured: org.credentialConfigured,
  };
}

/**
 * Devuelve las organizaciones completas (con credenciales solo para uso interno)
 * a las que el supervisor o administrador autenticado tiene acceso.
 */
async function getAccessibleInternalOrgs(req, { forceRefresh = false } = {}) {
  const username = req.auth?.sub;
  if (!username) {
    throw new NocError("Sesión requerida.", 401, "NO_SESSION");
  }

  const [userFound, allOrgs] = await Promise.all([
    loadUserCached(username),
    loadAllOrgsCached(forceRefresh),
  ]);

  if (!userFound || userFound.active === false) {
    throw new NocError("Usuario no encontrado o desactivado.", 403, "USER_INACTIVE");
  }

  if (userFound.role === "administrator") {
    return { userFound, orgs: allOrgs };
  }

  if (userFound.role !== "supervisor") {
    throw new NocError("No tienes permisos para acceder al centro de soporte NOC.", 403, "FORBIDDEN_ROLE");
  }

  if (userFound.nocEnabled !== true) {
    throw new NocError("No tienes habilitado el acceso al Centro de Soporte NOC.", 403, "NOC_ACCESS_DISABLED");
  }

  const thrustedSet = new Set(normalizeThrustedList(userFound.thrusted));
  const orgs = allOrgs.filter(
    (org) =>
      (org.thrusted && thrustedSet.has(org.thrusted)) ||
      org.orgname === userFound.orgname ||
      org.id === userFound.orgId ||
      org.docId === userFound.orgId,
  );

  return { userFound, orgs };
}

/**
 * Resuelve una organización específica validando permisos del supervisor/admin.
 */
async function resolveAccessibleOrg(req, requestedOrgId) {
  const target = String(requestedOrgId || "").trim();
  if (!target) {
    throw new NocError("Identificador de organización (orgId) requerido.", 400, "ORG_ID_REQUIRED");
  }

  const { userFound, orgs } = await getAccessibleInternalOrgs(req);
  const match = orgs.find(
    (org) =>
      org.id === target ||
      org.docId === target ||
      org.orgname.toLowerCase() === target.toLowerCase(),
  );

  if (!match) {
    throw new NocError(
      "No tienes acceso a esta organización o no existe.",
      403,
      "ORG_ACCESS_DENIED",
    );
  }

  return { userFound, org: match };
}

function invalidateNocOrgCache(username) {
  orgCatalogCache = null;
  if (username) userCache.delete(String(username));
  else userCache.clear();
}

module.exports = {
  getAccessibleInternalOrgs,
  resolveAccessibleOrg,
  loadAllOrgsCached,
  toPublicOrganization,
  invalidateNocOrgCache,
  normalizeRegionCode,
  getRegionDomain,
};
