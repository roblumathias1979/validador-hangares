#!/usr/bin/env node
/**
 * "consultar ticket <número>" (23/12/2026): o ticket já foi validado?
 *
 * Nos grupos dos pátios consulta ao vivo no ValidPark do próprio pátio; no grupo de
 * administração, com o nome do pátio, também ao vivo, e sem ele só o histórico. Soma o
 * histórico do bot (global). Não valida nada nem gasta cota.
 */
const fs = require('fs');
const path = require('path');

process.env.EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || 'teste';
process.env.EVOLUTION_URL = 'http://127.0.0.1:9';
process.env.EVOLUTION_INSTANCE = 'teste';

const RAIZ = path.join(__dirname, '..');
const ADM = '120363432317888806@g.us';
const GRUPO_AIBM = '120363430127934870@g.us';
const PESSOA = '5511999999999@s.whatsapp.net';

require('./cenario').montar({});
const EXTRA = ['data/mensagens-vistas.json', 'data/pendencias.json', 'data/validacoes.jsonl'];
const guardado = {};
for (const a of EXTRA) { const p = path.join(RAIZ, a); guardado[a] = fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null; }
process.on('exit', () => { for (const a of EXTRA) { const p = path.join(RAIZ, a); if (guardado[a] === null) { try { fs.unlinkSync(p); } catch (e) { /* ok */ } } else fs.writeFileSync(p, guardado[a]); } });
for (const a of EXTRA) fs.writeFileSync(path.join(RAIZ, a), a.endsWith('.jsonl') ? '' : '{}');

const consultas = [];
let siteFora = false;
let respostaSite = { status: 'consulta_ok', jaValidado: true, mensagemWhatsapp: '✅ Ticket X já foi validado e está com validade ativa até 24/12/2026 10:00:00.' };
const child = require('child_process');
child.execFileSync = (_cmd, args) => {
  const arquivo = path.basename(args[0]);
  if (arquivo === 'consultar-ticket.js') { if (siteFora) throw new Error('boom'); consultas.push({ hangar: args[1], ticket: args[2] }); return JSON.stringify(respostaSite); }
  throw new Error(`script inesperado: ${arquivo}`);
};

let ticketNaFoto = '011912031010';
let statusOcr = 'ocr_ok';
let ocrChamado = 0;
const ocr = require(path.join(RAIZ, 'scripts', 'ocr-ticket.js'));
ocr.lerTicket = async () => { ocrChamado += 1; return statusOcr === 'ocr_ok' ? { status: 'ocr_ok', ticket: ticketNaFoto, dataEmissaoIso: new Date().toISOString() } : { status: statusOcr, mensagemWhatsapp: 'não li' }; };
const http = require('http');
http.request = (_o, cb) => { const r = new (require('stream').PassThrough)(); r.statusCode = 200; process.nextTick(() => { cb(r); r.end(JSON.stringify({ base64: Buffer.from(`f${Math.random()}`).toString('base64'), mimetype: 'image/jpeg' })); }); return { on() { return this; }, write() {}, end() {}, setTimeout() {}, destroy() {} }; };

const registro = require(path.join(RAIZ, 'scripts', 'lib', 'registro.js'));
const { processar } = require(path.join(RAIZ, 'scripts', 'processar-mensagem.js'));
const msgTexto = (grupo, t) => ({ data: { key: { remoteJid: grupo, fromMe: false, id: `T${Math.random()}`, participant: PESSOA }, pushName: 'Rodrigo', message: { conversation: t } } });

const msgFoto = (grupo, legenda = '') => ({ data: { key: { remoteJid: grupo, fromMe: false, id: `F${Math.random()}`, participant: PESSOA }, pushName: 'Rodrigo', message: { imageMessage: { caption: legenda, mimetype: 'image/jpeg' } } } });

let falhas = 0;
const conferir = (nome, ok, detalhe) => { if (ok) return console.log(`  ok   ${nome}`); falhas += 1; console.log(`  FALHA ${nome}${detalhe ? ` — ${detalhe}` : ''}`); };

