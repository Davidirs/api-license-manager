// Router modular /api/soporte — Centro de Operaciones NOC para Supervisores y Administradores.
//
// Todos los endpoints exigen JWT válido (`authMiddleware` global en index.js)
// + `requireRole("supervisor", "administrator")` + validación estricta de alcance
// sobre `organizations` (`thrusted` del supervisor) vía `nocOrgAccess.js`.

const express = require("express");
const { requireRole } = require("../utils/auth");
const { NocError } = require("../services/noc/nocErrors");
const {
  getAccessibleInternalOrgs,
  resolveAccessibleOrg,
  toPublicOrganization,
} = require("../services/noc/nocOrgAccess");
const { getMonitoringSnapshot } = require("../services/noc/nocSnapshotService");
const { getWallboardCards } = require("../services/noc/nocWallboardService");
const { listGenesysTrunksWithSrtp } = require("../services/noc/nocTrunksSrtpService");
const { listCertificateAuthorities } = require("../services/noc/nocCertificatesService");
const { listDataActions } = require("../services/noc/nocIntegrationsOAuthService");
const { diagnoseConversation } = require("../services/noc/nocDiagnosisService");
const { getFlowContainment } = require("../services/noc/nocFlowContainmentService");
const { queryAuditLogs } = require("../services/noc/nocAuditService");
const { getTelephonyDiagnostics } = require("../services/noc/nocTelephonyDiagnosticsService");
const {
  listOrganizationFlows,
  getFlowBlueprint,
} = require("../services/noc/nocFlowInspectorService");

const soporteRouter = express.Router();

// Bloquea cualquier rol distinto a supervisor / administrator (ej. client → 403 + accessLogs)
soporteRouter.use(requireRole("supervisor", "administrator"));

function nocRoute(handler) {
  return async (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      await handler(req, res);
    } catch (error) {
      if (error instanceof NocError) {
        return res.status(error.statusCode).json({
          success: false,
          code: error.code,
          message: error.message,
          error: { code: error.code, message: error.message },
        });
      }
      console.error(`❌ [soporte-noc] ${req.method} ${req.originalUrl}:`, error);
      return res.status(500).json({
        success: false,
        code: "INTERNAL_ERROR",
        message: "Error interno consultando el módulo de soporte NOC.",
        error: {
          code: "INTERNAL_ERROR",
          message: "Error interno consultando el módulo de soporte NOC.",
        },
      });
    }
  };
}

// GET /api/soporte/organizaciones — listado público (sin clientId/clientSecret) dentro del alcance del usuario
soporteRouter.get(
  "/organizaciones",
  nocRoute(async (req, res) => {
    const forceRefresh = req.query.force === "1" || req.query.force === "true";
    const search = String(req.query.search || "").trim().toLowerCase();
    const region = String(req.query.region || "").trim().toLowerCase();

    const { orgs } = await getAccessibleInternalOrgs(req, { forceRefresh });
    let items = orgs.map(toPublicOrganization);

    if (region) {
      items = items.filter(
        (org) =>
          org.region.toLowerCase() === region || org.regionDomain.toLowerCase() === region,
      );
    }
    if (search) {
      items = items.filter(
        (org) =>
          org.nombre.toLowerCase().includes(search) ||
          org.id.toLowerCase().includes(search) ||
          org.ambiente.toLowerCase().includes(search),
      );
    }

    res.status(200).json({
      success: true,
      total: items.length,
      organizaciones: items,
    });
  }),
);

