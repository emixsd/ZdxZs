require("dotenv").config();

const REQUIRED = [
  "ZAPSIGN_API_TOKEN",
  "ZAPSIGN_WEBHOOK_SECRET",
  "ZENDESK_SUBDOMAIN",
  "ZENDESK_EMAIL",
  "ZENDESK_API_TOKEN",
  "WEBHOOK_SECRET",
];

const missing = REQUIRED.filter((key) => !process.env[key]);

if (missing.length > 0) {
  console.error(`Variáveis obrigatórias ausentes: ${missing.join(", ")}`);
  process.exit(1);
}

function parseBooleanEnv(key, defaultValue = false) {
  const value = process.env[key];
  if (value == null || value === "") return defaultValue;
  return ["1", "true", "yes", "sim", "on"].includes(String(value).trim().toLowerCase());
}

function parsePositiveIntEnv(key, defaultValue) {
  const value = Number.parseInt(process.env[key], 10);
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
}

// Modelos extras por tipo de documento: ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE=<token>
// vira o tipo "carta_saude". Sem "tipo" no webhook, vale o ZAPSIGN_TEMPLATE_ID.
const PREFIXO_MODELO_POR_TIPO = "ZAPSIGN_TEMPLATE_ID_";
const TIPO_VALIDO = /^[a-z0-9_]{1,40}$/;

// Token de modelo da ZapSign (UUID na prática). Bloqueia valor vazio ou estranho.
const TOKEN_MODELO_VALIDO = /^[A-Za-z0-9-]{8,100}$/;

// Map (e não objeto) para "constructor", "__proto__" etc. nunca virarem modelo
function lerModelosPorTipo(env = process.env) {
  const modelos = new Map();
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(PREFIXO_MODELO_POR_TIPO)) continue;
    const tipo = key.slice(PREFIXO_MODELO_POR_TIPO.length).toLowerCase();
    const token = String(value || "").trim();
    if (TIPO_VALIDO.test(tipo) && TOKEN_MODELO_VALIDO.test(token)) modelos.set(tipo, token);
  }
  return modelos;
}

// Pasta da ZapSign por tipo: ZAPSIGN_FOLDER_CARTA_SAUDE=/backoffice/.
// Sem variável, o documento vai para a pasta padrão (/zendesk/).
const PREFIXO_PASTA_POR_TIPO = "ZAPSIGN_FOLDER_";
const PASTA_PADRAO = "/zendesk/";

function normalizarPasta(valor) {
  const partes = String(valor || "").split("/").map((p) => p.trim()).filter(Boolean);
  if (partes.length === 0) return "";
  if (!partes.every((p) => /^[\p{L}\p{N} _.-]{1,60}$/u.test(p) && p !== "." && p !== "..")) return "";
  return `/${partes.join("/")}/`;
}

function lerPastasPorTipo(env = process.env) {
  const pastas = new Map();
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith(PREFIXO_PASTA_POR_TIPO)) continue;
    const tipo = key.slice(PREFIXO_PASTA_POR_TIPO.length).toLowerCase();
    const pasta = normalizarPasta(value);
    if (TIPO_VALIDO.test(tipo) && pasta) pastas.set(tipo, pasta);
  }
  return pastas;
}

const config = {
  zapsign: {
    apiToken: process.env.ZAPSIGN_API_TOKEN,
    webhookSecret: process.env.ZAPSIGN_WEBHOOK_SECRET,
    baseUrl: process.env.ZAPSIGN_BASE_URL || "https://api.zapsign.com.br/api/v1",
    templateId: process.env.ZAPSIGN_TEMPLATE_ID || "",
    modelosPorTipo: lerModelosPorTipo(),
    pastasPorTipo: lerPastasPorTipo(),
    pdfUrl: process.env.ZAPSIGN_PDF_URL || "",
    sendAutomaticWhatsapp: parseBooleanEnv("ZAPSIGN_SEND_AUTOMATIC_WHATSAPP", true),
  },
  zendesk: {
    subdomain: process.env.ZENDESK_SUBDOMAIN,
    email: process.env.ZENDESK_EMAIL,
    apiToken: process.env.ZENDESK_API_TOKEN,
  },
  rateLimit: {
    webhookPerMin: parsePositiveIntEnv("WEBHOOK_RATE_LIMIT_PER_MIN", 20),
    globalPer15Min: parsePositiveIntEnv("GLOBAL_RATE_LIMIT_PER_15MIN", 300),
  },
  WEBHOOK_SECRET: process.env.WEBHOOK_SECRET,
  SLACK_WEBHOOK_URL: process.env.SLACK_WEBHOOK_URL || null,
  PORT: Number(process.env.PORT || 3000),
};

// Normaliza o "tipo" do webhook ("Carta_Saude " → "carta_saude"); "" = contrato padrão.
// Devolve null quando o formato é inválido.
function normalizarTipo(tipo) {
  if (tipo == null) return "";
  if (typeof tipo !== "string") return null;
  const normalizado = tipo.trim().toLowerCase();
  if (!normalizado) return "";
  return TIPO_VALIDO.test(normalizado) ? normalizado : null;
}

function modeloDoTipo(tipo) {
  if (typeof tipo !== "string") return "";
  return config.zapsign.modelosPorTipo.get(tipo) || "";
}

function pastaDoTipo(tipo) {
  if (typeof tipo !== "string" || !tipo) return PASTA_PADRAO;
  return config.zapsign.pastasPorTipo.get(tipo) || PASTA_PADRAO;
}

module.exports = {
  config,
  lerModelosPorTipo,
  lerPastasPorTipo,
  normalizarPasta,
  normalizarTipo,
  modeloDoTipo,
  pastaDoTipo,
};
