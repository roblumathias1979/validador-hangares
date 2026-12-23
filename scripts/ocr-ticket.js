#!/usr/bin/env node
// Uso: node scripts/ocr-ticket.js <caminhoImagem>
//      node scripts/ocr-ticket.js --stdin [mimetype] [hangarId]
//        (base64 pela entrada padrão; hangarId liga a conferência de local
//         nos hangares que exigem foto do veículo — hoje AIBM 1 e 2)
// Lê a foto de um ticket do estacionamento (#1Park, aeroporto de Jundiaí) e
// extrai o número do ticket (12 dígitos) e a data/hora de emissão, usando a
// API da Anthropic (Claude) com visão. CONFIRMADO pelo usuário (12/09/2026):
// testou 4 fotos reais direto no app do Claude e a leitura saiu perfeita —
// esse script automatiza exatamente esse mesmo teste.
//
// Pensado para rodar ANTES de "Identificar Hangar" no workflow do n8n,
// assim que a foto chegar do WhatsApp de verdade (ainda placeholder — ver
// nó "Nota - OCR pendente" em n8n/workflows/validador-tickets.json). Por
// enquanto recebe um caminho de arquivo local; quando a integração real de
// WhatsApp existir, ela precisa baixar a mídia da mensagem para um arquivo
// e passar o caminho aqui.
//
// Se a confiança for baixa (rasura, foto tremida, ticket de outro sistema),
// NÃO inventa um número — devolve status pedindo reenvio da foto, como já
// previsto na nota do workflow.
const fs = require('fs');
const https = require('https');
const path = require('path');

// Sem isto o .env nunca é lido. Diferente dos outros scripts, este não passa
// por lib/hangar.js (não recebe hangarId) — e é lib/hangar.js quem carrega o
// dotenv. O resultado era "ANTHROPIC_API_KEY não configurada" mesmo com a
// chave preenchida corretamente no .env.
require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: true });

const { carregarConfig, buscarHangar } = require('./lib/hangar');

const { blocoPromptLocal, promptSomenteLocal } = require('./lib/conferir-local');
const { extrairPlaca } = require('./lib/whatsapp');
const referencias = require('./lib/referencias');
const { numeroPeloQr } = require('./lib/qr-ticket');

const MODELO = 'claude-sonnet-5';
// Modelo barato tentado PRIMEIRO no ticket simples (sem conferência de local).
// ~15-18x mais barato que o Sonnet e, nas fotos boas, lê idêntico; quando NÃO
// lê com certeza, lerTicket cai no MODELO (Sonnet). A/B em 08/10/2026 com 4
// tickets reais: o Haiku acertou as fotos boas e só falhou na de cabeça pra
// baixo — e falhou do lado SEGURO (devolveu "não li", nunca leu errado).
const MODELO_RAPIDO = 'claude-haiku-5-5';

const REGEX_TICKET = /^\d{12}$/;

const TIPOS_MIME = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const PROMPT = `Esta é a foto de um ticket de estacionamento do sistema #1Park (aeroporto de Jundiaí/SBJD). O ticket tem um número de 12 dígitos (rotulado "Ticket" ou "Seq") e uma data/hora de emissão (rotulada "Data/Hora", no formato DD/MM/AA HH:MM:SS).

Responda APENAS com um JSON (sem markdown, sem texto antes ou depois) neste formato exato:
{
  "ticket": "<os 12 dígitos, só números, ou null se não conseguir ler com certeza>",
  "dataEmissaoDDMMAAHHMMSS": "<string exatamente como impressa, ex: 19/03/26 09:25:21, ou null>",
  "placa": "<a placa do veículo, SE estiver impressa no ticket (rotulada 'Placa'), no formato ABC1234 ou ABC1D23, sem hífen ou espaço; null se o ticket não trouxer placa ou se ela não estiver legível com certeza>",
  "temTicket": true | false,
  "confianca": "alta" | "baixa",
  "motivo": "<se confianca=baixa, explique brevemente por quê (borrado, cortado, não é um ticket #1Park, etc); se alta, string vazia>"
}

Sobre "temTicket": responda false quando NÃO houver nenhum ticket de estacionamento na imagem — uma foto só de veículo, de pessoa, de documento ou de qualquer outra coisa. Responda true quando houver um ticket na foto, mesmo que ilegível, borrado ou cortado. A pergunta é se o ticket ESTÁ na imagem, não se dá para lê-lo.

Sobre "placa": alguns tickets trazem a placa do veículo impressa. Leia-a apenas do papel do ticket — NUNCA de um veículo que apareça na foto. Se a placa não estiver impressa no ticket, ou houver dúvida em qualquer caractere, use null (a falta de placa não torna a confiança baixa).

Leia cada campo de forma INDEPENDENTE e NUNCA adivinhe dígitos. ALGUNS TICKETS NÃO IMPRIMEM O NÚMERO (ele fica só no QR code — o papel mostra apenas "Placa:" e "Data/Hora:"). Nesse caso deixe "ticket" null, mas CONTINUE preenchendo "dataEmissaoDDMMAAHHMMSS" normalmente se a data estiver legível: a ausência do número impresso NÃO reduz a confiança, porque o sistema lê o número pelo QR. Use confianca "baixa" apenas quando a imagem não for claramente um ticket #1Park, ou quando a DATA (quando presente) estiver ilegível/borrada.`;

