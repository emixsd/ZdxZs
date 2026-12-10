# ZxZ — Middleware Zendesk ↔ ZapSign

Middleware Node.js que conecta o **Zendesk** à **ZapSign**, criando documentos para assinatura eletrônica a partir de tickets.

```
Ticket Zendesk ──► Webhook ──► Middleware ──► API ZapSign ──► Documento criado
                                                                    │
Ticket atualizado ◄── Middleware ◄── Webhook ZapSign ◄── Assinado ◄─┘
```

**O que acontece na prática:**

1. Ticket criado no Zendesk com a tag `enviar_contrato`
2. Zendesk dispara um webhook com os dados do ticket
3. Middleware recebe os dados, valida, e chama a API da ZapSign
4. ZapSign cria o documento e envia o link por e-mail e WhatsApp
5. Middleware adiciona nota interna no ticket com o link de assinatura e a tag `documento_enviado`
6. Quando o cliente assina, a ZapSign notifica o middleware via webhook
7. Middleware anexa o PDF assinado em nota interna e troca a tag para `documento_assinado`
8. Se o cliente recusar, adiciona nota e troca a tag para `documento_recusado`

---

## Funcionalidades

- **Envio por e-mail e WhatsApp** — automático quando o telefone está preenchido
- **Autenticação** — header `x-webhook-secret` comparado em tempo constante (Zendesk e ZapSign, cada um com seu secret)
- **Rate limiting** — conta só requisições com erro, para não barrar disparos em massa legítimos do Zendesk
- **Proteção contra duplicatas** — não cria novo documento se o ticket já tem `documento_enviado`, `documento_assinado` ou `documento_recusado`; webhooks repetidos da ZapSign são ignorados
- **Tags preservadas** — as tags do ticket são lidas antes de cada atualização e gravadas com `safe_update`; se a leitura falhar, nada é gravado
- **Retentativa automática** — erros temporários (rede, 429, 5xx) são refeitos em 1, 5 e 15 minutos; o alerta no Slack só sai quando desiste
- **Assinatura e recusa não se perdem** — o aviso da ZapSign é gravado em `JOB_STORAGE_DIR/zapsign-eventos/` antes de responder 200; se o Zendesk estiver fora, o worker tenta de novo (1, 5 e 15 min)
- **Troca de canal só quando a ZapSign recusa** — se o WhatsApp (ou o e-mail) é rejeitado com 4xx, o envio sai pelo outro canal; em 5xx/timeout não repete, para não criar dois documentos
- **Revisão manual quando há dúvida** — se a criação na ZapSign não teve confirmação (timeout/5xx), o job vai para `needs_review` e não é recriado automaticamente, para não mandar dois contratos ao cliente
- **Documento com erro de digitação não trava o envio** — CPF/passaporte inválido segue para a ZapSign com um aviso na nota interna do ticket; só é recusado se vier vazio
- **Audit logs** — JSON estruturado, com CPF/passaporte e e-mail mascarados
- **Alertas via Slack** — notificação em caso de falha definitiva ou revisão manual
- **Suporte a múltiplos signatários** — só marca como assinado quando todos assinaram
- **Encerramento gracioso** — no deploy (SIGTERM), espera os envios em andamento terminarem

## Status dos jobs

Cada ticket recebido vira um arquivo em `JOB_STORAGE_DIR` (padrão `data/zendesk-jobs`).
**No Render, use um Persistent Disk** — sem ele, a fila some a cada deploy.

| Status | Significado | O que fazer |
|---|---|---|
| `pending` | Aguardando envio (ou retentativa agendada) | Nada, o worker processa |
| `document_created` | Documento criado, falta atualizar o ticket | Nada, o worker tenta de novo |
| `failed` | Erro definitivo antes de criar o documento (ex.: modelo não encontrado) | Corrigir a causa; o próximo disparo do trigger recria o job |
| `needs_review` | Documento **pode** existir na ZapSign | Conferir na ZapSign (pasta `/zendesk/` ou a do tipo, `external_id` `zendesk-<ticket>`); se não existir, apagar o arquivo do job e disparar de novo |

Obs.: quando `ZAPSIGN_TEMPLATE_ID` está definido, ele tem prioridade sobre o `template_id` enviado pelo Zendesk.

## Outros documentos (tipo)

