const axios = require('axios');
const { config, modeloDoTipo, pastaDoTipo } = require('./config');
const { auditLog, getExternalErrorInfo, validateCPF, normalizarTelefone } = require('./utils');
const { externalIdDoDocumento } = require('./cartas');

const zapsignApi = axios.create({
  baseURL: config.zapsign.baseUrl,
  timeout: 30000, // 30 segundos
  headers: {
    'Authorization': `Bearer ${config.zapsign.apiToken}`,
    'Content-Type': 'application/json',
  },
});

function getResponseText(err) {
  const data = err.response?.data;
  if (data == null) return '';
  if (typeof data === 'string') return data.toLowerCase();
  try {
    return JSON.stringify(data).toLowerCase();
  } catch {
    return String(data).toLowerCase();
  }
}

// Só 4xx: a ZapSign recusou o pedido, então nada foi criado e dá para tentar
// pelo outro canal. Em 5xx/timeout o documento pode já existir — repetir a
// criação mandaria dois documentos ao cliente.
function isPedidoRecusado(err) {
  const status = err.response?.status;
  return Number.isInteger(status) && status >= 400 && status < 500;
}

function isWhatsappDeliveryError(err) {
  return isPedidoRecusado(err) && /whatsapp|send_automatic_whatsapp|\bwa\b|wpp/.test(getResponseText(err));
}

function isEmailDeliveryError(err) {
  return isPedidoRecusado(err) && /e-?mail|send_automatic_email/.test(getResponseText(err));
}

function getFirstSigner(payload) {
  return Array.isArray(payload.signers) ? payload.signers[0] || {} : payload;
}

function hasEmailChannel(payload) {
  const signer = getFirstSigner(payload);
  return Boolean(payload.send_automatic_email || signer.send_automatic_email);
}

function hasWhatsappChannel(payload) {
  const signer = getFirstSigner(payload);
  return Boolean(payload.send_automatic_whatsapp || signer.send_automatic_whatsapp);
}

function withoutWhatsapp(payload) {
  const next = { ...payload, send_automatic_whatsapp: false };
  if (Array.isArray(payload.signers)) {
    next.signers = payload.signers.map((signer, index) => (
      index === 0 ? { ...signer, send_automatic_whatsapp: false } : signer
    ));
  }
  return next;
}

function withoutEmail(payload) {
  const next = {
    ...payload,
    signer_email: '',
    send_automatic_email: false,
  };
  if (Array.isArray(payload.signers)) {
    next.signers = payload.signers.map((signer, index) => (
      index === 0 ? { ...signer, email: '', send_automatic_email: false } : signer
    ));
  }
  return next;
}

async function postZapSignWithDeliveryFallback(path, payload, ticketId) {
  try {
    return await zapsignApi.post(path, payload);
  } catch (err) {
    const externalError = getExternalErrorInfo(err);

    if (hasWhatsappChannel(payload) && hasEmailChannel(payload) && isWhatsappDeliveryError(err)) {
      auditLog('WARN', 'zapsign_whatsapp_fallback_to_email', {
        ticket_id: ticketId,
        status: externalError.status,
        response_data: externalError.data,
      });
      return zapsignApi.post(path, withoutWhatsapp(payload));
    }

    if (hasEmailChannel(payload) && hasWhatsappChannel(payload) && isEmailDeliveryError(err)) {
      auditLog('WARN', 'zapsign_email_fallback_to_whatsapp', {
        ticket_id: ticketId,
        status: externalError.status,
        response_data: externalError.data,
      });
      return zapsignApi.post(path, withoutEmail(payload));
    }

    throw err;
  }
}

/**
 * Cria um documento na ZapSign via modelo dinâmico DOCX.
 * Aceita nomes de campos em inglês (vindos do index.js) ou português.
 */