function lerImagemBase64(caminho) {
  const ext = path.extname(caminho).toLowerCase();
  const mediaType = TIPOS_MIME[ext];
  if (!mediaType) {
    throw new Error(`Extensão de imagem não suportada: "${ext}" (arquivo: ${caminho})`);
  }
  const dados = fs.readFileSync(caminho).toString('base64');
  return { mediaType, dados };
}

function chamarClaude({ mediaType, dados, prompt, referencias: refs = [], modelo, contabilizar = true }) {
  return new Promise((resolve, reject) => {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      reject(new Error('ANTHROPIC_API_KEY não configurada em .env — preencha antes de usar o OCR.'));
      return;
    }

    const corpo = JSON.stringify({
      // `modelo` é opcional e existe para o comparador de custo (scripts/
      // comparar-ocr.js) medir o mesmo prompt em modelos diferentes. Em
      // produção ninguém passa, e cai no MODELO de sempre.
      model: modelo || MODELO,
      // 500 bastava quando a resposta tinha 4 campos curtos. Com a conferência
      // de local ligada, o modelo passou a devolver também `cenario` e
      // `localMotivo`, que são descrições em TEXTO LIVRE — a resposta estourava
      // o limite e vinha cortada no meio, produzindo um json inválido
      // (16/09/2026: o ticket era lido corretamente e se perdia na hora de
      // interpretar). O dobro dá folga para a descrição do pátio.
      max_tokens: refs.length || (prompt && prompt.length > PROMPT.length) ? 1500 : 500,
      messages: [
        {
          role: 'user',
          content: [
            // A foto do cliente vem PRIMEIRO e é rotulada, senão o modelo pode
            // confundir qual imagem deve ler o ticket.
            { type: 'text', text: 'FOTO DO CLIENTE (é nesta que está o ticket):' },
            { type: 'image', source: { type: 'base64', media_type: mediaType, data: dados } },
            ...refs.flatMap((r, i) => ([
              { type: 'text', text: `FOTO DE REFERÊNCIA ${i + 1} do pátio deste hangar:` },
              { type: 'image', source: { type: 'base64', media_type: r.mimetype, data: r.base64 } },
            ])),
            { type: 'text', text: prompt || PROMPT },
          ],
        },
      ],
    });

    const req = https.request(
      {
        hostname: 'api.anthropic.com',
        path: '/v1/messages',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
          'Content-Length': Buffer.byteLength(corpo),
        },
      },
      (res) => {
        let corpoResposta = '';
        res.on('data', (chunk) => { corpoResposta += chunk; });
        res.on('end', () => {
          let json;
          try {
            json = JSON.parse(corpoResposta);
          } catch (erro) {
            reject(new Error(`Resposta inesperada da Anthropic (status ${res.statusCode}): ${corpoResposta.slice(0, 300)}`));
            return;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            // Soma o custo desta chamada ao medidor de saldo (nunca derruba o
            // OCR se falhar). O comparador de A/B passa contabilizar:false.
            if (contabilizar) {
              try { require('./lib/creditos-anthropic').registrarUso({ modelo: modelo || MODELO, usage: json.usage }); } catch (e) { /* medir é secundário */ }
            }
            resolve(json);
          } else {
            const erroHttp = new Error(`Anthropic retornou erro (status ${res.statusCode}): ${json.error && json.error.message || JSON.stringify(json)}`);
            erroHttp.statusHttp = res.statusCode;
            reject(erroHttp);
          }
        });
      }
    );
    req.on('error', (e) => { e.rede = true; reject(e); });
    req.write(corpo);
    req.end();
  });
}

