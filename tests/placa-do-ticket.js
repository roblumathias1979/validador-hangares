#!/usr/bin/env node
/**
 * Placa impressa no ticket (03/12/2026).
 *
 *  - Ticket COM placa: valida com ela, sem perguntar nada.
 *  - Ticket SEM placa (e sem legenda): o bot pergunta se o cliente quer validar
 *    informando a placa — SIM pede a placa; NÃO valida com a placa padrão.
 *  - Pátios antifraude: a placa do ticket tem que bater com a da foto do veículo;
 *    se divergir, recusa, avisa a administração e mantém o pedido aberto.
 */
const fs = require('fs');
const path = require('path');

process.env.EVOLUTION_API_KEY = process.env.EVOLUTION_API_KEY || 'teste';
process.env.FATURAMENTO_SIMULAR = 'true';
process.env.EVOLUTION_URL = 'http://127.0.0.1:9';
process.env.EVOLUTION_INSTANCE = 'teste';

const RAIZ = path.join(__dirname, '..');
const GRUPO_AIBM = '120363430127934870@g.us';
const GRUPO_VOASP = '120363413246656441@g.us';
const PESSOA = '5511999999999@s.whatsapp.net';

const cenario = require('./cenario');
cenario.montar({ hangares: {
  aibm: { exigeFotoVeiculoNoLocal: true },
  voasp: { grupoWhatsappId: GRUPO_VOASP, perguntarPlaca: true, perguntarIdentificacao: false, cotaMensalValidacoes: null },
}, zerarDados: false });

const EXTRA = ['data/fotos-usadas.json', 'data/pendencias.json', 'data/validacoes.jsonl', 'data/mensagens-vistas.json'];
const guardado = {};
for (const a of EXTRA) { const p = path.join(RAIZ, a); guardado[a] = fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null; }
process.on('exit', () => { for (const a of EXTRA) { const p = path.join(RAIZ, a); if (guardado[a] === null) { try { fs.unlinkSync(p); } catch (e) { /* ok */ } } else fs.writeFileSync(p, guardado[a]); } });
for (const a of EXTRA) fs.writeFileSync(path.join(RAIZ, a), a.endsWith('.jsonl') ? '' : '{}');

let placaNoSite = '(não chamado)';
const child = require('child_process');
child.execFileSync = (_cmd, args) => {
  const arquivo = path.basename(args[0]);
  if (arquivo === 'validate-ticket.js') { placaNoSite = args[3]; return JSON.stringify({ status: 'validado', mensagemWhatsapp: `✅ Ticket ${args[2]} validado.`, ticket: args[2], placa: args[3], vagasDisponiveis: 9, totalVagas: 12 }); }
  if (arquivo === 'consultar-ticket.js') return JSON.stringify({ status: 'consulta_ok', jaValidado: false, ticket: args[1] });
  throw new Error(`script inesperado: ${arquivo}`);
};

let placaTicket = null;
let ticketAtual = '011912031001';
let placaFotoVeiculo = 'ABC1234';
const ocr = require(path.join(RAIZ, 'scripts', 'ocr-ticket.js'));
ocr.lerTicket = async () => ({ status: 'ocr_ok', ticket: ticketAtual, dataEmissaoIso: new Date().toISOString(), placa: placaTicket });
ocr.lerLocal = async () => ({ status: 'local_ok', local: 'compativel', localMotivo: 'bate', cenario: 'x', placa: placaFotoVeiculo });

const http = require('http');
http.request = (_o, cb) => { const r = new (require('stream').PassThrough)(); r.statusCode = 200; process.nextTick(() => { cb(r); r.end(JSON.stringify({ base64: Buffer.from(`f${Math.random()}`).toString('base64'), mimetype: 'image/jpeg' })); }); return { on() { return this; }, write() {}, end() {}, setTimeout() {}, destroy() {} }; };