async function criarDocumentoViaModelo(params) {
  const nome = (params.name || params.nome || '').trim();
  const email = params.email || '';
  const telefone = params.phone || params.telefone || '';
  const documento = params.cpf || params.documento || params.passaporte || '';
  const ticketId = params.ticket_id || params.ticketId || '';
  const tipo = params.tipo || '';
  // Carta assinada pelo responsável legal: modelo próprio (ZAPSIGN_TEMPLATE_ID_<TIPO>_RESPONSAVEL),
  // com o texto na 3ª pessoa. Nunca cai no modelo do próprio viajante.
  const responsavel = (params.responsavel || '').trim();
  const tipoModelo = tipo && responsavel ? `${tipo}_responsavel` : tipo;
  // Com "tipo", o modelo é só o ZAPSIGN_TEMPLATE_ID_<TIPO> — nunca cai no contrato.
  // Sem "tipo", o do Render ganha do template_id do Zendesk (evita um token
  // antigo do sandbox ainda enviado pelo gatilho).
  let templateSource;
  let templateId;
  if (tipo) {
    templateSource = 'tipo';
    templateId = modeloDoTipo(tipoModelo);
    if (!templateId) {
      throw new Error(`Nenhum modelo configurado para o tipo "${tipoModelo}" (ZAPSIGN_TEMPLATE_ID_${tipoModelo.toUpperCase()}).`);
    }
  } else {
    templateSource = config.zapsign.templateId ? 'env' : 'request';
    templateId = config.zapsign.templateId || params.template_id;
  }
  const organizacao = params.organizacao || '';
  const assunto = params.assunto || '';
  const valor = params.valor || '';
  // Carta de um viajante assinada por outra pessoa (responsável legal):
  // o modelo mostra o viajante, a ZapSign manda para quem assina.
  const viajante = (params.viajante || '').trim() || nome;

  const fone = telefoneDoSignatario(telefone);
  const sendAutomaticWhatsapp = config.zapsign.sendAutomaticWhatsapp && fone.valido;

  const payload = {
    template_id: templateId,
    signer_name: nome,
    signer_email: email || '',
    signer_phone_country: fone.country,
    signer_phone_number: fone.number,
    send_automatic_email: !!email,
    send_automatic_whatsapp: sendAutomaticWhatsapp,
    external_id: externalIdDoDocumento(ticketId, params.parte, params.total),
    folder_path: pastaDoTipo(tipo),
    lang: 'pt-br',
    custom_message: sendAutomaticWhatsapp
      ? `Olá ${nome}, segue o documento${responsavel ? ` de ${viajante}` : ''} referente ao chamado #${ticketId} para sua assinatura. Atenciosamente, Equipe de Suporte`
      : `Olá ${nome},\nSegue o documento${responsavel ? ` de ${viajante}` : ''} referente ao chamado #${ticketId} para sua assinatura.\nAtenciosamente, Equipe de Suporte`,
    data: criarCamposModelo([
      { variaveis: ['NOME COMPLETO', 'NAME', 'CLIENTE', 'VIAJANTE'], valor: viajante },
      { variaveis: ['RESPONSAVEL', 'RESPONSÁVEL', 'RESPONSAVEL LEGAL', 'RESPONSÁVEL LEGAL'], valor: responsavel },
      { variaveis: ['ASSINANTE', 'NOME DE QUEM ASSINA'], valor: nome },
      { variaveis: ['CPF', 'PASSAPORTE', 'DOCUMENTO', 'NUMERO DO CPF', 'NUMERO DO DOCUMENTO'], valor: documento },
      { variaveis: ['EMAIL', 'E-MAIL', 'EMAIL DO CLIENTE'], valor: email },
      { variaveis: ['NUMERO_TICKET', 'NUMERO TICKET', 'NUMERO DO TICKET', 'NÚMERO DO TICKET', 'TICKET'], valor: String(ticketId) },
      { variaveis: ['DATA'], valor: new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) },
      { variaveis: ['ORGANIZACAO', 'ORGANIZAÇÃO'], valor: organizacao },
      { variaveis: ['ASSUNTO'], valor: assunto },
      { variaveis: ['VALOR', 'VALOR DO CONTRATO'], valor },
      // Resto do modelo da carta (vem do formulário). As de cima têm prioridade.
      ...Object.entries(params.variaveis || {}).map(([nome, v]) => ({ variaveis: [nome], valor: v })),
    ]),
  };

  try {
    const { data } = await postZapSignWithDeliveryFallback('/models/create-doc/', payload, ticketId);
    return data;
  } catch (err) {
    if (
      err.response?.status === 404
      && String(err.response?.data?.detail || '').includes('No Template')
    ) {
      const hints = {
        tipo: `Verifique se ZAPSIGN_TEMPLATE_ID_${tipo.toUpperCase()} no Render e o token do modelo da conta de producao.`,
        env: 'Verifique se ZAPSIGN_TEMPLATE_ID no Render e o token do modelo da conta de producao.',
        request: 'Verifique se o template_id enviado pelo Zendesk e o token do modelo da conta de producao.',
      };
      const hint = hints[templateSource];
      err.message = `${err.message} - modelo ZapSign nao encontrado. ${hint}`;
    }
    throw err;
  }
}