(async () => {
  console.log('Grupo do pátio: consulta ao vivo no próprio pátio');
  let r = await processar(msgTexto(GRUPO_AIBM, 'consultar ticket 011912031001'), {});
  conferir('responde a consulta', r.status === 'consulta_ticket', r.status);
  conferir('consultou o ValidPark do AIBM', consultas.length === 1 && consultas[0].hangar === 'aibm' && consultas[0].ticket === '011912031001', JSON.stringify(consultas));
  conferir('mostra o que o site disse', /validade ativa/.test(r.mensagemWhatsapp), r.mensagemWhatsapp);
  conferir('sem histórico, diz isso', /Sem validação deste ticket no histórico/.test(r.mensagemWhatsapp));

  console.log('\nAdministração SEM pátio: só histórico, e ensina a dizer o pátio');
  consultas.length = 0;
  registro.registrar({ hangarId: 'alljet', ticket: '011912031002', placa: 'ABC1234', status: 'validado' });
  r = await processar(msgTexto(ADM, 'consultar ticket 011912031002'), {});
  conferir('não abre o site', consultas.length === 0);
  conferir('acha no histórico, com o pátio', /No histórico do bot: validado/.test(r.mensagemWhatsapp) && /alljet/.test(r.mensagemWhatsapp), r.mensagemWhatsapp);
  r = await processar(msgTexto(ADM, 'consultar ticket 011912031003'), {});
  conferir('ticket desconhecido: diz que não há e sugere o pátio', /Não há validação/.test(r.mensagemWhatsapp) && /consultar ticket 011912031003 aibm/.test(r.mensagemWhatsapp), r.mensagemWhatsapp);

  console.log('\nAdministração COM pátio: consulta ao vivo');
  consultas.length = 0;
  respostaSite = { status: 'consulta_ok', jaValidado: false, mensagemWhatsapp: 'ℹ️ Ticket 011912031004 ainda está na tolerância gratuita.' };
  r = await processar(msgTexto(ADM, 'consultar ticket 011912031004 aibm'), {});
  conferir('consultou o AIBM', consultas.length === 1 && consultas[0].hangar === 'aibm', JSON.stringify(consultas));
  conferir('traz a resposta do site', /tolerância gratuita/.test(r.mensagemWhatsapp), r.mensagemWhatsapp);

  console.log('\nPor FOTO: "consultar ticket" e depois a foto');
  siteFora = false; consultas.length = 0;
  respostaSite = { status: 'consulta_ok', jaValidado: true, mensagemWhatsapp: '✅ Ticket já validado.' };
  r = await processar(msgTexto(GRUPO_AIBM, 'consultar ticket'), {});
  conferir('pede a foto', r.status === 'consulta_ticket_pedir_foto' && /foto do ticket/.test(r.mensagemWhatsapp), r.status);
  r = await processar(msgFoto(GRUPO_AIBM), {});
  conferir('lê a foto e consulta o número lido', r.status === 'consulta_ticket' && r.ticket === '011912031010' && consultas.length === 1 && consultas[0].ticket === '011912031010', `${r.status} ${JSON.stringify(consultas)}`);
  conferir('o pedido foi consumido: outra foto é ticket normal (não consulta)', (await processar(msgFoto(GRUPO_AIBM), {})).status !== 'consulta_ticket');

  console.log('\nVariações da frase também pedem a foto');
  const w = require(path.join(RAIZ, 'scripts', 'lib', 'whatsapp.js'));
  for (const frase of ['quero consultar ticket', 'consultar tickets', 'consulta de ticket', 'bot, consultar ticket', 'Consultar Ticket!']) {
    conferir(`"${frase}" pede a foto`, w.interpretarPedidoConsultaTicketFoto(frase) === true);
  }
  for (const frase of ['vou consultar ticket depois', 'o ticket é muito caro', 'consultar ticket 011912031001']) {
    conferir(`"${frase}" não pede a foto`, w.interpretarPedidoConsultaTicketFoto(frase) === false);
  }

  console.log('\nPor FOTO com a legenda "consultar ticket"');
  consultas.length = 0; ticketNaFoto = '011912031011';
  r = await processar(msgFoto(GRUPO_AIBM, 'consultar ticket'), {});
  conferir('consulta direto', r.status === 'consulta_ticket' && r.ticket === '011912031011', r.status);

  console.log('\nAdministração: texto com pátio, depois a foto');
  consultas.length = 0; ticketNaFoto = '011912031012';
  await processar(msgTexto(ADM, 'consultar ticket aibm'), {});
  r = await processar(msgFoto(ADM), {});
  conferir('consulta ao vivo no AIBM com o número da foto', r.status === 'consulta_ticket' && consultas.length === 1 && consultas[0].hangar === 'aibm' && consultas[0].ticket === '011912031012', `${r.status} ${JSON.stringify(consultas)}`);

  console.log('\nFoto ilegível');
  statusOcr = 'ocr_confianca_baixa';
  r = await processar(msgFoto(GRUPO_AIBM, 'consultar ticket'), {});
  conferir('repassa o pedido de nova foto, sem consultar', r.status === 'ocr_confianca_baixa' && /não li/.test(r.mensagemWhatsapp), r.status);
  statusOcr = 'ocr_ok';

  console.log('\nNão atropela pedido de validação em aberto');
  const pendencias = require(path.join(RAIZ, 'scripts', 'lib', 'pendencias.js'));
  pendencias.registrar(GRUPO_AIBM, PESSOA, { ticket: '011912031099', placa: null, placaEhGenerica: true, dataEmissaoIso: new Date().toISOString(), hangarId: 'aibm', tipo: 'foto_local' });
  r = await processar(msgTexto(GRUPO_AIBM, 'consultar ticket'), {});
  conferir('orienta a usar legenda', r.status === 'consulta_ticket_pedir_foto' && /outro pedido em aberto/.test(r.mensagemWhatsapp), r.status);
  conferir('a pendência original continua', pendencias.buscar(GRUPO_AIBM, PESSOA).tipo === 'foto_local');
  pendencias.descartar(GRUPO_AIBM, PESSOA);

  console.log('\nSite fora do ar: não quebra');
  siteFora = true;
  r = await processar(msgTexto(GRUPO_AIBM, 'consultar ticket 011912031005'), {});
  conferir('avisa que não conseguiu', r.status === 'consulta_ticket' && /Não consegui consultar/.test(r.mensagemWhatsapp), r.mensagemWhatsapp);

  console.log(`\n${falhas ? `${falhas} falha(s)` : 'tudo certo'}`);
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error('teste quebrou:', e); process.exit(1); });
