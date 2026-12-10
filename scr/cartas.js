// ─── Várias cartas no mesmo ticket ───────────────────────────────────────────
// A Central de Solicitações pode pedir uma carta de saúde por viajante. Cada
// carta é um documento próprio na ZapSign (o conteúdo é pessoal: nome e CPF de
// quem declara a saúde). Viajante menor de idade ou curatelado: quem assina é o
// responsável legal, mas a carta continua sendo do viajante.
//
// Como chega: o gatilho manda "assinantes" no corpo do webhook. O valor é o
// campo de ticket "Carta de saúde · assinantes", que o formulário preenche com
// um JSON em base64 (base64 não tem aspas nem quebras de linha, então o
// placeholder do Zendesk não quebra o JSON do webhook):
//   [{ "viajante", "cpf", "assinante", "email", "telefone", "responsavel": true|false,
//      "variaveis": { "PAIS": "Portugal", "DATA DE CHEGADA": "01/10/2026", ... } }]
// "variaveis" preenche o resto do modelo da carta ({{PAIS}} etc.). Não substitui
// as variáveis que o middleware já preenche (NOME COMPLETO, CPF, DATA...).
//
// Como é acompanhado: cada documento tem external_id "zendesk-<ticket>-<n>de<total>".
// Cada carta assinada ganha a tag "carta_<n>_assinada" no ticket; quando todas
// estão assinadas, entra "documento_assinado" (a mesma tag de sempre, então os
// gatilhos de liberação não mudam). Uma recusa marca "carta_<n>_recusada" e
// "documento_recusado".

const { validateEmail, normalizarTelefone } = require("./utils");

const MAX_ASSINANTES = 10;
const MAX_BASE64 = 20000;

const MAX_VARIAVEIS = 30;
const NOME_VARIAVEL = /^[A-Z0-9][A-Z0-9 _-]{0,39}$/;

// Só nomes em maiúsculas sem acento e valores de texto curtos.
function lerVariaveis(obj) {
  const variaveis = {};
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return variaveis;
  for (const [nome, valor] of Object.entries(obj).slice(0, MAX_VARIAVEIS)) {
    if (!NOME_VARIAVEL.test(nome)) continue;
    variaveis[nome] = texto(valor, 300);
  }
  return variaveis;
}

function texto(valor, max = 200) {
  if (typeof valor !== "string" && typeof valor !== "number") return "";
  return String(valor).replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * Lê o campo "assinantes" do webhook. Devolve { assinantes, erros }.
 * Vazio/ausente: { assinantes: null, erros: [] } (fluxo de um assinante só).
 */
function lerAssinantes(valor) {
  if (valor == null || (typeof valor === "string" && !valor.trim())) {
    return { assinantes: null, erros: [] };
  }
  if (typeof valor !== "string" || valor.length > MAX_BASE64 || !/^[A-Za-z0-9+/=\s]+$/.test(valor)) {
    return { assinantes: null, erros: ["assinantes com formato inválido (esperado base64)"] };
  }

  let lista;
  try {
    lista = JSON.parse(Buffer.from(valor.replace(/\s+/g, ""), "base64").toString("utf8"));
  } catch {
    return { assinantes: null, erros: ["assinantes não é um JSON válido"] };
  }
  if (!Array.isArray(lista) || lista.length === 0) {
    return { assinantes: null, erros: ["assinantes precisa ser uma lista com pelo menos 1 pessoa"] };
  }
  if (lista.length > MAX_ASSINANTES) {
    return { assinantes: null, erros: [`assinantes com mais de ${MAX_ASSINANTES} pessoas`] };
  }

  const erros = [];
  const assinantes = lista.map((item, i) => {
    const n = i + 1;
    const a = {
      viajante: texto(item?.viajante),
      cpf: texto(item?.cpf, 40),
      assinante: texto(item?.assinante) || texto(item?.viajante),
      email: texto(item?.email, 254),
      // Celular de quem assina (com DDI se for de fora). Inválido: fica só o email.
      telefone: normalizarTelefone(texto(item?.telefone, 30)) ? texto(item?.telefone, 30) : "",
      responsavel: item?.responsavel === true,
      variaveis: lerVariaveis(item?.variaveis),
    };
    if (a.viajante.length < 2) erros.push(`carta ${n}: nome do viajante inválido`);
    if (a.assinante.length < 2) erros.push(`carta ${n}: nome de quem assina inválido`);
    if (!a.cpf) erros.push(`carta ${n}: CPF ou passaporte do viajante obrigatório`);
    if (!validateEmail(a.email)) erros.push(`carta ${n}: email de quem assina inválido`);
    return a;
  });

  return erros.length ? { assinantes: null, erros } : { assinantes, erros: [] };
}

function externalIdDoDocumento(ticketId, parte, total) {
  return parte && total ? `zendesk-${ticketId}-${parte}de${total}` : `zendesk-${ticketId}`;
}

/**
 * "zendesk-123" → { ticket_id: "123", parte: 0, total: 0 }
 * "zendesk-123-2de3" → { ticket_id: "123", parte: 2, total: 3 }
 * Qualquer outro formato → null (documento criado fora deste middleware).
 */
function lerExternalId(externalId) {
  const m = /^zendesk-(\d+)(?:-(\d{1,2})de(\d{1,2}))?$/.exec(String(externalId || ""));
  if (!m) return null;
  const parte = m[2] ? Number(m[2]) : 0;
  const total = m[3] ? Number(m[3]) : 0;
  if (m[2] && (parte < 1 || total < 1 || parte > total || total > MAX_ASSINANTES)) return null;
  return { ticket_id: m[1], parte, total };
}

const tagAssinada = (n) => `carta_${n}_assinada`;
const tagRecusada = (n) => `carta_${n}_recusada`;

/**
 * Tags depois da assinatura da carta "parte" de "total".
 * Decidido em cima das tags lidas na hora de gravar, então duas assinaturas
 * chegando juntas não deixam o ticket sem "documento_assinado".
 */
function tagsAposAssinatura(tagsAtuais, parte, total) {
  const tags = new Set(tagsAtuais || []);
  tags.add(tagAssinada(parte));
  let assinadas = 0;
  for (let n = 1; n <= total; n++) if (tags.has(tagAssinada(n))) assinadas++;
  const todas = assinadas === total;
  return {
    assinadas,
    todas,
    tagsAdicionar: todas ? [tagAssinada(parte), "documento_assinado"] : [tagAssinada(parte)],
    tagsRemover: todas ? ["documento_enviado"] : [],
  };
}

/**
 * Dados de um documento: o modelo é preenchido com o viajante, a ZapSign
 * manda para quem assina.
 */
function dadosDaCarta(base, assinante, parte, total) {
  return {
    ...base,
    name: assinante.assinante,
    email: assinante.email,
    cpf: assinante.cpf,
    documento: assinante.cpf,
    phone: assinante.telefone || "",
    viajante: assinante.viajante,
    responsavel: assinante.responsavel ? assinante.assinante : "",
    variaveis: assinante.variaveis || {},
    parte,
    total,
  };
}

module.exports = {
  MAX_ASSINANTES,
  lerAssinantes,
  externalIdDoDocumento,
  lerExternalId,
  tagAssinada,
  tagRecusada,
  tagsAposAssinatura,
  dadosDaCarta,
};
