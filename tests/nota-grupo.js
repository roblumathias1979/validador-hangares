#!/usr/bin/env node
/** Fluxo do grupo de notas com site e WhatsApp simulados. Dados fictícios; não grava no projeto. */
const assert = require('assert');
const { conduzirNota } = require('../scripts/lib/nota-grupo');

const config = { cnpj: '00.000.000/0000-00', emissaoLigada: true, aprovadores: ['5511900000001'] };
const pedido = `NOME: Cliente de Teste
CPF / CNPJ: 529.982.247-25
ENDEREÇO: rua Exemplo 100
CEP: 01001-000
HOTEL: ÍBIS STYLES
QUANTIDADE DE DIARIAS: 2
VALOR POR DIARIA: 20,00
DATA DO CHECKIN: 20/12
DATA DO CHECKOUT: 22/12
PLACA: ABC1D23`;

function mundo(emitirNota) {
  let aberta = null;
  const linhas = [];
  return {
    deps: {
      config,
      emitirNota,
      pendencias: { buscar: () => aberta, registrar: (g, r, d) => { aberta = d; }, consumir: () => { const x = aberta; aberta = null; return x; } },
      registro: { ultimo: (c) => linhas.filter((l) => l.chave === c).pop() || null, listar: () => linhas, anotar: (chave, situacao, extra) => linhas.push({ quando: '2026-12-22T12:00:00Z', chave, situacao, ...extra }) },
    },
  };
}
const msg = (texto, resposta = null, tel = '5511900000001') => ({ tipo: 'texto', grupoId: 'g@g.us', texto, resposta, remetenteTelefone: `${tel}@s.whatsapp.net` });

(async () => {
  let chamadas = 0;
  const ok = mundo(async (p, c, o) => { chamadas += 1; o.aoClicar(); return { emitida: true, chave: 'X1' }; });
  const passo = async (m) => (await conduzirNota(m, ok.deps)).status;
  assert.strictEqual(await passo(msg(pedido)), 'nota_aguardando_sim');
  assert.strictEqual(await passo(msg('sim', 'sim', '5511999999999')), 'nota_sem_permissao');
  assert.strictEqual(chamadas, 0);
  assert.strictEqual(await passo(msg('sim', 'sim')), 'nota_emitida');
  assert.strictEqual(await passo(msg(pedido)), 'nota_repetida');
  assert.strictEqual(await passo(msg('sim', 'sim')), 'nota_sem_pedido');
  assert.strictEqual(chamadas, 1);

  // consulta das notas do grupo
  const texto = async (t) => (await conduzirNota(msg(t), ok.deps)).mensagemWhatsapp;
  for (const t of ['notas', 'Notas emitidas', 'notas cliente', 'notas 529.982.247-25', 'notas abc1d23', 'consultar notas', 'Consultar nota cliente']) {
    const resposta = await texto(t);
    assert(resposta.includes('Cliente de Teste') && resposta.includes('chave=X1'), `${t}: ${resposta}`);
  }
  assert((await texto('notas fulano')).includes('Nenhuma nota'));

  const falha = mundo(async (p, c, o) => { o.aoClicar(); throw new Error('caiu'); });
  await conduzirNota(msg(pedido), falha.deps);
  assert.strictEqual((await conduzirNota(msg('sim', 'sim'), falha.deps)).status, 'nota_erro');
  assert.strictEqual((await conduzirNota(msg(pedido), falha.deps)).status, 'nota_repetida');

  // pedido sem o valor: pergunta, completa e segue
  const inc = mundo(async () => ({ emitida: false }));
  const r = (m) => conduzirNota(m, inc.deps);
  const eu = (texto, resposta) => ({ ...msg(texto, resposta), remetenteId: 'a' });
  let x = await r(eu(pedido.replace('VALOR POR DIARIA: 20,00\n', '').replace('CEP: 01001-000', 'CEP:')));
  assert.strictEqual(x.status, 'nota_incompleta');
  assert(x.mensagemWhatsapp.includes('CEP'));
  assert.strictEqual((await r({ ...msg('bom dia'), remetenteId: 'b' })).status, 'nota_ignorada');
  assert((await r({ ...msg('123'), remetenteId: 'b' })).responder);
  x = await r(eu('01001-000'));
  assert(x.mensagemWhatsapp.includes('Valor por diária'), x.mensagemWhatsapp);
  assert.strictEqual((await r(eu('abc'))).status, 'nota_incompleta');
  x = await r(eu('20,00'));
  assert.strictEqual(x.status, 'nota_aguardando_sim', x.mensagemWhatsapp);
  assert(x.mensagemWhatsapp.includes('R$ 40,00'));

  // sem unidade: mostra a lista e aceita o número
  const semU = mundo(async () => ({ emitida: false }));
  let y = await conduzirNota(eu(pedido.replace('HOTEL: ÍBIS STYLES\n', '')), semU.deps);
  assert(y.mensagemWhatsapp.includes('Qual a unidade') && y.mensagemWhatsapp.includes('4 - Hotel Ibis Styles'), y.mensagemWhatsapp);
  y = await conduzirNota(eu('4'), semU.deps);
  assert.strictEqual(y.status, 'nota_aguardando_sim', y.mensagemWhatsapp);
  assert(y.mensagemWhatsapp.includes('Hotel Ibis Styles'));

  // nunca fica mudo
  const vazio = mundo(async () => ({ emitida: false }));
  const diz = (m) => conduzirNota(m, vazio.deps);
  for (const [m, status] of [
    [msg('me faz uma nota do cliente de ontem'), 'nota_instrucoes'],
    [msg('sim', 'sim'), 'nota_sem_pedido'],
    [{ tipo: 'imagem', grupoId: 'g@g.us' }, 'nota_nao_texto'],
    [eu('Nome: Cliente de Teste\nHotel Ibis Styles'), 'nota_incompleta'],
  ]) {
    const z = await diz(m);
    assert.strictEqual(z.status, status, z.mensagemWhatsapp);
    assert(z.responder);
  }
  // correção com dois campos junta ao pedido em aberto
  const z = await diz(eu('CPF 529.982.247-25\nPlaca ABC1D23'));
  assert.strictEqual(z.status, 'nota_incompleta');
  assert(!z.mensagemWhatsapp.includes('Nome'), z.mensagemWhatsapp);

  console.log('OK — grupo de notas');
})().catch((e) => { console.error(e); process.exit(1); });
