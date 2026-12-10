const fs = require("fs/promises");
const path = require("path");
const { maskIdentityDocument, maskEmail, getExternalErrorInfo } = require("./utils");

const jobsDir = process.env.JOB_STORAGE_DIR
  || path.join(process.cwd(), "data", "zendesk-jobs");

// Jobs nesses status nunca são reprocessados automaticamente — os dados
// completos ficam no ticket do Zendesk, então aqui podem ser mascarados.
const STATUS_FINAIS = ["failed", "needs_review"];
// Status que o worker processa (creating só aparece aqui após um restart no meio da criação)
const STATUS_RECUPERAVEIS = ["pending", "creating", "document_created"];
// Um novo webhook não sobrescreve esses jobs. needs_review entra aqui porque o
// documento pode já existir na ZapSign — reenviar criaria uma duplicata.
const STATUS_QUE_BLOQUEIAM_NOVO_JOB = [...STATUS_RECUPERAVEIS, "needs_review"];
const RETENCAO_JOBS_FINALIZADOS_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias
// Espera antes de cada retentativa automática (erros temporários)
const BACKOFF_RETENTATIVAS_MS = [60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];
const MAX_RETENTATIVAS = BACKOFF_RETENTATIVAS_MS.length;

function mascararPayloadFinalizado(payload) {
  if (!payload) return payload;
  const masked = { ...payload };
  for (const campo of ["cpf", "documento", "passaporte"]) {
    if (masked[campo]) masked[campo] = maskIdentityDocument(masked[campo]);
  }
  if (masked.email) masked.email = maskEmail(masked.email);
  if (masked.phone) masked.phone = String(masked.phone).replace(/\d(?=\d{4})/g, "*");
  if (Array.isArray(masked.assinantes)) {
    masked.assinantes = masked.assinantes.map((a) => ({
      ...a,
      cpf: a.cpf ? maskIdentityDocument(a.cpf) : a.cpf,
      email: a.email ? maskEmail(a.email) : a.email,
      telefone: a.telefone ? String(a.telefone).replace(/\d(?=\d{4})/g, "*") : a.telefone,
    }));
  }
  return masked;
}

function mascararJobFinalizado(job) {
  job.payload = mascararPayloadFinalizado(job.payload);
  if (job.zapsign_doc?.signer_email) {
    job.zapsign_doc = { ...job.zapsign_doc, signer_email: maskEmail(job.zapsign_doc.signer_email) };
  }
  if (Array.isArray(job.cartas)) {
    job.cartas = job.cartas.map((c) => (c.signer_email ? { ...c, signer_email: maskEmail(c.signer_email) } : c));
  }
  return job;
}

