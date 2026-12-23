// Lê o "Dados necessários para solicitação de Nota Fiscal" mandado no grupo e
// confere antes de qualquer emissão. NÃO emite nota: só devolve os dados
// prontos, ou a lista do que falta/está errado.

const unidadesPadrao = require('../../config/unidades-nota.json').unidades;

const CAMPOS = {
  nome: /^nome/,
  documento: /^cpf|^cnpj/,
  endereco: /^endereco/,
  cep: /^cep/,
  telefone: /^telefone/,
  email: /^e-?mail/,
  unidade: /^(hotel|unidade)/,
  diarias: /^quantidade/,
  valorDiaria: /^valor/,
  checkin: /check-?\s?in/,
  checkout: /check-?\s?out/,
  placa: /^placa/,
  modelo: /^modelo/,
};

const ROTULOS = {
  nome: 'Nome / Razão social', documento: 'CPF / CNPJ', endereco: 'Endereço', cep: 'CEP',
  telefone: 'Telefone', email: 'E-mail', unidade: 'Hotel', diarias: 'Quantidade de diárias',
  valorDiaria: 'Valor por diária', checkin: 'Data do check-in', checkout: 'Data do check-out',
  placa: 'Placa', modelo: 'Modelo do veículo',
};

const OBRIGATORIOS = ['nome', 'documento', 'endereco', 'cep', 'unidade', 'diarias', 'valorDiaria', 'checkin', 'checkout', 'placa'];