const { processar } = require(path.join(RAIZ, 'scripts', 'processar-mensagem.js'));
const foto = (grupo) => ({ data: { key: { remoteJid: grupo, fromMe: false, id: `F${Math.random()}`, participant: PESSOA }, pushName: 'C', message: { imageMessage: { caption: '', mimetype: 'image/jpeg' } } } });
const texto = (grupo, t) => ({ data: { key: { remoteJid: grupo, fromMe: false, id: `T${Math.random()}`, participant: PESSOA }, pushName: 'C', message: { conversation: t } } });

let falhas = 0;
const conferir = (nome, ok, detalhe) => { if (ok) return console.log(`  ok   ${nome}`); falhas += 1; console.log(`  FALHA ${nome}${detalhe ? ` — ${detalhe}` : ''}`); };

(async () => {
  console.log('Ticket COM placa: valida direto com ela');
  placaTicket = 'QWE1R23';
  const a = await processar(foto(GRUPO_VOASP), {});
  conferir('valida sem perguntar', a.status === 'validado', `veio "${a.status}"`);
  conferir('placa do ticket chegou ao site', placaNoSite === 'QWE1R23', `foi "${placaNoSite}"`);

  console.log('\nTicket SEM placa: pergunta se quer validar com placa');
  placaTicket = null; ticketAtual = '011912031002'; placaNoSite = '(não chamado)';
  const b = await processar(foto(GRUPO_VOASP), {});
  conferir('pergunta', b.status === 'requer_decisao_identificacao', `veio "${b.status}"`);
  conferir('texto fala da placa', /placa/i.test(b.mensagemWhatsapp || ''));
  const b2 = await processar(texto(GRUPO_VOASP, 'sim'), {});
  conferir('SIM pede a placa', b2.status === 'aguardando_identificacao' && /placa/i.test(b2.mensagemWhatsapp), `veio "${b2.status}"`);
  const b3 = await processar(texto(GRUPO_VOASP, 'ETZ4780'), {});
  conferir('valida com a placa informada', b3.status === 'validado' && placaNoSite === 'ETZ4780', `veio "${b3.status}" placa "${placaNoSite}"`);

  console.log('\nTicket SEM placa, cliente diz NÃO: valida com a padrão');
  ticketAtual = '011912031003'; placaNoSite = '(não chamado)';
  await processar(foto(GRUPO_VOASP), {});
  const c = await processar(texto(GRUPO_VOASP, 'não'), {});
  conferir('valida', c.status === 'validado', `veio "${c.status}"`);
  conferir('com a placa padrão', placaNoSite === 'AAA0000', `foi "${placaNoSite}"`);

  console.log('\nAntifraude: placa do ticket x placa da foto do veículo');
  ticketAtual = '011912031004'; placaTicket = 'ABC1234'; placaNoSite = '(não chamado)';
  const d = await processar(foto(GRUPO_AIBM), {});
  conferir('pede a foto do veículo', d.status === 'aguardando_foto_veiculo', `veio "${d.status}"`);
  placaFotoVeiculo = 'XYZ9876';
  const e = await processar(foto(GRUPO_AIBM), {});
  conferir('placas diferentes: recusa', e.status === 'placa_diverge_do_ticket', `veio "${e.status}"`);
  conferir('avisa a administração', e.notificarAdmin === true);
  conferir('não validou', placaNoSite === '(não chamado)');
  placaFotoVeiculo = 'ABC1234';
  const f = await processar(foto(GRUPO_AIBM), {});
  // Houve mais de uma foto na conversa: antes de validar, confirma o vínculo.
  conferir('foto certa pede a confirmação do vínculo', f.status === 'confirmar_veiculo_ticket', `veio "${f.status}"`);
  await processar(texto(GRUPO_AIBM, 'sim'), {});
  conferir('com a placa do ticket', placaNoSite === 'ABC1234', `foi "${placaNoSite}"`);

  console.log(`\n${falhas ? `${falhas} falha(s)` : 'tudo certo'}`);
  process.exit(falhas ? 1 : 0);
})().catch((e) => { console.error('teste quebrou:', e); process.exit(1); });
