require("./setup-env");
// Antes de carregar o config: modelo da carta e porta própria para o servidor de teste
process.env.ZAPSIGN_TEMPLATE_ID = "modelo-contrato";
process.env.ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE = "modelo-carta";
process.env.ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE_RESPONSAVEL = "modelo-carta-resp";
process.env.PORT = String(39000 + Math.floor(Math.random() * 900));
process.env.SLACK_WEBHOOK_URL = "";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

// ─── Zendesk e ZapSign de mentira ────────────────────────────────────────────
const tickets = new Map(); // id → { tags, updated_at, comentarios: [] }
const criados = [];        // corpos enviados à ZapSign /models/create-doc/
let conflitosForcados = 0; // próximos PUTs no Zendesk respondem 409

function ticket(id, tags = []) {
  if (!tickets.has(id)) tickets.set(id, { tags: [...tags], updated_at: "v0", comentarios: [] });
  return tickets.get(id);
}

function resposta(requestConfig, data, status = 200) {
  if (status >= 400) {
    const err = new Error(`Request failed with status code ${status}`);
    err.isAxiosError = true;
    err.response = { status, data, headers: {}, config: requestConfig };
    throw err;
  }
  return { data, status, statusText: "OK", headers: {}, config: requestConfig };
}

axios.defaults.adapter = async (cfg) => {
  const url = `${cfg.baseURL || ""}${cfg.url}`;
  const metodo = String(cfg.method).toUpperCase();

  let m = /zendesk\.com\/api\/v2\/tickets\/(\d+)\.json$/.exec(url);
  if (m) {
    const t = ticket(m[1]);
    if (metodo === "GET") return resposta(cfg, { ticket: { id: Number(m[1]), tags: [...t.tags], updated_at: t.updated_at } });
    const body = JSON.parse(cfg.data).ticket;
    if (conflitosForcados > 0) {
      conflitosForcados--;
      t.updated_at += "x"; // alguém mexeu no ticket nesse meio-tempo
      return resposta(cfg, { error: "conflict" }, 409);
    }
    if (body.updated_stamp !== t.updated_at) return resposta(cfg, { error: "conflict" }, 409);
    t.tags = body.tags;
    t.updated_at += "+";
    t.comentarios.push(body.comment);
    return resposta(cfg, { ticket: {} });
  }
  if (/zendesk\.com\/api\/v2\/uploads\.json/.test(url)) return resposta(cfg, { upload: { token: "upl" } });

  if (/\/models\/create-doc\/$/.test(url)) {
    const body = JSON.parse(cfg.data);
    criados.push(body);
    const n = criados.length;
    return resposta(cfg, { token: `doc-${n}`, signers: [{ sign_url: `https://zapsign.test/${n}`, email: body.signer_email }] });
  }
  if (/\/docs\/[^/]+\/$/.test(url)) return resposta(cfg, { signed_file: "https://arquivos.test/assinado.pdf" });
  if (url === "https://arquivos.test/assinado.pdf") return resposta(cfg, Buffer.from("%PDF"));

  throw new Error(`Chamada inesperada no teste: ${metodo} ${url}`);
};

const { server, worker } = require("../scr/index");
const { lerAssinantes, lerExternalId, tagsAposAssinatura } = require("../scr/cartas");

const BASE = `http://127.0.0.1:${process.env.PORT}`;

test.after(() => {
  clearInterval(worker);
  server.close();
});