O mesmo middleware envia outros documentos além do contrato. O gatilho do Zendesk manda
`"tipo"` no corpo do webhook e o Render tem o modelo daquele tipo:

| Corpo do webhook | Modelo usado |
|---|---|
| sem `tipo` | `ZAPSIGN_TEMPLATE_ID` (contrato, como sempre foi) |
| `"tipo": "carta_saude"` | `ZAPSIGN_TEMPLATE_ID_CARTA_SAUDE` |
| `"tipo": "<outro>"` | `ZAPSIGN_TEMPLATE_ID_<OUTRO>` |

A pasta na ZapSign também pode ser por tipo: `ZAPSIGN_FOLDER_CARTA_SAUDE=/backoffice/` manda a
carta para a pasta `/backoffice/`. Sem essa variável, o documento vai para `/zendesk/`, como o contrato.

Se o tipo não tiver modelo no Render, o webhook responde 400 e nada é enviado. Ele nunca usa
o modelo do contrato no lugar. As variáveis do modelo, as tags (`documento_enviado`,
`documento_assinado`, `documento_recusado`) e a assinatura funcionam igual para todos os
tipos. Por isso, um mesmo ticket recebe um documento só. Para separar os fluxos no
Zendesk, use a tag que disparou o gatilho (ex.: `enviar_carta_saude`).

## Várias cartas no mesmo ticket (1.5.0)

A Central de Solicitações pede uma carta de saúde por viajante. Se o viajante for menor de
idade ou curatelado, quem assina é o responsável legal. Para isso o webhook pode mandar
`assinantes`: a lista de quem assina, em **base64** de um JSON (base64 não tem aspas nem
quebras de linha, então o placeholder do Zendesk não quebra o corpo do webhook).

```json
[{ "viajante": "Ana Silva", "cpf": "111.444.777-35", "assinante": "Márcia Silva",
   "email": "marcia@…", "telefone": "+351 912 345 678", "responsavel": true }]
```

`telefone` (1.5.1) é o celular de quem assina: com `+DDI` se for de fora, sem DDI se for
do Brasil. Vai para a ZapSign junto com o email (e WhatsApp, se `ZAPSIGN_SEND_AUTOMATIC_WHATSAPP`
estiver ligado). Número inválido é ignorado e a carta segue só por email.

O gatilho manda só isto (o formulário preenche o campo do ticket):

```json
{ "ticket_id": "{{ticket.id}}", "tipo": "carta_saude", "assinantes": "{{ticket.ticket_field_<ID>}}" }
```

- Um documento por pessoa, com `external_id` `zendesk-<ticket>-<n>de<total>`. No modelo,
  `{{NOME COMPLETO}}` e `{{CPF}}` são do **viajante**. `{{RESPONSAVEL}}` tem o nome do
  responsável legal (vazio quando é o próprio viajante), e `{{ASSINANTE}}` tem quem assina.
- A nota interna lista as cartas com o link de cada uma. O ticket ganha `documento_enviado`
  quando todas foram criadas.
- Cada carta assinada: nota com o PDF e a tag `carta_<n>_assinada`. Quando **todas** estão
  assinadas, entra `documento_assinado` e sai `documento_enviado`. Os gatilhos de
  liberação continuam olhando só essa tag.
- Carta recusada: `carta_<n>_recusada` + `documento_recusado`, com o motivo na nota.
- Se a criação da 2ª carta falhar, as já criadas ficam guardadas no job e não são recriadas.
- Carta com `"responsavel": true` usa o modelo `ZAPSIGN_TEMPLATE_ID_<TIPO>_RESPONSAVEL` (texto na
  3ª pessoa). Sem esse modelo, o webhook responde 400: nunca usa o modelo do próprio viajante.
- Cada item pode trazer `variaveis` (ex.: `{"PAIS": "Portugal"}`), que preenchem o resto do modelo.
  Nomes só em maiúsculas sem acento; não substituem `NOME COMPLETO`, `CPF`, `DATA` etc.
- Sem `assinantes`, tudo funciona como antes (`name`, `email`, `cpf`, um documento).

## Testes

```
npm test
```

---

## Links

- [Documentação API ZapSign](https://docs.zapsign.com.br/)
- [Sandbox ZapSign](https://sandbox.app.zapsign.com.br/)
- [Zendesk API](https://developer.zendesk.com/api-reference/)