/**
 * Erros da API que NÃO são culpa da foto. Até 08/10/2026 todos viravam uma
 * exceção solta: os créditos da Anthropic acabaram e o bot respondeu "Recebi
 * seu ticket, já estou verificando..." e nunca mais disse nada — nem ao cliente,
 * nem à administração. Cliente convidado a reenviar a foto não resolve nada
 * quando quem está quebrado é o serviço; e a administração precisa da CAUSA
 * real (recarregar crédito é uma ação, "erro" não é).
 *
 * Devolve null para o que não reconhece — esses continuam subindo como exceção.
 */
function classificarErroApi(erro) {
  const msg = String((erro && erro.message) || '');
  const status = erro && erro.statusHttp;
  if (/credit balance is too low/i.test(msg)) {
    return { causa: 'sem_credito', detalhe: 'os créditos da API da Anthropic acabaram — recarregar em https://console.anthropic.com/settings/billing (Comprar créditos)' };
  }
  if (status === 401 || status === 403 || /ANTHROPIC_API_KEY não configurada/i.test(msg)) {
    return { causa: 'chave_recusada', detalhe: 'a chave da API da Anthropic (ANTHROPIC_API_KEY) foi recusada ou não está configurada' };
  }
  if (status === 429 || status === 529 || (status >= 500 && status < 600) || (erro && erro.rede)) {
    return { causa: 'instabilidade', detalhe: `a API da Anthropic está instável (${status || 'sem conexão'})` };
  }
  return null;
}

function resultadoApiIndisponivel(erro) {
  const c = classificarErroApi(erro);
  if (!c) return null;
  const passageira = c.causa === 'instabilidade';
  return {
    status: 'ocr_indisponivel',
    causa: c.causa,
    mensagem: `Não consegui ler a foto: ${c.detalhe}.`,
    mensagemWhatsapp: passageira
      ? '⚠️ O serviço que lê as fotos está instável neste momento — o problema não é a sua foto. Tente reenviar em alguns minutos.'
      : '⚠️ Estou com um problema técnico para ler as fotos de ticket neste momento — o problema não é a sua foto.',
    notificarAdmin: true,
  };
}

// A resposta do modelo às vezes vem cercada de ```json ... ``` mesmo quando
// instruído a não fazer isso — tira a cerca antes de fazer o parse.
function extrairJson(texto) {
  const semCerca = texto.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  return JSON.parse(semCerca);
}

