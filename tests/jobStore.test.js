require("./setup-env");
const test = require("node:test");
const assert = require("node:assert/strict");
const jobStore = require("../scr/jobStore");

let seq = 1000;
function novoPayload() {
  return {
    ticket_id: String(seq++),
    name: "Maria Silva",
    email: "maria.silva@example.com",
    cpf: "529.982.247-25",
    documento: "529.982.247-25",
    phone: "11987654321",
  };
}

function erroTemporario() {
  const err = new Error("timeout");
  err.isAxiosError = true;
  err.code = "ECONNABORTED";
  return err;
}

test("novo webhook não sobrescreve job em needs_review", async () => {
  const payload = novoPayload();
  await jobStore.salvarJobZendesk(payload);
  await jobStore.marcarJobRevisao(payload.ticket_id, "incerto");

  const job = await jobStore.salvarJobZendesk(payload);
  assert.equal(job.status, "needs_review");
});

test("novo webhook recria job que falhou, com payload completo", async () => {
  const payload = novoPayload();
  await jobStore.salvarJobZendesk(payload);
  await jobStore.marcarJobFalhou(payload.ticket_id, new Error("x"));

  const falho = await jobStore.lerJob(payload.ticket_id);
  assert.equal(falho.payload.email, "ma***@example.com");

  const job = await jobStore.salvarJobZendesk(payload);
  assert.equal(job.status, "pending");
  assert.equal(job.payload.email, payload.email);
});

test("retentativa mantém dados sem máscara e respeita o backoff", async () => {
  const payload = novoPayload();
  await jobStore.salvarJobZendesk(payload);
  const job = await jobStore.agendarRetentativa(payload.ticket_id, erroTemporario(), { status: "pending" });

  assert.equal(job.status, "pending");
  assert.equal(job.retries, 1);
  assert.equal(job.payload.cpf, payload.cpf);

  const agora = Date.now();
  const prontosAgora = await jobStore.carregarJobsRecuperaveis(agora);
  assert.ok(!prontosAgora.some((j) => j.ticket_id === payload.ticket_id));

  const prontosDepois = await jobStore.carregarJobsRecuperaveis(agora + 2 * 60 * 1000);
  assert.ok(prontosDepois.some((j) => j.ticket_id === payload.ticket_id));
});

test("needs_review após criação mascara e-mail do signatário", async () => {
  const payload = novoPayload();
  await jobStore.salvarJobZendesk(payload);
  await jobStore.marcarDocumentoCriado(payload.ticket_id, {
    token: "abc",
    sign_url: "https://example.com/sign",
    signer_email: "maria.silva@example.com",
  });
  const job = await jobStore.marcarJobRevisao(payload.ticket_id, "ticket nao atualizado");

  assert.equal(job.zapsign_doc.signer_email, "ma***@example.com");
  assert.equal(job.zapsign_doc.sign_url, "https://example.com/sign");
  assert.equal(job.payload.cpf, "***.***.247-25");
});

test("evento da ZapSign fica gravado até ser removido e respeita o backoff", async () => {
  const evento = await jobStore.salvarEventoZapSign({
    ticket_id: "9001",
    tipo: "signed",
    doc_token: "tok",
    signer_email: "maria.silva@example.com",
  });
  assert.equal(evento.status, "pending");
  assert.ok((await jobStore.carregarEventosPendentes()).some((e) => e.id === evento.id));

  // Webhook repetido não zera as retentativas
  await jobStore.agendarRetentativaEvento(evento.id, erroTemporario());
  const repetido = await jobStore.salvarEventoZapSign({ ticket_id: "9001", tipo: "signed", doc_token: "tok" });
  assert.equal(repetido.retries, 1);

  const agora = Date.now();
  assert.ok(!(await jobStore.carregarEventosPendentes(agora)).some((e) => e.id === evento.id));
  assert.ok((await jobStore.carregarEventosPendentes(agora + 2 * 60 * 1000)).some((e) => e.id === evento.id));

  await jobStore.removerEventoZapSign(evento.id);
  assert.equal(await jobStore.lerEventoZapSign(evento.id), null);
});

test("evento que falhou de vez mascara e-mail e pode ser recriado", async () => {
  const evento = await jobStore.salvarEventoZapSign({
    ticket_id: "9002",
    tipo: "refused",
    signer_email: "maria.silva@example.com",
    motivo: "nao concordo",
  });
  const falho = await jobStore.marcarEventoFalhou(evento.id, new Error("x"));
  assert.equal(falho.signer_email, "ma***@example.com");
  assert.ok(!(await jobStore.carregarEventosPendentes()).some((e) => e.id === evento.id));

  const novo = await jobStore.salvarEventoZapSign({ ticket_id: "9002", tipo: "refused", signer_email: "maria.silva@example.com" });
  assert.equal(novo.status, "pending");
  assert.equal(novo.retries, 0);
});

test("eventos não entram na fila de jobs", async () => {
  await jobStore.salvarEventoZapSign({ ticket_id: "9003", tipo: "signed" });
  const jobs = await jobStore.carregarJobsRecuperaveis(Date.now() + 60 * 60 * 1000);
  assert.ok(jobs.every((j) => j.ticket_id !== "9003"));
});
