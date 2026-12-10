const { config } = require("./config");

/**
 * Gera log estruturado com timestamp, nível e dados (sem CPF em texto puro).
 */
function auditLog(level, event, data = {}) {
  const timestamp = new Date().toISOString();
  const entry = { timestamp, level, event, ...data };
  // Campos de dados nunca sobrescrevem os metadados do log
  Object.assign(entry, { timestamp, level, event });
  const line = JSON.stringify(entry);

  if (level === "ERROR") {
    console.error(line);
  } else if (level === "WARN") {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Valida formato básico de email.
 */
function validateEmail(email) {
  const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  return re.test(String(email).toLowerCase());
}

/**
 * Valida CPF com dígitos verificadores (algoritmo oficial).
 */
function validateCPF(cpf) {
  const clean = String(cpf).replace(/\D/g, "");
  if (clean.length !== 11) return false;
  if (/^(\d)\1{10}$/.test(clean)) return false;

  let sum = 0;
  for (let i = 0; i < 9; i++) sum += parseInt(clean[i]) * (10 - i);
  let rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  if (rev !== parseInt(clean[9])) return false;

  sum = 0;
  for (let i = 0; i < 10; i++) sum += parseInt(clean[i]) * (11 - i);
  rev = 11 - (sum % 11);
  if (rev >= 10) rev = 0;
  if (rev !== parseInt(clean[10])) return false;

  return true;
}

function normalizePassport(passport) {
  return String(passport || "").trim().replace(/[\s.-]/g, "").toUpperCase();
}

function validatePassport(passport) {
  const clean = normalizePassport(passport);
  if (!/^[A-Z0-9]{5,20}$/.test(clean)) return false;
  if (!/\d/.test(clean)) return false;
  if (/^([A-Z0-9])\1+$/.test(clean)) return false;
  return true;
}

function validateIdentityDocument(document) {
  const value = String(document || "").trim();
  if (!value) return false;

  const onlyDigits = value.replace(/\D/g, "");
  const looksLikeCpf = /^[\d.\-\s]+$/.test(value) && onlyDigits.length === 11;
  if (looksLikeCpf) {
    return validateCPF(value);
  }

  return validatePassport(value);
}

/**
 * Mascara CPF/passaporte para logs.
 */
function maskIdentityDocument(document) {
  if (!document) return "***";

  const onlyDigits = String(document).replace(/\D/g, "");
  if (onlyDigits.length === 11 && validateCPF(document)) {
    return `***.***.${onlyDigits.slice(6, 9)}-${onlyDigits.slice(9)}`;
  }

  const clean = normalizePassport(document);
  if (!clean) return "***";
  return `***${clean.slice(-3)}`;
}

/**
 * Mascara email para alertas externos (Slack).
 */
function maskEmail(email) {
  const [user, domain] = String(email || "").split("@");
  if (!user || !domain) return "***";
  return `${user.slice(0, 2)}***@${domain}`;
}

// Códigos de país (DDI) da E.164. Nenhum código é prefixo de outro, então o
// primeiro que casar com o começo do número é o certo, qualquer que seja a
// ordem de busca.
const CODIGOS_PAIS = new Set([
  "1", "7",
  "20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44",
  "45", "46", "47", "48", "49", "51", "52", "53", "54", "55", "56", "57", "58",
  "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91",
  "92", "93", "94", "95", "98",
  "211", "212", "213", "216", "218", "220", "221", "222", "223", "224", "225",
  "226", "227", "228", "229", "230", "231", "232", "233", "234", "235", "236",
  "237", "238", "239", "240", "241", "242", "243", "244", "245", "246", "247",
  "248", "249", "250", "251", "252", "253", "254", "255", "256", "257", "258",
  "260", "261", "262", "263", "264", "265", "266", "267", "268", "269", "290",
  "291", "297", "298", "299", "350", "351", "352", "353", "354", "355", "356",
  "357", "358", "359", "370", "371", "372", "373", "374", "375", "376", "377",
  "378", "379", "380", "381", "382", "383", "385", "386", "387", "389", "420",
  "421", "423", "500", "501", "502", "503", "504", "505", "506", "507", "508",
  "509", "590", "591", "592", "593", "594", "595", "596", "597", "598", "599",
  "670", "672", "673", "674", "675", "676", "677", "678", "679", "680", "681",
  "682", "683", "685", "686", "687", "688", "689", "690", "691", "692", "800",
  "808", "850", "852", "853", "855", "856", "870", "878", "880", "881", "882",
  "883", "886", "888", "960", "961", "962", "963", "964", "965", "966", "967",
  "968", "970", "971", "972", "973", "974", "975", "976", "977", "979", "992",
  "993", "994", "995", "996", "998",
]);

// Número nacional brasileiro: DDD (11–99, sem zero) + 8 dígitos (fixo) ou
// 9 + 8 dígitos (celular).
function numeroBrasileiroValido(nacional) {
  return /^[1-9][1-9](?:9\d{8}|[2-8]\d{7})$/.test(nacional);
}

/**
 * Separa DDI e número para a ZapSign. Devolve { country, number } ou null
 * quando não dá para usar o telefone com segurança.
 *
 * - "+<DDI><número>" (o que o formulário do Help Center envia): o DDI vem de
 *   CODIGOS_PAIS, então números de fora do Brasil mantêm o país certo.
 * - Sem "+": tratado como Brasil. Só remove "55" quando ele sobra além de
 *   DDD + número (12 ou 13 dígitos), para não cortar o DDD 55 do RS.
 * - Zero de discagem no começo ("051…") é descartado.
 */
function normalizarTelefone(telefone) {
  const bruto = String(telefone || "").trim();
  let digitos = bruto.replace(/\D/g, "");
  if (!digitos) return null;

  let country = "55";
  if (bruto.startsWith("+") || bruto.startsWith("00")) {
    if (bruto.startsWith("00")) digitos = digitos.slice(2);
    country = "";
    for (let tamanho = 1; tamanho <= 3 && !country; tamanho++) {
      const candidato = digitos.slice(0, tamanho);
      if (CODIGOS_PAIS.has(candidato)) country = candidato;
    }
    if (!country) return null;
    digitos = digitos.slice(country.length);
  } else if (digitos.length >= 12 && digitos.startsWith("55")) {
    digitos = digitos.slice(2);
  }

  if (country === "55") {
    digitos = digitos.replace(/^0+/, "");
    // "+55 55 51 99123-4567": DDI digitado de novo depois do "+55".
    if (digitos.length >= 12 && digitos.startsWith("55")) digitos = digitos.slice(2);
    return numeroBrasileiroValido(digitos) ? { country, number: digitos } : null;
  }

  if (country === "1" && digitos.length !== 10) return null;
  // E.164: no máximo 15 dígitos somando DDI e número.
  if (digitos.length < 6 || country.length + digitos.length > 15) return null;
  return { country, number: digitos };
}

function redactSensitiveText(value) {
  return String(value || "")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]")
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[cpf]")
    .replace(/\b(?:\+?55)?\d{10,13}\b/g, "[phone]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]");
}

function sanitizeExternalErrorData(value, depth = 0) {
  if (value == null) return value;
  if (depth > 3) return "[truncated]";

  if (typeof value === "string") {
    return redactSensitiveText(value).slice(0, 1000);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeExternalErrorData(item, depth + 1));
  }

  if (typeof value === "object") {
    const sensitiveKey = /(authorization|token|secret|password|cpf|documento|passaporte|email|phone|telefone|celular|name|nome|signer|signers)/i;
    return Object.fromEntries(
      Object.entries(value).slice(0, 30).map(([key, item]) => [
        key,
        sensitiveKey.test(key) ? "[redacted]" : sanitizeExternalErrorData(item, depth + 1),
      ])
    );
  }

  return String(value);
}