async function postar(rota, body) {
  const secret = rota.includes("zapsign") ? process.env.ZAPSIGN_WEBHOOK_SECRET : process.env.WEBHOOK_SECRET;
  const r = await fetch(`${BASE}${rota}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-webhook-secret": secret },
    body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}

async function esperar(condicao, ms = 3000) {
  const fim = Date.now() + ms;
  while (Date.now() < fim) {
    if (condicao()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("tempo esgotado esperando a condição");
}

const b64 = (lista) => Buffer.from(JSON.stringify(lista), "utf8").toString("base64");

const DUAS_CARTAS = [
  { viajante: "João Silva", cpf: "529.982.247-25", assinante: "João Silva", email: "joao@example.com", telefone: "+351 912 345 678", responsavel: false },
  { viajante: "Ana Silva", cpf: "111.444.777-35", assinante: "Márcia Silva", email: "marcia@example.com", telefone: "(11) 91234-5678", responsavel: true,
    variaveis: { "PAIS": "Portugal", "QUEM VIAJA": "Ana Silva está", "NOME COMPLETO": "outro nome", "pais": "x", "DATA": "01/01/2000" } },
];

function assinado(ticketId, parte, total, email) {
  return postar("/webhook/zapsign", {
    event_type: "doc_signed",
    status: "signed",
    token: `doc-x`,
    external_id: parte ? `zendesk-${ticketId}-${parte}de${total}` : `zendesk-${ticketId}`,
    signers: [{ email }],
  });
}

// ─── Funções puras ───────────────────────────────────────────────────────────
test("lê a lista de assinantes em base64 (com acentos)", () => {
  const { assinantes, erros } = lerAssinantes(b64(DUAS_CARTAS));
  assert.deepEqual(erros, []);
  assert.equal(assinantes.length, 2);
  assert.equal(assinantes[1].viajante, "Ana Silva");
  assert.equal(assinantes[1].assinante, "Márcia Silva");
  assert.equal(assinantes[1].responsavel, true);
});

test("assinantes ausente segue o fluxo de um documento só", () => {
  assert.deepEqual(lerAssinantes(undefined), { assinantes: null, erros: [] });
  assert.deepEqual(lerAssinantes(""), { assinantes: null, erros: [] });
});

test("assinantes inválido é recusado com o motivo", () => {
  assert.match(lerAssinantes('[{"a":1}]').erros[0], /base64/);
  assert.match(lerAssinantes(b64({})).erros[0], /lista/);
  assert.match(lerAssinantes(b64([])).erros[0], /lista/);
  const semEmail = lerAssinantes(b64([{ viajante: "João", cpf: "1", email: "x" }]));
  assert.equal(semEmail.assinantes, null);
  assert.match(semEmail.erros.join(), /carta 1: email/);
  assert.match(lerAssinantes(b64(Array(11).fill(DUAS_CARTAS[0]))).erros[0], /mais de 10/);
});

test("celular inválido é ignorado e a carta segue só por email", () => {
  const { assinantes, erros } = lerAssinantes(b64([{ viajante: "João", cpf: "1", email: "joao@example.com", telefone: "123" }]));
  assert.deepEqual(erros, []);
  assert.equal(assinantes[0].telefone, "");
});

test("external_id com e sem número da carta", () => {
  assert.deepEqual(lerExternalId("zendesk-123"), { ticket_id: "123", parte: 0, total: 0 });
  assert.deepEqual(lerExternalId("zendesk-123-2de3"), { ticket_id: "123", parte: 2, total: 3 });
  assert.equal(lerExternalId("zendesk-123-4de3"), null);
  assert.equal(lerExternalId("zendesk-123-0de3"), null);
  assert.equal(lerExternalId("outro-123"), null);
  assert.equal(lerExternalId("zendesk-12a"), null);
});

test("documento_assinado só quando todas as cartas estão assinadas", () => {
  const primeira = tagsAposAssinatura(["form_backoffice"], 2, 3);
  assert.equal(primeira.todas, false);
  assert.deepEqual(primeira.tagsAdicionar, ["carta_2_assinada"]);
  const ultima = tagsAposAssinatura(["carta_1_assinada", "carta_2_assinada"], 3, 3);
  assert.equal(ultima.todas, true);
  assert.deepEqual(ultima.tagsAdicionar, ["carta_3_assinada", "documento_assinado"]);
  assert.deepEqual(ultima.tagsRemover, ["documento_enviado"]);
});

// ─── Ponta a ponta ───────────────────────────────────────────────────────────
test("duas cartas: cria um documento por viajante e conta as assinaturas", async () => {
  ticket("5001", ["form_backoffice", "enviar_carta_saude"]);
  criados.length = 0;

  const r = await postar("/webhook/zendesk", { ticket_id: "5001", tipo: "carta_saude", assinantes: b64(DUAS_CARTAS) });
  assert.equal(r.status, 200);
  await esperar(() => ticket("5001").tags.includes("documento_enviado"));

  assert.equal(criados.length, 2);
  const [c1, c2] = criados;
  assert.equal(c1.external_id, "zendesk-5001-1de2");
  assert.equal(c2.external_id, "zendesk-5001-2de2");
  assert.equal(c1.template_id, "modelo-carta");
  assert.equal(c2.template_id, "modelo-carta-resp");
  // Carta da Ana, assinada pela responsável
  const variavel = (corpo, nome) => corpo.data.find((d) => d.de === `{{${nome}}}`)?.para;
  assert.equal(c2.signer_name, "Márcia Silva");
  assert.equal(c2.signer_email, "marcia@example.com");
  assert.equal(variavel(c2, "NOME COMPLETO"), "Ana Silva");
  assert.equal(variavel(c2, "CPF"), "111.444.777-35");
  assert.equal(variavel(c2, "RESPONSAVEL"), "Márcia Silva");
  assert.equal(variavel(c1, "RESPONSAVEL"), "");
  // Celular de quem assina: de fora com DDI, e do Brasil sem DDI
  assert.equal(c1.signer_phone_country, "351");
  assert.equal(c1.signer_phone_number, "912345678");
  assert.equal(c2.signer_phone_country, "55");
  assert.equal(c2.signer_phone_number, "11912345678");
  assert.match(c2.custom_message, /documento de Ana Silva/);
  // Variáveis do formulário entram no modelo, sem passar por cima das do middleware
  assert.equal(variavel(c2, "PAIS"), "Portugal");
  assert.equal(variavel(c2, "QUEM VIAJA"), "Ana Silva está");
  assert.equal(c2.data.filter((d) => d.de === "{{NOME COMPLETO}}").length, 1);
  assert.notEqual(variavel(c2, "DATA"), "01/01/2000");
  assert.equal(variavel(c2, "pais"), undefined);
  assert.equal(variavel(c1, "PAIS"), undefined);

  const nota = ticket("5001").comentarios.at(-1).body;
  assert.match(nota, /2 documentos enviados/);
  assert.match(nota, /2\/2 · Ana Silva: assina o responsável legal Márcia Silva/);
  assert.match(nota, /zapsign\.test\/2/);

  // A 2ª assina primeiro: ainda falta a 1ª
  await assinado("5001", 2, 2, "marcia@example.com");
  await esperar(() => ticket("5001").tags.includes("carta_2_assinada"));
  assert.ok(!ticket("5001").tags.includes("documento_assinado"));
  assert.ok(ticket("5001").tags.includes("documento_enviado"));
  assert.match(ticket("5001").comentarios.at(-1).body, /Carta 2 de 2 assinada .* 1 de 2 cartas assinadas/);

  // A 1ª assina, com um conflito no meio (outra atualização no ticket)
  conflitosForcados = 1;
  await assinado("5001", 1, 2, "joao@example.com");
  await esperar(() => ticket("5001").tags.includes("documento_assinado"));
  assert.ok(ticket("5001").tags.includes("carta_1_assinada"));
  assert.ok(!ticket("5001").tags.includes("documento_enviado"));
  assert.match(ticket("5001").comentarios.at(-1).body, /Todas as cartas estão assinadas/);
  assert.deepEqual(ticket("5001").comentarios.at(-1).uploads, ["upl"]);

  // Aviso repetido da ZapSign não gera outra nota
  const notas = ticket("5001").comentarios.length;
  await assinado("5001", 1, 2, "joao@example.com");
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ticket("5001").comentarios.length, notas);
});

test("uma carta recusada marca o ticket e diz qual foi", async () => {
  ticket("5002", ["form_backoffice", "enviar_carta_saude"]);
  await postar("/webhook/zendesk", { ticket_id: "5002", tipo: "carta_saude", assinantes: b64(DUAS_CARTAS) });
  await esperar(() => ticket("5002").tags.includes("documento_enviado"));

  await postar("/webhook/zapsign", {
    event_type: "doc_refused",
    status: "refused",
    external_id: "zendesk-5002-2de2",
    refusal_reason: "Não concordo",
    signers: [{ email: "marcia@example.com" }],
  });
  await esperar(() => ticket("5002").tags.includes("documento_recusado"));
  assert.ok(ticket("5002").tags.includes("carta_2_recusada"));
  assert.match(ticket("5002").comentarios.at(-1).body, /Carta 2 de 2 recusada .*\n📝 Motivo: Não concordo/);

  // A outra carta ainda pode ser assinada, mas não fecha o ticket
  await assinado("5002", 1, 2, "joao@example.com");
  await esperar(() => ticket("5002").tags.includes("carta_1_assinada"));
  assert.ok(!ticket("5002").tags.includes("documento_assinado"));
});

test("uma pessoa só na lista também usa o número da carta", async () => {
  ticket("5003", ["form_backoffice"]);
  criados.length = 0;
  await postar("/webhook/zendesk", { ticket_id: "5003", tipo: "carta_saude", assinantes: b64([DUAS_CARTAS[0]]) });
  await esperar(() => ticket("5003").tags.includes("documento_enviado"));
  assert.equal(criados[0].external_id, "zendesk-5003-1de1");
  await assinado("5003", 1, 1, "joao@example.com");
  await esperar(() => ticket("5003").tags.includes("documento_assinado"));
});

test("sem lista, o contrato segue como sempre", async () => {
  ticket("5004", []);
  criados.length = 0;
  const r = await postar("/webhook/zendesk", {
    ticket_id: "5004",
    name: "Maria Souza",
    email: "maria@example.com",
    cpf: "529.982.247-25",
  });
  assert.equal(r.status, 200);
  await esperar(() => ticket("5004").tags.includes("documento_enviado"));
  assert.equal(criados[0].external_id, "zendesk-5004");
  assert.equal(criados[0].template_id, "modelo-contrato");
  assert.equal(criados[0].signer_name, "Maria Souza");

  await assinado("5004", 0, 0, "maria@example.com");
  await esperar(() => ticket("5004").tags.includes("documento_assinado"));
  assert.match(ticket("5004").comentarios.at(-1).body, /Documento assinado por maria@example.com/);
});

test("lista inválida responde 400 e não cria nada", async () => {
  criados.length = 0;
  const r = await postar("/webhook/zendesk", {
    ticket_id: "5005",
    tipo: "carta_saude",
    assinantes: b64([{ viajante: "João", cpf: "", email: "joao@example.com" }]),
  });
  assert.equal(r.status, 400);
  assert.match(r.body.details.join(), /carta 1: CPF/);
  await new Promise((r2) => setTimeout(r2, 100));
  assert.equal(criados.length, 0);
});

test("falha temporária na 2ª carta não perde a 1ª, e revisão mascara a lista", async () => {
  const jobStore = require("../scr/jobStore");
  const payload = { ticket_id: "5006", tipo: "carta_saude", assinantes: DUAS_CARTAS, email: "joao@example.com", cpf: "529.982.247-25" };
  await jobStore.salvarJobZendesk(payload);
  await jobStore.marcarCriacaoDocumentoIniciada("5006", 1);
  await jobStore.marcarCartaCriada("5006", [{ token: "doc-a", parte: 1, signer_email: "joao@example.com" }], false);
  await jobStore.marcarCriacaoDocumentoIniciada("5006", 2);
  const err = new Error("connect ECONNREFUSED");
  err.isAxiosError = true;
  err.code = "ECONNREFUSED";
  const job = await jobStore.agendarRetentativa("5006", err, { status: "pending" });
  assert.equal(job.status, "pending");
  assert.equal(job.cartas.length, 1);
  assert.equal(job.payload.assinantes[1].email, "marcia@example.com");

  const revisao = await jobStore.marcarJobRevisao("5006", "incerto");
  assert.notEqual(revisao.payload.assinantes[1].email, "marcia@example.com");
  assert.notEqual(revisao.payload.assinantes[1].cpf, "111.444.777-35");
  assert.notEqual(revisao.cartas[0].signer_email, "joao@example.com");
  await jobStore.removerJobZendesk("5006");
});
