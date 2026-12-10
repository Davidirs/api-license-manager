// Vigencia de Certificados en Genesys Cloud (Certificate Authorities X.509)
// + Sondeo TLS en vivo a endpoints SIP/TLS de Carriers (puerto 5061), unificando
// NOC-Genesys con la capacidad avanzada ya existente en License Manager.

const crypto = require("crypto");
const tls = require("tls");
const { fetchPagedEntities, cachedNocQuery } = require("./nocGenesysClient");
const { loadTrunkInventory } = require("./nocTrunksSrtpService");

function firstDnValue(dn) {
  if (!dn) return null;
  const cn = /CN=([^,\n]+)/.exec(dn);
  return cn ? cn[1].trim() : String(dn).split("\n")[0].trim();
}

function expirationSeverity(expirationDate) {
  if (!expirationDate) return { severity: "Sin datos", daysRemaining: null };
  const exp = new Date(expirationDate);
  if (Number.isNaN(exp.getTime())) return { severity: "Sin datos", daysRemaining: null };

  const daysRemaining = Math.ceil((exp.getTime() - Date.now()) / 86_400_000);
  if (daysRemaining < 0) return { severity: "Expirado", daysRemaining };
  if (daysRemaining <= 15) return { severity: "Urgente", daysRemaining };
  if (daysRemaining <= 20) return { severity: "Advertencia", daysRemaining };
  return { severity: "Operativo", daysRemaining };
}

function splitHostPort(entry) {
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
  if (v6) return { host: v6[1], port: Number(v6[2] || 5061) };
  const parts = String(entry).split(":");
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return { host: parts[0], port: Number(parts[1]) };
  }
  return { host: String(entry), port: 5061 };
}

function probeTlsCertificate(host, port, timeoutMs = 5500) {
  return new Promise((resolve) => {
    let done = false;
    const socket = tls.connect({
      host,
      port,
      servername: /^[\d.]+$/.test(host) ? undefined : host,
      rejectUnauthorized: false,
      timeout: timeoutMs,
    });
    const finish = (result) => {
      if (done) return;
      done = true;
      try {
        socket.destroy();
      } catch {}
      resolve(result);
    };
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.valid_to) {
        return finish({ error: "El servidor no presentó certificado TLS." });
      }
      const expirationDate = new Date(cert.valid_to).toISOString();
      const validFrom = cert.valid_from ? new Date(cert.valid_from).toISOString() : null;
      const status = expirationSeverity(expirationDate);
      return finish({
        subject: cert.subject?.CN || null,
        issuer: cert.issuer?.CN || cert.issuer?.O || null,
        validFrom,
        expirationDate,
        daysRemaining: status.daysRemaining,
        severity: status.severity,
      });
    });
    socket.once("timeout", () => finish({ error: "Timeout TLS" }));
    socket.once("error", (err) => finish({ error: err.code || err.message }));
  });
}

function readTrunkTlsHosts(properties) {
  if (!properties || typeof properties !== "object") return { isTls: false, hosts: [] };
  let isTls = false;
  let hosts = [];
  for (const [key, prop] of Object.entries(properties)) {
    const val = prop?.value?.instance !== undefined ? prop.value.instance : prop?.value?.default;
    if (/transport.*protocol|protocol.*transport|trunk_protocol/i.test(key)) {
      if (typeof val === "string" && val.toUpperCase().includes("TLS")) isTls = true;
    }
    if (/server.?proxy.?list|proxy.?list|sip.?servers/i.test(key)) {
      const list = Array.isArray(val)
        ? val
        : typeof val === "string"
          ? val.split(/[,\s]+/)
          : [];
      hosts = list
        .map((item) => (typeof item === "string" ? item : item?.address || item?.host || ""))
        .map((s) => String(s).trim())
        .filter(Boolean);
    }
  }
  return { isTls, hosts };
}