// Converte "19/03/26 09:25:21" (DD/MM/AA HH:MM:SS, como impresso no ticket)
// para ISO 8601, assumindo século 20xx e horário de São Paulo (-03:00) —
// mesmo formato que scripts/validate-ticket.js espera em dataEmissaoIso.
function paraIso(dataDdMmAaHhMmSs) {
  const m = (dataDdMmAaHhMmSs || '').match(/^(\d{2})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return null;
  const [, dia, mes, ano2, hora, min, seg] = m;
  const ano = 2000 + Number(ano2);

  // O regex só garante o FORMATO, não que a data exista. Sem esta checagem,
  // "31/02/26" virava "2026-02-31" e o Date rolava silenciosamente para 3 de
  // março — uma data plausível e errada, que depois seria comparada com a
  // janela de 2h. Reconstruir e comparar os componentes pega esse caso.
  const d = new Date(Date.UTC(ano, Number(mes) - 1, Number(dia), Number(hora), Number(min), Number(seg)));
  const bate =
    d.getUTCFullYear() === ano &&
    d.getUTCMonth() === Number(mes) - 1 &&
    d.getUTCDate() === Number(dia) &&
    d.getUTCHours() === Number(hora) &&
    d.getUTCMinutes() === Number(min) &&
    d.getUTCSeconds() === Number(seg);
  if (!bate) return null;

  return `${ano}-${mes}-${dia}T${hora}:${min}:${seg}-03:00`;
}

// O número do ticket carrega dentro dele a própria data/hora de emissão:
//
//   01 | 1109 | 085843
//        dia/mês  hh:mm:ss     ->  11/09 08:58:43
//
// Formato CONFIRMADO em 12 tickets reais (4 fotos do usuário em 12/09/2026 +
// todos os exemplos documentados neste repo). Os dois prefixos "03" conhecidos
// são de tickets emulados, e ambos terminam em segundo :00 — ticket de totem
// nunca cai em segundo redondo.
//
// Por que isso importa: o número e a data impressa são lidos de partes
// DIFERENTES do papel. Se concordam, nenhum dos dois foi lido errado. É
// verificação independente, diferente do campo `confianca`, que é o próprio
// modelo se autoavaliando. Um dígito trocado valida o ticket de outra pessoa.
//
// Limite conhecido: o ANO não está no número, só dia/mês/hora. Ano lido errado
// não é pego aqui — mas falha do lado seguro, porque joga a emissão para fora
// da janela de 2h e a validação é recusada.
function conferirTicketComData(ticket, dataDdMmAaHhMmSs) {
  const dia = ticket.slice(2, 4);
  const mes = ticket.slice(4, 6);
  const hh = ticket.slice(6, 8);
  const mm = ticket.slice(8, 10);
  const ss = ticket.slice(10, 12);
  const doNumero = `${dia}/${mes} ${hh}:${mm}:${ss}`;

  if (Number(dia) < 1 || Number(dia) > 31 || Number(mes) < 1 || Number(mes) > 12 ||
      Number(hh) > 23 || Number(mm) > 59 || Number(ss) > 59) {
    return { ok: false, doNumero, doPapel: null, motivo: `o número não contém uma data válida (${doNumero})` };
  }

  const m = (dataDdMmAaHhMmSs || '').match(/^(\d{2})\/(\d{2})\/(\d{2})\s+(\d{2}):(\d{2}):(\d{2})$/);
  if (!m) return { ok: false, doNumero, doPapel: null, motivo: 'a data impressa não foi lida' };

  const doPapel = `${m[1]}/${m[2]} ${m[4]}:${m[5]}:${m[6]}`;
  if (doNumero !== doPapel) {
    return { ok: false, doNumero, doPapel, motivo: `número diz ${doNumero} e papel diz ${doPapel}` };
  }
  return { ok: true, doNumero, doPapel, motivo: '' };
}

// Lê a base64 da entrada padrão. Existe para a foto do WhatsApp não precisar
// passar pelo disco: ela vem da Evolution já em base64
// (/chat/getBase64FromMediaMessage), e gravar foto de cliente em arquivo é
// dado pessoal parado no servidor, com o risco de sobrar ali se algo falhar
// no meio do fluxo.
function lerBase64DaEntrada() {
  const bruto = fs.readFileSync(0, 'utf-8').trim();
  if (!bruto) {
    throw new Error('Nada chegou pela entrada padrão — esperava a imagem em base64.');
  }
  // Aceita tanto base64 pura quanto data URI ("data:image/jpeg;base64,...").
  const m = bruto.match(/^data:([^;]+);base64,(.*)$/s);
  return m ? { mediaType: m[1], dados: m[2] } : { dados: bruto, mediaType: null };
}

// `origem` é { caminho } ou { base64, mediaType } — o segundo caso é o do
// WhatsApp, onde a imagem nunca toca o disco.
async function lerTicket(origem) {
  const entrada = typeof origem === 'string' ? { caminho: origem } : (origem || {});

  let imagem;
  if (entrada.caminho) {
    if (!fs.existsSync(entrada.caminho)) {
      throw new Error(`Arquivo de imagem não encontrado: ${entrada.caminho}`);
    }
    imagem = lerImagemBase64(entrada.caminho);
  } else if (entrada.base64) {
    imagem = { dados: entrada.base64, mediaType: entrada.mediaType || 'image/jpeg' };
  } else {
    throw new Error('lerTicket precisa de um caminho de arquivo ou da imagem em base64.');
  }

  // Hangares com histórico de fraude no pátio (hoje AIBM 1 e 2) exigem que a
  // foto mostre o veículo no local. A conferência vai na MESMA chamada que lê
  // o ticket: uma foto, uma chamada, um custo. Separar em duas dobraria preço
  // e tempo sem ganho nenhum.
  
  // Fotos do próprio pátio, quando existirem. Comparar imagem com imagem é o
  // que uma pessoa faria; a descrição em texto sozinha depende de alguém ter
  // descrito o lugar bem. Cada imagem entra na conta da chamada, por isso o
  // limite de 3 em referencias.js.
  const refs = (entrada.hangar && entrada.hangar.exigeFotoVeiculoNoLocal)
    ? referencias.imagensParaConferencia(entrada.hangar.id)
    : [];
  const extraLocal = blocoPromptLocal(entrada.hangar || null, refs.length > 0);
  const promptCompleto = PROMPT + extraLocal;

  // Uma leitura com UM modelo. Toda a lógica de confiança/conferência/local é a
  // mesma para os dois, por isso fica aqui dentro e o laço abaixo só escolhe o
  // modelo e decide se precisa tentar o próximo.
  async function interpretar(modelo) {
    let resposta;
    try {
      resposta = await chamarClaude({ ...imagem, prompt: promptCompleto, referencias: refs, modelo });
    } catch (erro) {
      const indisponivel = resultadoApiIndisponivel(erro);
      if (indisponivel) return indisponivel;
      throw erro;
    }

    const textoResposta = (resposta.content || []).map((b) => b.text || '').join('');
    let extraido;
    try {
      extraido = extrairJson(textoResposta);
    } catch (erro) {
      return {
        status: 'ocr_falhou',
        // Mostra o INÍCIO e o FIM: resposta cortada por limite de tokens só se
        // denuncia no fim, e antes só o começo aparecia — o que fez a causa real
        // (max_tokens baixo demais) passar despercebida em 16/09/2026.
        mensagem: `Não consegui interpretar a resposta do modelo (${textoResposta.length} caracteres). `
          + `Início: ${textoResposta.slice(0, 120)} ... Fim: ${textoResposta.slice(-120)}`,
        mensagemWhatsapp: '⚠️ Não conseguimos ler essa foto do ticket. Pode reenviar, tentando deixar o número e a data bem visíveis?',
        notificarAdmin: true,
      };
    }

    const ticket = (extraido.ticket || '').trim();
    const dataEmissaoIso = paraIso(extraido.dataEmissaoDDMMAAHHMMSS);
    const confiancaAlta = extraido.confianca === 'alta';

    // Número não saiu no texto (impressão falhou, ou o ticket novo só traz o
    // número no QR)? Lê pelo QR da MESMA foto — leitura exata, de máquina. A
    // DATA continua vindo do texto; a confiança do modelo segue exigida (ele
    // precisa ter lido a data e visto que é um ticket). Só tenta quando há um
    // ticket na foto, para não gastar decodificação numa foto de carro/pessoa.
    let ticketFinal = ticket;
    let origemNumero = 'texto';
    let ticketValido = REGEX_TICKET.test(ticket);
    if (!ticketValido && extraido.temTicket !== false) {
      const numeroQr = await numeroPeloQr(imagem.dados);
      if (numeroQr) { ticketFinal = numeroQr; ticketValido = true; origemNumero = 'qr'; }
    }

    if (!confiancaAlta || !ticketValido || !dataEmissaoIso) {
      // "Não há ticket nesta foto" e "o ticket está ilegível" pedem respostas
      // opostas, e até 16/09/2026 as duas recebiam "reenvie mais de perto". Quem
      // mandou foto de carro fora de hora era convidado a mandar OUTRA foto de
      // carro, mais perto — e repetia o erro. `temTicket` separa os dois casos.
      const semTicket = extraido.temTicket === false;
      return {
        status: semTicket ? 'sem_ticket_na_foto' : 'ocr_confianca_baixa',
        mensagem: extraido.motivo || 'Confiança baixa ou campos incompletos.',
        ticketLido: ticket || null,
        dataEmissaoLida: extraido.dataEmissaoDDMMAAHHMMSS || null,
        temTicket: extraido.temTicket !== false,
        mensagemWhatsapp: semTicket
          ? 'Não vi nenhum ticket nessa foto. Para validar, mande primeiro a *foto do ticket* — '
            + 'depois que eu confirmar que ele pode ser validado, eu peço a foto do veículo.'
          : '⚠️ Não consegui ler o ticket com certeza nessa foto. Pode reenviar mais de perto, com o número e a data bem visíveis?',
        notificarAdmin: false,
      };
    }

    // Conferência entre o número e a data impressa. NÃO bloqueia mais.
    //
    // A regra nasceu de 12 tickets que seguiam `01 | DDMM | HHMMSS`, e valia
    // neles. Em 18/09/2026 apareceu um que não segue: `011111000259`, impresso
    // às 18/09/26 17:42:51, perfeitamente legível na foto. O OCR leu número e
    // data corretos, a conferência acusou divergência, e o cliente foi recusado
    // três vezes num ticket bom — confirmado depois pelo próprio ValidPark, que
    // conhecia o número.
    //
    // Nem todo ticket carrega a data dentro do número, e não há como saber pelo
    // número qual é qual. Uma regra que não vale sempre não pode ser bloqueio.
    //
    // O veredito segue no resultado: quem chama usa a divergência como MOTIVO
    // PARA CONFERIR NO SITE, que é verificação de verdade — ver
    // processar-mensagem.js. Trocamos um palpite sobre o formato do número por
    // uma pergunta à fonte que sabe a resposta.
    const conferencia = conferirTicketComData(ticketFinal, extraido.dataEmissaoDDMMAAHHMMSS);

    return {
      status: 'ocr_ok',
      ticket: ticketFinal,
      origemNumero, // 'texto' (lido no papel) ou 'qr' (lido do QR)
      dataEmissaoIso,
      // Placa impressa no próprio ticket (os tickets novos trazem). Passa pelo
      // mesmo extrairPlaca dos outros caminhos: o que não for placa válida vira
      // null, e o fluxo segue como antes (legenda, foto do veículo ou genérica).
      placa: extrairPlaca(String(extraido.placa || '')),
      conferencia,
      modelo,
      // Só vêm preenchidos quando o hangar exige a foto com o veículo; quem
      // decide o que fazer com eles é avaliarLocal(), em conferir-local.js.
      cenario: extraido.cenario || null,
      local: extraido.local || null,
      localMotivo: extraido.localMotivo || null,
    };
  }

  // Híbrido para ficar barato sem perder robustez: tenta o Haiku (barato)
  // primeiro e, se ele NÃO ler com certeza, cai no Sonnet. Mas quando o hangar
  // exige conferência de local (antifraude do AIBM), vai direto no Sonnet: a
  // comparação carro×foto de referência é raciocínio de visão que o Haiku ainda
  // não faz com segurança, e ali não dá para arriscar.
  const exigeLocal = Boolean(entrada.hangar && entrada.hangar.exigeFotoVeiculoNoLocal);
  const modelos = exigeLocal ? [MODELO] : [MODELO_RAPIDO, MODELO];

  let resultado;
  for (const modelo of modelos) {
    resultado = await interpretar(modelo);
    // Leu com certeza: pronto.
    if (resultado.status === 'ocr_ok') return resultado;
    // Problema de SERVIÇO (sem crédito, chave, queda): a mesma conta e a mesma
    // chave valem para os dois modelos — não adianta tentar o outro.
    if (resultado.status === 'ocr_indisponivel') return resultado;
    // Qualquer outra coisa (não leu, confiança baixa, achou que não tinha
    // ticket) é "foto difícil": vale tentar o próximo modelo da lista.
  }
  return resultado; // o último (não-ok): mantém a mensagem certa ao cliente
}

/**
 * Confere APENAS o local, na foto do veículo enviada no segundo passo. Não
 * procura ticket: ele já foi lido na primeira foto e está guardado na pendência.
 */
async function lerLocal({ base64, mediaType, hangar }) {
  if (!hangar) throw new Error('lerLocal precisa do hangar.');
  const refs = hangar.exigeFotoVeiculoNoLocal ? referencias.imagensParaConferencia(hangar.id) : [];
  const prompt = promptSomenteLocal(hangar, refs.length > 0);
  if (!prompt) return { status: 'sem_referencia', local: null };

  let resposta;
  try {
    resposta = await chamarClaude({
      mediaType: mediaType || 'image/jpeg',
      dados: base64,
      prompt,
      referencias: refs,
    });
  } catch (erro) {
    const indisponivel = resultadoApiIndisponivel(erro);
    if (indisponivel) return indisponivel;
    throw erro;
  }
  const texto = (resposta.content || []).map((b) => b.text || '').join('');
  let extraido;
  try {
    extraido = extrairJson(texto);
  } catch (e) {
    // Sem veredito legível, tratamos como indeterminado — que passa com aviso.
    // Bloquear por falha nossa de interpretação seria acusar o cliente de algo
    // que ele não fez.
    return { status: 'local_ilegivel', local: 'indeterminado', localMotivo: 'Não consegui interpretar a resposta do modelo.', cenario: null };
  }
  return {
    status: 'local_ok',
    local: extraido.local || 'indeterminado',
    localMotivo: extraido.localMotivo || null,
    cenario: extraido.cenario || null,
    // Placa lida da própria foto do veículo. Passa pelo mesmo extrairPlaca dos
    // outros caminhos: se o modelo devolver algo que não é uma placa válida,
    // vira null e o fluxo cai na genérica, em vez de gravar lixo no ValidPark.
    placa: extrairPlaca(String(extraido.placa || '')),
  };
}

async function main() {
  const [caminhoImagem, mimetypeArg, hangarIdArg] = process.argv.slice(2);

  if (caminhoImagem === '--stdin') {
    try {
      const daEntrada = lerBase64DaEntrada();
      const resultado = await lerTicket({
        base64: daEntrada.dados,
        mediaType: daEntrada.mediaType || mimetypeArg || 'image/jpeg',
        hangar: hangarIdArg ? buscarHangar(carregarConfig(), hangarIdArg) : null,
      });
      console.log(JSON.stringify(resultado));
    } catch (erro) {
      console.log(JSON.stringify({
        status: 'erro',
        mensagem: erro.message,
        mensagemWhatsapp: '⚠️ Não conseguimos processar a foto do ticket no momento. Nossa equipe foi avisada.',
        notificarAdmin: true,
      }));
    }
    return;
  }

  if (!caminhoImagem) {
    console.log(JSON.stringify({
      status: 'parametros_invalidos',
      mensagem: 'Uso: node scripts/ocr-ticket.js <caminhoImagem>',
      mensagemWhatsapp: '⚠️ Não conseguimos processar a foto do ticket no momento. Nossa equipe foi avisada.',
      notificarAdmin: true,
    }));
    return;
  }

  try {
    const resultado = await lerTicket(caminhoImagem);
    console.log(JSON.stringify(resultado));
  } catch (erro) {
    console.log(JSON.stringify({
      status: 'erro',
      mensagem: erro.message,
      mensagemWhatsapp: '⚠️ Não conseguimos processar a foto do ticket no momento. Nossa equipe foi avisada.',
      notificarAdmin: true,
    }));
    // Sai com 0 DE PROPÓSITO, mesmo em falha: quem decide o que fazer é o nó
    // seguinte do n8n, lendo o campo `status` do json. Código != 0 faz o nó
    // "Execute Command" tratar como falha e engolir o json — a mensagem se
    // perderia antes de chegar ao cliente. Mesmo padrão de identificar-hangar.js.
  }
}

if (require.main === module) {
  main();
}

module.exports = { lerTicket, lerLocal, paraIso, extrairJson, conferirTicketComData, classificarErroApi, resultadoApiIndisponivel, chamarClaude, PROMPT, MODELO };
