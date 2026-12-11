// Error tipado para todos los servicios del módulo NOC (/api/soporte).

class NocError extends Error {
  constructor(message, statusCode = 500, code = "NOC_INTERNAL_ERROR") {
    super(message);
    this.name = "NocError";
    this.statusCode = statusCode;
    this.status = statusCode;
    this.code = code;
    this.expose = statusCode < 500 || statusCode === 502 || statusCode === 504;
  }
}

module.exports = { NocError };
