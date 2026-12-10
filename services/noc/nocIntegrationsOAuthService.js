// Rendimiento del día de Data Actions, salud de plataforma HTTP/OAuth
// e inventario de auditoría de seguridad de clientes OAuth activos.

const { NocError } = require("./nocErrors");
const { getTelemetrySnapshot } = require("./nocTelemetry");
const {
  getGenesysAuth,
  genesysRequest,
  fetchPagedEntities,
  cachedNocQuery,
} = require("./nocGenesysClient");

function toSeconds(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return Number((ms / 1000).toFixed(2));
}

function isSuccessStatus(status) {
  if (!status) return false;
  const normalized = String(status).trim().toLowerCase();
  if (["", "none", "no_error", "noerror", "success", "ok"].includes(normalized)) return true;
  const code = Number(status);
  return Number.isFinite(code) && code >= 200 && code < 300;
}

function formatGrantUsage(grantType, redirectUris, description) {
  const base =
    grantType === "CLIENT-CREDENTIALS"
      ? "API / Backend (Client Credentials)"
      : grantType === "CODE"
        ? "App Web / OAuth Code"
        : grantType === "TOKEN"
          ? "App Web (Implicit Token)"
          : grantType || "OAuth";
  const firstRedirect = redirectUris[0];
  if (firstRedirect) {
    try {
      const host = new URL(firstRedirect).host;
      return description ? `${base} · ${host} · ${description}` : `${base} · ${host}`;
    } catch {
      return description ? `${base} · ${description}` : base;
    }
  }
  return description ? `${base} · ${description}` : base;
}

async function fetchOAuthSecurityInventory(org) {
  try {
    const [clientsEntities, rolesEntities] = await Promise.all([
      fetchPagedEntities(org, "/api/v2/oauth/clients?pageSize=100", 5, {
        issueKey: "noc_oauth_clients",
        fallbackPermissions: ["oauth:client:view"],
        forbiddenMessage:
          "El cliente OAuth no tiene permiso 'oauth:client:view' para auditar clientes OAuth.",
      }),
      fetchPagedEntities(org, "/api/v2/authorization/roles?pageSize=100", 5, {
        issueKey: "noc_auth_roles",
        fallbackPermissions: ["authorization:role:view"],
      }).catch(() => []),
    ]);

    const roleMap = new Map();
    for (const role of rolesEntities) {
      if (role.id && role.name) roleMap.set(String(role.id), String(role.name));
    }

    const nowMs = Date.now();
    const clients = clientsEntities.map((client) => {
      const state = client.state || "unknown";
      const isActive = state === "active";
      const grantType = client.authorizedGrantType || "UNKNOWN";
      const allowedIPs = Array.isArray(client.allowedIPAddresses)
        ? client.allowedIPAddresses.filter(Boolean)
        : [];
      const redirectUris = Array.isArray(client.registeredRedirectUri)
        ? client.registeredRedirectUri.filter(Boolean)
        : [];

      const rawRoleIds = [
        ...(client.roleIds || []),
        ...((client.roleDivisions || []).map((rd) => rd.roleId).filter(Boolean)),
      ];
      const uniqueRoleIds = [...new Set(rawRoleIds.map(String))];
      const roles = uniqueRoleIds.map((id) => roleMap.get(id) || id);
      const hasAdminRole = roles.some((r) => /admin|master|super/i.test(r));
      const allDivisions = (client.roleDivisions || []).some((rd) => rd.divisionId === "*");
      const validity =
        typeof client.accessTokenValiditySeconds === "number"
          ? client.accessTokenValiditySeconds
          : null;
      const dateModified = client.dateModified || null;
      const modifiedAgeHours = dateModified
        ? (nowMs - Date.parse(dateModified)) / (1000 * 60 * 60)
        : null;

      const riskReasons = [];
      let isCritical = false;
      let isWarning = false;

      if (isActive) {
        if (hasAdminRole && allowedIPs.length === 0) {
          isCritical = true;
          riskReasons.push("Rol Admin sin restricción de IP");
        }
        if (modifiedAgeHours !== null && !Number.isNaN(modifiedAgeHours) && modifiedAgeHours <= 48) {
          isCritical = true;
          riskReasons.push("Modificado en las últimas 48 h");
        } else if (
          modifiedAgeHours !== null &&
          !Number.isNaN(modifiedAgeHours) &&
          modifiedAgeHours <= 168
        ) {
          isWarning = true;
          riskReasons.push("Modificado en los últimos 7 días");
        }
        if (grantType === "TOKEN") {
          isCritical = true;
          riskReasons.push("Grant Implicit (TOKEN) inseguro");
        }
        if (redirectUris.some((u) => /^http:\/\/(?!localhost|127\.0\.0\.1)/i.test(u))) {
          isCritical = true;
          riskReasons.push("Redirect URI sin HTTPS");
        }
        if (validity !== null && validity > 86400) {
          isWarning = true;
          riskReasons.push(`Token de larga duración (${Math.round(validity / 86400)} días)`);
        }
        if (grantType === "CLIENT-CREDENTIALS" && allowedIPs.length === 0 && !hasAdminRole) {
          isWarning = true;
          riskReasons.push("Sin lista de IPs permitidas");
        }
        if (hasAdminRole && allDivisions && allowedIPs.length > 0) {
          isWarning = true;
          riskReasons.push("Rol Admin en todas las divisiones (*)");
        }
      }

      const securityRisk = isCritical ? "Crítico" : isWarning ? "Advertencia" : "Seguro";
      const description =
        typeof client.description === "string" && client.description.trim()
          ? client.description.trim()
          : null;

      return {
        id: String(client.id || ""),
        name: typeof client.name === "string" ? client.name : "Sin nombre",
        description,
        state,
        authorizedGrantType: grantType,
        accessTokenValiditySeconds: validity,
        allowedIPAddresses: allowedIPs,
        registeredRedirectUri: redirectUris,
        roles,
        allDivisions,
        dateModified,
        serviceUsage: formatGrantUsage(grantType, redirectUris, description),
        securityRisk,
        riskReasons,
      };
    });

    const riskOrder = { Crítico: 0, Advertencia: 1, Seguro: 2 };
    clients.sort(
      (a, b) =>
        (a.state === "active" ? 0 : 1) - (b.state === "active" ? 0 : 1) ||
        riskOrder[a.securityRisk] - riskOrder[b.securityRisk] ||
        a.name.localeCompare(b.name),
    );

    return { clients, error: null };
  } catch (error) {
    if (error instanceof NocError && (error.statusCode === 401 || error.statusCode === 429)) {
      throw error;
    }
    return {
      clients: [],
      error:
        error instanceof Error
          ? error.message
          : "No se pudieron consultar los clientes OAuth de la organización.",
    };
  }
}