const semAcento = (t) => String(t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const digitos = (t) => String(t).replace(/\D/g, '');

function extrairCampos(texto) {
  const campos = {};
  for (const linha of String(texto).split('\n')) {
    const corte = linha.indexOf(':');
    if (corte < 0) continue;
    const rotulo = semAcento(linha.slice(0, corte).replace(/[*_]/g, ''));
    const valor = linha.slice(corte + 1).replace(/[*_]/g, '').trim();
    const chave = Object.keys(CAMPOS).find((c) => CAMPOS[c].test(rotulo));
    if (chave && valor) campos[chave] = valor;
  }
  return campos;
}

function ehPedidoDeNota(texto) {
  const c = extrairCampos(texto);
  return Boolean(c.documento && (c.valorDiaria || c.diarias || c.checkin || c.placa));
}

function digitoVerificador(numero, pesos) {
  const resto = pesos.reduce((s, p, i) => s + p * Number(numero[i]), 0) % 11;
  return resto < 2 ? 0 : 11 - resto;
}

function documentoValido(doc) {
  if (/^(\d)\1+$/.test(doc)) return false;
  let pesos;
  if (doc.length === 11) pesos = [[10, 9, 8, 7, 6, 5, 4, 3, 2], [11, 10, 9, 8, 7, 6, 5, 4, 3, 2]];
  else if (doc.length === 14) pesos = [[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]];
  else return false;
  return pesos.every((p) => digitoVerificador(doc, p) === Number(doc[p.length]));
}

// "R$ 20,00", "RS 20", "1.250,50" -> número
function lerValor(texto) {
  const m = String(texto).match(/\d[\d.]*(,\d{1,2})?/);
  return m ? Number(m[0].replace(/\./g, '').replace(',', '.')) : NaN;
}

// "20/12" ou "20/12/2026". Sem ano, vale o ano que deixa a data mais perto de hoje.
function lerData(texto, hoje) {
  const m = String(texto).match(/^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/);
  if (!m) return null;
  const [dia, mes] = [Number(m[1]), Number(m[2])];
  const anos = m[3] ? [Number(m[3].length === 2 ? `20${m[3]}` : m[3])] : [-1, 0, 1].map((d) => hoje.getUTCFullYear() + d);
  const datas = anos
    .map((ano) => new Date(Date.UTC(ano, mes - 1, dia)))
    .filter((d) => d.getUTCDate() === dia && d.getUTCMonth() === mes - 1);
  datas.sort((a, b) => Math.abs(a - hoje) - Math.abs(b - hoje));
  return datas[0] || null;
}

function acharUnidade(texto, unidades) {
  const alvo = semAcento(texto).replace(/^hotel\s+/, '');
  const achadas = unidades.filter((u) => [u.nome, ...(u.apelidos || [])]
    .some((n) => semAcento(n).replace(/^hotel\s+/, '') === alvo));
  return achadas.length === 1 ? achadas[0] : null;
}

function lerPedidoNota(texto, opcoes) {
  return conferirCampos(extrairCampos(texto), opcoes);
}

function conferirCampos(c, { hoje = new Date(), unidades = unidadesPadrao } = {}) {
  const problemas = [];
  const comProblema = []; // campos a perguntar de novo, na mesma ordem
  const anotar = (campo, mensagem) => { comProblema.push(campo); problemas.push(mensagem); };
  OBRIGATORIOS.filter((k) => !c[k]).forEach((k) => anotar(k, `Falta: ${ROTULOS[k]}`));

  const documento = digitos(c.documento || '');
  if (c.documento && !documentoValido(documento)) anotar('documento', 'CPF/CNPJ inválido, confira os números');

  const cep = digitos(c.cep || '');
  if (c.cep && cep.length !== 8) anotar('cep', 'CEP precisa ter 8 números');

  if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) anotar('email', 'E-mail inválido');

  const unidade = c.unidade ? acharUnidade(c.unidade, unidades) : null;
  if (c.unidade && !unidade) anotar('unidade', `Unidade não reconhecida: ${c.unidade}`);

  const diarias = c.diarias ? Number(digitos(c.diarias)) : NaN;
  if (c.diarias && !(diarias > 0)) anotar('diarias', 'Quantidade de diárias inválida');

  const valorDiaria = c.valorDiaria ? lerValor(c.valorDiaria) : NaN;
  if (c.valorDiaria && !(valorDiaria > 0)) anotar('valorDiaria', 'Valor por diária inválido');

  const checkin = c.checkin ? lerData(c.checkin, hoje) : null;
  const checkout = c.checkout ? lerData(c.checkout, hoje) : null;
  if (c.checkin && !checkin) anotar('checkin', 'Data do check-in inválida');
  if (c.checkout && !checkout) anotar('checkout', 'Data do check-out inválida');
  if (checkin && checkout) {
    const noites = Math.round((checkout - checkin) / 86400000);
    if (noites < 0) anotar('checkout', 'Check-out antes do check-in');
    else if (diarias > 0 && diarias !== Math.max(noites, 1)) {
      anotar('diarias', `Diárias (${diarias}) não batem com as datas (${Math.max(noites, 1)})`);
    }
  }

  const placa = String(c.placa || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (c.placa && !/^[A-Z]{3}\d[A-Z0-9]\d{2}$/.test(placa)) anotar('placa', 'Placa inválida');

  if (problemas.length) return { ok: false, problemas, comProblema };

  const iso = (d) => d.toISOString().slice(0, 10);
  return {
    ok: true,
    pedido: {
      nome: c.nome, documento, endereco: c.endereco, cep,
      telefone: digitos(c.telefone || ''), email: c.email || '',
      unidadeId: unidade.id, unidadeNome: unidade.nome,
      diarias, valorDiaria, total: Math.round(diarias * valorDiaria * 100) / 100,
      checkin: iso(checkin), checkout: iso(checkout), placa, modelo: c.modelo || '',
    },
  };
}

// O que o bot mostra no grupo antes de um admin responder SIM.
function montarResumo(p) {
  const data = (d) => d.split('-').reverse().join('/');
  const reais = (v) => v.toFixed(2).replace('.', ',');
  return [
    '*Confira a nota antes de emitir:*',
    `Cliente: ${p.nome}`,
    `CPF/CNPJ: ${p.documento}`,
    `Unidade: ${p.unidadeNome}`,
    `Período: ${data(p.checkin)} a ${data(p.checkout)} (${p.diarias} diária(s) x R$ ${reais(p.valorDiaria)})`,
    `Veículo: ${[p.modelo, p.placa].filter(Boolean).join(' - ')}`,
    `*Total: R$ ${reais(p.total)}*`,
    '',
    'Responda SIM para emitir ou NÃO para cancelar.',
  ].join('\n');
}

module.exports = { ehPedidoDeNota, lerPedidoNota, conferirCampos, extrairCampos, montarResumo, ROTULOS };