function getExternalErrorInfo(err) {
  return {
    status: err.response?.status || null,
    data: sanitizeExternalErrorData(err.response?.data),
  };
}

// Erros de conexão em que a requisição nem chegou ao servidor
const CODIGOS_SEM_CONEXAO = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"];

/**
 * Erro temporário de API externa (rede, 429, 5xx) — vale tentar de novo.
 */
function isTransientError(err) {
  if (!err?.isAxiosError) return false;
  if (!err.response) return true;
  return err.response.status === 429 || err.response.status >= 500;
}

/**
 * Indica se uma chamada de criação pode ter sido executada pelo servidor
 * mesmo tendo falhado do nosso lado (timeout, conexão caída, 5xx).
 */
function requestMayHaveSucceeded(err) {
  if (!err?.isAxiosError) return false;
  if (!err.response) return !CODIGOS_SEM_CONEXAO.includes(err.code);
  return err.response.status >= 500;
}

/**
 * Envia alerta de erro via Slack webhook (se configurado).
 */
async function sendErrorAlert({ title, ticket_id, email, error }) {
  if (!config.SLACK_WEBHOOK_URL) return;

  try {
    const payload = {
      text: `*${title}*`,
      attachments: [
        {
          color: "#FF0000",
          fields: [
            { title: "Ticket ID", value: String(ticket_id || "N/A"), short: true },
            { title: "Email", value: email ? maskEmail(email) : "N/A", short: true },
            { title: "Erro", value: error || "Erro desconhecido", short: false },
            { title: "Timestamp", value: new Date().toISOString(), short: true },
          ],
        },
      ],
    };

    const response = await fetch(config.SLACK_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      console.error("Falha ao enviar alerta Slack:", response.status);
    }
  } catch (err) {
    console.error("Erro ao enviar alerta:", err.message);
  }
}

module.exports = {
  auditLog,
  maskIdentityDocument,
  maskEmail,
  validateEmail,
  validateCPF,
  validatePassport,
  validateIdentityDocument,
  normalizarTelefone,
  getExternalErrorInfo,
  isTransientError,
  requestMayHaveSucceeded,
  sanitizeExternalErrorData,
  sendErrorAlert,
};