async function queryActionAggregates(org, interval, groupBy) {
  const body = await genesysRequest(org, "/api/v2/analytics/actions/aggregates/query", {
    method: "POST",
    body: groupBy?.length
      ? { interval, groupBy, metrics: ["tTotalExecution"] }
      : { interval, metrics: ["tTotalExecution"] },
    issueKey: "noc_data_actions_agg",
    fallbackPermissions: ["analytics:actionAggregate:view"],
  });
  return body.results || [];
}

async function queryActionStatusesWithFallback(org, interval) {
  const candidates = [
    ["actionId", "responseStatus"],
    ["actionId", "errorType", "remoteStatusCode"],
    ["actionId", "errorType"],
  ];
  for (const groupBy of candidates) {
    try {
      return await queryActionAggregates(org, interval, groupBy);
    } catch (error) {
      if (error?.statusCode !== 400) throw error;
    }
  }
  return [];
}

async function listDataActions(org) {
  return cachedNocQuery(`noc:data-actions:${org.id}`, 60_000, async () => {
    const auth = await getGenesysAuth(org);
    const inventoryStartedAt = Date.now();

    const allEntities = await fetchPagedEntities(
      org,
      "/api/v2/integrations/actions?pageSize=100",
      15,
      {
        issueKey: "noc_integrations_actions",
        fallbackPermissions: ["integrations:action:view"],
        forbiddenMessage:
          "El cliente OAuth no tiene permiso 'integrations:action:view' para listar Data Actions.",
      },
    );

    const end = new Date();
    const start = new Date(end);
    start.setHours(0, 0, 0, 0);
    const interval = `${start.toISOString()}/${end.toISOString()}`;

    let globalStats = null;
    const actionDurationMap = new Map();
    const categoryDurationMap = new Map();
    const actionStatusMap = new Map();

    try {
      const [globalRes, byActionRes, byStatusRes, byCategoryRes] = await Promise.all([
        queryActionAggregates(org, interval),
        queryActionAggregates(org, interval, ["actionId"]),
        queryActionStatusesWithFallback(org, interval),
        queryActionAggregates(org, interval, ["actionCategory"]).catch(() => []),
      ]);

      const readBucketStats = (row) => {
        const out = { count: 0, sum: 0, p95: undefined, p99: undefined };
        for (const bucket of row?.data || []) {
          for (const m of bucket.metrics || []) {
            if (m.metric !== "tTotalExecution") continue;
            const s = m.stats || {};
            out.count += Number(s.count || 0);
            out.sum += Number(s.sum || 0);
            if (typeof s.p95 === "number") out.p95 = Math.max(out.p95 ?? 0, s.p95);
            if (typeof s.p99 === "number") out.p99 = Math.max(out.p99 ?? 0, s.p99);
          }
        }
        return out;
      };

      if (globalRes[0]) {
        const st = readBucketStats(globalRes[0]);
        globalStats = st;
      }

      for (const row of byActionRes) {
        const actionId = row.group?.actionId;
        if (!actionId) continue;
        actionDurationMap.set(actionId, readBucketStats(row));
      }

      for (const row of byCategoryRes) {
        const cat = row.group?.actionCategory;
        if (!cat) continue;
        categoryDurationMap.set(cat, readBucketStats(row));
      }

      for (const row of byStatusRes) {
        const actionId = row.group?.actionId;
        if (!actionId) continue;
        const st = readBucketStats(row);
        if (st.count <= 0) continue;

        const statusToken =
          row.group?.responseStatus ??
          row.group?.remoteStatusCode ??
          row.group?.errorType ??
          "ok";

        const entry = actionStatusMap.get(actionId) || {
          executions: 0,
          errors: 0,
          errors429: 0,
          errors5xx: 0,
          statuses: new Map(),
        };
        entry.executions += st.count;

        const hasErrorType =
          row.group?.errorType !== undefined ? !isSuccessStatus(row.group.errorType) : false;
        const hasBadStatus =
          row.group?.responseStatus !== undefined
            ? !isSuccessStatus(row.group.responseStatus)
            : false;

        if (hasErrorType || hasBadStatus) {
          entry.errors += st.count;
          const label = String(statusToken);
          entry.statuses.set(label, (entry.statuses.get(label) || 0) + st.count);
          const code = Number(row.group?.responseStatus ?? row.group?.remoteStatusCode);
          if (code === 429) entry.errors429 += st.count;
          if (Number.isFinite(code) && code >= 500 && code < 600) entry.errors5xx += st.count;
        }
        actionStatusMap.set(actionId, entry);
      }
    } catch (error) {
      if (error instanceof NocError && (error.statusCode === 401 || error.statusCode === 429)) {
        throw error;
      }
      // Continúa mostrando inventario si falta analytics:actionAggregate:view
    }

    const categoryAgg = new Map();
    let totalErrors = 0;
    let totalErrors429 = 0;
    let totalErrors5xx = 0;

    const actions = allEntities.map((entity) => {
      const id = String(entity.id || "");
      const category =
        typeof entity.category === "string" && entity.category.trim()
          ? entity.category.trim()
          : "Sin categoría";
      const dur = actionDurationMap.get(id);
      const st = actionStatusMap.get(id);

      const executions = dur?.count ?? st?.executions ?? (globalStats ? 0 : null);
      const errorCount = st ? st.errors : globalStats ? 0 : null;
      const errors429 = st ? st.errors429 : globalStats ? 0 : null;
      const errors5xx = st ? st.errors5xx : globalStats ? 0 : null;

      if (st) {
        totalErrors += st.errors;
        totalErrors429 += st.errors429;
        totalErrors5xx += st.errors5xx;
      }

      const catEntry = categoryAgg.get(category) || {
        count: 0,
        executions: 0,
        sumDurationMs: 0,
        maxP95Ms: undefined,
        maxP99Ms: undefined,
        errors: 0,
        errors429: 0,
        errors5xx: 0,
      };
      catEntry.count += 1;
      catEntry.executions += executions ?? 0;
      if (dur) {
        catEntry.sumDurationMs += dur.sum || 0;
        if (typeof dur.p95 === "number") {
          catEntry.maxP95Ms = Math.max(catEntry.maxP95Ms ?? 0, dur.p95);
        }
        if (typeof dur.p99 === "number") {
          catEntry.maxP99Ms = Math.max(catEntry.maxP99Ms ?? 0, dur.p99);
        }
      }
      catEntry.errors += errorCount ?? 0;
      catEntry.errors429 += errors429 ?? 0;
      catEntry.errors5xx += errors5xx ?? 0;
      categoryAgg.set(category, catEntry);

      const errorPercent =
        executions !== null && executions > 0 && errorCount !== null
          ? Number(((errorCount / executions) * 100).toFixed(1))
          : executions === 0
            ? 0
            : null;
      const successPercent = errorPercent !== null ? Number((100 - errorPercent).toFixed(1)) : null;

      const errorStatuses = st
        ? [...st.statuses.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([code, n]) => `${code} (${n})`)
        : [];

      return {
        id,
        name: typeof entity.name === "string" ? entity.name : "Sin nombre",
        category,
        integrationId: typeof entity.integrationId === "string" ? entity.integrationId : null,
        version: typeof entity.version === "number" ? entity.version : null,
        secure: entity.secure === true,
        successPercent,
        executions,
        errorCount,
        averageDurationSeconds: dur && dur.count > 0 ? toSeconds(dur.sum / dur.count) : null,
        percent95DurationSeconds: dur ? toSeconds(dur.p95) : null,
        percent99DurationSeconds: dur ? toSeconds(dur.p99) : null,
        errors429,
        errors5xx,
        errorPercent,
        errorStatuses,
      };
    });

    const categories = [...categoryAgg.entries()]
      .map(([name, cat]) => {
        const catDur = categoryDurationMap.get(name);
        const execs = catDur?.count ?? (globalStats ? cat.executions : null);
        const errCount = globalStats ? cat.errors : null;
        const errPct =
          execs !== null && execs > 0 && errCount !== null
            ? Number(((errCount / execs) * 100).toFixed(1))
            : execs === 0
              ? 0
              : null;

        const avgSec =
          catDur && catDur.count > 0
            ? toSeconds(catDur.sum / catDur.count)
            : cat.executions > 0
              ? toSeconds(cat.sumDurationMs / cat.executions)
              : null;

        return {
          name,
          count: cat.count,
          executions: execs,
          errorCount: errCount,
          averageDurationSeconds: avgSec,
          percent95DurationSeconds: toSeconds(catDur?.p95 ?? cat.maxP95Ms),
          percent99DurationSeconds: toSeconds(catDur?.p99 ?? cat.maxP99Ms),
          errorPercent: errPct,
          errors429: globalStats ? cat.errors429 : null,
          errors5xx: globalStats ? cat.errors5xx : null,
        };
      })
      .sort(
        (a, b) =>
          (b.errorCount ?? 0) - (a.errorCount ?? 0) ||
          (b.executions ?? 0) - (a.executions ?? 0) ||
          b.count - a.count,
      );

    const inventoryLatencyMs = Date.now() - inventoryStartedAt;
    const oauthInventory = await fetchOAuthSecurityInventory(org);
    const telemetry = getTelemetrySnapshot(org.id);
    const hasSamples = telemetry.requestsPerMinute > 0;

    const totalExecutions = globalStats?.count ?? null;
    const globalErrorPercent =
      totalExecutions !== null && totalExecutions > 0
        ? Number(((totalErrors / totalExecutions) * 100).toFixed(1))
        : totalExecutions === 0
          ? 0
          : null;

    return {
      total: allEntities.length,
      categories,
      actions,
      summary: {
        executions: totalExecutions,
        errorCount: globalStats ? totalErrors : null,
        averageDurationSeconds:
          globalStats && globalStats.count > 0
            ? toSeconds(globalStats.sum / globalStats.count)
            : null,
        percent95DurationSeconds: globalStats ? toSeconds(globalStats.p95) : null,
        percent99DurationSeconds: globalStats ? toSeconds(globalStats.p99) : null,
        errorPercent: globalErrorPercent,
        errors429: globalStats ? totalErrors429 : telemetry.errors429,
        errors5xx: globalStats ? totalErrors5xx : telemetry.errors5xx,
      },
      platformHealth: {
        region: org.region,
        oauthStatus: "Operativo",
        oauthExpiresInSeconds: auth.expiresInSeconds,
        inventoryLatencyMs,
        http429: hasSamples ? telemetry.errors429 : 0,
        http500: hasSamples ? telemetry.http500 : 0,
        http502: hasSamples ? telemetry.http502 : 0,
        http503: hasSamples ? telemetry.http503 : 0,
        http504: hasSamples ? telemetry.http504 : 0,
        timeoutCount: hasSamples ? telemetry.timeoutCount : 0,
        p95LatencyMs: telemetry.p95LatencyMs,
        p99LatencyMs: telemetry.p99LatencyMs,
      },
      oauthClients: oauthInventory.clients,
      oauthError: oauthInventory.error,
    };
  });
}