/**
 * Cria um documento na ZapSign via upload de PDF (URL pública ou base64).
 */
async function criarDocumentoViaUpload(params) {
  const nome = (params.name || params.nome || '').trim();
  const email = params.email || '';
  const telefone = params.phone || params.telefone || '';
  const documento = params.cpf || params.documento || params.passaporte || '';
  const isCpf = validateCPF(documento);
  const ticketId = params.ticket_id || params.ticketId || '';
  const assunto = params.assunto || '';

  const fone = telefoneDoSignatario(telefone);
  const sendAutomaticWhatsapp = config.zapsign.sendAutomaticWhatsapp && fone.valido;

  const payload = {
    name: `Contrato - Ticket #${ticketId} - ${assunto || 'Documento'}`,
    url_pdf: config.zapsign.pdfUrl,
    lang: 'pt-br',
    external_id: `zendesk-${ticketId}`,
    folder_path: '/zendesk/',
    send_automatic_email: !!email,
    signers: [
      {
        name: nome,
        email: email || '',
        phone_country: fone.country,
        phone_number: fone.number,
        auth_mode: 'assinaturaTela',
        send_automatic_email: !!email,
        send_automatic_whatsapp: sendAutomaticWhatsapp,
        lock_name: true,
        lock_email: true,
        require_cpf: isCpf,
        cpf: isCpf ? documento : '',
        custom_message: sendAutomaticWhatsapp
          ? `Olá ${nome}, segue o documento do chamado #${ticketId} para assinatura.`
          : `Olá ${nome},\nSegue o documento do chamado #${ticketId} para assinatura.`,
      },
    ],
  };

  const { data } = await postZapSignWithDeliveryFallback('/docs/', payload, ticketId);
  return data;
}

/**
 * Função principal — decide entre modelo ou upload conforme configuração.
 */
async function criarDocumento(dadosTicket) {
  // Tipo explícito sempre usa o modelo dele (o PDF de fallback é do contrato)
  if (dadosTicket.tipo || config.zapsign.templateId || dadosTicket.template_id) {
    return criarDocumentoViaModelo(dadosTicket);
  }

  if (config.zapsign.pdfUrl) {
    return criarDocumentoViaUpload(dadosTicket);
  }

  throw new Error(
    'Nenhuma origem de documento configurada. Defina ZAPSIGN_TEMPLATE_ID ou ZAPSIGN_PDF_URL no .env'
  );
}

/**
 * Consulta os detalhes de um documento na ZapSign.
 */
async function detalharDocumento(docToken) {
  const { data } = await zapsignApi.get(`/docs/${encodeURIComponent(docToken)}/`);
  return data;
}

async function baixarArquivoAssinado(doc) {
  // Ignora o signed_file do payload do webhook (URL controlável por quem
  // envia a requisição — risco de SSRF). Busca sempre na API autenticada.
  if (!doc.token) {
    return null;
  }

  const detalhes = await detalharDocumento(doc.token);
  const signedFileUrl = detalhes.signed_file;

  if (!signedFileUrl) {
    return null;
  }

  const { data, headers } = await axios.get(signedFileUrl, {
    responseType: 'arraybuffer',
    timeout: 30000,
  });

  return {
    buffer: Buffer.from(data),
    contentType: headers['content-type'] || 'application/pdf',
    url: signedFileUrl,
  };
}

function criarCamposModelo(campos) {
  const vistos = new Set();
  const data = [];

  for (const campo of campos) {
    for (const variavel of campo.variaveis) {
      const de = `{{${variavel}}}`;
      if (vistos.has(de)) continue;
      vistos.add(de);
      data.push({ de, para: campo.valor || '' });
    }
  }

  return data;
}

/**
 * DDI e número do signatário. Telefone ausente ou inválido não manda
 * WhatsApp: o documento segue só por e-mail.
 */
function telefoneDoSignatario(telefone) {
  const normalizado = normalizarTelefone(telefone);
  return normalizado
    ? { country: normalizado.country, number: normalizado.number, valido: true }
    : { country: '55', number: '', valido: false };
}

module.exports = {
  criarDocumento,
  criarDocumentoViaModelo,
  criarDocumentoViaUpload,
  detalharDocumento,
  baixarArquivoAssinado,
  // alias usado em index.js — aponta pra função principal (com fallback PDF)
  createDocument: criarDocumento,
};
