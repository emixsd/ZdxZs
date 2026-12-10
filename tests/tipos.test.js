require("./setup-env");
// Antes de carregar o config: contrato padrão + um modelo por tipo
process.env.ZAPSIGN_TEMPLATE_ID = "modelo-contrato";
process.env.ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE = "modelo-carta";
process.env.ZAPSIGN_FOLDER_CARTA_SAUDE = "backoffice";

const test = require("node:test");
const assert = require("node:assert/strict");
const axios = require("axios");

// Captura as chamadas à ZapSign sem sair para a rede
const enviados = [];
// Respostas de erro forçadas para as próximas chamadas (vazio = 200)
const respostas = [];
axios.defaults.adapter = async (requestConfig) => {
  enviados.push({ url: requestConfig.url, body: JSON.parse(requestConfig.data) });
  const forcada = respostas.shift();
  if (forcada) {
    const err = new Error(`Request failed with status code ${forcada.status}`);
    err.isAxiosError = true;
    err.response = { status: forcada.status, data: forcada.data, headers: {}, config: requestConfig };
    throw err;
  }
  return { data: { token: "doc", signers: [] }, status: 200, statusText: "OK", headers: {}, config: requestConfig };
};

const { lerModelosPorTipo, normalizarTipo, modeloDoTipo, normalizarPasta, pastaDoTipo } = require("../scr/config");
const { criarDocumento } = require("../scr/zapsign");

const dados = {
  ticket_id: "123",
  name: "Maria Silva",
  email: "maria@example.com",
  cpf: "529.982.247-25",
  phone: "",
};
const dadosComCanais = { ...dados, phone: "11987654321" };

test("lê os modelos por tipo das variáveis ZAPSIGN_TEMPLATE_ID_<TIPO>", () => {
  assert.deepEqual(
    lerModelosPorTipo({
      ZAPSIGN_TEMPLATE_ID: "padrao",
      ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE: " abc12345 ",
      ZAPSIGN_TEMPLATE_ID_VAZIO: "",
      ZAPSIGN_TEMPLATE_ID_RUIM: "um token/estranho",
      OUTRA: "x",
    }),
    new Map([["carta_saude", "abc12345"]])
  );
  assert.equal(modeloDoTipo("carta_saude"), "modelo-carta");
  assert.equal(modeloDoTipo("inexistente"), "");
});

test("normaliza o tipo do webhook", () => {
  assert.equal(normalizarTipo(undefined), "");
  assert.equal(normalizarTipo(""), "");
  assert.equal(normalizarTipo(" Carta_Saude "), "carta_saude");
  assert.equal(normalizarTipo("carta-saude"), null);
  assert.equal(normalizarTipo("../x"), null);
  assert.equal(normalizarTipo({}), null);
});

test("sem tipo, continua usando o modelo do contrato", async () => {
  enviados.length = 0;
  await criarDocumento({ ...dados, template_id: "token-antigo-do-zendesk" });
  assert.equal(enviados.length, 1);
  assert.match(enviados[0].url, /models\/create-doc/);
  assert.equal(enviados[0].body.template_id, "modelo-contrato");
  assert.equal(enviados[0].body.external_id, "zendesk-123");
});

test("com tipo carta_saude, usa o modelo da carta", async () => {
  enviados.length = 0;
  await criarDocumento({ ...dados, tipo: "carta_saude" });
  assert.equal(enviados[0].body.template_id, "modelo-carta");
});

test("carta do responsável sem modelo próprio não usa o do viajante", async () => {
  enviados.length = 0;
  await assert.rejects(
    criarDocumento({ ...dados, tipo: "carta_saude", responsavel: "Márcia" }),
    /CARTA_SAUDE_RESPONSAVEL/
  );
  assert.equal(enviados.length, 0);
});

test("tipo sem modelo nunca cai no contrato", async () => {
  enviados.length = 0;
  await assert.rejects(criarDocumento({ ...dados, tipo: "outro" }), /Nenhum modelo configurado/);
  assert.equal(enviados.length, 0);
});

test("propriedades internas nunca viram modelo", async () => {
  for (const tipo of ["constructor", "__proto__", "tostring", "hasownproperty", "valueof"]) {
    assert.equal(normalizarTipo(tipo), tipo);
    assert.equal(modeloDoTipo(tipo), "", tipo);
    enviados.length = 0;
    await assert.rejects(criarDocumento({ ...dados, tipo }), /Nenhum modelo configurado/);
    assert.equal(enviados.length, 0, tipo);
  }
});

test("erro 500 citando WhatsApp não repete a criação", async () => {
  enviados.length = 0;
  respostas.push({ status: 500, data: { detail: "erro ao enviar whatsapp" } });
  await assert.rejects(criarDocumento(dadosComCanais), /status code 500/);
  assert.equal(enviados.length, 1);
});

test("erro 500 citando e-mail não repete a criação", async () => {
  enviados.length = 0;
  respostas.push({ status: 500, data: { detail: "falha no email" } });
  await assert.rejects(criarDocumento(dadosComCanais), /status code 500/);
  assert.equal(enviados.length, 1);
});

test("recusa 400 por WhatsApp tenta de novo só por e-mail", async () => {
  enviados.length = 0;
  respostas.push({ status: 400, data: { detail: "numero de whatsapp invalido" } });
  await criarDocumento(dadosComCanais);
  assert.equal(enviados.length, 2);
  assert.equal(enviados[0].body.send_automatic_whatsapp, true);
  assert.equal(enviados[1].body.send_automatic_whatsapp, false);
  assert.equal(enviados[1].body.send_automatic_email, true);
});

test("pasta da ZapSign: carta no backoffice, contrato no /zendesk/", async () => {
  assert.equal(pastaDoTipo("carta_saude"), "/backoffice/");
  assert.equal(pastaDoTipo(""), "/zendesk/");
  assert.equal(pastaDoTipo("constructor"), "/zendesk/");

  enviados.length = 0;
  await criarDocumento({ ...dados, tipo: "carta_saude" });
  await criarDocumento({ ...dados });
  assert.equal(enviados[0].body.folder_path, "/backoffice/");
  assert.equal(enviados[1].body.folder_path, "/zendesk/");
});

test("normaliza o nome da pasta", () => {
  assert.equal(normalizarPasta("backoffice"), "/backoffice/");
  assert.equal(normalizarPasta(" /Backoffice/Cartas "), "/Backoffice/Cartas/");
  assert.equal(normalizarPasta("Solicitações"), "/Solicitações/");
  assert.equal(normalizarPasta("../x"), "");
  assert.equal(normalizarPasta(""), "");
});
