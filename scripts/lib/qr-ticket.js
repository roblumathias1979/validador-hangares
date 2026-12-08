/**
 * qr-ticket.js — lê o NÚMERO do ticket pelo QR code.
 *
 * Alguns tickets param de imprimir o número (falha de impressão, ou o layout
 * novo só traz o número no QR — confirmado em 08/12/2026, terminal do VOA/AIBM:
 * o papel mostra só "Placa:" e "Data/Hora:", e o número de 12 dígitos vive
 * apenas no QR). O OCR de texto não acha o número e recusa. Aqui a gente lê o
 * número direto do QR da MESMA foto — leitura exata, de máquina.
 *
 * Foto de celular é tremida, torta e o QR é pequeno no quadro; o jsQR é sensível
 * a tamanho. Por isso tentamos vários recortes e escalas (com e sem contraste)
 * até um decodificar. Tudo em JS puro (jimp + jsqr), sem depender do sistema.
 *
 * NUNCA lança: devolve o número de 12 dígitos, ou null quando não decodifica —
 * e aí o fluxo cai no "reenvie a foto" de sempre.
 */

const REGEX_TICKET = /^\d{12}$/;

/** Extrai o número do conteúdo do QR: os 12 dígitos puros, ou um bloco isolado
 *  de 12 dígitos dentro de um texto/URL. null se não houver. */
function numeroDoConteudo(data) {
  const t = String(data || '').trim();
  if (REGEX_TICKET.test(t)) return t;
  const m = t.match(/(?<!\d)(\d{12})(?!\d)/);
  return m ? m[1] : null;
}

/**
 * @param {string|Buffer} imagem base64 (sem prefixo data:) ou Buffer da imagem.
 * @returns {Promise<string|null>} número de 12 dígitos, ou null.
 */
async function numeroPeloQr(imagem) {
  try {
    const { Jimp } = require('jimp');
    const jsQR = require('jsqr');
    const fonte = Buffer.isBuffer(imagem) ? imagem : Buffer.from(String(imagem || ''), 'base64');
    if (!fonte.length) return null;
    const img = await Jimp.read(fonte);
    const W = img.bitmap.width;
    const H = img.bitmap.height;

    // Recortes do provável lugar do QR, do mais específico ao quadro inteiro.
    const recortes = [
      { x: Math.floor(W * 0.20), y: Math.floor(H * 0.28), w: Math.floor(W * 0.60), h: Math.floor(H * 0.30) },
      { x: Math.floor(W * 0.08), y: Math.floor(H * 0.22), w: Math.floor(W * 0.84), h: Math.floor(H * 0.42) },
      { x: 0, y: 0, w: W, h: H },
    ];

    for (const r of recortes) {
      const base = img.clone().crop({ x: r.x, y: r.y, w: Math.max(1, r.w), h: Math.max(1, r.h) });
      for (const alvoW of [base.bitmap.width, 600, 480, 390, 300, 240]) {
        for (const comContraste of [false, true]) {
          let j = base.clone().resize({ w: Math.max(80, Math.round(alvoW)) }).greyscale();
          if (comContraste) j = j.contrast(0.5);
          const code = jsQR(new Uint8ClampedArray(j.bitmap.data), j.bitmap.width, j.bitmap.height);
          const num = code && numeroDoConteudo(code.data);
          if (num) return num;
        }
      }
    }
  } catch (e) {
    // Formato não suportado (ex.: webp), imagem ilegível, lib ausente: sem QR.
  }
  return null;
}

module.exports = { numeroPeloQr, numeroDoConteudo };
