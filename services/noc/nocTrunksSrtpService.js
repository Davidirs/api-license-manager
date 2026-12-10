// Inventario y telemetría de troncales SIP externas / BYOC Cloud + Cipher Suites SRTP.
// Optimizado respecto a NOC-Genesys: consulta `/trunks/metrics?trunkIds=...` en lote
// y cachea la configuración base por 45s para reducir llamadas hacia Genesys Cloud.

const { NocError } = require("./nocErrors");
const { genesysRequest, fetchPagedEntities, cachedNocQuery } = require("./nocGenesysClient");

function normalizeList(value) {
  if (Array.isArray(value)) {
    return value
      .map((item) =>
        typeof item === "string" ? item : item?.address || item?.host || String(item ?? ""),
      )
      .map((s) => String(s).trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function findPropertyCaseInsensitive(properties, candidates) {
  if (!properties || typeof properties !== "object") return undefined;
  const entries = Object.entries(properties);

  for (const candidate of candidates) {
    const exact = entries.find(([key]) => key === candidate);
    if (exact) return exact[1];

    const norm = candidate.toLowerCase().replace(/[^a-z0-9]/g, "");
    const match = entries.find(
      ([key]) => key.toLowerCase().replace(/[^a-z0-9]/g, "") === norm,
    );
    if (match) return match[1];
  }
  return undefined;
}

function findSrtpProperty(properties) {
  const direct = findPropertyCaseInsensitive(properties, [
    "trunk_media_srtpCipherSuites",
    "trunkMediaSrtpCipherSuites",
    "srtpCipherSuites",
    "prioritizedSrtpCipherSuites",
  ]);
  if (direct) return direct;
  if (!properties || typeof properties !== "object") return undefined;
  for (const [key, value] of Object.entries(properties)) {
    if (/srtp.*cipher/i.test(key) || /cipher.*srtp/i.test(key)) return value;
  }
  return undefined;
}

function extractPropValue(properties, candidates) {
  const prop = findPropertyCaseInsensitive(properties, candidates);
  if (!prop || typeof prop !== "object") return undefined;
  const val = prop.value;
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val.instance !== undefined ? val.instance : val.default;
  }
  return val;
}

function extractStringProp(properties, candidates) {
  const raw = extractPropValue(properties, candidates);
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function extractCipherValue(property) {
  if (!property || typeof property !== "object") return { suites: [], inherited: false };
  const value = property.value;
  const instance = normalizeList(value?.instance);
  if (instance.length > 0) return { suites: instance, inherited: false };

  const fallback = normalizeList(value?.default);
  if (fallback.length > 0) return { suites: fallback, inherited: true };
  return { suites: [], inherited: false };
}

function extractMaxConcurrentCalls(properties) {
  const raw = extractPropValue(properties, ["trunk_maxCalls_trunkbase", "maxCalls"]);
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function extractTrunkMetadata(properties) {
  const sipServers = normalizeList(
    extractPropValue(properties, ["trunk_transport_serverProxyList", "serverProxyList"]),
  );
  const protocol = extractStringProp(properties, ["trunk_protocol"]);
  const variant = extractStringProp(properties, [
    "trunk_transport_protocolVariant",
    "trunk_transport_protocol",
  ]);
  const transport =
    protocol && variant
      ? `${protocol.toUpperCase()} / ${variant.toUpperCase()}`
      : variant?.toUpperCase() || protocol?.toUpperCase() || null;
  const maxCallRate = extractStringProp(properties, ["trunk_maxCallRate"]);
  const terminationFqdn = extractStringProp(properties, [
    "trunk_routing_outbound_termination_fqdn",
    "trunk_termination_identifier",
  ]);
  const preferredCodecs = normalizeList(extractPropValue(properties, ["trunk_media_codec"]));
  return { sipServers, transport, maxCallRate, terminationFqdn, preferredCodecs };
}

async function loadTrunkInventory(org) {
  return cachedNocQuery(`noc:trunks-inv:${org.id}`, 45_000, async () => {
    const reqOpts = {
      issueKey: "noc_telephony_trunks",
      fallbackPermissions: ["telephony:plugin:all"],
      forbiddenMessage:
        "El cliente OAuth no tiene permiso 'telephony:plugin:all' para consultar troncales SIP.",
    };

    const [trunks, bases] = await Promise.all([
      fetchPagedEntities(org, "/api/v2/telephony/providers/edges/trunks?pageSize=100", 10, reqOpts),
      fetchPagedEntities(
        org,
        "/api/v2/telephony/providers/edges/trunkbasesettings?expand=properties&pageSize=100",
        10,
        reqOpts,
      ),
    ]);

    return {
      trunks: trunks.filter((t) => t.state !== "deleted"),
      bases: bases.filter((b) => b.state !== "deleted"),
    };
  });
}

async function loadBatchTrunkMetrics(org, trunkIds) {
  if (!trunkIds.length) return new Map();
  const sortedKey = [...trunkIds].sort().join(",");
  return cachedNocQuery(`noc:trunks-metrics:${org.id}:${sortedKey}`, 5_000, async () => {
    const chunks = [];
    for (let i = 0; i < trunkIds.length; i += 50) {
      chunks.push(trunkIds.slice(i, i + 50));
    }
    const map = new Map();
    try {
      const responses = await Promise.all(
        chunks.map((ids) =>
          genesysRequest(
            org,
            `/api/v2/telephony/providers/edges/trunks/metrics?trunkIds=${encodeURIComponent(ids.join(","))}`,
          ),
        ),
      );
      for (const res of responses) {
        const items = Array.isArray(res)
          ? res
          : Array.isArray(res?.entities)
            ? res.entities
            : res
              ? [res]
              : [];
        for (const m of items) {
          const id = m?.trunk?.id || m?.trunkId || m?.id;
          if (!id) continue;
          map.set(String(id), {
            inboundCalls:
              typeof m?.calls?.inboundCallCount === "number" ? m.calls.inboundCallCount : 0,
            outboundCalls:
              typeof m?.calls?.outboundCallCount === "number" ? m.calls.outboundCallCount : 0,
            qosMismatchCount:
              typeof m?.qos?.mismatchCount === "number" ? m.qos.mismatchCount : 0,
          });
        }
      }
    } catch (error) {
      if (error instanceof NocError && (error.statusCode === 403 || error.statusCode === 404)) {
        return map;
      }
      throw error;
    }
    return map;
  });
}

async function listGenesysTrunksWithSrtp(org, trunkId) {
  const { trunks, bases } = await loadTrunkInventory(org);
  const baseMap = new Map(bases.map((b) => [String(b.id), b]));

  // Organizaciones BYOC Cloud sin instancias Edge en /trunks: exponer trunkbasesettings
  if (trunks.length === 0 && !trunkId) {
    return bases.map((base) => {
      const properties = base.properties;
      const { suites, inherited } = extractCipherValue(findSrtpProperty(properties));
      const baseId = String(base.id || "");
      const baseName = typeof base.name === "string" ? base.name : "";
      return {
        trunkId: baseId,
        trunkName: baseName,
        trunkType: typeof base.trunkType === "string" ? base.trunkType : "EXTERNAL",
        trunkBaseId: baseId || null,
        trunkBaseName: baseName || null,
        prioritizedSrtpCipherSuites: suites,
        inherited,
        source: "Genesys Cloud",
        inService: base.state ? base.state === "active" : base.inService !== false,
        enabled: base.enabled !== false,
        connected: null,
        inboundCalls: null,
        outboundCalls: null,
        maxConcurrentCalls: extractMaxConcurrentCalls(properties),
        qosMismatchCount: null,
        ...extractTrunkMetadata(properties),
      };
    });
  }

  const selected = trunkId ? trunks.filter((t) => String(t.id) === String(trunkId)) : trunks;
  const externalIds = selected
    .filter((t) => t.trunkType === "EXTERNAL" && t.id)
    .map((t) => String(t.id));

  const metricsMap = await loadBatchTrunkMetrics(org, externalIds);

  return selected.map((trunk) => {
    const trunkBaseId = trunk.trunkBase?.id ? String(trunk.trunkBase.id) : null;
    const baseRecord = trunkBaseId ? baseMap.get(trunkBaseId) || null : null;
    const properties = baseRecord?.properties || trunk.properties;
    const { suites, inherited } = extractCipherValue(findSrtpProperty(properties));

    const currentId = String(trunk.id || "");
    const metrics = metricsMap.get(currentId);
    const trunkBaseName =
      typeof trunk.trunkBase?.name === "string"
        ? trunk.trunkBase.name
        : typeof baseRecord?.name === "string"
          ? baseRecord.name
          : null;

    return {
      trunkId: currentId,
      trunkName: typeof trunk.name === "string" ? trunk.name : "",
      trunkType: typeof trunk.trunkType === "string" ? trunk.trunkType : null,
      trunkBaseId,
      trunkBaseName,
      prioritizedSrtpCipherSuites: suites,
      inherited,
      source: "Genesys Cloud",
      inService: trunk.inService !== false,
      enabled: trunk.enabled !== false,
      connected:
        typeof trunk.connectedStatus?.connected === "boolean"
          ? trunk.connectedStatus.connected
          : null,
      inboundCalls: metrics ? metrics.inboundCalls : null,
      outboundCalls: metrics ? metrics.outboundCalls : null,
      maxConcurrentCalls: extractMaxConcurrentCalls(properties),
      qosMismatchCount: metrics ? metrics.qosMismatchCount : null,
      ...extractTrunkMetadata(properties),
    };
  });
}

module.exports = {
  listGenesysTrunksWithSrtp,
  loadTrunkInventory,
};