function normalizarTicketId(ticketId) {
  return String(ticketId || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function caminhoJob(ticketId) {
  return path.join(jobsDir, `${normalizarTicketId(ticketId)}.json`);
}

async function garantirDiretorio() {
  await fs.mkdir(jobsDir, { recursive: true, mode: 0o700 });
}

async function escreverJsonAtomico(filePath, data) {
  await garantirDiretorio();
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.rename(tmpPath, filePath);
}

async function lerJob(ticketId) {
  try {
    const raw = await fs.readFile(caminhoJob(ticketId), "utf8");
    return JSON.parse(raw);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function salvarJobZendesk(payload) {
  const ticketId = payload.ticket_id;
  const existing = await lerJob(ticketId);
  const now = new Date().toISOString();

  if (existing && STATUS_QUE_BLOQUEIAM_NOVO_JOB.includes(existing.status)) {
    return existing;
  }

  const job = {
    id: normalizarTicketId(ticketId),
    ticket_id: String(ticketId),
    status: "pending",
    attempts: existing?.attempts || 0,
    retries: 0,
    created_at: existing?.created_at || now,
    updated_at: now,
    payload,
  };

  await escreverJsonAtomico(caminhoJob(ticketId), job);
  return job;
}

async function atualizarJobZendesk(ticketId, patch) {
  const existing = await lerJob(ticketId);
  if (!existing) return null;

  const job = {
    ...existing,
    ...patch,
    updated_at: new Date().toISOString(),
  };

  if (STATUS_FINAIS.includes(job.status)) {
    mascararJobFinalizado(job);
  }

  await escreverJsonAtomico(caminhoJob(ticketId), job);
  return job;
}

async function marcarDocumentoCriado(ticketId, docState) {
  return atualizarJobZendesk(ticketId, {
    status: "document_created",
    zapsign_doc: docState,
  });
}

async function marcarCriacaoDocumentoIniciada(ticketId, parte = 0) {
  const existing = await lerJob(ticketId);
  const patch = {
    status: "creating",
    attempts: (existing?.attempts || 0) + 1,
    creating_started_at: new Date().toISOString(),
  };
  if (parte) patch.creating_parte = parte;
  return atualizarJobZendesk(ticketId, patch);
}

/**
 * Várias cartas: guarda as já criadas. Enquanto faltar alguma, o job volta
 * para "pending" e continua da próxima; com todas, fica "document_created".
 */
async function marcarCartaCriada(ticketId, cartas, todas) {
  return atualizarJobZendesk(ticketId, {
    status: todas ? "document_created" : "pending",
    cartas,
  });
}

async function marcarJobRevisao(ticketId, reason) {
  return atualizarJobZendesk(ticketId, {
    status: "needs_review",
    review_reason: reason,
    review_requested_at: new Date().toISOString(),
  });
}

async function marcarJobFalhou(ticketId, err) {
  const externalError = getExternalErrorInfo(err);
  return atualizarJobZendesk(ticketId, {
    status: "failed",
    last_error: {
      message: err.message,
      status: externalError.status,
      response_data: externalError.data,
      failed_at: new Date().toISOString(),
    },
  });
}

/**
 * Agenda nova tentativa automática após erro temporário.
 * `patch` define o status em que o job volta (pending ou document_created).
 */
async function agendarRetentativa(ticketId, err, patch) {
  const existing = await lerJob(ticketId);
  const retries = (existing?.retries || 0) + 1;
  const esperaMs = BACKOFF_RETENTATIVAS_MS[Math.min(retries, MAX_RETENTATIVAS) - 1];
  const externalError = getExternalErrorInfo(err);

  return atualizarJobZendesk(ticketId, {
    ...patch,
    retries,
    next_attempt_at: new Date(Date.now() + esperaMs).toISOString(),
    last_error: {
      message: err.message,
      status: externalError.status,
      response_data: externalError.data,
      failed_at: new Date().toISOString(),
    },
  });
}

async function removerJobZendesk(ticketId) {
  try {
    await fs.unlink(caminhoJob(ticketId));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

/**
 * Jobs prontos para processar: status recuperável e retentativa já vencida.
 */
async function carregarJobsRecuperaveis(agora = Date.now()) {
  await garantirDiretorio();
  const files = await fs.readdir(jobsDir);
  const jobs = [];

  for (const file of files) {
    if (!file.endsWith(".json")) continue;

    try {
      const raw = await fs.readFile(path.join(jobsDir, file), "utf8");
      const job = JSON.parse(raw);
      if (!STATUS_RECUPERAVEIS.includes(job.status)) continue;
      const proximaTentativa = Date.parse(job.next_attempt_at || "");
      if (Number.isFinite(proximaTentativa) && proximaTentativa > agora) continue;
      jobs.push(job);
    } catch {
      // Ignora arquivo corrompido para nao travar o worker.
    }
  }

  return jobs.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

async function limparJobsFinalizadosAntigos() {
  await garantirDiretorio();
  const files = await fs.readdir(jobsDir);
  let removidos = 0;

  removidos += await limparEventosFalhosAntigos();

  for (const file of files) {
    if (!file.endsWith(".json")) continue;

    try {
      const raw = await fs.readFile(path.join(jobsDir, file), "utf8");
      const job = JSON.parse(raw);
      if (!STATUS_FINAIS.includes(job.status)) continue;

      const updatedAt = Date.parse(job.updated_at || job.created_at || "");
      if (Number.isFinite(updatedAt) && Date.now() - updatedAt > RETENCAO_JOBS_FINALIZADOS_MS) {
        await fs.unlink(path.join(jobsDir, file));
        removidos++;
      }
    } catch {
      // Ignora arquivo corrompido para nao travar o startup.
    }
  }

  return removidos;
}

// ─── Eventos da ZapSign (assinado/recusado) ──────────────────────────────────
// Gravados antes do 200 para a ZapSign: se o Zendesk estiver fora, o worker
// tenta de novo em vez de o ticket ficar sem a assinatura/recusa.
const eventosDir = path.join(jobsDir, "zapsign-eventos");
const TIPOS_EVENTO = ["signed", "refused"];

// Com várias cartas, cada uma tem o seu evento (senão a assinatura da 2ª
// seria descartada enquanto a da 1ª ainda estivesse pendente).
function idEvento(ticketId, tipo, parte = 0) {
  return parte
    ? `${normalizarTicketId(ticketId)}-${Number(parte)}-${tipo}`
    : `${normalizarTicketId(ticketId)}-${tipo}`;
}

function caminhoEvento(id) {
  return path.join(eventosDir, `${id}.json`);
}

async function lerEventoZapSign(id) {
  try {
    return JSON.parse(await fs.readFile(caminhoEvento(id), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Grava o evento. Um evento igual ainda pendente não é sobrescrito (webhook
 * repetido não zera as retentativas); um que já falhou de vez é recriado.
 */
async function salvarEventoZapSign({ ticket_id, tipo, doc_token = "", signer_email = "", motivo = "", parte = 0, total = 0 }) {
  if (!TIPOS_EVENTO.includes(tipo)) throw new Error(`Tipo de evento invalido: ${tipo}`);
  const id = idEvento(ticket_id, tipo, parte);
  const existing = await lerEventoZapSign(id);
  if (existing && existing.status === "pending") return existing;

  const now = new Date().toISOString();
  const evento = {
    id,
    ticket_id: String(ticket_id),
    tipo,
    status: "pending",
    retries: 0,
    created_at: now,
    updated_at: now,
    doc_token: String(doc_token || ""),
    signer_email: String(signer_email || ""),
    motivo: String(motivo || ""),
  };
  if (parte) {
    evento.parte = Number(parte);
    evento.total = Number(total);
  }
  await fs.mkdir(eventosDir, { recursive: true, mode: 0o700 });
  await escreverJsonAtomico(caminhoEvento(id), evento);
  return evento;
}

async function atualizarEventoZapSign(id, patch) {
  const existing = await lerEventoZapSign(id);
  if (!existing) return null;
  const evento = { ...existing, ...patch, updated_at: new Date().toISOString() };
  if (evento.status === "failed" && evento.signer_email) {
    evento.signer_email = maskEmail(evento.signer_email);
  }
  await escreverJsonAtomico(caminhoEvento(id), evento);
  return evento;
}

async function agendarRetentativaEvento(id, err) {
  const existing = await lerEventoZapSign(id);
  const retries = (existing?.retries || 0) + 1;
  const esperaMs = BACKOFF_RETENTATIVAS_MS[Math.min(retries, MAX_RETENTATIVAS) - 1];
  return atualizarEventoZapSign(id, {
    retries,
    next_attempt_at: new Date(Date.now() + esperaMs).toISOString(),
    last_error: { message: err.message, failed_at: new Date().toISOString() },
  });
}

async function marcarEventoFalhou(id, err) {
  return atualizarEventoZapSign(id, {
    status: "failed",
    last_error: { message: err.message, failed_at: new Date().toISOString() },
  });
}

async function removerEventoZapSign(id) {
  try {
    await fs.unlink(caminhoEvento(id));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

async function listarArquivosEventos() {
  try {
    return (await fs.readdir(eventosDir)).filter((file) => file.endsWith(".json"));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

async function carregarEventosPendentes(agora = Date.now()) {
  const eventos = [];
  for (const file of await listarArquivosEventos()) {
    try {
      const evento = JSON.parse(await fs.readFile(path.join(eventosDir, file), "utf8"));
      if (evento.status !== "pending") continue;
      const proxima = Date.parse(evento.next_attempt_at || "");
      if (Number.isFinite(proxima) && proxima > agora) continue;
      eventos.push(evento);
    } catch {
      // Ignora arquivo corrompido para nao travar o worker.
    }
  }
  return eventos.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

async function limparEventosFalhosAntigos() {
  let removidos = 0;
  for (const file of await listarArquivosEventos()) {
    try {
      const evento = JSON.parse(await fs.readFile(path.join(eventosDir, file), "utf8"));
      if (evento.status !== "failed") continue;
      const updatedAt = Date.parse(evento.updated_at || evento.created_at || "");
      if (Number.isFinite(updatedAt) && Date.now() - updatedAt > RETENCAO_JOBS_FINALIZADOS_MS) {
        await fs.unlink(path.join(eventosDir, file));
        removidos++;
      }
    } catch {
      // Ignora arquivo corrompido.
    }
  }
  return removidos;
}

module.exports = {
  MAX_RETENTATIVAS,
  salvarEventoZapSign,
  lerEventoZapSign,
  agendarRetentativaEvento,
  marcarEventoFalhou,
  removerEventoZapSign,
  carregarEventosPendentes,
  limparEventosFalhosAntigos,
  lerJob,
  salvarJobZendesk,
  agendarRetentativa,
  marcarCriacaoDocumentoIniciada,
  marcarDocumentoCriado,
  marcarCartaCriada,
  marcarJobFalhou,
  marcarJobRevisao,
  removerJobZendesk,
  carregarJobsRecuperaveis,
  limparJobsFinalizadosAntigos,
};