async function getIntegrationsAlerts(org) {
  const data = await listDataActions(org);
  const alerts = [];

  const criticalActions = data.actions
    .filter(
      (a) =>
        (a.errors5xx ?? 0) > 0 ||
        (a.errors429 ?? 0) > 0 ||
        ((a.errorPercent ?? 0) >= 5 && (a.errorCount ?? 0) > 0),
    )
    .sort((a, b) => (b.errorCount ?? 0) - (a.errorCount ?? 0));

  const warningActions = data.actions
    .filter(
      (a) =>
        !criticalActions.includes(a) &&
        ((a.errorCount ?? 0) > 0 || (a.percent95DurationSeconds ?? 0) >= 3),
    )
    .sort((a, b) => (b.errorCount ?? 0) - (a.errorCount ?? 0));

  if (criticalActions.length > 0) {
    const detail = criticalActions
      .slice(0, 3)
      .map((a) => `${a.name} (${a.errorPercent}% · ${a.errorCount} fallos)`)
      .join(", ");
    alerts.push({
      id: `${org.id}-da-critical`,
      severity: "Crítica",
      component: "Data Actions",
      message: `${criticalActions.length} Data Action(s) con fallos críticos hoy: ${detail}.`,
    });
  }

  if (warningActions.length > 0) {
    const detail = warningActions
      .slice(0, 3)
      .map((a) =>
        (a.errorCount ?? 0) > 0
          ? `${a.name} (${a.errorPercent}%)`
          : `${a.name} (P95 ${a.percent95DurationSeconds}s)`,
      )
      .join(", ");
    alerts.push({
      id: `${org.id}-da-warning`,
      severity: "Advertencia",
      component: "Data Actions",
      message: `${warningActions.length} Data Action(s) con advertencias hoy: ${detail}.`,
    });
  }

  const activeOAuth = data.oauthClients.filter((c) => c.state === "active");
  const criticalOAuth = activeOAuth.filter((c) => c.securityRisk === "Crítico");
  const warningOAuth = activeOAuth.filter((c) => c.securityRisk === "Advertencia");

  if (criticalOAuth.length > 0) {
    const detail = criticalOAuth
      .slice(0, 3)
      .map((c) => `${c.name} (${c.riskReasons.join(", ")})`)
      .join("; ");
    alerts.push({
      id: `${org.id}-oauth-critical`,
      severity: "Crítica",
      component: "Seguridad OAuth",
      message: `${criticalOAuth.length} cliente(s) OAuth con exposición crítica: ${detail}.`,
    });
  }

  if (warningOAuth.length > 0) {
    const detail = warningOAuth
      .slice(0, 3)
      .map((c) => `${c.name} (${c.riskReasons.join(", ")})`)
      .join("; ");
    alerts.push({
      id: `${org.id}-oauth-warning`,
      severity: "Advertencia",
      component: "Seguridad OAuth",
      message: `${warningOAuth.length} cliente(s) OAuth con advertencia de seguridad: ${detail}.`,
    });
  }

  return alerts;
}

module.exports = {
  listDataActions,
  getIntegrationsAlerts,
};
