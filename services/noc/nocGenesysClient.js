// Cliente HTTP hacia Genesys Cloud para todos los módulos de /api/soporte.
//
// Comparte el diseño de NOC-Genesys (`genesysRequest`) para que cualquier
// servicio futuro creado en NOC-Genesys pueda portarse casi línea por línea,
// añadiendo integración con:
//  - Caché de tokens OAuth por organización + deduplicación de vuelos simultáneos
//  - Reintento automático ante 401 (renovación de token) y 429 (Retry-After)
//  - Telemetría de latencia y errores HTTP (`nocTelemetry`)
//  - Reporte automático de permisos faltantes / credenciales fallidas en `systemStatus`
//  - Helper `cachedNocQuery` para no repetir llamadas idénticas dentro del TTL

const { getApiUrl, getLoginUrl } = require("../../utils/genesysRegions");
const {
  extractMissingPermissions,
  reportSystemIssue,
  resolveSystemIssue,
} = require("../../utils/systemStatus");
const { NocError } = require("./nocErrors");
const { recordCall } = require("./nocTelemetry");

const DEFAULT_TIMEOUT_MS = 14_000;
const tokenCache = new Map(); // cacheKey -> { token, region, expiresAt, expiresInSeconds }
const inFlightTokens = new Map();

const queryCache = new Map(); // key -> { expiresAt, promise }

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTimeoutError(error) {
  return Boolean(error && (error.name === "TimeoutError" || error.name === "AbortError"));
}

async function cachedNocQuery(key, ttlMs, loader, { force = false } = {}) {
  if (!force) {
    const hit = queryCache.get(key);
    if (hit && hit.expiresAt > Date.now()) {
      return hit.promise;
    }
  }
  const promise = Promise.resolve().then(loader);
  queryCache.set(key, { expiresAt: Date.now() + ttlMs, promise });
  promise.catch(() => {
    const current = queryCache.get(key);
    if (current && current.promise === promise) {
      queryCache.delete(key);
    }
  });
  return promise;
}

