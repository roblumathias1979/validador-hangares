#!/usr/bin/env node
/** Leitura do pedido de nota fiscal. Dados fictícios; não grava nada. */
const assert = require('assert');
const { ehPedidoDeNota, lerPedidoNota, montarResumo } = require('../scripts/lib/pedido-nota');

const hoje = new Date('2026-12-22T12:00:00Z');
const base = `*Dados necessários para solicitação de Nota Fiscal:*

NOME / RAZÃO SOCIAL: Cliente de Teste
CPF / CNPJ: 529.982.247-25
ENDEREÇO: rua Exemplo 100
CEP: 01001-000
TELEFONE: 11-900000000
EMAIL: teste@example.com
HOTEL: ÍBIS STYLES
QUANTIDADE DE DIARIAS: 2
VALOR POR DIARIA: RS 20,00
DATA DO CHECKIN: 20/12
DATA DO CHECKOUT: 22/12
PLACA DO VEICULO: ABC1D23
MODELO DO VEICULO: Fiat Mobi`;
const ler = (t, dia = hoje) => lerPedidoNota(t, { hoje: dia });

assert(ehPedidoDeNota(base));
assert(!ehPedidoDeNota('status'));

const r = ler(base);
assert(r.ok, JSON.stringify(r.problemas));
assert.strictEqual(r.pedido.unidadeId, 'hotel-ibis-styles');
assert.strictEqual(r.pedido.total, 40);
assert.strictEqual(r.pedido.checkin, '2026-12-20');
assert(montarResumo(r.pedido).includes('R$ 40,00'));

// virada de ano
const virada = ler(base.replace('20/12', '30/12').replace('22/12', '01/01'), new Date('2027-01-02T12:00:00Z'));
assert(virada.ok, JSON.stringify(virada.problemas));
assert.strictEqual(virada.pedido.checkin, '2026-12-30');

const erro = (de, para, trecho) => {
  const x = ler(base.replace(de, para));
  assert(!x.ok && x.problemas.some((p) => p.includes(trecho)), `${trecho}: ${JSON.stringify(x)}`);
};
erro('247-25', '247-26', 'CPF/CNPJ');
erro('DIARIAS: 2', 'DIARIAS: 3', 'não batem');
erro('ÍBIS STYLES', 'Hotel Desconhecido', 'Unidade não reconhecida');
erro('CEP: 01001-000', 'CEP:', 'Falta: CEP');
erro('20/12', '31/02', 'check-in inválida');

// formato solto, sem dois-pontos (como chega no grupo)
const solto = `Nome: Cliente de Teste
CPF 529.982.247-25
Rua Exemplo 100 Campinas-SP
CEP 13100-453
19 -900000000
E-mail teste@example.com
Hotel Nacional Inn de Poços de Caldas
4 diárias 30,00 cada
Check-in 23/12/2026 às 17:09 horas
Check-out 27/12/2026
Placa ABC 1234
Veículo Prisma preto`;
assert(ehPedidoDeNota(solto));
const s1 = ler(solto);
assert(s1.ok, JSON.stringify(s1.problemas));
assert.deepStrictEqual(
  [s1.pedido.unidadeId, s1.pedido.diarias, s1.pedido.total, s1.pedido.checkin, s1.pedido.checkout, s1.pedido.placa, s1.pedido.modelo, s1.pedido.cep],
  ['hotel-nacional-inn', 4, 120, '2026-12-23', '2026-12-27', 'ABC1234', 'Prisma preto', '13100453'],
);

console.log('OK — pedido de nota');
