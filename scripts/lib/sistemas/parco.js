/**
 * Adaptador da Parco (sistema de estacionamento usado em Sorocaba).
 *
 * ESTE ARQUIVO É UM ESQUELETO. Nada da Parco foi levantado ainda — não há
 * URL, tela, API nem credencial documentadas. Cada função abaixo falha de
 * propósito com uma mensagem clara, para que um pátio marcado com
 * `"sistema": "parco"` nunca caia por acidente no fluxo do ValidPark (que
 * tentaria usar seletores de outro site e poderia validar ticket errado).
 *
 * O que falta para implementar: docs/parco-sorocaba.md, seção "O que preciso
 * da Parco".
 *
 * Contrato que o adaptador precisa cumprir (espelha o que o ValidPark faz em
 * scripts/lib/hangar.js, validate-ticket.js e consultar-ticket.js):
 *   login(page, hangar)                  -> entra na conta do pátio
 *   consultarTicket(page, hangar, nº)    -> { jaValidado, ativo, entrada, tolerancia }
 *   validarTicket(page, hangar, params)  -> valida/estende tolerância
 *   vagas(page, hangar)                  -> { total, disponiveis }
 * Se a Parco tiver API HTTP, `page` pode ser ignorado e usar fetch direto —
 * é mais rápido e mais barato que abrir o Chromium.
 */

class SistemaNaoImplementado extends Error {
  constructor(operacao) {
    super(`Integração com a Parco ainda não implementada (${operacao}). Ver docs/parco-sorocaba.md.`);
    this.name = 'SistemaNaoImplementado';
    this.status = 'sistema_nao_implementado';
  }
}

async function login() { throw new SistemaNaoImplementado('login'); }
async function consultarTicket() { throw new SistemaNaoImplementado('consultarTicket'); }
async function validarTicket() { throw new SistemaNaoImplementado('validarTicket'); }
async function vagas() { throw new SistemaNaoImplementado('vagas'); }

module.exports = { login, consultarTicket, validarTicket, vagas, SistemaNaoImplementado };