async function fetchNewOrgToken(org, cacheKey) {
  if (!org.credentialConfigured || !org.clientId || !org.clientSecret) {
    throw new NocError(
      `La organización "${org.nombre}" no tiene credenciales OAuth configuradas.`,
      422,
      "GENESYS_CREDENTIALS_NOT_FOUND",
    );
  }

  const basic = Buffer.from(`${org.clientId}:${org.clientSecret}`).toString("base64");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT_MS);
  const t0 = Date.now();

  let response;
  try {
    response = await fetch(`${getLoginUrl(org.region)}/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basic}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: "grant_type=client_credentials",
      signal: controller.signal,
    });
  } catch (error) {
    const timedOut = isTimeoutError(error);
    recordCall(org.id, Date.now() - t0, timedOut ? 504 : 502, timedOut);
    if (timedOut) {
      throw new NocError(
        "Tiempo de espera agotado al autenticar con Genesys Cloud.",
        504,
        "GENESYS_TIMEOUT",
      );
    }
    throw new NocError(
      "Error de red al autenticar con Genesys Cloud.",
      502,
      "GENESYS_NETWORK_ERROR",
    );
  } finally {
    clearTimeout(timer);
  }

  recordCall(org.id, Date.now() - t0, response.status);

  if (response.status === 400 || response.status === 401 || response.status === 403) {
    reportSystemIssue({
      orgId: org.docId || org.id,
      orgname: org.nombre,
      issueKey: "genesys_oauth",
      category: "credentials",
      endpoint: "POST /oauth/token",
      statusCode: response.status,
      missingPermissions: [],
      message: "Genesys Cloud rechazó las credenciales OAuth de la organización.",
    });
    throw new NocError(
      "Genesys Cloud rechazó las credenciales OAuth de la organización.",
      401,
      "GENESYS_AUTH_ERROR",
    );
  }

  if (response.status === 429) {
    throw new NocError("Genesys Cloud aplicó rate limit en OAuth.", 429, "GENESYS_RATE_LIMIT");
  }

  if (!response.ok) {
    throw new NocError(
      `Genesys Cloud devolvió HTTP ${response.status} al solicitar el token OAuth.`,
      response.status,
      "GENESYS_TOKEN_ERROR",
    );
  }

  const body = await response.json();
  const expiresInSeconds = typeof body.expires_in === "number" ? body.expires_in : 3600;
  const entry = {
    token: body.access_token,
    region: org.region,
    expiresAt: Date.now() + Math.max(60, expiresInSeconds - 60) * 1000,
    expiresInSeconds,
  };

  resolveSystemIssue(org.docId || org.id, "genesys_oauth");
  tokenCache.set(cacheKey, entry);
  return entry;
}

async function getGenesysAuth(org, forceRefresh = false) {
  if (typeof org === "string" && org.trim()) {
    const { loadAllOrgsCached } = require("./nocOrgAccess");
    const catalog = await loadAllOrgsCached();
    const resolved = catalog.find((o) => o.id === org || o.orgId === org);
    if (resolved) {
      org = resolved;
    }
  }
  if (!org || typeof org !== "object" || !org.credentialConfigured || !org.clientId || !org.clientSecret) {
    throw new NocError(
      `La organización "${(typeof org === "object" && org?.nombre) || "seleccionada"}" no tiene credenciales OAuth configuradas.`,
      422,
      "GENESYS_CREDENTIALS_NOT_FOUND",
    );
  }

  const cacheKey = `${org.id}:${org.clientId}:${org.region}`;
  if (forceRefresh) {
    tokenCache.delete(cacheKey);
  } else {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) {
      return {
        ...cached,
        expiresInSeconds: Math.max(0, Math.round((cached.expiresAt - Date.now()) / 1000)),
      };
    }
  }

  const existing = inFlightTokens.get(cacheKey);
  if (existing && !forceRefresh) return existing;

  const pending = fetchNewOrgToken(org, cacheKey).finally(() => {
    if (inFlightTokens.get(cacheKey) === pending) {
      inFlightTokens.delete(cacheKey);
    }
  });
  inFlightTokens.set(cacheKey, pending);
  return pending;
}

async function genesysRequest(org, path, options = {}, attempt = 0, forceRefreshAuth = false) {
  const auth = await getGenesysAuth(org, forceRefreshAuth);
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${getApiUrl(auth.region)}${cleanPath}`;
  const method = options.method || "GET";

  const headers = {
    Authorization: `Bearer ${auth.token}`,
    Accept: "application/json",
  };
  let serializedBody;
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(options.body);
  }

  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      throw new NocError("Solicitud cancelada.", 499, "REQUEST_ABORTED");
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const t0 = Date.now();

  let response;
  try {
    response = await fetch(url, {
      method,
      headers,
      body: serializedBody,
      signal: controller.signal,
    });
  } catch (error) {
    if (options.signal?.aborted) {
      throw new NocError("Solicitud cancelada.", 499, "REQUEST_ABORTED");
    }
    const timedOut = isTimeoutError(error);
    recordCall(org.id, Date.now() - t0, timedOut ? 504 : 502, timedOut);
    if (timedOut) {
      throw new NocError("Tiempo de espera agotado consultando Genesys Cloud.", 504, "GENESYS_TIMEOUT");
    }
    throw new NocError("Error de red consultando Genesys Cloud.", 502, "GENESYS_NETWORK_ERROR");
  } finally {
    clearTimeout(timer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }

  recordCall(org.id, Date.now() - t0, response.status);

  if (response.status === 401 && attempt === 0) {
    return genesysRequest(org, path, options, 1, true);
  }

  if (response.status === 429 && options.retryOn429 !== false && attempt < 2) {
    const retryAfter = Number(response.headers.get("retry-after") || "1");
    const delaySec = Number.isFinite(retryAfter) ? Math.min(Math.max(retryAfter, 1), 4) : 1;
    await sleep(delaySec * 1000);
    return genesysRequest(org, path, options, attempt + 1, false);
  }

  if (Array.isArray(options.allowStatuses) && options.allowStatuses.includes(response.status)) {
    return response.json().catch(() => ({}));
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    if (response.status === 401) {
      throw new NocError("La sesión OAuth con Genesys Cloud expiró o es inválida.", 401, "GENESYS_AUTH_ERROR");
    }
    if (response.status === 403) {
      const parsedPerms = extractMissingPermissions(detail);
      const missing = parsedPerms.length > 0 ? parsedPerms : options.fallbackPermissions || [];
      if (options.issueKey && (org.docId || org.id)) {
        reportSystemIssue({
          orgId: org.docId || org.id,
          orgname: org.nombre,
          issueKey: options.issueKey,
          category: "permissions",
          endpoint: `${method} ${cleanPath.split("?")[0]}`,
          statusCode: 403,
          missingPermissions: missing,
          message:
            options.forbiddenMessage ||
            `El cliente OAuth no tiene permisos para ${cleanPath.split("?")[0]}.`,
        });
      }
      throw new NocError(
        options.forbiddenMessage || "El cliente OAuth no tiene permisos para este recurso en Genesys Cloud.",
        403,
        "GENESYS_FORBIDDEN",
      );
    }
    if (response.status === 404) {
      throw new NocError("Recurso no encontrado en Genesys Cloud.", 404, "GENESYS_NOT_FOUND");
    }
    if (response.status === 429) {
      throw new NocError("Genesys Cloud aplicó el límite de solicitudes (HTTP 429).", 429, "GENESYS_RATE_LIMIT");
    }
    throw new NocError(`Genesys Cloud devolvió HTTP ${response.status}.`, response.status, "GENESYS_HTTP_ERROR");
  }

  if (options.issueKey && (org.docId || org.id)) {
    resolveSystemIssue(org.docId || org.id, options.issueKey);
  }

  return response.json();
}

async function fetchPagedEntities(org, pathWithQuery, maxPages = 5, requestOptions = {}) {
  const entities = [];
  const sep = pathWithQuery.includes("?") ? "&" : "?";

  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    const body = await genesysRequest(
      org,
      `${pathWithQuery}${sep}pageNumber=${pageNumber}`,
      requestOptions,
    );
    entities.push(...(body.entities || []));
    if (!body.pageCount || pageNumber >= body.pageCount) break;
  }

  return entities;
}

module.exports = {
  getGenesysAuth,
  genesysRequest,
  fetchPagedEntities,
  cachedNocQuery,
};