async function listCertificateAuthorities(org) {
  return cachedNocQuery(`noc:certs:${org.id}`, 5 * 60_000, async () => {
    const entities = await fetchPagedEntities(
      org,
      "/api/v2/telephony/providers/edges/certificateauthorities?pageSize=100",
      10,
      {
        issueKey: "noc_certificates_telephony",
        fallbackPermissions: ["telephony:plugin:all"],
        forbiddenMessage:
          "El cliente OAuth no tiene permisos (telephony:plugin:all) para consultar Certificate Authorities.",
      },
    );

    const mappedAuthorities = entities.map((entity) => {
      let subject = null;
      let issuer = null;
      let validFrom = null;
      let expirationDate = entity.expirationDate || null;

      if (typeof entity.certificate === "string" && entity.certificate.trim()) {
        try {
          const x509 = new crypto.X509Certificate(entity.certificate);
          subject = firstDnValue(x509.subject);
          issuer = firstDnValue(x509.issuer);
          validFrom = x509.validFrom ? new Date(x509.validFrom).toISOString() : null;
          expirationDate = x509.validTo ? new Date(x509.validTo).toISOString() : expirationDate;
        } catch {
          // Si el PEM no decodifica, se conserva metadata básica de Genesys.
        }
      }

      if (!subject && Array.isArray(entity.certificateDetails) && entity.certificateDetails[0]) {
        const det = entity.certificateDetails[0];
        subject = firstDnValue(det.subject) || subject;
        issuer = firstDnValue(det.issuerName) || issuer;
        expirationDate = expirationDate || det.expirationDate || null;
      }

      const status = expirationSeverity(expirationDate);
      return {
        id: String(entity.id || ""),
        name: typeof entity.name === "string" ? entity.name : "Certificado sin nombre",
        trunkType: entity.type || "Certificate Authority",
        state: typeof entity.state === "string" ? entity.state : "active",
        subject,
        issuer: issuer || entity.issuer || null,
        validFrom,
        expirationDate,
        daysRemaining: status.daysRemaining,
        severity: status.severity,
        source: "Genesys Cloud",
      };
    });

    // Sondeo opcional mejor esfuerzo a endpoints SIP/TLS de troncales externas
    let carrierCerts = [];
    try {
      const { bases } = await loadTrunkInventory(org);
      const endpoints = [];
      for (const base of bases) {
        const { isTls, hosts } = readTrunkTlsHosts(base.properties);
        if (!isTls) continue;
        for (const entry of hosts.slice(0, 3)) {
          const { host, port } = splitHostPort(entry);
          if (host) endpoints.push({ baseName: base.name || base.id, host, port });
        }
      }

      const probed = await Promise.all(
        endpoints.slice(0, 12).map(async (ep) => {
          const res = await probeTlsCertificate(ep.host, ep.port);
          if (res.error || !res.expirationDate) return null;
          return {
            id: `tls-${ep.host}-${ep.port}`,
            name: `${ep.baseName} (${ep.host}:${ep.port})`,
            trunkType: "Carrier SIP/TLS",
            state: "active",
            subject: res.subject,
            issuer: res.issuer,
            validFrom: res.validFrom,
            expirationDate: res.expirationDate,
            daysRemaining: res.daysRemaining,
            severity: res.severity,
            source: "Carrier TLS",
          };
        }),
      );
      carrierCerts = probed.filter(Boolean);
    } catch {
      // Sondeo TLS de carriers es complementario y nunca bloquea CAs de Genesys.
    }

    const severityOrder = {
      Expirado: 0,
      Urgente: 1,
      Advertencia: 2,
      Operativo: 3,
      "Sin datos": 4,
    };

    return [...mappedAuthorities, ...carrierCerts].sort(
      (a, b) =>
        (severityOrder[a.severity] ?? 5) - (severityOrder[b.severity] ?? 5) ||
        (a.daysRemaining ?? 99999) - (b.daysRemaining ?? 99999),
    );
  });
}

module.exports = {
  listCertificateAuthorities,
};
