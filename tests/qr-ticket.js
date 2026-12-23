#!/usr/bin/env node
/**
 * Número do ticket pelo QR code (08/12/2026).
 *
 * Alguns tickets pararam de imprimir o número — ele fica só no QR. O OCR de
 * texto não acha e recusa ("não consegui ler"). A correção: quando o número não
 * vem no texto, o bot lê pelo QR da mesma foto. Protege:
 * 1. numeroDoConteudo: extrai os 12 dígitos do conteúdo do QR;
 * 2. numeroPeloQr: decodifica o QR de uma foto REAL de ticket (fixture);
 * 3. o fluxo: modelo não lê o número mas lê a data → lerTicket recupera pelo QR
 *    e devolve ocr_ok com o número certo (origemNumero 'qr');
 * 4. foto sem QR legível → continua pedindo reenvio (não inventa número).
 */

const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');

const RAIZ = path.join(__dirname, '..');
const FIXTURE = path.join(RAIZ, 'tests', 'fixtures', 'ticket-qr-sem-numero.jpg');
const NUMERO_ESPERADO = '010812121339'; // 01|0812|121339 -> 08/12 12:13:39

process.env.EVOLUTION_API_KEY = 'teste';
process.env.EVOLUTION_URL = 'http://127.0.0.1:9';
process.env.EVOLUTION_INSTANCE = 'teste';

let falhas = 0;
const conferir = (nome, ok, detalhe) => { if (ok) return console.log(`  ok   ${nome}`); falhas += 1; console.log(`  FALHA ${nome}${detalhe ? ` — ${detalhe}` : ''}`); };

const qr = require(path.join(RAIZ, 'scripts', 'lib', 'qr-ticket.js'));

async function main() {
  console.log('1) numeroDoConteudo');
  conferir('12 dígitos puros', qr.numeroDoConteudo('010812121339') === '010812121339');
  conferir('12 dígitos dentro de URL', qr.numeroDoConteudo('https://1park.com.br/t/010812121339') === '010812121339');
  conferir('texto sem número → null', qr.numeroDoConteudo('1park.com.br') === null);
  conferir('11 dígitos → null', qr.numeroDoConteudo('01081212133') === null);

  console.log('\n2) numeroPeloQr numa foto real de ticket');
  const base64 = fs.readFileSync(FIXTURE).toString('base64');
  const lido = await qr.numeroPeloQr(base64);
  conferir('decodifica o QR do fixture', lido === NUMERO_ESPERADO, `veio "${lido}"`);
  const lixo = await qr.numeroPeloQr(Buffer.from('nao é imagem').toString('base64'));
  conferir('lixo não vira número (não lança)', lixo === null, `veio "${lixo}"`);

  console.log('\n3) Fluxo: modelo não lê o número → lerTicket recupera pelo QR');
  // A Anthropic devolve: data lida, número null, confiança alta (ticket novo).
  const respostaModelo = JSON.stringify({
    content: [{ type: 'text', text: JSON.stringify({ ticket: null, dataEmissaoDDMMAAHHMMSS: '08/12/26 12:13:39', placa: null, temTicket: true, confianca: 'alta', motivo: '' }) }],
    usage: { input_tokens: 100, output_tokens: 20 },
  });
  let chamadasApi = 0;
  const https = require('https');
  https.request = (_o, cb) => ({
    on() { return this; }, write() {}, end() { chamadasApi += 1; const r = new PassThrough(); r.statusCode = 200; process.nextTick(() => { cb(r); r.end(respostaModelo); }); }, setTimeout() {}, destroy() {},
  });

  const ocr = require(path.join(RAIZ, 'scripts', 'ocr-ticket.js'));
  process.env.ANTHROPIC_API_KEY = 'chave-de-teste';

  const r = await ocr.lerTicket({ base64, mediaType: 'image/jpeg', hangar: null });
  conferir('status ocr_ok', r.status === 'ocr_ok', `veio "${r.status}"`);
  conferir('número veio do QR', r.ticket === NUMERO_ESPERADO && r.origemNumero === 'qr', `${r.ticket}/${r.origemNumero}`);
  conferir('data lida do texto', r.dataEmissaoIso === '2026-12-08T12:13:39-03:00', r.dataEmissaoIso);
  conferir('conferência número×data bate', r.conferencia && r.conferencia.ok === true);
  conferir('chamou a API (modelo) ao menos uma vez', chamadasApi >= 1);

  console.log('\n4) Sem QR legível: não inventa número');
  // Modelo também não lê o número, e a "foto" não tem QR → segue pedindo reenvio.
  const semNumero = JSON.stringify({ content: [{ type: 'text', text: JSON.stringify({ ticket: null, dataEmissaoDDMMAAHHMMSS: '08/12/26 12:13:39', temTicket: true, confianca: 'alta' }) }], usage: {} });
  https.request = (_o, cb) => ({ on() { return this; }, write() {}, end() { const r = new PassThrough(); r.statusCode = 200; process.nextTick(() => { cb(r); r.end(semNumero); }); }, setTimeout() {}, destroy() {} });
  const semQr = await ocr.lerTicket({ base64: Buffer.from('imagem sem qr').toString('base64'), mediaType: 'image/jpeg', hangar: null });
  conferir('não valida (pede reenvio)', semQr.status !== 'ocr_ok', `veio "${semQr.status}"`);

  console.log(`\n${falhas ? `${falhas} falha(s)` : 'tudo certo'}`);
  process.exit(falhas ? 1 : 0);
}

main().catch((e) => { console.error('teste quebrou:', e); process.exit(1); });