// GET /api/soporte/wallboard — estado consolidado de todas las organizaciones accesibles
soporteRouter.get(
  "/wallboard",
  nocRoute(async (req, res) => {
    const force = req.query.force === "1" || req.query.force === "true";
    const { orgs } = await getAccessibleInternalOrgs(req, { forceRefresh: force });
    const data = await getWallboardCards(orgs, { force });
    res.status(200).json({
      success: true,
      ...data,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/monitoreo — snapshot en vivo (Resumen, Telefonía, Alertas y Cambios 24h)
soporteRouter.get(
  "/organizaciones/:id/monitoreo",
  nocRoute(async (req, res) => {
    const force = req.query.force === "1" || req.query.force === "true";
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const snapshot = await getMonitoringSnapshot(org, { force });
    res.status(200).json({
      success: true,
      snapshot,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/data-actions — Data Actions hoy + Telemetría HTTP + Auditoría OAuth
soporteRouter.get(
  "/organizaciones/:id/data-actions",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const dataActions = await listDataActions(org);
    res.status(200).json({
      success: true,
      data: dataActions,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/certificates — Certificate Authorities X.509 + Sondeo TLS Carriers
soporteRouter.get(
  "/organizaciones/:id/certificates",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const certificates = await listCertificateAuthorities(org);
    res.status(200).json({
      success: true,
      total: certificates.length,
      certificates,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/trunks/srtp-ciphers — Detalle de cipher suites SRTP por troncal
soporteRouter.get(
  "/organizaciones/:id/trunks/srtp-ciphers",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const trunkId = req.query.trunkId ? String(req.query.trunkId) : undefined;
    const trunks = await listGenesysTrunksWithSrtp(org, trunkId);
    res.status(200).json({
      success: true,
      total: trunks.length,
      trunks,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/diagnostico?conversationId=... — Diagnóstico por interacción (incluye SIP trace, PCAP y grabaciones)
soporteRouter.get(
  "/organizaciones/:id/diagnostico",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const conversationId = String(req.query.conversationId || "").trim();
    const diagnosis = await diagnoseConversation(org, conversationId);
    res.status(200).json({
      success: true,
      diagnosis,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/flow-containment — Contención vs Escape en Bots / IVR
soporteRouter.get(
  "/organizaciones/:id/flow-containment",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const data = await getFlowContainment(org);
    res.status(200).json({
      success: true,
      data,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/audit — Auditoría detallada con rango de fechas y banderas de seguridad
soporteRouter.get(
  "/organizaciones/:id/audit",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const startDate =
      typeof req.query.startDate === "string" && req.query.startDate.trim()
        ? req.query.startDate.trim()
        : undefined;
    const endDate =
      typeof req.query.endDate === "string" && req.query.endDate.trim()
        ? req.query.endDate.trim()
        : undefined;
    const data = await queryAuditLogs(org, { startDate, endDate });
    res.status(200).json({
      success: true,
      data,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/telephony-diagnostics — Diagnóstico avanzado de telefonía (tramos, señalización, aislamiento)
soporteRouter.get(
  "/organizaciones/:id/telephony-diagnostics",
  nocRoute(async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const rawHours = typeof req.query.windowHours === "string" ? Number(req.query.windowHours) : undefined;
    const windowHours =
      typeof rawHours === "number" && Number.isFinite(rawHours) ? rawHours : undefined;
    const force = req.query.force === "1" || req.query.force === "true";
    const data = await getTelephonyDiagnostics(org, {
      windowHours,
      force,
      signal: controller.signal,
    });
    if (!res.writableEnded) {
      res.status(200).json({
        success: true,
        data,
      });
    }
  }),
);

// GET /api/soporte/organizaciones/:id/flows — Listado de flujos Architect de la organización
soporteRouter.get(
  "/organizaciones/:id/flows",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const data = await listOrganizationFlows(org);
    res.status(200).json({
      success: true,
      data,
    });
  }),
);

// GET /api/soporte/organizaciones/:id/flows/:flowId/blueprint — Blueprint (intents, utterances, arquitectura)
soporteRouter.get(
  "/organizaciones/:id/flows/:flowId/blueprint",
  nocRoute(async (req, res) => {
    const { org } = await resolveAccessibleOrg(req, req.params.id);
    const flowId = String(req.params.flowId || "").trim();
    const data = await getFlowBlueprint(org, flowId);
    res.status(200).json({
      success: true,
      data,
    });
  }),
);

module.exports = { soporteRouter };
