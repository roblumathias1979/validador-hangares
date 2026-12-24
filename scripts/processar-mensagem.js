#!/usr/bin/env node
// Uso: node scripts/processar-mensagem.js <payloadBase64> [--enviar]
//
// Recebe o corpo do webhook da Evolution API (o evento messages.upsert,
// codificado em base64 para não sofrer com escape de JSON no shell) e conduz
// o fluxo inteiro: interpreta a mensagem, identifica o hangar pelo grupo,
// baixa a foto, lê o ticket por OCR, consulta e, se for o caso, valida.
//
// POR QUE UM SCRIPT SÓ, E NÃO VÁRIOS NÓS DO n8n
// Os nós de código do n8n rodam em sandbox e não conseguem importar os
// arquivos deste projeto. Espalhar a lógica por lá obrigaria a COPIAR funções
// como interpretarMensagem() para dentro do workflow — a mesma duplicação que
// manteve a tabela GRUPO_PARA_HANGAR fora de sincronia com config/hangares.json
// e deixou produção quebrada por semanas. Aqui o n8n é um cano fino: recebe o
// webhook, chama este script, e pronto. Toda a lógica fica em código
// versionado e testável.
//
// A imagem nunca toca o disco: vem da Evolution em base64 e segue direto para
// o OCR em memória. Foto de cliente é dado pessoal, e arquivo temporário tem o
// hábito de sobrar quando algo falha no meio.
//
// Sem --enviar o script apenas devolve o json com a resposta calculada, sem
// mandar nada para o WhatsApp. É assim que dá para testar o fluxo inteiro sem
// escrever numa conversa real.

const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

require('dotenv').config({ path: path.join(__dirname, '..', '.env'), override: true });

const { carregarConfig, buscarHangarPorGrupo } = require('./lib/hangar');
const { comTrava, comTravaAsync, lerJson, salvarAtomico } = require('./lib/trava-arquivo');
const { destinosAdmin } = require('./lib/admins');
const { interpretarMensagem, extrairPlaca, interpretarEscolhaPatio, interpretarComandoContingencia, interpretarComandoFaturamento, interpretarComandoAntifraude, interpretarConsultaAntifraude, interpretarConsultaTicket, interpretarPedidoConsultaTicketFoto, interpretarComandoFotosPatio, interpretarPedidoPendencias, interpretarPedidoAjuda, interpretarHorario, interpretarComandoAgendar, interpretarPedidoAgendamentos, interpretarResposta, interpretarComandoCriarPatio, interpretarComandoAdicionarCota, interpretarPedidoRelatorioCota, formatarTelefone, interpretarPedidoCotaDisponivel, interpretarComandoBroadcast, interpretarPedidoDiagnostico, interpretarPedidoRecargaAnthropic, interpretarPedidoConserto, interpretarPedidoReiniciar, interpretarPedidoAtualizar, interpretarCreditoAws, interpretarPedidoInvestigar, interpretarPedidoMovimentacao, normalizar } = require('./lib/whatsapp');
// O cliente da Evolution vive em lib/evolution.js: o painel também precisa
// mandar mensagem, e duas cópias do mesmo cliente divergiriam — inclusive no
// `Connection: close`, que existe por um bug real de socket reaproveitado.
const { chamarEvolution, enviarTexto, enviarImagem, enviarDocumento } = require('./lib/evolution');
const { gerarPdfMovimentacao } = require('./lib/pdf-movimentacao');
const { avaliarLocal } = require('./lib/conferir-local');
const pendencias = require('./lib/pendencias');
const registro = require('./lib/registro');
const avisoPatio = require('./lib/aviso-patio');
const fotosUsadas = require('./lib/fotos-usadas');
const cotaMensal = require('./lib/cota-mensal');
const cotaForaPrazo = require('./lib/cota-fora-prazo');
const filaValidacoes = require('./lib/validacoes-pendentes');
const filaConsultas = require('./lib/consultas-pendentes');
const filaFaturamentos = require('./lib/faturamentos-pendentes');
const { calcularValorPermanencia, formatarReais } = require('./lib/precos');
const asaas = require('./lib/asaas');
const notaGrupo = require('./lib/nota-grupo');
const { salvarEComitar } = require('./lib/salvar-config');
const criarPatioLib = require('./lib/criar-patio');
const bloqueados = require('./lib/tickets-bloqueados');
const snapshotTechparking = require('./lib/snapshot-techparking');
const { dentroDoPrazo } = require('./validate-ticket');
const { lerTicket, lerLocal } = require('./ocr-ticket');
const { consultarPatio } = require('./consultar-patio');

const EVOLUTION_URL = process.env.EVOLUTION_URL || 'http://127.0.0.1:8080';
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || 'validador-hangares';

async function baixarImagemBase64(messageId) {
  const r = await chamarEvolution(
    `/chat/getBase64FromMediaMessage/${EVOLUTION_INSTANCE}`,
    { message: { key: { id: messageId } }, convertToMp4: false }
  );
  if (!r || !r.base64) {
    throw new Error(`Evolution não devolveu a imagem da mensagem ${messageId}.`);
  }
  return { base64: r.base64, mediaType: r.mimetype || 'image/jpeg' };
}

// Os dois scripts de ticket são CLIs com contrato de json em stdout. Chamamos
// como processo em vez de importar de propósito: é exatamente o que o n8n
// fazia antes, então o comportamento observado em produção não muda.
function rodarScript(arquivo, args) {
  const saida = execFileSync('node', [path.join(__dirname, arquivo), ...args], {
    encoding: 'utf-8',
    maxBuffer: 10 * 1024 * 1024,
  });
  const linhas = saida.trim().split('\n').filter(Boolean);
  return JSON.parse(linhas[linhas.length - 1]);
}

// Quanto o bot ESPERA o coletor validar antes de desistir e cair no aviso
// assíncrono. Com o coletor puxando a fila a cada poucos segundos, o resultado
// costuma vir bem antes disso — e aí a resposta é uma só, como no ValidPark.
const CONTINGENCIA_ESPERA_MS = Number(process.env.CONTINGENCIA_ESPERA_MS) || 25000;
const CONTINGENCIA_POLL_MS = Number(process.env.CONTINGENCIA_POLL_MS) || 1000;
const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

// Aviso de "ValidPark parece fora" quando uma validação falha por infraestrutura.
// Throttle: não repetir antes disto, senão uma queda com movimento vira enxurrada.
const AVISO_QUEDA_ARQUIVO = path.join(__dirname, '..', 'data', 'aviso-queda-validpark.json');
const AVISO_QUEDA_MIN_MS = Number(process.env.AVISO_QUEDA_MIN_MS) || 15 * 60 * 1000;

// Status do validate-ticket que indicam o SITE fora (não recusa legítima).
// 'indeterminado' = login/resultado não confirmados; 'erro' = exceção (rede,
// navegador, timeout). Recusas reais (sem_vagas, já utilizado, prazo) ficam de
// fora de propósito, para o aviso não disparar à toa.
const STATUS_QUEDA = new Set(['indeterminado', 'erro']);

/**
 * Cutuca a administração quando o ValidPark parece fora — o "empurrão" para
 * ligar a contingência. Não liga nada sozinho: só avisa, e com trava de tempo
 * para não repetir. Silencioso se a contingência já está ligada (nada a avisar).
 */
async function avisarQuedaValidPark(motivo) {
  try {
    const estado = lerJson(AVISO_QUEDA_ARQUIVO, {});
    if (estado.ultimoEm && Date.now() - new Date(estado.ultimoEm).getTime() < AVISO_QUEDA_MIN_MS) return;
    const config = carregarConfig();
    if ((config.contingenciaValidPark || {}).ativo === true) return;
    const destinos = destinosAdmin(config);
    if (!destinos.length) return;
    const texto = `🔴 O ValidPark falhou numa validação agora (${motivo}) — pode estar fora do ar.\n\n`
      + 'Quer validar pelo sistema do aeroporto enquanto isso? Responda *ligar contingência*.';
    for (const d of destinos) {
      try { await enviarTexto(d, texto); } catch (e) { /* um destino falhar não impede os outros */ }
    }
    salvarAtomico(AVISO_QUEDA_ARQUIVO, { ultimoEm: new Date().toISOString(), motivo });
  } catch (e) { /* o aviso é acessório: nunca pode derrubar a resposta ao cliente */ }
}

// Dedup de mensagem repetida: o WhatsApp/Evolution às vezes entrega o MESMO
// evento duas vezes, e aí o bot processava a foto duas vezes — dois "recebi" e,
// na contingência, duas validações. Marca a id da mensagem como vista (check-and-
// set atômico) e, se já estava, manda ignorar. Janela curta: uma re-tentativa
// legítima depois disso ainda passa.
const MSG_VISTAS_ARQUIVO = path.join(__dirname, '..', 'data', 'mensagens-vistas.json');
const MSG_VISTAS_MS = 2 * 60 * 1000;
function mensagemJaVista(messageId) {
  if (!messageId) return false;
  return comTrava(MSG_VISTAS_ARQUIVO, () => {
    const vistas = lerJson(MSG_VISTAS_ARQUIVO, {});
    const agora = Date.now();
    for (const [k, t] of Object.entries(vistas)) { if (agora - t > MSG_VISTAS_MS) delete vistas[k]; }
    const repetida = Boolean(vistas[messageId]);
    vistas[messageId] = agora;
    salvarAtomico(MSG_VISTAS_ARQUIVO, vistas);
    return repetida;
  });
}

// Contingência LIGADA? Lida do arquivo a cada validação (o bot roda por
// mensagem, então não há cache a envelhecer): o painel liga/desliga e vale já.
function contingenciaLigada() {
  try {
    return carregarConfig().contingenciaValidPark?.ativo === true;
  } catch (e) {
    // Sem config não há bot; o erro aparece em outro lugar. Aqui, não contingência.
    return false;
  }
}

/**
 * Validação quando o ValidPark está fora do ar (contingência manual LIGADA).
 *
 * Em vez de abrir o site, enfileira para o coletor do aeroporto validar pelo
 * TECHPARKING, no pátio DO PRÓPRIO HANGAR (não no #1PARK) — o id vem do
 * snapshot, e assim a validação fica no nome certo, como seria no ValidPark.
 *
 * Mantém a guarda anti-fraude do pátio cheio: sem o ValidPark para contar as
 * vagas, usa a lotação do snapshot. E só valida com o snapshot FRESCO — se o
 * coletor também estiver mudo, não há como conferir vaga nem confiar no pátio,
 * então recusa honestamente em vez de validar no escuro.
 *
 * É assíncrona: o cliente ouve "validando" e a confirmação chega quando o
 * coletor reporta (o servidor avisa o grupo então, como na cota e no faturamento).
 */
async function validarPorContingencia(hangar, msg, pedido) {
  const patio = snapshotTechparking.patioDoBolsao(hangar.bolsaoTechparking);

  // Sem foto fresca do pátio não dá para validar com segurança: nem o pátio
  // (id) nem a lotação (vaga) são confiáveis. O ValidPark caiu E o coletor
  // está mudo — é o pior caso, e validar no escuro é o que o projeto evita.
  if (!patio.fresca) {
    return {
      status: 'contingencia_sem_dados', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
      mensagem: `Contingência LIGADA, mas sem snapshot fresco do pátio (${patio.existe ? `${Math.round((patio.idadeMs || 0) / 60000)}min` : 'nenhuma foto'}). Validação do ticket ${pedido.ticket} não pôde ser feita.`,
      mensagemWhatsapp: `⚠️ Estou validando pelo sistema do aeroporto (o ValidPark está em manutenção), mas não consegui confirmar o pátio agora. Nossa equipe foi avisada e vai validar o ticket ${pedido.ticket} manualmente.`,
      notificarAdmin: true, responder: true, etapa: 'contingencia',
    };
  }

  // Pátio não mapeado na foto: sem id, o coletor cairia no #1PARK e a
  // validação sairia no nome errado. Melhor parar e chamar gente.
  if (!patio.existe || patio.id == null) {
    return {
      status: 'contingencia_patio_desconhecido', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
      mensagem: `Contingência LIGADA, mas o bolsão "${hangar.bolsaoTechparking || '(vazio)'}" não casou com nenhum pátio do snapshot. Ticket ${pedido.ticket} não validado.`,
      mensagemWhatsapp: `⚠️ Estou validando pelo sistema do aeroporto, mas não localizei o pátio deste hangar. Nossa equipe foi avisada e vai validar o ticket ${pedido.ticket} manualmente.`,
      notificarAdmin: true, responder: true, etapa: 'contingencia',
    };
  }

  // Pátio cheio: mesma guarda do "sem_vagas" do ValidPark — trava e chama gente.
  if (patio.temVaga === false) {
    try {
      bloqueados.bloquear(pedido.ticket, {
        hangarId: hangar.id, hangarNome: hangar.hangar || hangar.id,
        grupoId: msg.grupoId, remetente: msg.remetente,
        vagasDisponiveis: patio.vagas != null && patio.ocupadas != null ? patio.vagas - patio.ocupadas : null,
      });
      const registro = bloqueados.estaBloqueado(pedido.ticket);
      return {
        status: 'sem_vagas', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        mensagemWhatsapp: bloqueados.mensagemParaCliente(pedido.ticket),
        mensagem: `Contingência: pátio ${patio.label} sem vaga (${patio.ocupadas}/${patio.vagas}). Ticket bloqueado.\n`
          + bloqueados.trilha(registro, { quandoLegivel }),
        notificarAdmin: true, responder: true, etapa: 'contingencia',
      };
    } catch (erro) {
      return {
        status: 'sem_vagas', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        mensagemWhatsapp: `⚠️ O pátio aparece sem vaga agora. Nossa equipe foi avisada.`,
        mensagem: `Contingência: pátio cheio, e o bloqueio falhou: ${erro.message}`,
        notificarAdmin: true, responder: true, etapa: 'contingencia',
      };
    }
  }

  // Enfileira para o coletor, no pátio do hangar, com o prazo padrão dele.
  let item;
  try {
    item = filaValidacoes.enfileirar({
      ticket: pedido.ticket, grupoId: msg.grupoId, hangarId: hangar.id,
      patioId: patio.id, patioLabel: patio.label,
      dias: hangar.diasValidacaoPadrao ?? null,
      placa: pedido.placa,
      motivo: 'contingencia',
      autorizadoPor: msg.remetente || null,
    });
  } catch (erro) {
    return {
      status: 'erro', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
      mensagem: `Contingência: falha ao enfileirar — ${erro.message}`,
      mensagemWhatsapp: `⚠️ Não consegui registrar a validação do ticket ${pedido.ticket} agora. Nossa equipe foi avisada.`,
      notificarAdmin: true, responder: true, etapa: 'contingencia',
    };
  }

  // Espera o coletor validar, para responder UMA mensagem só — como o ValidPark.
  // O coletor puxa a fila a cada poucos segundos; quase sempre o resultado vem
  // dentro desta janela. Se demorar, cai no aviso assíncrono e o servidor avisa
  // o grupo quando o resultado chegar (a reivindicação impede aviso duplicado).
  const limite = Date.now() + CONTINGENCIA_ESPERA_MS;
  while (Date.now() < limite) {
    await esperar(CONTINGENCIA_POLL_MS);
    const r = filaValidacoes.reivindicarAviso(item.id);
    if (r.pronto && r.reivindicado) {
      const ok = Boolean(r.validacao.resultado && r.validacao.resultado.ok);
      let mensagem;
      if (ok) {
        mensagem = `✅ Ticket ${pedido.ticket} validado.`;
        if (pedido.placaEhGenerica) mensagem += ` (validei com a placa padrão ${pedido.placa} porque não veio placa na foto — se precisar corrigir, fale com a administração.)`;
        if (pedido.identificacao) mensagem += `\n\n🏷️ Identificado como: *${pedido.identificacao}*`;
      } else {
        mensagem = `⚠️ Não consegui validar o ticket ${pedido.ticket} agora. Nossa equipe foi avisada.`;
      }
      return {
        status: ok ? 'validado' : 'contingencia_falhou', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        patioTechparking: patio.label,
        mensagemWhatsapp: mensagem,
        mensagem: `Contingência: ticket ${pedido.ticket} ${ok ? 'validado' : 'falhou'} no pátio ${patio.label} (id ${patio.id}).`,
        notificarAdmin: !ok, responder: true, etapa: 'contingencia',
      };
    }
    if (r.pronto && r.jaAvisado) {
      // Corrida: o servidor já avisou o grupo. Não repetir.
      return { status: 'contingencia_ja_avisada', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket, responder: false };
    }
  }

  // Demorou além da espera: confirma o recebimento e deixa o desfecho para o
  // aviso do servidor quando o coletor reportar.
  let mensagem = `✅ Recebi o ticket ${pedido.ticket}. Estou validando pelo sistema do aeroporto — aviso aqui assim que confirmar.`;
  if (pedido.placaEhGenerica) mensagem += ` (vou usar a placa padrão ${pedido.placa}; se precisar corrigir, fale com a administração.)`;
  if (pedido.identificacao) mensagem += `\n\n🏷️ Identificado como: *${pedido.identificacao}*`;
  return {
    status: 'contingencia_enfileirada', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
    patioTechparking: patio.label,
    mensagemWhatsapp: mensagem,
    mensagem: `Contingência: ticket ${pedido.ticket} enfileirado no pátio ${patio.label} (id ${patio.id}); espera esgotou, aviso virá do servidor.`,
    notificarAdmin: false, responder: true, etapa: 'contingencia',
  };
}

// Faturamento por pátio. Ausente significa LIGADO (o comportamento que já
// existia); `faturamentoDesligado: true` tira deste pátio toda oferta de
// cobrança — fora do prazo sem cota escala para a administração, e pátio
// cheio trava direto, como sem faturamento.
function faturaNestePatio(hangar) {
  return hangar.faturamentoDesligado !== true;
}

// Roda validate-ticket.js e monta a resposta. `usarCota` vem true quando o
// cliente respondeu SIM à pergunta sobre gastar uma validação fora do prazo.
async function validar(hangar, msg, pedido, usarCota, faturamento = {}) {
  // CONTINGÊNCIA: ValidPark fora do ar. A validação normal (dentro do prazo)
  // não vai ao site — vai pelo coletor, no pátio do próprio hangar. Cota
  // (usarCota) e faturamento (faturamento.autorizar) têm seus próprios caminhos
  // assíncronos e não passam por aqui, então ficam de fora da contingência.
  if (!usarCota && !faturamento.autorizar && contingenciaLigada()) {
    return await validarPorContingencia(hangar, msg, pedido);
  }

  const validacao = rodarScript('validate-ticket.js', [
    hangar.id, pedido.ticket, pedido.placa, pedido.dataEmissaoIso || '',
    '0', '0', usarCota ? 'true' : '',
    faturamento.autorizar ? 'true' : '',
    faturamento.fotoAutorizacao || '',
  ]);

  // ValidPark falhou por infraestrutura (não recusa legítima)? Marca para o
  // invólucro cutucar a administração — o "quer ligar a contingência?".
  if (STATUS_QUEDA.has(validacao.status)) {
    validacao.quedaValidPark = { motivo: validacao.status };
  }

  // Pátio cheio.
  //
  // Se não há vaga, o carro daquele ticket provavelmente não está ali. Pode ser
  // honesto — a pessoa chegou e não achou lugar — mas é também o formato exato
  // de uma fraude. Com o FATURAMENTO LIGADO, em vez de só travar, oferece
  // *faturar e validar*: o cliente manda foto autorizando, o admin aprova (é a
  // mesma conferência humana do bloqueio), sai o boleto e valida. Se o cliente
  // NÃO autorizar, aí sim trava para a administração decidir.
  if (validacao.status === 'sem_vagas' && !usarCota && !faturamento.autorizar) {
    const faturamentoLigado = String(process.env.FATURAMENTO_SIMULAR || '').toLowerCase() !== 'true'
      && faturaNestePatio(hangar);
    const horas = pedido.dataEmissaoIso ? Math.max(0, (Date.now() - Date.parse(pedido.dataEmissaoIso)) / 3600000) : 0;
    const valor = calcularValorPermanencia(horas);
    if (faturamentoLigado && valor > 0) {
      pendencias.registrar(msg.grupoId, msg.remetenteId, {
        ticket: pedido.ticket, hangarId: hangar.id, placa: pedido.placa,
        horasDecorridas: horas, valor, vagasDisponiveis: validacao.vagasDisponiveis ?? null,
        tipo: 'faturar_patio_cheio',
      });
      return {
        status: 'patio_cheio_requer_autorizacao_faturamento', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket, valor,
        mensagem: `Pátio ${hangar.hangar || hangar.id} SEM VAGA. Oferecido faturar: R$ ${formatarReais(valor)} (ticket ${pedido.ticket}).`,
        mensagemWhatsapp: `⚠️ O pátio está *sem vaga* agora.\n\n`
          + `Deseja *faturar e validar* o ticket ${pedido.ticket} para o hangar? Valor: R$ ${formatarReais(valor)}, boleto para o hangar.\n\n`
          + 'Responda *SIM* ou *NÃO*. Se NÃO, o ticket fica bloqueado para a administração decidir.',
        notificarAdmin: false, responder: true, etapa: 'oferta_faturamento_patio_cheio',
      };
    }
  }
  if (validacao.status === 'sem_vagas') {
    try {
      bloqueados.bloquear(pedido.ticket, {
        hangarId: hangar.id,
        hangarNome: hangar.hangar || hangar.id,
        grupoId: msg.grupoId,
        remetente: msg.remetente,
        vagasDisponiveis: validacao.vagasDisponiveis ?? null,
      });
      validacao.mensagemWhatsapp = bloqueados.mensagemParaCliente(pedido.ticket);
      const registro = bloqueados.estaBloqueado(pedido.ticket);
      validacao.mensagem = 'Tentativa em pátio SEM VAGAS. Ticket bloqueado em todos os pátios.\n'
        + bloqueados.trilha(registro, { quandoLegivel });
    } catch (erro) {
      // Falhar aqui não pode esconder a recusa por falta de vaga, que é a
      // informação que o cliente precisa de qualquer jeito.
      validacao.erroBloqueio = erro.message;
    }
  }

  let mensagem = validacao.mensagemWhatsapp;
  if (validacao.status === 'validado' && pedido.placaEhGenerica) {
    mensagem += ` (validei com a placa padrão ${pedido.placa} porque não veio placa na legenda da foto — se precisar corrigir, fale com a administração. Da próxima vez, escreva a placa junto ao enviar a foto.)`;
  }

  // Quanto sobrou da cota do mês, para o hangar que tem teto. Só perto do fim:
  // "restam 18 de 20" no começo do mês é ruído numa mensagem que a pessoa lê de
  // passagem, esperando apenas saber se validou. A contagem é feita DEPOIS da
  // validação para já incluir esta — dizer "restam 5" logo após gastar a
  // quinta-de-trás confundiria quem for conferir.
  if (validacao.status === 'validado') {
    mensagem += cotaMensal.notaParaCliente(cotaMensal.situacao(hangar));
    // Repetir a identificação na confirmação é o recibo de quem respondeu: dá
    // para perceber ali mesmo que saiu trocada, em vez de descobrir no relatório.
    if (pedido.identificacao) mensagem += `\n\n🏷️ Identificado como: *${pedido.identificacao}*`;
  }

  // Pergunta feita: guardar o pedido para que a resposta do cliente tenha a
  // que se referir. Sem isto, o "SIM" chegava sem contexto e o bot não fazia
  // nada — a pergunta prometia algo que o sistema não sabia completar.
  if (validacao.status === 'fora_do_prazo_requer_decisao') {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pedido, hangarId: hangar.id, tipo: 'usar_cota' });
  }

  // Cota do mês esgotada: o bot informa isso, mostra o valor e pergunta se
  // pode liberar o ticket e faturar. A pendência guarda o pedido para a
  // resposta ter a que se referir — mesma mecânica da cota.
  //
  // ⚠️ A chave do Asaas é de PRODUÇÃO (docs/perguntas-abertas.md): o boleto
  // emitido aqui é real. Por isso a autorização continua exigindo FOTO, que é
  // a evidência de quem autorizou — regra de negócio confirmada em 12/09/2026
  // e mantida de propósito. "SIM" sozinho não fatura.
  if (validacao.status === 'fora_do_prazo_requer_autorizacao_faturamento'
      || validacao.status === 'fora_do_prazo_falta_foto_autorizacao') {
    pendencias.registrar(msg.grupoId, msg.remetenteId, {
      ...pedido, hangarId: hangar.id, tipo: 'autorizar_faturamento', valor: validacao.valor,
    });
  }

  // Faltam CNPJ/razão social/email para criar o cliente no Asaas. Extrair isso
  // de texto livre de WhatsApp seria frágil, e o erro aqui emite nota para o
  // CNPJ errado — cai para uma pessoa resolver.
  if (validacao.status === 'fora_do_prazo_requer_dados_cadastrais') {
    validacao.notificarAdmin = true;
  }

  return {
    status: validacao.status,
    hangarId: hangar.id,
    grupoId: msg.grupoId,
    ticket: pedido.ticket,
    placa: pedido.placa,
    placaEhGenerica: pedido.placaEhGenerica,
    identificacao: pedido.identificacao || null,
    mensagemWhatsapp: mensagem,
    notificarAdmin: validacao.notificarAdmin === true,
    responder: true,
    etapa: usarCota ? 'validacao_com_cota' : 'validacao',
    // Leva adiante a marca de queda do ValidPark para o invólucro cutucar a
    // administração (ver avisarQuedaValidPark em processar).
    quedaValidPark: validacao.quedaValidPark || null,
  };
}

/**
 * `aoReceber` é chamado assim que sabemos que a mensagem é uma foto de ticket
 * num grupo conhecido — antes do trabalho lento (baixar a imagem, OCR, abrir o
 * navegador no ValidPark), que junto passa fácil de um minuto. Sem isso o
 * cliente fica sem retorno nenhum e reenvia a foto, o que dispara o fluxo de
 * novo em paralelo.
 *
 * Recebe uma função em vez de mandar direto daqui para processar() continuar
 * testável: sem callback, nada é enviado a ninguém.
 */
// Situações em que o cliente não tem o que fazer e alguém precisa agir. A
// lista é explícita de propósito: escalar demais vira ruído e a administração
// para de ler; escalar de menos deixa o cliente parado esperando.
//
// Ficam FORA os casos que o próprio cliente resolve — foto ilegível, número
// não encontrado, formato inválido, foto fora do local — porque para esses a
// resposta já diz o que fazer e reenviar resolve.
const STATUS_QUE_ESCALAM = new Set([
  'sem_vagas',              // pátio cheio — e trava o ticket
  'ticket_bloqueado',       // ticket travado esperando autorização
  'prazo_excedido_no_site', // ValidPark recusa por idade do ticket
  'fora_do_prazo',          // passou das horas do hangar; resolve-se à mão
  'erro_validacao',         // recusa que não soubemos classificar
  'ocr_numero_suspeito',    // número e data discordam E o site não confirma
  'ocr_indisponivel',       // API do OCR recusou (sem crédito, chave, queda): o cliente não tem o que fazer
  'valor_invalido',         // horas/dias acima do limite do slider
  'indeterminado',          // clicou em validar e o site não confirmou nada
  'erro',                   // exceção no meio do caminho
]);

/**
 * Para os casos acima: avisa o cliente de que a administração foi acionada e
 * marca o resultado para notificação. A explicação específica é mantida — o
 * cliente saber POR QUE parou evita que ele reenvie a foto várias vezes.
 */
// Estes já dizem no próprio texto que foram encaminhados — a frase padrão do
// escalonamento viraria repetição na mesma mensagem.
const NAO_REPETEM_ENCAMINHAMENTO = new Set(['sem_vagas', 'ticket_bloqueado']);

function escalar(resultado, remetente) {
  if (!STATUS_QUE_ESCALAM.has(resultado.status)) return resultado;

  const base = resultado.mensagemWhatsapp
    || '⚠️ Não consegui concluir a validação deste ticket.';
  resultado.mensagemWhatsapp = NAO_REPETEM_ENCAMINHAMENTO.has(resultado.status)
    ? base
    : `${base}\n\nJá estou encaminhando para o administrador resolver.`;
  resultado.notificarAdmin = true;
  resultado.escalado = true;
  resultado.responder = true;
  if (remetente) resultado.remetente = remetente;
  return resultado;
}

/**
 * Manda o aviso para a administração quando o resultado pede gente.
 *
 * Até 15/09/2026 isso não existia: `notificarAdmin: true` era só um campo no
 * json, e o nó "Notificar Admin" do workflow era um noOp — ou seja, os casos
 * que dependiam de uma pessoa ficavam sem pessoa nenhuma.
 *
 * O destino é `grupoAdministracao` do hangar em config/hangares.json. Aceita
 * tanto um grupo (…@g.us) quanto um número direto (…@s.whatsapp.net): o envio
 * é o mesmo, e alguns hangares podem preferir avisar uma pessoa em vez de um
 * grupo.
 */
async function avisarAdmin(hangar, resultado, aoNotificarAdmin) {
  const destino = (hangar && hangar.grupoAdministracao || '').trim();

  if (!destino) {
    // Fica registrado no json em vez de falhar em silêncio: sem isso, um
    // problema que precisa de gente desaparece sem deixar rastro.
    resultado.adminNaoConfigurado = true;
    return;
  }
  if (!aoNotificarAdmin) return;

  const linhas = [
    `⚠️ Validador — hangar ${hangar.hangar || hangar.id}`,
    `Situação: ${resultado.status}`,
    resultado.remetente ? `Cliente: ${resultado.remetente}` : null,
    resultado.ticket ? `Ticket: ${resultado.ticket}` : null,
    resultado.placa ? `Placa: ${resultado.placa}` : null,
    resultado.valor ? `Valor: R$ ${resultado.valor}` : null,
    resultado.mensagem ? `Detalhe: ${resultado.mensagem}` : null,
    `Grupo de origem: ${resultado.grupoId}`,
    // Ticket travado espera uma decisão SUA. Sem esta linha o alerta seria
    // informação, e informação sozinha deixa o cliente parado no pátio.
    resultado.status === 'sem_vagas'
      ? `\nResponda aqui *SIM* para autorizar a validação do ticket ${resultado.ticket}, ou *NÃO* para mantê-lo bloqueado.`
      : null,
  ].filter(Boolean);

  try {
    await aoNotificarAdmin(destino, linhas.join('\n'));
    resultado.adminAvisado = true;
  } catch (erro) {
    resultado.adminAvisado = false;
    resultado.erroAvisoAdmin = erro.message;
  }
}

async function processar(body, opcoes = {}) {
  const resultado = await comSerializacao(body, () => conduzir(body, opcoes));

  // interpretarMensagem é pura e barata; chamá-la de novo aqui evita ter que
  // carregar o remetente por todos os pontos de retorno de conduzir().
  const interpretada = interpretarMensagem(body);
  const quem = interpretada.remetente;
  escalar(resultado, quem);
  if (!resultado.remetente && quem) resultado.remetente = quem;
  // Telefone de quem mandou, para o relatório de cotas dizer QUEM autorizou
  // (em grupo o id vem como @lid; o número real está em participantAlt).
  if (!resultado.telefone) {
    const alvo = interpretada.remetenteTelefone
      || (String(interpretada.remetenteId || '').endsWith('@s.whatsapp.net') ? interpretada.remetenteId : null);
    if (alvo) resultado.telefone = String(alvo).replace(/@.*$/, '').replace(/\D/g, '') || null;
  }

  // Histórico do que o bot fez com o ticket. Fica aqui, no invólucro, para
  // valer para TODOS os caminhos de saída — validação, consulta, recusa,
  // faturamento — em vez de precisar lembrar de chamar em cada return.
  // Nunca lança: o ticket já pode ter sido validado, e o cliente precisa da
  // resposta mais do que nós do registro.
  registro.registrar(resultado);

  // A decisão da administração precisa CHEGAR AO GRUPO onde o cliente está
  // esperando. Sem isso, o "aguardando autorização" ficaria sem desfecho: o
  // administrador responderia no privado e a pessoa no pátio nunca saberia.
  if (resultado.avisarGrupoDeOrigem && resultado.grupoDeOrigem && opcoes.aoNotificarAdmin) {
    try {
      await opcoes.aoNotificarAdmin(resultado.grupoDeOrigem, resultado.avisarGrupoDeOrigem);
      resultado.grupoAvisado = true;
    } catch (erro) {
      // A decisão já está registrada e vale. Falhar aqui perde o aviso, não o
      // efeito — e o administrador vê na resposta que o grupo não foi avisado.
      resultado.grupoAvisado = false;
      resultado.erroAvisoGrupo = erro.message;
    }
  }

  // Aviso de pátio cheio. Usa o número que a validação ou a consulta JÁ leram —
  // sem login extra.
  //
  // Vai para o GRUPO dos clientes, por escolha do usuário em 16/09/2026: quem
  // está no grupo é quem vai chegar com o carro, e saber que o pátio está no
  // limite muda o que essa pessoa faz. Não duplicamos no privado da
  // administração para não dizer a mesma coisa em dois lugares.
  if (Number.isFinite(resultado.vagasDisponiveis)) {
    try {
      const hangarAviso = buscarHangarPorGrupo(carregarConfig(), resultado.grupoId);
      const aviso = avisoPatio.avaliar(hangarAviso, resultado.vagasDisponiveis, resultado.totalVagas);

      if (aviso) {
        resultado.avisoPatio = aviso.acao;
        if (opcoes.aoNotificarAdmin) {
          await opcoes.aoNotificarAdmin(resultado.grupoId, avisoPatio.mensagemAdmin(aviso))
            .catch(() => { resultado.avisoPatioEnviado = false; });
        }
      }

      // A nota curta na confirmação só entra quando NÃO houve alerta agora.
      // Com alerta, o grupo acabou de receber a informação completa, e repetir
      // na linha seguinte seria dizer duas vezes a mesma coisa.
      if (!aviso && resultado.mensagemWhatsapp && resultado.status === 'validado') {
        resultado.mensagemWhatsapp += avisoPatio.notaParaCliente(
          resultado.vagasDisponiveis,
          avisoPatio.limiteDe({ ...hangarAviso, totalVagas: resultado.totalVagas }),
          hangarAviso
        );
      }
    } catch (e) { /* aviso é acessório: nunca pode derrubar a resposta */ }
  }

  if (resultado.notificarAdmin) {
    // O hangar só é conhecido quando a mensagem chegou de um grupo cadastrado;
    // fora disso não há para quem avisar.
    let hangar = null;
    try {
      hangar = buscarHangarPorGrupo(carregarConfig(), resultado.grupoId);
    } catch (e) { /* grupo desconhecido: cai no adminNaoConfigurado abaixo */ }
    await avisarAdmin(hangar, resultado, opcoes.aoNotificarAdmin);
  }

  // ValidPark caiu numa validação: cutuca a administração para ligar a
  // contingência (com trava de tempo, e só se não estiver já ligada).
  if (resultado.quedaValidPark) {
    await avisarQuedaValidPark(resultado.quedaValidPark.motivo);
  }

  return resultado;
}

/**
 * Serializa o processamento por PESSOA. Duas mensagens da mesma pessoa no mesmo
 * grupo são tratadas uma de cada vez; de pessoas diferentes seguem em paralelo.
 *
 * Existe por um caso real (16/09/2026): fotos enviadas em álbum chegam com ~1
 * segundo de diferença, e cada uma leva ~10s para processar. Sem serializar, a
 * segunda foto começava antes de a primeira registrar a pendência — as duas
 * eram tratadas como ticket, e o fluxo de dois passos se perdia.
 *
 * Falhar a trava não pode impedir o atendimento: nesse caso segue sem
 * serializar, que é o comportamento de antes.
 */
async function comSerializacao(body, fn) {
  const msg = interpretarMensagem(body);
  if (msg.ignorar || !msg.grupoId || !msg.remetenteId) return fn();
  const chave = path.join(
    __dirname, '..', 'data', 'filas',
    `${msg.grupoId}-${msg.remetenteId}`.replace(/[^a-z0-9.@-]/gi, '_')
  );
  try {
    return await comTravaAsync(chave, fn);
  } catch (e) {
    return fn();
  }
}

async function conduzir(body, { aoReceber } = {}) {
  const msg = interpretarMensagem(body);

  // No grupo de notas, áudio, vídeo e arquivo também recebem resposta.
  const anexo = ((body && body.data && body.data.message) || {});
  if (msg.ignorar && msg.tipo === 'outro' && (anexo.audioMessage || anexo.videoMessage || anexo.documentMessage || anexo.documentWithCaptionMessage)
      && notaGrupo.ehGrupoDeNotas(msg.grupoId) && !mensagemJaVista(msg.messageId)) {
    return await notaGrupo.conduzirNota(msg);
  }

  if (msg.ignorar) {
    return { status: 'ignorado', motivo: msg.motivoIgnorar, grupoId: msg.grupoId, responder: false };
  }

  // Mensagem repetida (mesma id entregue duas vezes): ignora, para não processar
  // a foto duas vezes. Vem dentro da serialização por pessoa (comSerializacao),
  // então o check-and-set não corre risco de corrida com o webhook gêmeo.
  if (mensagemJaVista(msg.messageId)) {
    return { status: 'ignorado', motivo: 'mensagem repetida (mesma id)', grupoId: msg.grupoId, responder: false };
  }

  // Privado: só serve para a administração decidir sobre ticket bloqueado.
  if (msg.tipo === 'texto_privado') {
    return await responderAutorizacaoPrivada(msg);
  }

  // Grupo de notas fiscais: não é hangar nem administração.
  if (notaGrupo.ehGrupoDeNotas(msg.grupoId)) {
    return await notaGrupo.conduzirNota(msg);
  }

  // Grupo de administração: os comandos do privado valem a partir de um grupo
  // listado como admin (contingência, faturamento, ticket travado) E dá para
  // consultar qualquer pátio, nomeando o hangar. É um grupo criado só para
  // isso — por isso vai ao handler da administração, e não ao fluxo de hangar
  // (um grupo admin não é um hangar, e buscarHangarPorGrupo nem o encontraria).
  if (ehFonteAdmin(carregarConfig(), msg.grupoId)) {
    return await responderNoGrupoAdmin(msg, aoReceber);
  }

  // Vídeo só interessa ao grupo de administração (referência do pátio); em grupo
  // de hangar é ignorado, como sempre foi.
  if (msg.tipo === 'video') {
    return { status: 'ignorado', motivo: 'vídeo fora do grupo de administração', grupoId: msg.grupoId, responder: false };
  }

  const hangar = buscarHangarPorGrupo(carregarConfig(), msg.grupoId);

  // ---- pedido de situação do pátio ----
  // Vem ANTES das pendências: quem tem um ticket em aberto também pode querer
  // saber das vagas, e responder "ainda preciso da foto" a uma pergunta sobre
  // o pátio seria ignorar o que foi perguntado.
  // Liga e desliga a pergunta de identificação pelo próprio grupo.
  //
  // Quem opera o pátio está no grupo, não no painel — pedir que abra o
  // navegador para uma chave que se resolve numa frase é atrito à toa.
  //
  // QUALQUER PESSOA DO GRUPO pode. A identificação é conveniência de registro,
  // não controle antifraude: desligá-la não libera validação nenhuma. Em troca
  // da permissão aberta, toda mudança avisa a administração dizendo QUEM
  // mudou — auditoria em vez de cadeado, que é o equilíbrio certo para uma
  // chave deste peso.
  if (msg.tipo === 'texto' && msg.comandoIdentificacao !== null && msg.comandoIdentificacao !== undefined) {
    const querLigado = msg.comandoIdentificacao;
    const jaEsta = hangar.perguntarIdentificacao === true;
    if (jaEsta === querLigado) {
      return {
        status: 'identificacao_sem_mudanca', hangarId: hangar.id, grupoId: msg.grupoId,
        mensagemWhatsapp: `A pergunta de identificação já está *${querLigado ? 'ativada' : 'desativada'}* neste pátio.`,
        notificarAdmin: false, responder: true, etapa: 'comando_identificacao',
      };
    }

    const config = carregarConfig();
    config.hangares.find((h) => h.id === hangar.id).perguntarIdentificacao = querLigado;
    try {
      salvarEComitar(config, `${hangar.hangar} — identificação ${querLigado ? 'ativada' : 'desativada'} por ${msg.remetente || 'alguém do grupo'}`, 'Bot do WhatsApp');
    } catch (erro) {
      return {
        status: 'erro', hangarId: hangar.id, grupoId: msg.grupoId, mensagem: erro.message,
        mensagemWhatsapp: '⚠️ Não consegui salvar a alteração. Nossa equipe foi avisada.',
        notificarAdmin: true, responder: true, etapa: 'comando_identificacao',
      };
    }

    return {
      status: 'identificacao_alterada', hangarId: hangar.id, grupoId: msg.grupoId,
      identificacaoAtiva: querLigado,
      mensagem: `Identificação ${querLigado ? 'ATIVADA' : 'DESATIVADA'} por ${msg.remetente || 'alguém do grupo'}.`,
      mensagemWhatsapp: querLigado
        ? '✅ Pergunta de identificação *ativada*.\n\nAo mandar o ticket sem a placa na legenda, vou perguntar se você quer identificá-lo com nome, carro ou placa.'
        : '✅ Pergunta de identificação *desativada*.\n\nOs tickets passam a ser validados direto, sem a pergunta. A placa na legenda continua valendo.',
      // Mudança de configuração sempre avisa quem administra — é o que
      // sustenta deixar o comando aberto a todo o grupo.
      notificarAdmin: true, responder: true, etapa: 'comando_identificacao',
    };
  }

  // "O ticket do João foi validado?" — busca no histórico DESTE pátio.
  //
  // Vem antes do pátio e das pendências: é pergunta, não resposta, e tratá-la
  // como um "sim" solto seria gastar cota por causa de uma dúvida.
  const consultaTicket = await tratarConsultaTicket(msg, hangar, carregarConfig(), aoReceber);
  if (consultaTicket) return consultaTicket;
  if (msg.tipo === 'texto' && msg.consultaValidacao) {
    const termo = msg.consultaValidacao.termo;
    if (!termo) {
      return {
        status: 'consulta_sem_termo', hangarId: hangar.id, grupoId: msg.grupoId,
        mensagemWhatsapp: 'Posso verificar — me diga o que procurar: o *nome*, a *placa* ou o *número do ticket*.',
        notificarAdmin: false, responder: true, etapa: 'consulta_validacao',
      };
    }

    const achados = registro.procurar(hangar.id, termo);
    const validados = achados.filter((a) => a.status === 'validado');

    let texto;
    if (!achados.length) {
      texto = `Não encontrei nada com *${termo}* no histórico deste pátio.\n\n`
        + `_O histórico guarda ${registro.RETENCAO_DIAS} dias e só o que passou por aqui — validação feita à mão no site não aparece._`;
    } else if (!validados.length) {
      // Achou o ticket, mas ele não chegou a validar. Dizer "não foi validado"
      // e parar deixaria a pessoa sem saber o que houve.
      const u = achados[0];
      texto = `Encontrei *${termo}*, mas **não** foi validado.\n\n`
        + `Última tentativa: ${quandoLegivel(u.em)} — situação: ${u.status}.`;
    } else {
      texto = `✅ Sim, ${validados.length === 1 ? 'foi validado' : `foram ${validados.length} validações`}:\n\n`
        + validados.map((v) => `• ${quandoLegivel(v.em)} — ticket ${v.ticket || '—'}`
          + `${v.placa && !v.placaEhGenerica ? `, placa ${v.placa}` : ''}`
          + `${v.identificacao ? ` (${v.identificacao})` : ''}`).join('\n');
    }

    return {
      status: 'consulta_validacao', hangarId: hangar.id, grupoId: msg.grupoId,
      termo, encontrados: achados.length, validados: validados.length,
      mensagemWhatsapp: texto, notificarAdmin: false, responder: true, etapa: 'consulta_validacao',
    };
  }

  if (msg.tipo === 'texto' && msg.pedidoPatio) {
    // Pergunta GENÉRICA ("como está meu pátio") ganha menu em vez de despejo.
    //
    // A resposta completa é longa: contadores, tickets validados e a lista de
    // credenciados, que em alguns pátios passa de vinte nomes. Quem só queria
    // saber das vagas recebia tudo isso. Perguntar custa uma mensagem e devolve
    // exatamente o que foi pedido.
    //
    // Quem JÁ disse o que quer — "quais os credenciados", "os tickets
    // validados" — pula o menu: repetir a pergunta a quem já respondeu é
    // burocracia.
    if (msg.pedidoPatio === 'status') {
      pendencias.registrar(msg.grupoId, msg.remetenteId, { hangarId: hangar.id, tipo: 'escolha_patio' });
      return {
        status: 'menu_patio', hangarId: hangar.id, grupoId: msg.grupoId,
        mensagemWhatsapp: `📊 *${hangar.hangar || hangar.id}* — o que você quer ver?\n\n`
          + '*1* — Credenciados no pátio\n'
          + '*2* — Tickets validados\n'
          + '*3* — Ambos\n\n'
          + 'Responda com o número.',
        notificarAdmin: false, responder: true, etapa: 'menu_patio',
      };
    }

    if (aoReceber) {
      try { await aoReceber(msg.grupoId, '🔎 Consultando o pátio...'); } catch (e) { /* aviso é conforto */ }
    }
    const patio = await consultarPatio(hangar.id, { formato: msg.pedidoPatio });
    return {
      status: patio.status,
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      mensagemWhatsapp: patio.mensagemWhatsapp,
      notificarAdmin: patio.notificarAdmin === true,
      responder: true,
      etapa: `status_patio_${msg.pedidoPatio}`,
      vagasDisponiveis: patio.disponiveis ?? null,
      totalVagas: patio.total ?? null,
    };
  }

  // ---- entrada e saída (movimentação) dos credenciados DESTE hangar ----
  // O grupo já é o hangar. Se a pessoa já disse o NOME ("histórico do João"),
  // vai direto a ele; senão, pergunta credenciados/tudo.
  if (msg.tipo === 'texto' && interpretarPedidoMovimentacao(msg.texto)) {
    const periodo = periodoDoTexto(msg.texto);
    const nome = extrairNomeMovimentacao(msg.texto, hangar);
    if (pediuEscolherPeriodo(msg.texto, periodo)) return perguntarPeriodo(hangar, msg, nome);
    if (nome) return await executarMovimentacao(hangar, msg, 'credenciados', nome, aoReceber, periodo, pedeRelatorioPdf(msg.texto) ? 'pdf' : 'texto');
    return menuMovimentacao(hangar, msg);
  }

  // ---- resposta a uma pergunta anterior ----
  if (msg.tipo === 'texto') {
    const pendente = pendencias.buscar(msg.grupoId, msg.remetenteId);

    // Sem pendência, é conversa normal do grupo: ignorar em silêncio. O bot
    // não pode responder a toda mensagem trocada entre as pessoas ali.
    if (!pendente) {
      return { status: 'ignorado', motivo: 'texto sem pendência para esta pessoa', grupoId: msg.grupoId, responder: false };
    }

    // Placa digitada quando a pergunta em aberto era outra.
    //
    // Aconteceu no primeiro teste do VOASP (17/09/2026): o cliente mandou o
    // ticket, o bot perguntou da cota, e a placa veio em seguida como mensagem
    // separada. Ela caiu no "não entendi", e a validação seguiu sem placa.
    // Guardar a placa e repetir a pergunta aproveita o que a pessoa quis dizer,
    // em vez de descartar e pedir de novo.
    //
    // Fica de fora quando a pergunta em aberto É sobre identificação: ali a
    // placa não chegou fora de hora, ela é a resposta — "identifique com nome,
    // carro ou placa" e a pessoa mandou a placa. Tratá-la como correção faria
    // o bot repetir a pergunta que acabara de ser respondida.
    const perguntaEraIdentificacao = pendente.tipo === 'informar_identificacao' || pendente.tipo === 'quer_identificar';
    if (msg.resposta === null && pendente.tipo !== 'foto_local' && pendente.tipo !== 'vincular_veiculo' && !perguntaEraIdentificacao) {
      const placaLida = extrairPlaca(msg.texto);
      if (placaLida && placaLida !== pendente.placa) {
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pendente, placa: placaLida, placaEhGenerica: false });
        return {
          status: 'placa_anotada', hangarId: hangar.id, grupoId: msg.grupoId,
          ticket: pendente.ticket, placa: placaLida,
          mensagemWhatsapp: `Anotei a placa *${placaLida}* para o ticket ${pendente.ticket}.\n\n`
            + 'Confirma a validação? Responda *SIM* ou *NÃO*.',
          notificarAdmin: false, responder: true, etapa: 'resposta',
        };
      }
    }

    // "Posso vincular esse veículo ao ticket?": a verificação do local não concluiu e o
    // bot pede permissão para ligar o veículo da foto ao ticket. SIM -> o vínculo
    // fica e ele pede a foto mais afastada e dentro do pátio; NÃO -> volta a pedir a
    // foto do veículo certo. Só o SIM de quem mandou vale (a pendência é por pessoa).
    if (pendente.tipo === 'vincular_veiculo') {
      const { tipo: _t, hashPrimeira, placaLida, criadoEm: _c, ...resto } = pendente;
      if (msg.resposta === null) {
        const placaNova = extrairPlaca(msg.texto);
        if (placaNova) {
          // A placa que o cliente DIGITA vale mais que a lida na foto, inclusive na foto seguinte.
          pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pendente, placa: placaNova, placaEhGenerica: false, placaCorrigidaPeloCliente: true, placaLida: placaNova });
          return {
            status: 'placa_anotada', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket, placa: placaNova,
            mensagemWhatsapp: `Anotei a placa *${placaNova}*. Posso vincular esse veículo ao ticket *${pendente.ticket}*? Responda *SIM* ou *NÃO*.`,
            notificarAdmin: false, responder: true, etapa: 'vinculo_veiculo',
          };
        }
      }
      if (msg.resposta === 'sim' || msg.resposta === 'nao') {
        if (!pendencias.consumir(msg.grupoId, msg.remetenteId)) {
          return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
        }
      }
      if (msg.resposta === 'sim') {
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...resto, tipo: 'foto_local', veiculoVinculado: { hash: hashPrimeira, placaLida: placaLida || null, por: msg.remetente || null } });
        return {
          status: 'veiculo_vinculado', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Combinado: vinculei o veículo${placaLida ? ` (placa *${placaLida}*)` : ''} ao ticket *${pendente.ticket}*.\n\n`
            + 'Agora preciso da foto do veículo *mais afastado e dentro do pátio*, mostrando o entorno (piso, parede, o que aparece ao fundo).\n'
            + `⏱️ Pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos.`,
          notificarAdmin: false, responder: true, etapa: 'vinculo_veiculo',
        };
      }
      if (msg.resposta === 'nao') {
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...resto, tipo: 'foto_local' });
        return {
          status: 'veiculo_nao_vinculado', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Ok, *não* vinculei esse veículo ao ticket ${pendente.ticket}.\n\n`
            + `Se a foto era de outro carro, mande a foto do veículo certo (o pedido fica aberto por ${pendencias.VALIDADE_MS / 60000} minutos). `
            + 'Se o ticket é outro, mande a foto dele.',
          notificarAdmin: false, responder: true, etapa: 'vinculo_veiculo',
        };
      }
      return {
        status: 'vinculo_nao_entendido', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
        mensagemWhatsapp: `Posso vincular esse veículo${placaLida ? ` (placa *${placaLida}*)` : ''} ao ticket *${pendente.ticket}*? Responda *SIM* ou *NÃO*. `
          + '_Ou mande já a foto do veículo mais afastada e dentro do pátio._',
        notificarAdmin: false, responder: true, etapa: 'vinculo_veiculo',
      };
    }

    // Confirmação do veículo: "esse veículo pertence ao ticket X?". Perguntada DEPOIS
    // de a conferência de local passar e ANTES de validar. A foto do carro, no
    // grupo, se perdia entre as outras mensagens e depois ninguém sabia de qual
    // ticket ela era; a pergunta cola o número do ticket (e a placa lida) logo
    // abaixo da foto, e só o SIM de quem mandou valida. A foto só é "gasta" (par
    // com a do ticket) quando a validação sai, como antes.
    if (pendente.tipo === 'confirmar_veiculo') {
      const placaTxt = pendente.placaLida ? ` (placa *${pendente.placaLida}*)` : '';
      if (msg.resposta === 'nao') {
        if (!pendencias.consumir(msg.grupoId, msg.remetenteId)) {
          return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
        }
        // O pedido da foto do veículo volta: se foi só a foto errada, reenvia a certa.
        const { tipo: _t, hashVeiculo: _h, placaLida: _p, infoLocal: _i, criadoEm: _c, ...resto } = pendente;
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...resto, tipo: 'foto_local' });
        return {
          status: 'veiculo_nao_confere', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Ok, *não* validei o ticket ${pendente.ticket}.\n\n`
            + `Se o ticket é esse e a foto era de outro carro, mande a foto do veículo certo (o pedido fica aberto por ${pendencias.VALIDADE_MS / 60000} minutos). `
            + 'Se o ticket é outro, mande a foto dele.',
          notificarAdmin: false, responder: true, etapa: 'confirmacao_veiculo',
        };
      }
      if (msg.resposta !== 'sim') {
        return {
          status: 'confirmacao_veiculo_nao_entendida', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Esse veículo${placaTxt} pertence ao ticket *${pendente.ticket}*? Responda *SIM* para validar ou *NÃO*. `
            + '_Se a placa estiver errada, escreva a placa certa._',
          notificarAdmin: false, responder: true, etapa: 'confirmacao_veiculo',
        };
      }
      const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
      if (!pedido) {
        return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
      }
      const resultado = { ...(pedido.infoLocal || {}), ...(await validar(hangar, msg, pedido, false)), veiculoConfirmadoPor: msg.remetente || null };
      if (resultado.status === 'validado') {
        try {
          fotosUsadas.registrarPar({
            hashes: [pedido.hashTicket, pedido.hashVeiculo],
            hangarId: hangar.id, ticket: pedido.ticket, grupoId: msg.grupoId, remetente: msg.remetente, placa: pedido.placa,
          });
        } catch (e) { resultado.fotoNaoRegistrada = e.message; }
        // O aviso final repete ticket e placa: é o que prende a foto ao ticket no grupo.
        if (resultado.mensagemWhatsapp) {
          // A placa corrigida à mão vale mais que a lida; a genérica do pátio não aparece.
          const placaVisivel = (pedido.placa && pedido.placa !== (hangar.placaGenerica || 'AAA0000')) ? pedido.placa : (pedido.placaLida || null);
          resultado.mensagemWhatsapp += `\n\n🚗 Veículo${placaVisivel ? ` ${placaVisivel}` : ''} vinculado ao ticket ${pedido.ticket}.`;
        }
      }
      return resultado;
    }

    // Pendência de foto não se responde com texto: reforça o que falta em vez
    // de tratar "sim" como resposta a uma pergunta que não foi feita.
    if (pendente.tipo === 'foto_local') {
      return {
        status: 'aguardando_foto_veiculo', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
        mensagemWhatsapp: `Ainda preciso da FOTO do veículo estacionado no hangar para validar o ticket ${pendente.ticket}. Mande a foto mostrando um pouco do entorno.`,
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    const ehFaturamento = pendente.tipo === 'autorizar_faturamento';
    const ehCotaMensal = pendente.tipo === 'usar_cota_mensal';

    // Cliente desistindo do faturamento por texto (a foto é o caminho do SIM).
    if (pendente.tipo === 'faturar_fora_prazo') {
      if (msg.resposta === 'nao') {
        pendencias.descartar(msg.grupoId, msg.remetenteId);
        return {
          status: 'cancelado_pelo_cliente', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Tudo bem, não faturei o ticket ${pendente.ticket}. `
            + 'Para pagar, use o totem de autopagamento no terminal do aeroporto.',
          notificarAdmin: false, responder: true, etapa: 'resposta',
        };
      }
      return {
        status: 'faturamento_aguardando_foto', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
        mensagemWhatsapp: `Para faturar o ticket ${pendente.ticket} preciso da *FOTO* de autorização. `
          + 'Mande a foto, ou responda *NÃO* para deixar pra lá.',
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    // Pátio cheio: cliente recusou faturar → TRAVA (a guarda antifraude de
    // sempre). Foto = autorização, cai no caminho de faturamento (foto, abaixo).
    if (pendente.tipo === 'faturar_patio_cheio') {
      if (msg.resposta === 'nao') {
        pendencias.descartar(msg.grupoId, msg.remetenteId);
        try {
          bloqueados.bloquear(pendente.ticket, {
            hangarId: hangar.id, hangarNome: hangar.hangar || hangar.id,
            grupoId: msg.grupoId, remetente: msg.remetente,
            vagasDisponiveis: pendente.vagasDisponiveis ?? null,
          });
          return {
            status: 'sem_vagas', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
            mensagemWhatsapp: bloqueados.mensagemParaCliente(pendente.ticket),
            mensagem: `Cliente recusou faturar no pátio cheio. Ticket ${pendente.ticket} bloqueado.`,
            notificarAdmin: true, responder: true, etapa: 'resposta',
          };
        } catch (erro) {
          return {
            status: 'sem_vagas', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
            mensagemWhatsapp: '⚠️ O pátio está sem vaga. Nossa equipe foi avisada.',
            mensagem: `Falha ao bloquear ${pendente.ticket}: ${erro.message}`,
            notificarAdmin: true, responder: true, etapa: 'resposta',
          };
        }
      }
      // SIM não autoriza sozinho: a pendência fica de pé e a FOTO que vier
      // em seguida é a autorização (caminho de faturamento por foto, abaixo).
      if (msg.resposta === 'sim') {
        return {
          status: 'faturamento_aguardando_foto', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: 'Preciso de uma foto sua para autorizar e seguir com o faturamento.',
          notificarAdmin: false, responder: true, etapa: 'resposta',
        };
      }
      return {
        status: 'resposta_nao_entendida', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
        mensagemWhatsapp: `Não entendi. Para faturar e validar o ticket ${pendente.ticket} (pátio cheio), responda *SIM*. `
          + 'Para deixar pra lá, responda *NÃO* — aí o ticket fica bloqueado.',
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    // Decisão do cliente sobre usar a cota fora do prazo.
    if (pendente.tipo === 'usar_cota_fora_prazo') {
      if (msg.resposta === 'nao') {
        pendencias.descartar(msg.grupoId, msg.remetenteId);
        return {
          status: 'cancelado_pelo_cliente', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          // O faturamento entra aqui no próximo passo; por ora orienta ao totem.
          mensagemWhatsapp: `Tudo bem, não validei o ticket ${pendente.ticket}. `
            + 'Para pagar, use o totem de autopagamento no terminal do aeroporto.',
          notificarAdmin: false, responder: true, etapa: 'resposta',
        };
      }
      if (msg.resposta !== 'sim') {
        return {
          status: 'resposta_nao_entendida', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Não entendi. Para validar o ticket ${pendente.ticket} usando uma das validações fora do prazo, responda SIM. Para deixar pra lá, responda NÃO.`,
          notificarAdmin: false, responder: true, etapa: 'resposta',
        };
      }

      // SIM: consome a cota SOB TRAVA e enfileira a validação para o coletor.
      const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
      if (!pedido) {
        return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
      }
      const consumo = cotaForaPrazo.consumirUmaValidacao(hangar);
      if (!consumo.dentroDaCota) {
        // A cota acabou entre a pergunta e o SIM (outra pessoa gastou a última).
        // consumir já debitou, então devolve antes de recusar.
        cotaForaPrazo.devolverUmaValidacao(hangar);
        return {
          status: 'cota_esgotada', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
          mensagemWhatsapp: `A última validação fora do prazo deste pátio acabou de ser usada. `
            + 'Nossa equipe foi avisada.',
          notificarAdmin: true, responder: true, etapa: 'resposta',
        };
      }

      try {
        filaValidacoes.enfileirar({
          ticket: pedido.ticket,
          grupoId: msg.grupoId,
          hangarId: hangar.id,
          motivo: 'cota',
          autorizadoPor: msg.remetente || null,
        });
      } catch (erro) {
        // Não conseguiu enfileirar: devolve a cota, senão o cliente perde uma
        // validação por uma falha nossa.
        cotaForaPrazo.devolverUmaValidacao(hangar);
        return {
          status: 'erro', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
          mensagem: erro.message,
          mensagemWhatsapp: '⚠️ Não consegui registrar a validação agora. Nossa equipe foi avisada.',
          notificarAdmin: true, responder: true, etapa: 'resposta',
        };
      }

      const rest = cotaForaPrazo.obterRestante(hangar);
      return {
        status: 'fora_do_prazo_enfileirado', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        usouCotaForaPrazo: true,
        // A validação roda no aeroporto no próximo ciclo do coletor; o cliente
        // é avisado quando ficar pronta (o servidor avisa ao receber o
        // resultado). Aqui só confirmamos o recebimento.
        mensagemWhatsapp: `✅ Autorizado. Vou validar o ticket ${pedido.ticket} — aviso aqui assim que estiver pronto.\n\n`
          + `_(usada 1 validação fora do prazo; restam ${rest} neste mês)_`,
        notificarAdmin: false, responder: true, etapa: 'validacao_cota_fora_prazo',
      };
    }

    // Resposta ao menu do pátio: 1, 2, 3 ou a palavra.
    if (pendente.tipo === 'escolha_patio') {
      const escolha = interpretarEscolhaPatio(msg.texto);
      if (!escolha) {
        return {
          status: 'menu_patio_nao_entendido', hangarId: hangar.id, grupoId: msg.grupoId,
          mensagemWhatsapp: 'Não entendi. Responda *1* para credenciados, *2* para tickets validados ou *3* para ambos.',
          notificarAdmin: false, responder: true, etapa: 'menu_patio',
        };
      }
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      if (aoReceber) {
        try { await aoReceber(msg.grupoId, '🔎 Consultando o pátio...'); } catch (e) { /* aviso é conforto */ }
      }
      const patio = await consultarPatio(hangar.id, { formato: escolha });
      return {
        status: patio.status, hangarId: hangar.id, grupoId: msg.grupoId,
        mensagemWhatsapp: patio.mensagemWhatsapp,
        notificarAdmin: patio.notificarAdmin === true, responder: true,
        etapa: `status_patio_${escolha}`,
        vagasDisponiveis: patio.disponiveis ?? null,
        totalVagas: patio.total ?? null,
      };
    }

    // Resposta ao menu de entrada/saída: 1 (credenciados), 2 (tudo) ou nome.
    if (pendente.tipo === 'mov_escolha') {
      return await resolverMovimentacao(pendente, msg, aoReceber);
    }
    // Depois da lista: "VER MAIS" ou "PDF".
    if (pendente.tipo === 'mov_pos') {
      return await resolverPosMovimentacao(pendente, msg, aoReceber);
    }
    // Período escolhido (resposta a "qual período?").
    if (pendente.tipo === 'mov_periodo') {
      return await resolverPeriodo(pendente, msg, aoReceber);
    }

    // O texto É a identificação: nome, carro ou placa, como a pessoa quiser.
    if (pendente.tipo === 'informar_identificacao') {
      const identificacao = (msg.texto || '').trim().slice(0, 80);
      if (!identificacao) {
        return {
          status: 'identificacao_vazia', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: `Não entendi. Mande o nome do cliente, o carro ou a placa para identificar o ticket ${pendente.ticket}.`,
          notificarAdmin: false, responder: true, etapa: 'pedido_identificacao',
        };
      }
      const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
      if (!pedido) {
        return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
      }
      pedido.identificacao = identificacao;
      // Se o que a pessoa escreveu FOR uma placa, ela também vale como placa da
      // validação — "placa ABC1D23" resolve as duas coisas de uma vez, e pedir
      // de novo seria burocracia.
      const placaNoTexto = extrairPlaca(identificacao);
      if (placaNoTexto && pedido.placaEhGenerica) {
        pedido.placa = placaNoTexto;
        pedido.placaEhGenerica = false;
      }
      return await seguirAposIdentificar(hangar, msg, pedido);
    }

    // "SIM, quero identificar" — pede o texto.
    if (pendente.tipo === 'quer_identificar') {
      if (msg.resposta === 'sim') {
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pendente, tipo: 'informar_identificacao' });
        return {
          status: 'aguardando_identificacao', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pendente.ticket,
          mensagemWhatsapp: hangar.perguntarIdentificacao
            ? 'Certo. Mande o *nome do cliente*, o *carro* ou a *placa*.'
            : 'Certo. Mande a *placa* do veículo.',
          notificarAdmin: false, responder: true, etapa: 'pedido_identificacao',
        };
      }
      if (msg.resposta === 'nao') {
        const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
        if (!pedido) {
          return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
        }
        return await seguirAposIdentificar(hangar, msg, pedido);
      }
      // Texto que não é sim nem não pode MUITO BEM ser a identificação —
      // alguém que já sabe o fluxo responde "João da Silva" direto. Aproveitar
      // é melhor que exigir um SIM antes de aceitar o que já foi dito.
      const direto = (msg.texto || '').trim().slice(0, 80);
      if (direto) {
        const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
        if (!pedido) {
          return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
        }
        pedido.identificacao = direto;
        const placaNoTexto = extrairPlaca(direto);
        if (placaNoTexto && pedido.placaEhGenerica) {
          pedido.placa = placaNoTexto;
          pedido.placaEhGenerica = false;
        }
        return await seguirAposIdentificar(hangar, msg, pedido);
      }
    }

    if (msg.resposta === 'nao') {
      pendencias.descartar(msg.grupoId, msg.remetenteId);
      return {
        status: 'cancelado_pelo_cliente', hangarId: hangar.id, grupoId: msg.grupoId,
        ticket: pendente.ticket,
        mensagemWhatsapp: ehFaturamento
          ? `Tudo bem, não vou faturar nem validar o ticket ${pendente.ticket}. Se mudar de ideia, é só mandar a foto de novo.`
          : ehCotaMensal
            ? `Tudo bem, não validei o ticket ${pendente.ticket} e a cota do mês continua intacta. Se mudar de ideia, é só mandar a foto de novo.`
            : `Tudo bem, não validei o ticket ${pendente.ticket}. Se mudar de ideia, é só mandar a foto de novo.`,
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    // SIM no faturamento não basta: falta a foto de autorização. A pendência
    // fica de pé esperando a foto, senão o "sim" se perderia e o cliente
    // teria que recomeçar.
    if (msg.resposta === 'sim' && ehFaturamento) {
      return {
        status: 'fora_do_prazo_falta_foto_autorizacao', hangarId: hangar.id, grupoId: msg.grupoId,
        ticket: pendente.ticket, valor: pendente.valor,
        mensagemWhatsapp: `Para eu liberar o ticket ${pendente.ticket} e seguir com o faturamento, preciso de uma FOTO confirmando a autorização — é o registro de quem autorizou a cobrança. Pode mandar a foto aqui no grupo?`,
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    if (msg.resposta !== 'sim') {
      // Texto que não é sim nem não, com pergunta em aberto: reforça sem
      // adivinhar. Tratar "ok" ou um emoji como autorização gastaria cota do
      // hangar e ocuparia vaga sem o cliente ter dito claramente que queria.
      return {
        status: 'resposta_nao_entendida', hangarId: hangar.id, grupoId: msg.grupoId,
        ticket: pendente.ticket,
        mensagemWhatsapp: ehFaturamento
          ? `Não entendi. Para eu liberar o ticket ${pendente.ticket} e seguir com o faturamento, responda SIM. Para deixar pra lá, responda NÃO.`
          : ehCotaMensal
            ? `Não entendi. Para validar o ticket ${pendente.ticket} usando uma das validações do mês, responda SIM. Para deixar pra lá, responda NÃO.`
            : `Não entendi. Para validar o ticket ${pendente.ticket} usando uma das validações fora do prazo, responda SIM. Para deixar pra lá, responda NÃO.`,
        notificarAdmin: false, responder: true, etapa: 'resposta',
      };
    }

    // SIM: consome a pendência sob trava (duas mensagens quase simultâneas do
    // mesmo cliente não podem validar o mesmo ticket duas vezes) e valida.
    const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (!pedido) {
      return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
    }

    // SIM na cota mensal NÃO é `usarCota` — aquele parâmetro libera a validação
    // fora do prazo, que é outra coisa e cobra do hangar. Aqui o cliente só
    // autorizou gastar uma das validações do mês.
    if (ehCotaMensal) {
      // Num hangar que exige foto do veículo, autorizar a cota é o primeiro
      // passo, não o último: ainda falta a comprovação de que o carro está no
      // pátio. Hoje nenhum hangar tem cota E foto, mas deixar o caminho certo
      // custa três linhas e evita que a combinação futura valide sem conferir.
      if (hangar.exigeFotoVeiculoNoLocal) {
        pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pedido, tipo: 'foto_local' });
        return {
          status: 'aguardando_foto_veiculo', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
          mensagemWhatsapp: 'Combinado. Agora mande uma foto do veículo estacionado no hangar, '
            + 'com a placa visível e um pouco do entorno aparecendo.\n\n'
            + `⏱️ Tenho esse pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos.`,
          notificarAdmin: false, responder: true, etapa: 'pedido_foto_veiculo',
        };
      }
      return await validar(hangar, msg, pedido, false);
    }

    return await validar(hangar, msg, pedido, true);
  }

  // ---- foto chegando com pedido de foto do veículo = é a comprovação ----
  // Fluxo de dois passos dos hangares antifraude: a primeira foto traz o
  // ticket, esta traz o carro no pátio. Uma foto só não serve para as duas
  // coisas — o OCR precisa de close para ler 12 dígitos e a conferência precisa
  // de enquadramento aberto para ver piso, parede e fundo. Tentar as duas numa
  // só garante que uma sai ruim (confirmado no primeiro teste real do AIBM 2,
  // que voltou "indeterminado" por ser um close do ticket).
  const pedidoFoto = pendencias.buscar(msg.grupoId, msg.remetenteId);
  if (pedidoFoto && (pedidoFoto.tipo === 'foto_local' || pedidoFoto.tipo === 'vincular_veiculo')) {
    const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (!pedido) {
      return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
    }
    // Mandou a foto afastada sem responder "posso vincular?": a foto É a resposta.
    // O vínculo do veículo da foto anterior vale e o pedido segue como foto do veículo.
    if (pedido.tipo === 'vincular_veiculo') {
      pedido.veiculoVinculado = { hash: pedido.hashPrimeira, placaLida: pedido.placaLida || null, implicito: true };
      pedido.tipo = 'foto_local';
      delete pedido.hashPrimeira; delete pedido.placaLida;
    }
    if (aoReceber) {
      try { await aoReceber(msg.grupoId, '🔎 Recebi a foto do veículo, conferindo o local...'); } catch (e) { /* aviso é conforto */ }
    }

    const imagemVeiculo = await baixarImagemBase64(msg.messageId);

    // Foto já usada em outra validação: recusa ANTES de conferir o local.
    //
    // A conferência de local jamais pegaria isto — ela pergunta "o carro está
    // neste pátio?", e numa foto reaproveitada do próprio pátio a resposta é
    // sim. A pergunta que faltava é "esta foto é de agora?". Apareceu no AIBM 2,
    // com fotos repetidas validadas (relatado em 16/09/2026).
    //
    // Antes do modelo de propósito: reenvio não merece uma chamada paga, e a
    // resposta é a mesma de qualquer jeito.
    const reuso = fotosUsadas.jaUsada(imagemVeiculo.base64);
    if (reuso) {
      pedido.tentativasFoto = (pedido.tentativasFoto || 0) + 1;
      pendencias.registrar(msg.grupoId, msg.remetenteId, pedido);
      return {
        status: 'foto_reutilizada',
        hangarId: hangar.id,
        grupoId: msg.grupoId,
        ticket: pedido.ticket,
        fotoUsadaEm: reuso.em,
        fotoUsadaNoTicket: reuso.ticket,
        fotoUsadaNoHangar: reuso.hangarId,
        mensagem: `Foto já usada no ticket ${reuso.ticket} (${reuso.hangarId}) em ${reuso.em}.`,
        mensagemWhatsapp: fotosUsadas.mensagemRecusa(reuso, pedido.ticket),
        // Reenviar foto é sinal de fraude, não descuido de enquadramento:
        // a administração precisa saber, como no local incompatível.
        notificarAdmin: true,
        responder: true,
        etapa: 'conferencia_local',
      };
    }

    // Esta foto NÃO passa pelo OCR: não há ticket nela, e o número já veio da
    // primeira. Só o local é conferido.
    const r = await lerLocal({ base64: imagemVeiculo.base64, mediaType: imagemVeiculo.mediaType, hangar });

    // A API recusou (sem crédito, chave, queda). Não é a foto do cliente: o
    // pedido volta para a fila de pendências para ele reenviar SÓ a foto do
    // carro quando o serviço voltar, e a administração é avisada com a causa.
    if (r.status === 'ocr_indisponivel') {
      pendencias.registrar(msg.grupoId, msg.remetenteId, pedido);
      return {
        status: 'ocr_indisponivel',
        hangarId: hangar.id,
        grupoId: msg.grupoId,
        ticket: pedido.ticket,
        mensagem: r.mensagem,
        mensagemWhatsapp: r.mensagemWhatsapp,
        notificarAdmin: true,
        responder: true,
        etapa: 'conferencia_local',
      };
    }

    const local = avaliarLocal(hangar, r.local, r.localMotivo);
    const infoLocal = { local: local.local, localMotivo: local.motivo || null, cenario: r.cenario || null };

    // A placa IMPRESSA no ticket tem que bater com a placa do veículo da foto.
    // Se a foto mostra outro carro, o ticket está sendo usado para um veículo que
    // não é o dele — recusa e avisa a administração. A pendência volta inteira, e
    // a foto NÃO é queimada: quem se enganou de carro reenvia só a foto certa.
    // Se a placa não puder ser lida na foto, não há o que comparar: segue só com a
    // conferência de local, como antes.
    if (pedido.placaDoTicket && r.placa && r.placa !== pedido.placa) {
      pedido.tentativasFoto = (pedido.tentativasFoto || 0) + 1;
      pendencias.registrar(msg.grupoId, msg.remetenteId, pedido);
      return {
        ...infoLocal,
        status: 'placa_diverge_do_ticket', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        placaTicket: pedido.placa, placaFoto: r.placa,
        mensagem: `Placa do ticket ${pedido.placa} diferente da placa da foto do veículo ${r.placa}.`,
        mensagemWhatsapp: `⚠️ A placa do ticket (*${pedido.placa}*) não confere com a placa do veículo na foto (*${r.placa}*).\n\n`
          + 'Mande a foto do veículo que pertence a esse ticket. '
          + `O ticket ${pedido.ticket} continua aguardando por ${pendencias.VALIDADE_MS / 60000} minutos.`,
        notificarAdmin: true, responder: true, etapa: 'conferencia_placa',
      };
    }

    // Placa, em ordem de confiança: a lida na foto do veículo (é o próprio
    // carro, a fonte mais direta), depois a que o cliente escreveu na legenda
    // do ticket, e por fim a genérica do hangar.
    const placaFinal = pedido.placaCorrigidaPeloCliente ? pedido.placa : (r.placa || pedido.placa || hangar.placaGenerica || 'AAA0000');
    pedido.placa = placaFinal;
    pedido.placaEhGenerica = !r.placa && !pedido.placa;
    if (r.placa) infoLocal.placaLidaDaFoto = r.placa;

    // SÓ `compativel` valida.
    //
    // Antes o `indeterminado` passava, para não acusar cliente honesto por causa
    // do enquadramento. Mas isso esvaziava o controle: se a foto não confirma
    // que o carro está no local, validar é o mesmo que não ter conferência
    // nenhuma — e num hangar com histórico de fraude é justamente o contrário
    // do que se quer. Decisão do usuário em 16/09/2026.
    //
    // A pendência é REGRAVADA nos dois casos de recusa: o cliente reenvia só a
    // foto do carro, sem precisar mandar o ticket de novo. Ela vence em 5 min.
    if (local.local !== 'compativel') {
      pedido.tentativasFoto = (pedido.tentativasFoto || 0) + 1;
      const incompativel = local.local === 'incompativel';
      const base = {
        ...infoLocal,
        status: incompativel ? 'local_incompativel' : 'local_indeterminado',
        hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        // Local que CONTRADIZ a referência é sinal de fraude e precisa de gente.
        // Enquadramento ruim é só enquadramento ruim — não vale acionar ninguém.
        notificarAdmin: incompativel,
        responder: true,
        etapa: 'conferencia_local',
      };

      // Primeira vez que não dá para conferir: em vez de só pedir outra foto, pergunta
      // se pode VINCULAR este veículo ao ticket — assim a foto não se perde do ticket
      // no grupo — e, se sim, pede a foto mais afastada e dentro do pátio. O texto é
      // neutro de propósito: serve igual para "não deu para ver" e para "não parece o
      // pátio", sem acusar ninguém. (`confirmarVeiculoNoTicket: false` volta ao pedido
      // simples de outra foto.)
      if (hangar.confirmarVeiculoNoTicket !== false && !pedido.veiculoVinculado) {
        pendencias.registrar(msg.grupoId, msg.remetenteId, {
          ...pedido, tipo: 'vincular_veiculo', hashPrimeira: fotosUsadas.impressaoDigital(imagemVeiculo.base64), placaLida: r.placa || null,
        });
        return {
          ...base,
          mensagemWhatsapp: 'Não consegui conferir se o veículo está no pátio.\n\n'
            + `Posso vincular esse veículo${r.placa ? ` (placa *${r.placa}*)` : ''} ao ticket *${pedido.ticket}*? Responda *SIM* ou *NÃO*.\n\n`
            + 'Se sim, agora preciso da foto do veículo *mais afastado e dentro do pátio*, mostrando o entorno.\n'
            + `⏱️ Pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos.`,
        };
      }

      // Já vinculado (ou pátio sem a pergunta): pede outra foto, sem repetir o vínculo.
      pendencias.registrar(msg.grupoId, msg.remetenteId, pedido);
      return {
        ...base,
        mensagemWhatsapp: 'Ainda não consegui conferir se o veículo está no pátio.\n\n'
          + `${local.motivo ? `${local.motivo} ` : ''}Mande outra foto do veículo *mais afastada e dentro do pátio*, mostrando o carro e o entorno (piso, parede ou o que aparece ao fundo). `
          + `O ticket ${pedido.ticket} continua aguardando por ${pendencias.VALIDADE_MS / 60000} minutos.`,
      };
    }

    // Local compatível. Valida direto quando o vínculo é inequívoco: foi a PRIMEIRA
    // foto do carro depois do ticket, ou o cliente JÁ autorizou o vínculo ("posso
    // vincular esse veículo ao ticket?" -> SIM). Só quando a verificação não
    // concluiu antes SEM vínculo autorizado (ex.: a foto anterior foi reutilizada,
    // ou ele respondeu NÃO ao vínculo) há mais de uma foto na conversa sem amarra, e
    // aí pergunta se o veículo pertence ao ticket (ver "Confirmação do veículo",
    // mais acima). `confirmarVeiculoNoTicket: false` nunca pergunta.
    if (hangar.confirmarVeiculoNoTicket !== false && (pedido.tentativasFoto || 0) > 0 && !pedido.veiculoVinculado) {
      const hashVeiculo = fotosUsadas.impressaoDigital(imagemVeiculo.base64);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pedido, tipo: 'confirmar_veiculo', hashVeiculo, placaLida: r.placa || null, infoLocal });
      return {
        ...infoLocal,
        status: 'confirmar_veiculo_ticket', hangarId: hangar.id, grupoId: msg.grupoId, ticket: pedido.ticket,
        mensagemWhatsapp: `✅ A foto confere com o *${hangar.hangar || hangar.id}*.\n\n`
          + (r.placa ? `🚗 Placa lida: *${r.placa}*\n` : '🚗 Não consegui ler a placa nesta foto.\n')
          + `🎫 Esse veículo pertence ao ticket *${pedido.ticket}*?\n\n`
          + 'Responda *SIM* para validar ou *NÃO* para cancelar.\n'
          + `⏱️ Pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos.`,
        notificarAdmin: false, responder: true, etapa: 'confirmacao_veiculo',
      };
    }

    const resultado = { ...infoLocal, ...(await validar(hangar, msg, pedido, false)) };
    if (resultado.status === 'validado' && resultado.mensagemWhatsapp) {
      // O aviso repete ticket e placa: prende a foto do carro ao ticket na conversa.
      const placaVisivel = (pedido.placa && pedido.placa !== (hangar.placaGenerica || 'AAA0000')) ? pedido.placa : (r.placa || null);
      resultado.mensagemWhatsapp += `\n\n🚗 Veículo${placaVisivel ? ` ${placaVisivel}` : ''} vinculado ao ticket ${pedido.ticket}.`;
    }

    // Queima a foto SÓ quando validou. Registrar antes faria o cliente perder
    // uma foto boa por causa de um erro nosso — pátio cheio, site fora do ar —
    // e na tentativa seguinte ele seria acusado de reusar a própria foto.
    if (resultado.status === 'validado') {
      try {
        fotosUsadas.registrarPar({
          hashes: [pedido.hashTicket, pedido.veiculoVinculado && pedido.veiculoVinculado.hash, fotosUsadas.impressaoDigital(imagemVeiculo.base64)].filter(Boolean),
          hangarId: hangar.id,
          ticket: pedido.ticket,
          grupoId: msg.grupoId,
          remetente: msg.remetente,
          placa: placaFinal,
        });
      } catch (e) {
        // O ticket já foi validado; falhar aqui não pode desfazer isso. Perde-se
        // a proteção para ESTA foto, e só.
        resultado.fotoNaoRegistrada = e.message;
      }
    }
    return resultado;
  }

  // ---- foto chegando com faturamento pendente = é a autorização ----
  // Foto de autorização do faturamento de ticket VENCIDO. Não emite nada aqui:
  // cria o pedido e manda para o admin. O boleto só sai no aval dele.
  const ofertaFat = pendencias.buscar(msg.grupoId, msg.remetenteId);
  if (ofertaFat && (ofertaFat.tipo === 'faturar_fora_prazo' || ofertaFat.tipo === 'faturar_patio_cheio')) {
    const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (!pedido) {
      return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
    }
    const motivoFat = pedido.tipo === 'faturar_patio_cheio' ? 'patio_cheio' : 'fora_do_prazo';
    const fatPedido = filaFaturamentos.enfileirar({
      ticket: pedido.ticket,
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      valor: pedido.valor,
      horasDecorridas: pedido.horasDecorridas,
      motivo: motivoFat,
      fotoMsgId: msg.messageId,
      solicitadoPor: msg.remetente,
    });
    return {
      status: 'faturamento_aguardando_admin',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: pedido.ticket,
      valor: pedido.valor,
      // Vai ao ADMIN (notificarAdmin) com o que ele precisa para decidir.
      mensagem: `FATURAMENTO pedido — ticket ${pedido.ticket}, ${hangar.hangar || hangar.id}, R$ ${formatarReais(pedido.valor)}, `
        + `${motivoFat === 'patio_cheio' ? 'PÁTIO CHEIO' : 'fora do prazo'}, cliente ${msg.remetente || '?'}, foto de autorização recebida.\n`
        + `Responda aqui *SIM* para EMITIR O BOLETO e liberar, ou *NÃO* para recusar.`,
      mensagemWhatsapp: `Recebi sua autorização do ticket ${pedido.ticket}. `
        + 'Encaminhei à administração; assim que for aprovado, o boleto é emitido e o ticket liberado. Aviso aqui.',
      // Pedido repetido do mesmo ticket não incomoda o admin de novo.
      notificarAdmin: !fatPedido.jaExistia,
      responder: true,
      etapa: 'faturamento_aguardando_admin',
    };
  }

  // O bot acabou de pedir uma foto confirmando a autorização, então uma foto
  // desta pessoa agora é essa confirmação, não um ticket novo. Mandá-la ao
  // OCR seria errado duas vezes: não há ticket nela para ler, e o pedido
  // original (ticket, placa, data) já está guardado na pendência.
  const faturamentoPendente = pendencias.buscar(msg.grupoId, msg.remetenteId);
  if (faturamentoPendente && faturamentoPendente.tipo === 'autorizar_faturamento') {
    const pedido = pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (!pedido) {
      return { status: 'ignorado', motivo: 'pendência já consumida por outra mensagem', grupoId: msg.grupoId, responder: false };
    }
    if (aoReceber) {
      try {
        await aoReceber(msg.grupoId, '🔎 Recebi a autorização, estou liberando o ticket e gerando a cobrança...');
      } catch (erro) { /* aviso é conforto, não pode travar o fluxo */ }
    }
    // A referência da foto guardada na auditoria é o id da mensagem no
    // WhatsApp: é o que permite reencontrar quem autorizou, e quando.
    return await validar(hangar, msg, pedido, false, {
      autorizar: true,
      fotoAutorizacao: msg.messageId,
    });
  }

  // Daqui para baixo tudo é lento. Avisa que recebeu antes de começar.
  if (aoReceber) {
    try {
      await aoReceber(msg.grupoId, '🔎 Recebi seu ticket, já estou verificando...');
    } catch (erro) {
      // Falhar no aviso não pode impedir a validação: o aviso é conforto, o
      // resultado é o que importa.
    }
  }

  const imagem = await baixarImagemBase64(msg.messageId);

  // Foto de ticket já usada numa validação: recusa antes do OCR.
  //
  // O par ticket+veículo é gasto junto (ver lib/fotos-usadas.js). Aceitar de
  // volta a foto do ticket deixaria metade do par livre para reabrir um pedido
  // — e o pedido é justamente o que autoriza a foto do veículo a valer.
  const ticketReusado = fotosUsadas.jaUsada(imagem.base64);
  if (ticketReusado) {
    return {
      status: 'foto_reutilizada',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ticketReusado.ticket,
      mensagem: `Foto de ticket já usada na validação do ticket ${ticketReusado.ticket} (${ticketReusado.hangarId}) em ${ticketReusado.em}.`,
      mensagemWhatsapp: fotosUsadas.mensagemRecusa(ticketReusado, ticketReusado.ticket || 'novo'),
      notificarAdmin: true,
      responder: true,
      etapa: 'leitura_ticket',
    };
  }

  // O hangar vai junto: nos que exigem foto do veículo no local (AIBM 1 e 2),
  // a conferência do cenário é feita na mesma chamada que lê o ticket.
  const ocr = await lerTicket({ base64: imagem.base64, mediaType: imagem.mediaType, hangar });

  if (ocr.status !== 'ocr_ok') {
    return {
      status: ocr.status,
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      mensagem: ocr.mensagem,
      mensagemWhatsapp: ocr.mensagemWhatsapp,
      notificarAdmin: ocr.notificarAdmin === true,
      responder: true,
      etapa: 'leitura_ticket',
      ocr,
    };
  }

  // Placa impressa no ticket: os tickets novos já trazem. Vale como a placa da
  // legenda — que continua mandando, se a pessoa a escreveu —, então o ticket
  // já sai identificado e as perguntas de identificação/placa não são feitas.
  if (!msg.placa && ocr.placa) {
    msg.placa = ocr.placa;
    msg.placaDoTicket = true;
  }

  // Ticket travado por tentativa em pátio cheio. Vem cedo: um ticket que
  // depende de decisão humana não deve consumir OCR, navegador nem foto do
  // cliente — e muito menos validar em outro pátio enquanto espera.
  const travado = bloqueados.estaBloqueado(ocr.ticket);
  if (travado) {
    // Registra ESTA tentativa antes de montar o aviso: é ela que interessa a
    // quem decide — o ticket travou num pátio e está sendo pedido em outro.
    const comAtual = bloqueados.bloquear(ocr.ticket, {
      hangarId: hangar.id,
      hangarNome: hangar.hangar || hangar.id,
      grupoId: msg.grupoId,
      remetente: msg.remetente,
    }) || travado;

    return {
      status: 'ticket_bloqueado',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      bloqueadoEm: travado.bloqueadoEm,
      bloqueadoNoHangar: travado.hangarNome || travado.hangarId,
      tentativas: (comAtual.tentativas || []).length,
      mensagem: `Ticket travado por falta de vaga, pedido de novo agora.\n`
        + bloqueados.trilha(comAtual, { quandoLegivel })
        + `\n\nResponda SIM para liberar ou NÃO para manter bloqueado.`,
      mensagemWhatsapp: bloqueados.mensagemParaCliente(ocr.ticket),
      notificarAdmin: true,
      responder: true,
      etapa: 'ticket_bloqueado',
    };
  }

  // Ticket que JÁ FOI VALIDADO por nós, em qualquer pátio.
  //
  // Cada hangar tem seu login no ValidPark, e cada login enxerga só o próprio
  // pátio. O número do ticket, porém, é global — quem gera é o servidor central
  // do aeroporto. Então o mesmo papel vale em qualquer pátio, e nenhum dos
  // sites tem como perceber. Em 16/09/2026 o ticket 011609161628 foi validado
  // no Alljet às 19:25 e no Hangar 1 às 19:36; o carro não estava nos dois.
  //
  // Esta é a ÚNICA barreira contra isso: é o nosso histórico que sabe o que
  // aconteceu nos outros pátios. Vale antes da conferência antifraude porque o
  // problema atinge todos os hangares, inclusive os que não pedem foto — foram
  // justamente esses dois.
  const validadoAntes = registro.jaValidado(ocr.ticket);
  if (validadoAntes) {
    const outroPatio = validadoAntes.hangarId && validadoAntes.hangarId !== hangar.id;
    const quando = new Date(validadoAntes.em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' });
    return {
      status: 'ticket_ja_validado',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      validadoEm: validadoAntes.em,
      validadoNoHangar: validadoAntes.hangarId,
      mensagem: `Ticket ${ocr.ticket} já validado em ${validadoAntes.hangarId} às ${quando}`
        + `${outroPatio ? ' — PÁTIO DIFERENTE deste pedido.' : ' (mesmo pátio).'}`,
      mensagemWhatsapp: outroPatio
        ? `Esse ticket já foi validado em outro pátio, em ${quando}. `
          + 'Um ticket vale para um pátio só. Nossa equipe foi avisada — se houver engano, ela resolve.'
        : `Esse ticket já foi validado em ${quando}. Não é preciso validar de novo. `
          + 'Se precisar estender o prazo, fale com a administração.',
      // Avisa nos DOIS casos (escolha do usuário em 16/09/2026). A ideia
      // anterior era poupar o administrador da repetição no mesmo pátio, por
      // ser quase sempre reenvio por engano — mas quem decide o que é engano é
      // quem conhece o pátio, e ticket validado duas vezes é dinheiro em jogo
      // nas duas formas. O texto do `mensagem` diz qual dos dois casos é, então
      // dá para distinguir num relance sem precisar de dois tratamentos.
      notificarAdmin: true,
      responder: true,
      etapa: 'conferencia_duplicidade',
    };
  }

  // Ticket fora do prazo (>2h): oferece a cota, se o hangar tiver.
  //
  // Vem depois de "já validado" (não faz sentido gastar cota num ticket que já
  // foi usado) e antes do resto. A validação de vencido roda no COLETOR, sob o
  // pátio #1PARK — o ValidPark recusa vencido. Aqui o bot só DECIDE: havendo
  // cota, pergunta ao cliente; ele aceitando, a validação é enfileirada e a
  // cota descontada. Sem cota, o caminho é o faturamento (a montar) — por ora,
  // escala para a administração.
  const prazo = dentroDoPrazo(hangar, ocr.dataEmissaoIso);
  if (prazo.ok === false) {
    const restanteForaPrazo = cotaForaPrazo.obterRestante(hangar);
    if (restanteForaPrazo > 0) {
      pendencias.registrar(msg.grupoId, msg.remetenteId, {
        ticket: ocr.ticket,
        hangarId: hangar.id,
        horasDecorridas: prazo.horasDecorridas,
        tipo: 'usar_cota_fora_prazo',
      });
      return {
        status: 'fora_do_prazo_requer_decisao',
        hangarId: hangar.id,
        grupoId: msg.grupoId,
        ticket: ocr.ticket,
        cotaRestante: restanteForaPrazo,
        mensagemWhatsapp: `⚠️ O ticket ${ocr.ticket} está fora do prazo de ${hangar.prazoValidacaoHoras}h `
          + `(emitido há ${prazo.horasDecorridas.toFixed(1)}h).\n\n`
          + `Este pátio tem *${restanteForaPrazo}* validação(ões) fora do prazo neste mês. `
          + 'Quer usar *1* para validar mesmo assim? Responda *SIM* ou *NÃO*.',
        notificarAdmin: false,
        responder: true,
        etapa: 'decisao_cota_fora_prazo',
      };
    }
    // Pátio com faturamento desligado: não oferece cobrança. Volta ao que era
    // antes do faturamento existir — o cliente tem resposta e a administração
    // é avisada para resolver à mão.
    if (!faturaNestePatio(hangar)) {
      return {
        status: 'fora_do_prazo',
        hangarId: hangar.id,
        grupoId: msg.grupoId,
        ticket: ocr.ticket,
        horasDecorridas: prazo.horasDecorridas,
        mensagem: `Ticket há ${prazo.horasDecorridas.toFixed(1)}h, acima de ${hangar.prazoValidacaoHoras}h, sem cota fora do prazo neste pátio (faturamento desligado).`,
        mensagemWhatsapp: `⚠️ O ticket ${ocr.ticket} está fora do prazo e este pátio não tem cota disponível no momento. `
          + 'Nossa equipe foi avisada e vai verificar.',
        notificarAdmin: true,
        responder: true,
        etapa: 'conferencia_prazo',
      };
    }
    // Sem cota: oferece FATURAR. O boleto é real (Asaas produção) e só sai depois
    // do aval do admin — mas isso é lá na frente. Aqui o bot informa o valor e
    // pede a FOTO de autorização, que é o registro de quem mandou cobrar.
    const valorFaturar = calcularValorPermanencia(prazo.horasDecorridas);
    pendencias.registrar(msg.grupoId, msg.remetenteId, {
      ticket: ocr.ticket,
      hangarId: hangar.id,
      horasDecorridas: prazo.horasDecorridas,
      valor: valorFaturar,
      tipo: 'faturar_fora_prazo',
    });
    return {
      status: 'fora_do_prazo_requer_autorizacao_faturamento',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      valor: valorFaturar,
      mensagem: `Ticket há ${prazo.horasDecorridas.toFixed(1)}h, sem cota fora do prazo. Faturamento oferecido: R$ ${formatarReais(valorFaturar)}.`,
      mensagemWhatsapp: `⚠️ O ticket ${ocr.ticket} está fora do prazo de ${hangar.prazoValidacaoHoras}h e este pátio não tem cota disponível.\n\n`
        + `Dá para *faturar e liberar*: R$ ${formatarReais(valorFaturar)}, boleto para o hangar.\n\n`
        + 'Para autorizar, mande uma *FOTO* confirmando (registro de quem autorizou a cobrança). '
        + 'Ou responda *NÃO* para deixar pra lá.',
      notificarAdmin: false,
      responder: true,
      etapa: 'oferta_faturamento',
    };
  }

  // Teto mensal de validações, para hangares com cota contratada (hoje só o
  // VOASP, com 20 por mês). Vale antes de qualquer trabalho caro: não faz
  // sentido pedir foto do veículo e abrir navegador para um ticket que a cota
  // já não permite validar.
  //
  // A renovação é automática porque a contagem é por mês de calendário — não
  // existe contador a zerar, o mês simplesmente vira. Em horário de São Paulo,
  // não no do servidor: ver a nota de fuso em lib/cota-mensal.js.
  const cota = cotaMensal.situacao(hangar);
  if (cota.esgotada) {
    return {
      status: 'cota_mensal_esgotada',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      cotaLimite: cota.limite,
      cotaUsadas: cota.usadas,
      mensagem: `Cota mensal esgotada: ${cota.usadas} de ${cota.limite} validações em ${cota.mes}.`,
      mensagemWhatsapp: cotaMensal.mensagemEsgotada(hangar, cota),
      // Precisa de gente: a cota é regra comercial, e só a administração pode
      // decidir se libera uma exceção ou se o mês acabou mesmo.
      notificarAdmin: true,
      responder: true,
      etapa: 'cota_mensal',
    };
  }

  // Cota mensal disponível: PERGUNTA antes de gastar.
  //
  // Pedido do usuário em 16/09/2026. A cota é do hangar, não do bot: cada
  // validação consome uma das 20 do mês, e quem manda o ticket pode não ser
  // quem decide se aquele carro merece gastar uma. Validar direto tiraria essa
  // escolha de quem paga a conta.
  //
  // Mesma mecânica da cota fora do prazo, para o cliente encontrar o
  // comportamento que já conhece: pergunta, guarda o pedido, e só age no SIM.
  // "Quer identificar este ticket?" — nome do cliente, carro ou placa.
  //
  // A identificação é do HANGAR, não do ValidPark: o site só aceita placa no
  // formato dele, então um nome ou um modelo de carro não teriam onde caber
  // lá. Ela fica no nosso histórico, que é onde alguém vai procurar depois
  // para saber de quem era aquele ticket.
  //
  // É pergunta de sim/não antes do texto livre porque a maior parte das
  // validações não precisa disso, e obrigar todo mundo a digitar algo para
  // validar um ticket seria pedágio.
  // Quem já mandou a placa na legenda da foto NÃO é perguntado: o ticket já
  // está identificado, e a placa vira a identificação. Perguntar de novo seria
  // pedir o que a pessoa acabou de dar — e é o fluxo que o grupo do Solojet já
  // usava antes da pergunta existir (foto + "FLI8888" na legenda).
  // Sem placa (nem na legenda, nem impressa no ticket), o cliente é perguntado
  // se quer validar informando a placa — em TODOS os pátios, não só nos que têm
  // a pergunta de identificação ligada. Pedido do usuário em 03/12/2026. Fica de
  // fora o antifraude (a placa sai da foto do veículo) e quem tiver
  // `perguntarPlaca: false` no config.
  const perguntaPlaca = !msg.placa && !hangar.exigeFotoVeiculoNoLocal && hangar.perguntarPlaca !== false;
  if ((hangar.perguntarIdentificacao && !msg.placa) || perguntaPlaca) {
    pendencias.registrar(msg.grupoId, msg.remetenteId, {
      ticket: ocr.ticket,
      placa: msg.placa || null,
      placaEhGenerica: !msg.placa,
      dataEmissaoIso: ocr.dataEmissaoIso,
      hangarId: hangar.id,
      tipo: 'quer_identificar',
      hashTicket: fotosUsadas.impressaoDigital(imagem.base64),
    });
    return {
      status: 'requer_decisao_identificacao',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      mensagemWhatsapp: `Recebi o ticket ${ocr.ticket}.\n\n`
        + (hangar.perguntarIdentificacao
          ? 'Você quer identificar esse ticket com nome de cliente, carro ou placa? Responda *SIM* ou *NÃO*.'
          : 'Esse ticket não traz a placa do veículo. Quer validar informando a placa? Responda *SIM* ou *NÃO* '
            + '(se não, valido com a placa padrão).'),
      notificarAdmin: false,
      responder: true,
      etapa: 'decisao_identificacao',
    };
  }

  const comCota = perguntarCotaSePreciso(hangar, msg, {
    ticket: ocr.ticket,
    // Placa da legenda também identifica o ticket, nos pátios que perguntam.
    // Sem isto, o atalho de mandar tudo numa mensagem só deixaria o histórico
    // sem identificação — justamente quem foi mais explícito ficaria de fora.
    identificacao: (hangar.perguntarIdentificacao && msg.placa) ? msg.placa : null,
    // A placa genérica precisa ser resolvida AQUI, não lá na frente. Era o bug
    // do primeiro teste do VOASP (17/09/2026): a pendência guardava null, o SIM
    // validava com null, e o ValidPark devolvia "Digite a placa do veiculo
    // corretamente". O caminho sem cota sempre aplicou essa mesma cadeia — foi
    // a pergunta da cota que passou por fora dela.
    placa: msg.placa || hangar.placaGenerica || 'AAA0000',
    placaEhGenerica: !msg.placa,
    dataEmissaoIso: ocr.dataEmissaoIso,
    hangarId: hangar.id,
    hashTicket: fotosUsadas.impressaoDigital(imagem.base64),
  });
  if (comCota) return comCota;

  // Hangar antifraude: CONSULTA primeiro, pede a foto depois.
  //
  // A ordem importa. Pedir a foto do carro antes de saber se o ticket serve
  // faria o cliente ir até o veículo, fotografar e voltar — para só então
  // ouvir que o ticket já tinha sido usado ou está fora do prazo. Conferir
  // antes custa uma consulta barata e evita esse trabalho perdido.
  if (hangar.exigeFotoVeiculoNoLocal) {
    const previa = rodarScript('consultar-ticket.js', [hangar.id, ocr.ticket]);

    // Aproveita a consulta que acabou de acontecer para resolver a divergência
    // entre número e data impressa, quando houver.
    const suspeito = suspeitaDeNumeroTrocado(hangar, msg, ocr, previa);
    if (suspeito) return suspeito;

    const naoServe = previa.status !== 'consulta_ok' || previa.jaValidado === true;
    if (naoServe) {
      return {
        status: previa.status,
        hangarId: hangar.id,
        grupoId: msg.grupoId,
        ticket: ocr.ticket,
        // O motivo TÉCNICO da falha vem junto. Sem ele, um erro na consulta
        // chegava ao log do n8n e ao administrador como "não conseguimos
        // consultar" e nada mais — sem timeout, sem seletor, sem nome de
        // exceção. Aconteceu em 16/09/2026 no AIBM 1: para descobrir a causa
        // foi preciso rodar o script à mão, e aí já não reproduzia.
        mensagem: previa.mensagem || null,
        mensagemWhatsapp: previa.mensagemWhatsapp,
        notificarAdmin: previa.notificarAdmin === true,
        responder: true,
        etapa: 'consulta',
      };
    }

    pendencias.registrar(msg.grupoId, msg.remetenteId, {
      ticket: ocr.ticket,
      placa: msg.placa || null,       // da legenda, se veio; senão a foto do carro decide
      placaEhGenerica: !msg.placa,
      placaDoTicket: msg.placaDoTicket === true,   // confere com a placa da foto do veículo
      dataEmissaoIso: ocr.dataEmissaoIso,
      hangarId: hangar.id,
      tipo: 'foto_local',
      // A impressão digital da foto do ticket viaja com o pedido para ser
      // gasta JUNTO com a do veículo quando a validação sair. É isto que
      // agrupa as duas: uma validação, um par, nenhuma das duas reaproveitável.
      hashTicket: fotosUsadas.impressaoDigital(imagem.base64),
    });
    return {
      status: 'aguardando_foto_veiculo',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      // O prazo vai na mensagem: sem ele a expiração chega como surpresa, e a
      // pessoa descobre que perdeu a vez só quando manda a foto.
      mensagemWhatsapp: `Recebi seu ticket ${ocr.ticket} e verifiquei que ele pode ser validado. `
        + 'Agora mande uma foto do veículo estacionado no hangar, com a placa visível e um pouco do entorno aparecendo. '
        + 'Vou usar a placa da foto para preencher a validação.\n\n'
        + `⏱️ Tenho esse pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos. `
        + 'Passando disso, é só mandar a foto do ticket de novo.',
      notificarAdmin: false,
      responder: true,
      etapa: 'pedido_foto_veiculo',
    };
  }

  // Conferência de local, antes de qualquer coisa que tenha efeito. Só vale
  // para hangares com exigeFotoVeiculoNoLocal (AIBM 1 e 2): é o requisito
  // antifraude do pátio com histórico de problema.
  //
  // Até 15/09/2026 o módulo conferir-local.js existia, testado, e não era
  // chamado por lugar nenhum — o config dizia que a checagem era obrigatória e
  // o código validava sem fazê-la, em silêncio.
  //
  // Só `incompativel` bloqueia. `indeterminado` passa com aviso: num close do
  // carro aparece apenas um pedaço de asfalto ou de parede branca, que existe
  // no aeroporto inteiro, e travar por isso acusaria de fraude cliente
  // honesto por causa do enquadramento da foto.
  const local = avaliarLocal(hangar, ocr.local, ocr.localMotivo);

  // O veredito viaja junto do resultado mesmo quando NÃO bloqueia. Antes ele só
  // aparecia no caminho de bloqueio, e um "indeterminado" ficava invisível —
  // indistinguível de "a conferência não rodou". Para um controle antifraude
  // isso é grave: quem olha depois não sabe se houve checagem.
  const infoLocal = local.aplicavel
    ? { local: local.local, localMotivo: local.motivo || null, cenario: ocr.cenario || null }
    : {};

  if (local.bloqueia) {
    return {
      status: 'local_incompativel',
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      local: local.local,
      localMotivo: local.motivo,
      cenario: ocr.cenario || null,
      mensagemWhatsapp: local.mensagemWhatsapp,
      notificarAdmin: local.notificarAdmin === true,
      responder: true,
      etapa: 'conferencia_local',
    };
  }

  // Consulta primeiro, sempre. Além de ser barata e sem efeito colateral, ela
  // evita tentar validar um ticket que já foi usado — o que gastaria uma
  // abertura de navegador e, fora do prazo, uma validação da cota do hangar.
  //
  // Na CONTINGÊNCIA essa consulta ao vivo não roda: ela também é no ValidPark,
  // que é justamente o que caiu. O já-validado que conhecemos (nosso histórico)
  // já foi conferido acima; perde-se só a checagem contra uma validação feita
  // direto no balcão. Reenfileirar um ticket já validado no coletor apenas
  // re-estende a tolerância no mesmo pátio — não cobra de novo —, então o risco
  // é aceitável durante uma queda. A validação segue para validarPorContingencia.
  const consulta = contingenciaLigada()
    ? { status: 'consulta_ok', jaValidado: false }
    : rodarScript('consultar-ticket.js', [hangar.id, ocr.ticket]);

  const suspeito = suspeitaDeNumeroTrocado(hangar, msg, ocr, consulta);
  if (suspeito) return suspeito;

  const jaResolvido =
    consulta.status !== 'consulta_ok' || consulta.jaValidado === true;

  if (jaResolvido) {
    return {
      ...infoLocal,
      status: consulta.status,
      hangarId: hangar.id,
      grupoId: msg.grupoId,
      ticket: ocr.ticket,
      mensagemWhatsapp: consulta.mensagemWhatsapp,
      notificarAdmin: consulta.notificarAdmin === true,
      responder: true,
      etapa: 'consulta',
    };
  }

  // Placa: vem da legenda da foto; sem ela, a genérica do hangar. Decisão do
  // usuário em 15/09/2026 — o cliente é avisado quando a genérica for usada,
  // para poder corrigir com a administração.
  const placa = msg.placa || hangar.placaGenerica || 'AAA0000';

  return {
    ...infoLocal,
    ...(await validar(hangar, msg, {
      ticket: ocr.ticket,
      placa,
      placaEhGenerica: !msg.placa,
      // Mesma regra do caminho com cota: a placa da legenda identifica o
      // ticket nos pátios que perguntam.
      identificacao: (hangar.perguntarIdentificacao && msg.placa) ? msg.placa : null,
      dataEmissaoIso: ocr.dataEmissaoIso,
    }, false)),
  };
}

/**
 * Resposta da administração, em conversa privada, sobre ticket bloqueado.
 *
 * Existe porque o aviso de bloqueio chega no privado de quem decide, e mandar
 * essa pessoa abrir o painel para digitar um "sim" é atrito no pior momento —
 * tem cliente parado no pátio esperando.
 *
 * QUEM PODE: só um número cadastrado como `grupoAdministracao` de algum
 * hangar. Qualquer outro privado é ignorado em silêncio, sem resposta: o
 * número do bot é público dentro dos grupos, e responder a estranhos
 * confirmaria que existe algo ali para ser explorado.
 */
// Fonte reconhecida como administração: o destino de aviso de algum hangar
// (grupoAdministracao), OU uma entrada na lista global adminsWhatsapp — que
// aceita tanto um NÚMERO (…@s.whatsapp.net) quanto um GRUPO (…@g.us), para dar
// poder de comando a um segundo telefone ou a um grupo só da administração.
function ehFonteAdmin(config, jid) {
  const id = (jid || '').trim();
  if (!id) return false;
  if ((config.adminsWhatsapp || []).map((n) => String(n).trim()).includes(id)) return true;
  return config.hangares.some((h) => (h.grupoAdministracao || '').trim() === id);
}

/**
 * Acha o hangar citado num texto livre ("pátio do solojet", "credenciados aibm
 * 2"). Casa por nome, id e bolsão, e prefere o MAIS LONGO: "aibm 2" ganha de
 * "aibm", "solojet shares" ganha de "solojet". Sem citação clara, devolve null
 * — melhor perguntar qual pátio do que consultar o errado.
 */
function acharHangarNoTexto(config, texto) {
  const t = normalizar(texto || '');
  if (!t) return null;
  let melhor = null;
  for (const h of config.hangares) {
    const chaves = [h.hangar, h.id, String(h.id || '').replace(/-/g, ' '), h.bolsaoTechparking]
      .filter(Boolean).map((x) => normalizar(x));
    for (const chave of chaves) {
      if (chave.length >= 3 && t.includes(chave) && (!melhor || chave.length > melhor.len)) {
        melhor = { hangar: h, len: chave.length };
      }
    }
  }
  return melhor ? melhor.hangar : null;
}

/**
 * O assunto de pátio num texto, SEM exigir verbo — "credenciados do solojet",
 * "vagas do alljet". No grupo do hangar o parser pede verbo (para frase solta
 * não virar comando), mas no hub da administração nomear o hangar já é a
 * intenção clara, então aqui basta o assunto. Devolve 'credenciados', 'tickets',
 * 'status' ou null.
 */
function assuntoPatioNoHub(texto) {
  const t = normalizar(texto || '');
  if (/\b(credenciad[oa]s?|mensalistas?)\b/.test(t)) return 'credenciados';
  if (/\btickets?\b/.test(t)) return 'tickets';
  if (/\b(patio|vagas?|estacionamento)\b/.test(t)) return 'status';
  return null;
}

// Hangares que recebem mensagem (têm grupo cadastrado). São os alvos possíveis
// de um disparo, na ordem em que aparecem no config — a mesma ordem numerada
// que o admin vê e escolhe.
function hangaresComGrupo(config) {
  return config.hangares.filter((h) => (h.grupoWhatsappId || '').trim());
}

/** Traduz a escolha do admin (TODOS, números, nomes) nos ids de hangar alvo. */
function resolverAlvosBroadcast(texto, lista, config) {
  const t = normalizar(texto || '');
  if (/\b(todos|todas|tudo|all)\b/.test(t)) return lista.slice();
  const escolhidos = new Set();
  for (const n of t.match(/\d+/g) || []) {
    const i = parseInt(n, 10) - 1;
    if (i >= 0 && i < lista.length) escolhidos.add(lista[i]);
  }
  for (const id of lista) {
    const h = config.hangares.find((x) => x.id === id);
    const chaves = [h.hangar, h.id, String(h.id || '').replace(/-/g, ' '), h.bolsaoTechparking]
      .filter(Boolean).map((x) => normalizar(x));
    if (chaves.some((c) => c.length >= 3 && t.includes(c))) escolhidos.add(id);
  }
  return lista.filter((id) => escolhidos.has(id)); // preserva a ordem da lista
}

const CANCELAR_BROADCAST = /^\s*(cancelar|cancela|parar|sair|esquece[r]?)\s*$/i;

/** Começa o disparo: mostra a lista numerada e pede os alvos. */
function iniciarBroadcast(msg, config) {
  const lista = hangaresComGrupo(config).map((h) => h.id);
  if (!lista.length) {
    return {
      status: 'broadcast_sem_grupos', grupoId: msg.grupoId,
      mensagemWhatsapp: 'Não há nenhum grupo de hangar cadastrado para enviar.',
      notificarAdmin: false, responder: true, etapa: 'broadcast',
    };
  }
  pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'broadcast_alvos', lista });
  const linhas = lista.map((id, i) => {
    const h = config.hangares.find((x) => x.id === id);
    return `*${i + 1}* ${h.hangar || id}`;
  });
  return {
    status: 'broadcast_escolher_alvos', grupoId: msg.grupoId,
    mensagemWhatsapp: '📣 *Disparar mensagem para grupos*\n\nPara quais? Responda *TODOS*, '
      + 'ou os números separados por vírgula (ex.: _1, 3, 5_):\n\n'
      + `${linhas.join('\n')}\n\n_Para desistir, responda CANCELAR._`,
    notificarAdmin: false, responder: true, etapa: 'broadcast',
  };
}

/** Conduz o disparo passo a passo: alvos → texto → confirmação → envio. */
async function continuarBroadcast(msg, pend, config) {
  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return {
      status: 'broadcast_cancelado', grupoId: msg.grupoId,
      mensagemWhatsapp: 'Disparo cancelado.',
      notificarAdmin: false, responder: true, etapa: 'broadcast',
    };
  }

  const nomesDe = (ids) => ids.map((id) => {
    const h = config.hangares.find((x) => x.id === id);
    return h ? (h.hangar || id) : id;
  });

  if (pend.tipo === 'broadcast_alvos') {
    const alvos = resolverAlvosBroadcast(msg.texto, pend.lista, config);
    if (!alvos.length) {
      return {
        status: 'broadcast_alvos_nao_entendido', grupoId: msg.grupoId,
        mensagemWhatsapp: 'Não reconheci os grupos. Responda *TODOS* ou os números da lista (ex.: _1, 3_). _CANCELAR para desistir._',
        notificarAdmin: false, responder: true, etapa: 'broadcast',
      };
    }
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'broadcast_texto', alvos });
    const todos = alvos.length === pend.lista.length;
    return {
      status: 'broadcast_pedir_texto', grupoId: msg.grupoId,
      mensagemWhatsapp: `Certo — ${todos ? `*todos os ${alvos.length} grupos*` : `*${alvos.length} grupo(s)*: ${nomesDe(alvos).join(', ')}`}.\n\n`
        + 'Agora me mande *o texto* OU *a arte (imagem)* que vou enviar. '
        + '_Na imagem, a legenda vai junto. CANCELAR para desistir._',
      notificarAdmin: false, responder: true, etapa: 'broadcast',
    };
  }

  if (pend.tipo === 'broadcast_texto') {
    // O conteúdo pode ser TEXTO ou uma ARTE (imagem com legenda opcional).
    let conteudo = null;
    if (msg.tipo === 'imagem') {
      try {
        const img = await baixarImagemBase64(msg.messageId);
        conteudo = { tipo: 'imagem', base64: img.base64, mimetype: img.mediaType, legenda: String(msg.legenda || '').trim() };
      } catch (e) {
        return {
          status: 'broadcast_arte_falhou', grupoId: msg.grupoId,
          mensagemWhatsapp: 'Não consegui baixar a imagem. Reenvie a arte, ou mande um texto. _CANCELAR para desistir._',
          notificarAdmin: false, responder: true, etapa: 'broadcast',
        };
      }
    } else {
      const texto = String(msg.texto || '').trim();
      if (!texto) {
        return {
          status: 'broadcast_texto_vazio', grupoId: msg.grupoId,
          mensagemWhatsapp: 'Não veio nada. Me mande *o texto* OU *a arte (imagem)* que devo enviar. _CANCELAR para desistir._',
          notificarAdmin: false, responder: true, etapa: 'broadcast',
        };
      }
      conteudo = { tipo: 'texto', texto };
    }
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'broadcast_confirma', alvos: pend.alvos, conteudo });
    const todos = pend.alvos.length === hangaresComGrupo(config).length;
    const paraQuem = todos ? `*todos os ${pend.alvos.length} grupos*` : `*${pend.alvos.length} grupo(s)*: ${nomesDe(pend.alvos).join(', ')}`;
    const previa = conteudo.tipo === 'imagem'
      ? `🖼️ *uma imagem*${conteudo.legenda ? ` com a legenda:\n━━━━━━━━━━\n${conteudo.legenda}\n━━━━━━━━━━` : ' (sem legenda)'}`
      : `━━━━━━━━━━\n${conteudo.texto}\n━━━━━━━━━━`;
    return {
      status: 'broadcast_confirmar', grupoId: msg.grupoId,
      mensagemWhatsapp: `Vou enviar para ${paraQuem}:\n\n${previa}\n\nConfirma? Responda *SIM* para enviar ou *NÃO* para cancelar.`,
      notificarAdmin: false, responder: true, etapa: 'broadcast',
    };
  }

  if (pend.tipo === 'broadcast_confirma') {
    const resposta = msg.resposta; // 'sim' | 'nao' | null (do interpretador)
    if (resposta !== 'sim' && resposta !== 'nao') {
      return {
        status: 'broadcast_confirma_nao_entendido', grupoId: msg.grupoId,
        mensagemWhatsapp: 'Responda *SIM* para enviar ou *NÃO* para cancelar.',
        notificarAdmin: false, responder: true, etapa: 'broadcast',
      };
    }
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (resposta === 'nao') {
      return {
        status: 'broadcast_cancelado', grupoId: msg.grupoId,
        mensagemWhatsapp: 'Disparo cancelado. Nada foi enviado.',
        notificarAdmin: false, responder: true, etapa: 'broadcast',
      };
    }
    // SIM: envia a cada grupo. Uma falha não derruba as outras. `conteudo` pode
    // ser texto ou imagem (compat: pendências antigas tinham `texto` solto).
    const conteudo = pend.conteudo || { tipo: 'texto', texto: pend.texto };
    let ok = 0;
    const falharam = [];
    for (const id of pend.alvos) {
      const h = config.hangares.find((x) => x.id === id);
      const destino = h && (h.grupoWhatsappId || '').trim();
      if (!destino) { falharam.push(id); continue; }
      try {
        if (conteudo.tipo === 'imagem') {
          await enviarImagem(destino, conteudo.base64, { legenda: conteudo.legenda, mimetype: conteudo.mimetype });
        } else {
          await enviarTexto(destino, conteudo.texto);
        }
        ok += 1;
      } catch (e) { falharam.push(h.hangar || id); }
    }
    return {
      status: 'broadcast_enviado', grupoId: msg.grupoId,
      broadcastEnviados: ok, broadcastFalhas: falharam.length,
      mensagemWhatsapp: `✅ Enviado para *${ok}* grupo(s)${conteudo.tipo === 'imagem' ? ' (arte)' : ''}.`
        + (falharam.length ? `\n⚠️ Não consegui enviar para: ${falharam.join(', ')}.` : ''),
      notificarAdmin: false, responder: true, etapa: 'broadcast',
    };
  }

  // tipo broadcast desconhecido: limpa e segue.
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  return { status: 'ignorado', motivo: 'pendência de broadcast inválida', grupoId: msg.grupoId, responder: false };
}

// Diagnóstico do sistema para o grupo admin: o que está de pé, o que caiu, e o
// que dá para fazer. Junta o monitor de saúde (WhatsApp/n8n/disco fresco +
// ValidPark da última sentinela), o coletor (idade do snapshot) e a contingência.
// Onde a compra de créditos acontece. A Anthropic NÃO tem API para comprar
// crédito: só o Console, no navegador, com o login da conta dona da chave. Então
// o que o bot pode fazer pela administração é dizer se o problema é mesmo esse e
// levar até a página certa.
const LINK_RECARGA_ANTHROPIC = 'https://console.anthropic.com/settings/billing';

async function responderRecargaAnthropic(msg, aoReceber) {
  if (aoReceber) {
    try { await aoReceber(msg.grupoId, '🔎 Conferindo os créditos da Anthropic...'); } catch (e) { /* aviso é conforto */ }
  }

  const creditos = require('./lib/creditos-anthropic');
  const usd = (v) => `US$ ${Number(v || 0).toFixed(2)}`;

  // "recarreguei US$ 50": a administração diz quanto carregou → zera o contador
  // e passa a estimar o saldo a partir daí.
  let anotado = null;
  const valorInformado = creditos.valorRecargaDoTexto(msg.texto);
  if (valorInformado != null) {
    try { creditos.definirCredito(valorInformado); anotado = valorInformado; } catch (e) { /* valor inválido: ignora */ }
  }

  let saude;
  try {
    saude = await require('./monitor-saude').checarAnthropic();
  } catch (e) {
    saude = { ok: null, detalhe: `não consegui verificar agora (${String(e.message).slice(0, 60)})` };
  }

  const m = creditos.estado();

  // Bloco do SALDO ESTIMADO — o que a administração pediu para ver.
  const saldo = [];
  if (anotado != null) saldo.push(`✅ Anotado: você carregou *${usd(anotado)}*. Vou estimar o saldo a partir de agora.`, '');
  if (m.creditoUsd != null) {
    saldo.push(`💳 *Saldo estimado: ${usd(m.saldoUsd)}*`);
    saldo.push(`_de ${usd(m.creditoUsd)} carregados; gasto ${usd(m.gastoUsd)}${m.recarregadoEm ? ` desde ${new Date(m.recarregadoEm).toLocaleDateString('pt-BR')}` : ''}._`);
    if (m.diasRestantes != null) saldo.push(`Nesse ritmo, dura mais ~${Math.floor(m.diasRestantes)} dia(s).`);
    saldo.push('_Estimativa: a Anthropic não informa o saldo por fora do Console._');
  } else {
    saldo.push(`📊 Gasto medido até agora: *${usd(m.gastoUsd)}*${m.chamadas ? ` em ${m.chamadas} leitura(s)` : ''}.`);
    saldo.push('_Ainda não sei quanto você carregou. Me diga *recarreguei US$ 50* (o valor que você comprou) que passo a mostrar o saldo estimado._');
  }
  saldo.push('');

  const passos = [
    `1. Abra ${LINK_RECARGA_ANTHROPIC}`,
    '2. Entre com a conta que criou a chave do bot e clique em *Comprar créditos*.',
    '3. Quando pagar, me diga *recarreguei US$ <valor>* (ou *status do sistema* para eu conferir).',
  ];
  const nota = '_A compra só pode ser feita no Console da Anthropic, com o login da conta: não dá para pagar por aqui._';

  const statusLinhas = saude.ok === false
    ? ['🔴 *Os créditos da Anthropic acabaram* — o bot não consegue ler as fotos dos tickets.', '', ...passos, '', nota]
    : saude.ok === true
      ? ['🟢 A API está respondendo e tem crédito — o bot está lendo as fotos normalmente.',
        '', `Para adicionar crédito: ${LINK_RECARGA_ANTHROPIC}`, '', nota]
      : [`🟡 ${saude.detalhe}`, '', `Se o bot não estiver lendo as fotos, os créditos podem ter acabado. ${passos[0].slice(3)}`, '', nota];

  return {
    status: 'recarga_anthropic', grupoId: msg.grupoId,
    mensagemWhatsapp: [...saldo, ...statusLinhas].join('\n'),
    saldoUsd: m.saldoUsd, creditoAnotado: anotado,
    notificarAdmin: false, responder: true, etapa: 'recarga_anthropic',
  };
}

// O comando "reiniciar sistema": abre um menu — 1) só os serviços (n8n, painel,
// Evolution; a máquina segue ligada) ou 2) o servidor inteiro. A opção 2 ainda
// pede SIM, porque derruba tudo por alguns minutos. A pendência é por pessoa e
// expira em 5 min, como as demais. O reinício em si é agendado e roda DEPOIS da
// resposta (ver agendarReinicio); o aviso "voltei" sai de scripts/avisar-religado.js.

function responderReiniciar(msg, pend) {
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'reiniciar',
  });
  const t = normalizar(msg.texto || '');

  if (!pend) {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'reiniciar_escolha' });
    return resposta('reiniciar_menu',
      '🔄 *Reiniciar sistema* — o que você quer reiniciar?\n\n'
      + '*1* — Somente os *serviços* (n8n, painel e WhatsApp). A máquina continua ligada; leva cerca de 1 minuto.\n'
      + '*2* — O *servidor* inteiro. Leva 2 a 3 minutos e aplica atualizações de sistema que estejam pendentes.\n\n'
      + 'Responda *1* ou *2*. _Para desistir, responda CANCELAR._');
  }

  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('reiniciar_cancelado', 'Ok, nada foi reiniciado.');
  }

  const executar = (tipo) => {
    const r = require('./lib/acoes-sistema').reiniciar(tipo, { grupoId: msg.grupoId, quem: msg.remetente || null });
    if (!r.ok) {
      return {
        ...resposta('reiniciar_erro', `⚠️ Não consegui reiniciar: ${r.detalhe}.\nProvável causa: o servidor ainda não liberou esse comando para o bot. O suporte técnico resolve (infra/README.md).`),
        mensagem: `Reinício (${tipo}) falhou: ${r.detalhe}`, notificarAdmin: true,
      };
    }
    return {
      ...resposta(tipo === 'servidor' ? 'reiniciando_servidor' : 'reiniciando_servicos',
        tipo === 'servidor'
          ? '🔄 Reiniciando o *servidor* agora. O bot fica fora por 2 a 3 minutos e eu aviso aqui quando voltar.'
          : '🔄 Reiniciando os *serviços* agora. O bot fica fora por cerca de 1 minuto e eu aviso aqui quando voltar.'),
      mensagem: `Reinício (${tipo}) pedido por ${msg.remetente || msg.grupoId} via WhatsApp.`,
    };
  };

  if (pend.tipo === 'reiniciar_escolha') {
    if (/^\s*1\s*$/.test(t) || /^(so |somente |apenas )?servicos?$/.test(t)) {
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      return executar('servicos');
    }
    if (/^\s*2\s*$/.test(t) || /^(reiniciar )?(o )?servidor$/.test(t)) {
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'reiniciar_confirma' });
      return resposta('reiniciar_confirmar',
        '⚠️ Vou *reiniciar o servidor inteiro*: o bot, o painel e o WhatsApp ficam fora por 2 a 3 minutos.\n\nConfirma? Responda *SIM* ou *NÃO*.');
    }
    return resposta('reiniciar_nao_entendido', 'Não entendi. Responda *1* (somente serviços) ou *2* (servidor). _CANCELAR para desistir._');
  }

  // reiniciar_confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return resposta('reiniciar_confirma_nao_entendido', 'Responda *SIM* para reiniciar o servidor ou *NÃO* para cancelar.');
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') return resposta('reiniciar_cancelado', 'Ok, nada foi reiniciado.');
  return executar('servidor');
}

// Informa/mostra o crédito da AWS. A AWS não deixa o bot ler o saldo sem dar
// permissão de cobrança à máquina; então a administração copia do painel.
function responderCreditoAws(msg, ca) {
  const creditosAws = require('./lib/creditos-aws');
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'credito_aws',
  });
  if (ca.consulta) {
    const a = creditosAws.avaliar(creditosAws.estado());
    return resposta('credito_aws_consulta', `☁️ ${a.cor} ${a.texto}\n\n_Para atualizar, copie do painel da AWS: *crédito aws 79,52 até 03/03/2027*._`);
  }
  try { creditosAws.definir(ca.usd, ca.ate); } catch (e) {
    return resposta('credito_aws_erro', 'Não entendi o valor. Exemplo: *crédito aws 79,52 até 03/03/2027*.');
  }
  const a = creditosAws.avaliar(creditosAws.estado());
  return resposta('credito_aws_anotado', `✅ Anotado.\n\n${a.cor} ${a.texto}\n\n_Quando atualizar de novo, eu passo a estimar o ritmo de gasto._`
    + (ca.ate ? '' : '\n_Dica: inclua a data final do painel (ex.: *até 03/03/2027*) para eu contar os dias._'));
}

// O comando "atualizar servidor": 1) PROCURAR (só lê e mostra o que há) ou
// 2) INSTALAR (apt upgrade, com SIM). A instalação roda numa unidade systemd
// própria — o Docker e o n8n reiniciam no meio e matariam um script filho — e
// o resultado volta ao grupo por scripts/avisar-atualizado.js. Pacote em
// liberação gradual do Ubuntu fica de fora, de propósito.

function responderAtualizar(msg, pend) {
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'atualizar',
  });
  const t = normalizar(msg.texto || '');
  const autoConserto = require('./lib/auto-conserto');
  const atualizacoes = require('./lib/atualizacoes');

  if (!pend) {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'atualizar_escolha' });
    return resposta('atualizar_menu',
      '🛠️ *Atualizar servidor* — o que você quer fazer?\n\n'
      + '*1* — *Procurar*: só mostra o que há para atualizar. Não altera nada.\n'
      + '*2* — *Instalar* as atualizações agora. O bot pode ficar fora por 1 a 3 minutos.\n\n'
      + 'Responda *1* ou *2*. _Para desistir, responda CANCELAR._');
  }

  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('atualizar_cancelado', 'Ok, nada foi atualizado.');
  }

  const perguntarInstalar = (r, comRelatorio) => {
    if (!r.instalaveis) return resposta('atualizar_nada', atualizacoes.relatorio(r));
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'atualizar_confirma', antes: r.instalaveis, sensiveis: r.sensiveis.map((x) => x.rotulo) });
    return resposta('atualizar_confirmar',
      (comRelatorio ? `${atualizacoes.relatorio(r)}\n\n` : '')
      + `Vou *instalar ${r.instalaveis} pacote(s)* agora. Durante a instalação o bot pode ficar mudo por 1 a 3 minutos, e eu aviso aqui quando terminar.\n\nConfirma? Responda *SIM* ou *NÃO*.`);
  };

  if (pend.tipo === 'atualizar_escolha') {
    const procurar = /^\s*1\s*$/.test(t) || /^(so )?(procurar|ver|verificar|listar)$/.test(t);
    const instalar = /^\s*2\s*$/.test(t) || /^(so )?instalar$/.test(t);
    if (!procurar && !instalar) {
      return resposta('atualizar_nao_entendido', 'Não entendi. Responda *1* (procurar) ou *2* (instalar). _CANCELAR para desistir._');
    }
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    const r = atualizacoes.verificar(autoConserto.rodar);
    if (r.erro) return resposta('atualizar_erro', atualizacoes.relatorio(r));
    return procurar ? perguntarInstalar(r, true) : perguntarInstalar(r, false);
  }

  // atualizar_confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return resposta('atualizar_confirma_nao_entendido', 'Responda *SIM* para instalar as atualizações ou *NÃO* para cancelar.');
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') return resposta('atualizar_cancelado', 'Ok, nada foi atualizado.');
  const ag = require('./lib/acoes-sistema').atualizar({ grupoId: msg.grupoId, quem: msg.remetente || null, antes: pend.antes || 0, sensiveis: pend.sensiveis || [] });
  if (!ag.ok) {
    return {
      ...resposta('atualizar_erro', `⚠️ Não consegui iniciar a atualização: ${ag.detalhe}.\nProvável causa: o servidor ainda não liberou esse comando para o bot (infra/README.md).`),
      mensagem: `Atualização do servidor falhou ao agendar: ${ag.detalhe}`, notificarAdmin: true,
    };
  }
  return {
    ...resposta('atualizando_servidor', '🛠️ Instalando as atualizações agora. O bot pode ficar fora por 1 a 3 minutos — aviso aqui quando terminar.'),
    mensagem: `Atualização do servidor pedida por ${msg.remetente || msg.grupoId} via WhatsApp.`,
  };
}

// O comando "consertar": diagnostica e AGE nos problemas que têm conserto
// seguro e reversível (reiniciar serviço, liberar disco, ligar contingência).
// O que depende de gente (crédito, celular, coletor do aeroporto) ele não
// tenta de araque — diz o que é. Nada aqui edita código nem valida ticket.
async function executarConserto(msg, aoReceber) {
  if (aoReceber) { try { await aoReceber(msg.grupoId, '🔧 Verificando e tentando consertar...'); } catch (e) { /* aviso é conforto */ } }
  const autoConserto = require('./lib/auto-conserto');
  const SAUDE = path.join(__dirname, '..', 'data', 'saude.json');

  // Levanta os problemas — mesmas fontes do diagnóstico.
  const problemas = [];
  let checagens = {};
  try { checagens = (await require('./monitor-saude').verificar()).checagens || {}; } catch (e) { /* segue com o que der */ }
  if (checagens.whatsapp && !checagens.whatsapp.ok) problemas.push('whatsapp');
  if (checagens.n8n && !checagens.n8n.ok) problemas.push('n8n');
  if (checagens.disco && !checagens.disco.ok) problemas.push('disco');
  if (checagens.memoria && !checagens.memoria.ok) problemas.push('memoria');
  if (checagens.anthropic && !checagens.anthropic.ok) problemas.push('anthropic');
  const saude = lerJson(SAUDE, null);
  if (saude && saude.validpark && saude.validpark.ok === false) problemas.push('validpark');
  const snap = snapshotTechparking.ler();
  if (snap.fresca !== true) problemas.push('coletor');

  const config = carregarConfig();
  const contLigada = (config.contingenciaValidPark || {}).ativo === true;

  if (!problemas.length) {
    return { status: 'conserto', grupoId: msg.grupoId, mensagemWhatsapp: '✅ Está tudo no ar — não há nada para consertar agora.', notificarAdmin: false, responder: true, etapa: 'conserto' };
  }

  const plano = autoConserto.acoesPara(problemas, { contingenciaLigada: contLigada });

  // Executa as ações automáticas (seguras).
  const feitos = [];
  for (const a of plano.automaticas) {
    if (a.tipo === 'reiniciar') {
      const r = autoConserto.reiniciarServico(a.alvo);
      feitos.push(`${r.ok ? '✅' : '⚠️'} ${a.rotulo}: ${r.detalhe}`);
    } else if (a.tipo === 'liberar_disco') {
      const r = autoConserto.liberarDisco();
      feitos.push(`${r.ok ? '✅' : '⚠️'} ${a.rotulo}: ${r.detalhe}`);
    } else if (a.tipo === 'ligar_contingencia') {
      const r = aplicarContingencia(true, 'conserto automático', msg.grupoId);
      feitos.push(r && r.status === 'erro' ? `⚠️ ${a.rotulo}: não consegui` : `✅ ${a.rotulo}`);
    }
  }

  // Reverifica para mostrar como ficou.
  let aindaRuim = [];
  try { const c2 = (await require('./monitor-saude').verificar()).checagens || {}; aindaRuim = Object.entries(c2).filter(([, v]) => !v.ok).map(([k]) => k); } catch (e) { /* ignora */ }

  const linhas = ['🔧 *Conserto do validador*', ''];
  if (feitos.length) linhas.push('*Fiz agora:*', ...feitos, '');
  if (plano.manuais.length) linhas.push('*Precisa de você / suporte:*', ...plano.manuais, '');
  linhas.push(aindaRuim.length
    ? `Ainda com problema: ${aindaRuim.join(', ')}.\nSe não for crédito/celular, mande *investigar* que eu junto os logs para a correção.`
    : '✅ Serviços de volta ao ar.');

  return { status: 'conserto', grupoId: msg.grupoId, mensagemWhatsapp: linhas.join('\n'), notificarAdmin: false, responder: true, etapa: 'conserto' };
}

// Jeito A da investigação de código: o bot NÃO edita nem corrige — ele JUNTA o
// diagnóstico (problemas + versão no ar + logs de erro dos serviços) num pacote
// e entrega para você levar a uma sessão do Claude, onde a IA acha a causa e
// abre um PR para você aprovar. A IA roda FORA da conta do bot: não gasta o
// crédito do OCR e funciona mesmo com o crédito zerado.
async function investigarProblema(msg, aoReceber) {
  if (aoReceber) { try { await aoReceber(msg.grupoId, '🔎 Juntando os logs para a investigação...'); } catch (e) { /* conforto */ } }
  const autoConserto = require('./lib/auto-conserto');
  const SAUDE = path.join(__dirname, '..', 'data', 'saude.json');

  const problemas = [];
  let checagens = {};
  try { checagens = (await require('./monitor-saude').verificar()).checagens || {}; } catch (e) { /* segue */ }
  if (checagens.whatsapp && !checagens.whatsapp.ok) problemas.push('whatsapp');
  if (checagens.n8n && !checagens.n8n.ok) problemas.push('n8n');
  if (checagens.disco && !checagens.disco.ok) problemas.push('disco');
  if (checagens.memoria && !checagens.memoria.ok) problemas.push('memoria');
  if (checagens.anthropic && !checagens.anthropic.ok) problemas.push('anthropic');
  const saude = lerJson(SAUDE, null);
  if (saude && saude.validpark && saude.validpark.ok === false) problemas.push('validpark');
  const snap = snapshotTechparking.ler();
  if (snap.fresca !== true) problemas.push('coletor');

  const linhas = ['🔎 *Investigação do validador*', ''];
  if (!problemas.length) {
    linhas.push('✅ Nenhum erro ativo agora — não há o que investigar. Se um cliente relatou falha pontual, peça para reenviar o ticket.');
    return { status: 'investigacao', grupoId: msg.grupoId, mensagemWhatsapp: linhas.join('\n'), notificarAdmin: false, responder: true, etapa: 'investigacao' };
  }

  linhas.push(`Problemas agora: *${problemas.join(', ')}*`, '');
  const ver = autoConserto.rodar('git', ['-C', path.join(__dirname, '..'), 'log', '-1', '--format=%h %s']);
  if (ver.ok) linhas.push(`Versão no ar: ${ver.saida}`, '');

  // Logs só ajudam nos problemas de SERVIÇO/código. Crédito, celular, ValidPark
  // e coletor têm causa conhecida e caminho próprio — aqui só pegamos os logs
  // que uma investigação de código usaria.
  const servicos = { n8n: 'n8n.service', painel: 'painel-validador.service' };
  for (const p of problemas) {
    if (servicos[p]) {
      const log = (autoConserto.logsRecentes(servicos[p], 12) || '').split('\n').slice(-8).join('\n').slice(0, 1000);
      linhas.push(`*${p}* — últimos avisos:`, '```', log || '(sem avisos recentes)', '```', '');
    }
  }
  for (const p of problemas) {
    if (p === 'anthropic') linhas.push('• anthropic: crédito/chave — responda *recarregar sistema* (não é bug de código).');
    if (p === 'whatsapp') linhas.push('• whatsapp: sessão do celular — reconectar (QR).');
    if (p === 'validpark') linhas.push('• validpark: site fora — *ligar contingência* ou *consertar*.');
    if (p === 'coletor') linhas.push('• coletor: servidor do aeroporto (AnyDesk).');
  }

  linhas.push('', '📎 *Para a correção de código:* abra o Claude Code e diga *investigar o validador* — a IA lê estes logs no servidor, acha a causa e abre um PR para você aprovar. (roda fora da conta do bot: não gasta o crédito do OCR.)');

  let txt = linhas.join('\n');
  if (txt.length > 3500) txt = `${txt.slice(0, 3500)}\n…`;
  return { status: 'investigacao', grupoId: msg.grupoId, mensagemWhatsapp: txt, notificarAdmin: false, responder: true, etapa: 'investigacao' };
}

async function diagnosticarSistema() {
  const SAUDE = path.join(__dirname, '..', 'data', 'saude.json');
  const min = (iso) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  const bolinha = (ok) => (ok ? '🟢' : '🔴');

  const linhas = ['🩺 *Status do validador*', ''];
  const problemas = [];

  // WhatsApp / n8n / disco — checagem fresca (rápida, segundos).
  let checagens = {};
  try { checagens = (require('./monitor-saude').verificar && (await require('./monitor-saude').verificar()).checagens) || {}; }
  catch (e) { linhas.push('⚠️ Não consegui rodar a verificação agora.'); }
  if (checagens.whatsapp) { linhas.push(`${bolinha(checagens.whatsapp.ok)} WhatsApp: ${checagens.whatsapp.detalhe}`); if (!checagens.whatsapp.ok) problemas.push('whatsapp'); }
  if (checagens.n8n) { linhas.push(`${bolinha(checagens.n8n.ok)} Fluxo (n8n): ${checagens.n8n.detalhe}`); if (!checagens.n8n.ok) problemas.push('n8n'); }
  if (checagens.disco && !checagens.disco.ok) problemas.push('disco'); // o disco aparece no bloco "Servidor", abaixo
  if (checagens.memoria && !checagens.memoria.ok) problemas.push('memoria');
  if (checagens.anthropic) { linhas.push(`${bolinha(checagens.anthropic.ok)} Leitura de fotos (Anthropic): ${checagens.anthropic.detalhe}`); if (!checagens.anthropic.ok) problemas.push('anthropic'); }

  // ValidPark — da última passada da sentinela (checar aqui abriria o navegador
  // e travaria a resposta por até 45s).
  const saude = lerJson(SAUDE, null);
  const vp = saude && saude.validpark;
  if (vp) { linhas.push(`${bolinha(vp.ok)} ValidPark: ${vp.detalhe}${vp.em ? ` (há ${min(vp.em)} min)` : ''}`); if (!vp.ok) problemas.push('validpark'); }
  else linhas.push('⚪ ValidPark: ainda sem verificação da sentinela');

  // Coletor do aeroporto — pela idade do snapshot.
  const snap = snapshotTechparking.ler();
  const coletorOk = snap.fresca === true;
  linhas.push(`${bolinha(coletorOk)} Coletor do aeroporto: ${snap.existe ? `última foto há ${Math.round((snap.idadeMs || 0) / 60000)} min` : 'nenhuma foto recebida'}`);
  if (!coletorOk) problemas.push('coletor');

  // Contingência.
  const cont = (carregarConfig().contingenciaValidPark || {}).ativo === true;
  linhas.push(`${cont ? '🟡' : '⚪'} Contingência: ${cont ? 'LIGADA (validando pelo aeroporto)' : 'desligada'}`);

  // Servidor: memória, swap, disco, carga, tempo ligado, reinício pendente.
  linhas.push('', '🖥️ *Servidor*');
  try { linhas.push(...require('./lib/servidor-info').avaliar(require('./lib/servidor-info').ler()).linhas); }
  catch (e) { linhas.push('⚪ Não consegui ler o servidor agora.'); }

  // Backup: o último snapshot do disco (consulta à AWS; sem permissão, diz isso).
  try {
    const b = require('./lib/backup-aws').avaliar(require('./lib/backup-aws').ultimoSnapshot(require('./lib/auto-conserto').rodar));
    linhas.push(`${b.cor} ${b.texto}`);
    if (b.problema) problemas.push('backup');
  } catch (e) { linhas.push('⚪ Backup: não consegui consultar'); }

  // Créditos: Anthropic (estimado pelo gasto medido) e AWS (informado pela administração).
  linhas.push('', '💳 *Créditos*');
  try {
    const m = require('./lib/creditos-anthropic').estado();
    if (m.creditoUsd != null) {
      const baixo = m.saldoUsd <= m.alertaUsd;
      linhas.push(`${baixo ? '🔴' : '🟢'} Anthropic: saldo estimado US$ ${m.saldoUsd.toFixed(2).replace('.', ',')}${m.diasRestantes != null ? `, dura ~${Math.floor(m.diasRestantes)} dia(s)` : ''}`);
      if (baixo) problemas.push('creditos');
    } else {
      linhas.push('⚪ Anthropic: saldo não informado — diga *recarreguei US$ 50* (o valor que carregou)');
    }
  } catch (e) { linhas.push('⚪ Anthropic: não consegui ler o saldo'); }
  try {
    const a = require('./lib/creditos-aws').avaliar(require('./lib/creditos-aws').estado());
    linhas.push(`${a.cor} ${a.texto}`);
    if (a.problema) problemas.push('creditos_aws');
  } catch (e) { linhas.push('⚪ Crédito AWS: não consegui ler'); }

  // O que fazer.
  linhas.push('', '*O que dá para fazer*');
  const conselhos = [];
  if (problemas.includes('whatsapp')) conselhos.push('🔧 WhatsApp desconectado — reconectar a sessão (escanear o QR). Enquanto isso o bot não recebe nem responde. Chamar o suporte técnico.');
  if (problemas.includes('n8n')) conselhos.push('🔧 O fluxo (n8n) não respondeu — precisa de suporte técnico no servidor.');
  if (problemas.includes('disco')) conselhos.push('🔧 Pouco espaço em disco no servidor — chamar o suporte técnico antes que trave.');
  if (problemas.includes('anthropic')) conselhos.push('👉 O bot não está conseguindo ler as fotos (créditos ou chave da Anthropic). Responda *recarregar sistema* e eu mostro o passo a passo. (dá para resolver aqui mesmo)');
  if (problemas.includes('validpark') && !cont) conselhos.push('👉 O ValidPark está fora. Responda *ligar contingência* para validar pelo aeroporto enquanto ele não volta. (dá para resolver aqui mesmo)');
  if (problemas.includes('validpark') && cont) conselhos.push('✅ O ValidPark está fora, mas a *contingência está ligada* — as validações seguem pelo aeroporto. Desligue quando ele voltar.');
  if (problemas.includes('coletor')) conselhos.push('🔧 O coletor do aeroporto não está enviando dados — e a contingência também depende dele. Verificar o serviço *coletor-aeroporto* na máquina do aeroporto (AnyDesk) ou chamar o suporte.');
  if (problemas.includes('memoria')) conselhos.push('🟡 Memória do servidor baixa — se persistir, mande *reiniciar sistema* → *1*; se voltar a acontecer, vale subir o servidor de tamanho.');
  if (problemas.includes('backup')) conselhos.push('🔴 O backup diário do disco parou — chamar o suporte técnico para ver a política de snapshots na AWS (Lifecycle Manager).');
  if (problemas.includes('creditos')) conselhos.push('💳 Crédito da Anthropic baixo — mande *recarregar sistema* para ver como adicionar.');
  if (problemas.includes('creditos_aws')) conselhos.push('☁️ Crédito da AWS perto do fim ou do vencimento — ao acabar o plano gratuito o servidor pode ser suspenso. Veja o painel de cobrança da AWS e decida o plano (suporte técnico).');
  if (!problemas.length) conselhos.push('✅ Está tudo no ar. Se um cliente relatou falha, pode ter sido pontual — peça para reenviar o ticket. Se persistir, me mande o ticket que eu verifico.');
  linhas.push(...conselhos);

  return linhas.join('\n');
}

// ----------------------------------------------- movimentação (entrada/saída)

// ---- período da consulta de movimentação ----
const MAX_DIAS_PERIODO = 31; // faixa longa pesa no TECHPARKING (SQL legado)

function hojeSP() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }); // YYYY-MM-DD
}
// Soma dias a uma data YYYY-MM-DD tratando-a como data de calendário (sem fuso).
function addDias(ymd, n) {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
// Converte "DD/MM" ou "DD/MM/AAAA" em YYYY-MM-DD (ano atual quando omitido).
function dataBrParaYmd(dia, mes, ano, anoAtual) {
  let a = ano ? Number(ano) : anoAtual;
  if (a < 100) a += 2000;
  const mm = String(Number(mes)).padStart(2, '0');
  const dd = String(Number(dia)).padStart(2, '0');
  return `${a}-${mm}-${dd}`;
}
const rotuloBr = (ymd) => { const [y, m, d] = ymd.split('-'); return `${d}/${m}/${y}`; };
// Dias entre duas datas YYYY-MM-DD (calendário, sem fuso).
function diffDias(a, b) {
  const t = (s) => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d); };
  return Math.round((t(b) - t(a)) / 86400000);
}
// Monta a faixa {dataini,dataend,label,explicito} com ini<=fim e limite de dias.
function montarFaixa(ini, fim, label) {
  if (ini > fim) { const tmp = ini; ini = fim; fim = tmp; }
  let rotulo = label || `${rotuloBr(ini)} a ${rotuloBr(fim)}`;
  if (diffDias(ini, fim) > MAX_DIAS_PERIODO - 1) {
    ini = addDias(fim, -(MAX_DIAS_PERIODO - 1));
    rotulo = `${rotuloBr(ini)} a ${rotuloBr(fim)} (máx. ${MAX_DIAS_PERIODO} dias)`;
  }
  return { dataini: `${ini} 00:00:00`, dataend: `${fim} 23:59:59`, label: rotulo, explicito: true };
}
// Lê UMA data (DD/MM ou DD/MM/AAAA) do texto → YYYY-MM-DD, ou null.
function lerDataUnica(texto, anoAtual) {
  const m = normalizar(texto || '').match(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/);
  return m ? dataBrParaYmd(m[1], m[2], m[3], anoAtual || Number(hojeSP().slice(0, 4))) : null;
}

// Lê o período pedido no texto. Sem período → HOJE. Entende "ontem", "dia DD/MM",
// "de DD/MM a DD/MM", "últimos N dias", "essa semana". Devolve {dataini, dataend,
// label}, com as horas do dia e a faixa limitada a MAX_DIAS_PERIODO.
function periodoDoTexto(texto, hojeRef) {
  const hoje = hojeRef || hojeSP();
  const anoAtual = Number(hoje.slice(0, 4));
  const t = normalizar(texto || '');
  const janela = (ini, fim, label, explicito = true) => {
    // Garante ini <= fim e limita a faixa.
    if (ini > fim) { const tmp = ini; ini = fim; fim = tmp; }
    let rotulo = label;
    if (diffDias(ini, fim) > MAX_DIAS_PERIODO - 1) {
      ini = addDias(fim, -(MAX_DIAS_PERIODO - 1));
      rotulo = `${rotuloBr(ini)} a ${rotuloBr(fim)} (máx. ${MAX_DIAS_PERIODO} dias)`;
    }
    return { dataini: `${ini} 00:00:00`, dataend: `${fim} 23:59:59`, label: rotulo, explicito };
  };

  // Intervalo: DD/MM [a|ate|até|-] DD/MM
  const datas = [...t.matchAll(/(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?/g)];
  if (/\b(a|ate|-)\b|\bentre\b/.test(t) && datas.length >= 2) {
    const ini = dataBrParaYmd(datas[0][1], datas[0][2], datas[0][3], anoAtual);
    const fim = dataBrParaYmd(datas[1][1], datas[1][2], datas[1][3], anoAtual);
    return janela(ini, fim, `${rotuloBr(ini)} a ${rotuloBr(fim)}`);
  }
  // Um dia específico.
  if (datas.length === 1) {
    const dia = dataBrParaYmd(datas[0][1], datas[0][2], datas[0][3], anoAtual);
    return janela(dia, dia, rotuloBr(dia));
  }
  if (/\bontem\b/.test(t)) { const d = addDias(hoje, -1); return janela(d, d, 'ontem'); }
  if (/\banteontem\b/.test(t)) { const d = addDias(hoje, -2); return janela(d, d, 'anteontem'); }
  const mUlt = t.match(/ultim\w*\s+(\d{1,3})\s*dias?/);
  if (mUlt) { const n = Math.max(1, Number(mUlt[1])); return janela(addDias(hoje, -(n - 1)), hoje, `últimos ${n} dias`); }
  if (/\b(essa|esta|ultima|nessa|desta)\s+semana\b|\bsemana\b/.test(t)) { return janela(addDias(hoje, -6), hoje, 'últimos 7 dias'); }
  return janela(hoje, hoje, 'hoje', false); // sem período explícito → hoje por padrão
}

// A pessoa pediu para ESCOLHER o período ("por período", "por data", "escolher
// período") mas não disse qual? Aí o bot pergunta em vez de assumir hoje.
function pediuEscolherPeriodo(texto, periodo) {
  if (periodo && periodo.explicito) return false;
  const t = normalizar(texto || '');
  return /\b(periodo|por\s+data|escolher\s+(o\s+)?(periodo|data)|outra\s+data|outro\s+dia)\b/.test(t);
}

// A escolha do menu de movimentação: 1 (credenciados), 2 (tudo) ou um NOME.
// Devolve { tipo, nome? } ou null (não entendi).
function escolhaMovimentacao(texto) {
  const original = String(texto || '').trim();
  const t = normalizar(original);
  if (/^1\b/.test(t) || /^credenciad/.test(t)) return { tipo: 'credenciados' };
  if (/^2\b/.test(t) || /\btudo\b|\btodos\b|\bcompleto\b|\bgeral\b/.test(t)) return { tipo: 'tudo' };
  // Qualquer outra coisa com letras é tratada como NOME de credenciado a filtrar.
  if (/[a-z]{2,}/.test(t)) return { tipo: 'credenciados', nome: original };
  return null;
}

// Guarda a pergunta "credenciados ou tudo?" e devolve o menu. `hangar` é o
// hangar já resolvido (o grupo é dele, ou foi nomeado no hub admin).
function menuMovimentacao(hangar, msg) {
  const periodo = periodoDoTexto(msg.texto);
  pendencias.registrar(msg.grupoId, msg.remetenteId, {
    tipo: 'mov_escolha', hangarId: hangar.id, grupoBolsao: hangar.bolsaoTechparking || null,
    dataini: periodo.dataini, dataend: periodo.dataend, periodoLabel: periodo.label,
  });
  return {
    status: 'menu_movimentacao', hangarId: hangar.id, grupoId: msg.grupoId,
    mensagemWhatsapp: `🚪 *Entrada e saída — ${hangar.hangar || hangar.id}* (${periodo.label})\n\n`
      + 'O que você quer ver?\n'
      + '*1* — Só credenciados (mensalistas)\n'
      + '*2* — Tudo (toda a movimentação dos credenciados)\n\n'
      + 'Responda com o número — ou mande o *nome* de um credenciado para ver só ele.',
    notificarAdmin: false, responder: true, etapa: 'menu_movimentacao',
  };
}

// Espera o coletor processar a consulta (puxa a fila a cada ~3s). Mesma lógica
// da contingência: resposta em segundos; se estourar, avisa que não deu.
async function esperarConsulta(id) {
  const limite = Date.now() + CONTINGENCIA_ESPERA_MS;
  while (Date.now() < limite) {
    await esperar(CONTINGENCIA_POLL_MS);
    const v = filaConsultas.consultar(id);
    if (v && v.resultado) return v.resultado;
  }
  return null;
}

// Tira o prefixo do hangar do começo do nome do credenciado — o cadastro grava
// "SOLOJET ADRIANA...", "PLANE RITA...", e o título já diz o hangar, então o
// prefixo é ruído. Remove só palavras iniciais que são do hangar; se nenhuma
// casar (nome fora do padrão), devolve o nome como veio.
function limparNomeCredenciado(nome, hangar) {
  const n = String(nome || '').trim();
  if (!n) return n;
  const tokens = new Set();
  for (const src of [hangar && hangar.bolsaoTechparking, hangar && hangar.hangar]) {
    for (const w of normalizar(src || '').split(/[\s-]+/)) if (w.length >= 3) tokens.add(w);
  }
  const partes = n.split(/\s+/);
  while (partes.length > 1 && tokens.has(normalizar(partes[0]))) partes.shift();
  return partes.join(' ').trim() || n;
}

// Monta a mensagem SEPARANDO entradas e saídas (e "outros", no modo tudo).
// Mostra até `limite` linhas no total; devolve { texto, truncado, total }.
function formatarMovimentacao(resultado, hangar, tipo, nomeFiltro, limite = 40, periodoLabel = 'hoje') {
  // Em faixa de vários dias, mostra a DATA junto da hora; num dia só, basta a hora.
  const umDia = !/ a | máx| dias$/.test(periodoLabel || '');
  const hhmm = (iso) => {
    const s = String(iso || '');
    const h = (s.match(/T(\d{2}:\d{2})/) || [])[1] || '--:--';
    if (umDia) return h;
    const d = (s.match(/^(\d{4})-(\d{2})-(\d{2})/) || []);
    return d.length ? `${d[3]}/${d[2]} ${h}` : h;
  };
  const assunto = nomeFiltro ? `entradas e saídas de *${nomeFiltro}*` : (tipo === 'tudo' ? 'movimentação' : 'entradas e saídas');
  const titulo = `🚪 *${hangar.hangar || hangar.id}* — ${assunto} de ${periodoLabel}`;
  const movs = (resultado && resultado.movimentos) || [];
  if (!movs.length) {
    return { texto: `${titulo}\n\n_${nomeFiltro ? `Nenhuma movimentação de "${nomeFiltro}"` : 'Nenhum registro'} hoje até agora._`, truncado: false, total: 0 };
  }
  // Mais cedo primeiro, para ler a sequência do dia dentro de cada grupo.
  const porHora = (a, b) => String(a.datahora).localeCompare(String(b.datahora));
  const ev = (m) => normalizar(m.evento);
  const entradas = movs.filter((m) => /entrada/.test(ev(m))).sort(porHora);
  const saidas = movs.filter((m) => /saida/.test(ev(m))).sort(porHora);
  const outros = movs.filter((m) => !/entrada|saida/.test(ev(m))).sort(porHora);

  const partes = [titulo, `_${entradas.length} entrada(s) · ${saidas.length} saída(s)${outros.length ? ` · ${outros.length} outro(s)` : ''}_`];
  let orcamento = limite;
  let truncado = false;
  const secao = (icone, nome, lista, comEvento) => {
    if (!lista.length) return;
    partes.push('', `${icone} *${nome}*`);
    for (const m of lista) {
      if (orcamento <= 0) { truncado = true; break; }
      partes.push(`${icone} ${hhmm(m.datahora)} — ${limparNomeCredenciado(m.nome, hangar) || m.cartao || '—'}${comEvento ? ` (${m.evento})` : ''}`);
      orcamento -= 1;
    }
  };
  secao('🟢', 'Entradas', entradas, false);
  secao('🔴', 'Saídas', saidas, false);
  if (tipo === 'tudo') secao('•', 'Outros', outros, true);
  return { texto: partes.join('\n'), truncado, total: movs.length };
}

// Palavras do PEDIDO (não são nome de credenciado). O que sobra depois de tirar
// essas — e as palavras do hangar — é o nome a filtrar.
const PALAVRAS_PEDIDO_MOV = new Set(['movimentacao', 'movimento', 'movimentacoes', 'historico',
  'entrada', 'entradas', 'saida', 'saidas', 'quem', 'entrou', 'saiu', 'entraram', 'sairam',
  'horario', 'horarios', 'credenciado', 'credenciados', 'funcionario', 'funcionarios',
  'mensalista', 'mensalistas', 'hoje', 'patio', 'do', 'da', 'de', 'dos', 'das', 'o', 'a',
  'os', 'as', 'e', 'ver', 'quero', 'saber', 'qual', 'quais', 'me', 'mostra', 'mostrar',
  'lista', 'listar', 'no', 'na', 'pra', 'para',
  // palavras de período (não são nome):
  'ontem', 'anteontem', 'dia', 'dias', 'semana', 'ultimos', 'ultimas', 'ultimo', 'ultima',
  'ate', 'essa', 'esta', 'nessa', 'desta', 'entre', 'por', 'periodo', 'periodos', 'data', 'datas', 'escolher',
  'pdf', 'relatorio', 'relatorios', 'em',
  // verbos/educação comuns que não são nome:
  'consultar', 'consulta', 'consultas', 'gostaria', 'queria', 'preciso', 'poderia', 'pode',
  'favor', 'por favor', 'dos', 'das', 'todos', 'todas', 'relacao', 'informe', 'informar']);

// Pediu em PDF/relatório?
function pedeRelatorioPdf(texto) {
  return /\b(pdf|relatorio)\b/.test(normalizar(texto || ''));
}

// Tira do texto as palavras do pedido (e do hangar) — o que sobra é o nome do
// credenciado, quando a pessoa pede direto ("histórico do João"). null se nada sobra.
function extrairNomeMovimentacao(texto, hangar) {
  const doHangar = new Set();
  if (hangar) for (const src of [hangar.bolsaoTechparking, hangar.hangar]) {
    for (const w of normalizar(src || '').split(/[\s-]+/)) if (w.length >= 3) doHangar.add(w);
  }
  const resto = String(texto || '').trim().split(/\s+/).filter((w) => {
    const n = normalizar(w);
    if (!n || /\d/.test(n)) return false; // datas/números não são nome
    return !PALAVRAS_PEDIDO_MOV.has(n) && !doHangar.has(n);
  });
  const nome = resto.join(' ').trim();
  return nome.length >= 2 ? nome : null;
}

// Filtra movimentos por nome casando PALAVRA A PALAVRA: o nome bate se contém
// todas as palavras buscadas, em qualquer ordem. Assim "larissa oliveira almeida"
// acha "LARISSA OLIVEIRA DE ALMEIDA" (o "de" sumido no pedido não atrapalha).
function movimentosDoNome(movimentos, nomeFiltro) {
  const tokens = normalizar(nomeFiltro || '').split(/\s+/).filter((w) => w.length >= 2);
  if (!tokens.length) return movimentos || [];
  return (movimentos || []).filter((m) => {
    const n = normalizar(m.nome);
    return tokens.every((tk) => n.includes(tk));
  });
}

// Gera o relatório em PDF (com o logo) e envia como documento no grupo.
async function enviarRelatorioPdf(hangar, msg, tipo, nomeFiltro, periodoLabel, resultado) {
  try {
    const base64 = await gerarPdfMovimentacao({
      hangar, tipo, nomeFiltro, periodoLabel,
      movimentos: resultado.movimentos || [], limparNome: limparNomeCredenciado,
    });
    const alvo = nomeFiltro ? `-${normalizar(nomeFiltro).replace(/\s+/g, '-')}` : '';
    const dia = (periodoLabel || 'hoje').replace(/[^\w]+/g, '-').slice(0, 40);
    const nomeArquivo = `movimentacao-${hangar.id}${alvo}-${dia}.pdf`;
    await enviarDocumento(msg.grupoId, base64, {
      nomeArquivo,
      legenda: `📄 ${hangar.hangar || hangar.id} — ${nomeFiltro ? `${nomeFiltro}, ` : ''}${periodoLabel || 'hoje'}`,
    });
    return { status: 'movimentacao_pdf', hangarId: hangar.id, grupoId: msg.grupoId, responder: false };
  } catch (erro) {
    return {
      status: 'mov_pdf_erro', hangarId: hangar.id, grupoId: msg.grupoId, mensagem: erro.message,
      mensagemWhatsapp: '⚠️ Não consegui gerar o PDF agora. Nossa equipe foi avisada.',
      notificarAdmin: true, responder: true, etapa: 'movimentacao',
    };
  }
}

// Enfileira a consulta ao coletor, espera, filtra por nome (se houver) e formata.
// `formato` 'pdf' manda o relatório como documento; senão, texto no grupo.
async function executarMovimentacao(hangar, msg, tipo, nomeFiltro, aoReceber, periodo, formato) {
  const per = periodo || periodoDoTexto('');
  let item;
  try {
    item = filaConsultas.enfileirar({
      tipo, grupoBolsao: hangar.bolsaoTechparking || null, hangarId: hangar.id, grupoId: msg.grupoId,
      dataini: per.dataini, dataend: per.dataend,
    });
  } catch (erro) {
    return {
      status: 'erro', hangarId: hangar.id, grupoId: msg.grupoId, mensagem: erro.message,
      mensagemWhatsapp: '⚠️ Não consegui montar a consulta agora. Nossa equipe foi avisada.',
      notificarAdmin: true, responder: true, etapa: 'movimentacao',
    };
  }
  if (aoReceber) { try { await aoReceber(msg.grupoId, formato === 'pdf' ? '📄 Gerando o relatório em PDF...' : '🔎 Consultando pátio — entrada e saída...'); } catch (e) { /* aviso é conforto */ } }
  const resultado = await esperarConsulta(item.id);
  if (!resultado) {
    return {
      status: 'mov_sem_resposta', hangarId: hangar.id, grupoId: msg.grupoId,
      mensagemWhatsapp: '⚠️ O sistema do aeroporto não respondeu a tempo. Tente de novo em instantes; se persistir, nossa equipe verifica.',
      notificarAdmin: true, responder: true, etapa: 'movimentacao',
    };
  }
  if (!resultado.ok) {
    return {
      status: 'mov_erro', hangarId: hangar.id, grupoId: msg.grupoId,
      mensagem: resultado.resposta || 'falha na consulta',
      mensagemWhatsapp: '⚠️ Não consegui consultar a movimentação agora. Nossa equipe foi avisada.',
      notificarAdmin: true, responder: true, etapa: 'movimentacao',
    };
  }
  // Filtro por nome é aqui mesmo, sobre o que o coletor devolveu (o `nome` vem junto).
  if (nomeFiltro) resultado.movimentos = movimentosDoNome(resultado.movimentos, nomeFiltro);

  // PDF: manda o relatório como documento, sem a lista de texto.
  if (formato === 'pdf') return await enviarRelatorioPdf(hangar, msg, tipo, nomeFiltro, per.label, resultado);

  const LIMITE_MOV = 40;
  const fmt = formatarMovimentacao(resultado, hangar, tipo, nomeFiltro, LIMITE_MOV, per.label);
  let texto = fmt.texto;
  // Follow-up: guarda a consulta (fica na fila ~30 min) para VER MAIS e/ou PDF.
  pendencias.registrar(msg.grupoId, msg.remetenteId, {
    tipo: 'mov_pos', consultaId: item.id, hangarId: hangar.id, tipoMov: tipo,
    nomeFiltro, periodoLabel: per.label, truncado: fmt.truncado,
  });
  texto += fmt.truncado
    ? `\n\n_Mostrei os primeiros ${LIMITE_MOV}._ Responda *VER MAIS* para a lista completa, ou *SIM* para receber em PDF.`
    : '\n\nVocê quer receber esse relatório em *PDF*? Responda *SIM* ou *NÃO*.';
  return {
    status: 'movimentacao', hangarId: hangar.id, grupoId: msg.grupoId,
    mensagemWhatsapp: texto, notificarAdmin: false, responder: true, etapa: 'movimentacao',
  };
}

// Resposta ao menu: 1 (credenciados), 2 (tudo) ou um nome → executa a consulta.
async function resolverMovimentacao(pendente, msg, aoReceber) {
  const escolha = escolhaMovimentacao(msg.texto);
  if (!escolha) {
    return {
      status: 'mov_nao_entendido', hangarId: pendente.hangarId, grupoId: msg.grupoId,
      mensagemWhatsapp: 'Não entendi. Responda *1* (credenciados), *2* (tudo) ou o *nome* de um credenciado.',
      notificarAdmin: false, responder: true, etapa: 'menu_movimentacao',
    };
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  const config = carregarConfig();
  const hangar = config.hangares.find((h) => h.id === pendente.hangarId)
    || { id: pendente.hangarId, bolsaoTechparking: pendente.grupoBolsao };
  const periodo = pendente.dataini
    ? { dataini: pendente.dataini, dataend: pendente.dataend, label: pendente.periodoLabel || 'hoje' }
    : periodoDoTexto('');
  return await executarMovimentacao(hangar, msg, escolha.tipo, escolha.nome || null, aoReceber, periodo);
}

// Pergunta QUAL período com MENU numerado, quando se pede "por período" sem dizer.
function perguntarPeriodo(hangar, msg, nome) {
  pendencias.registrar(msg.grupoId, msg.remetenteId, {
    tipo: 'mov_periodo', passo: 'menu', hangarId: hangar.id,
    grupoBolsao: hangar.bolsaoTechparking || null, nome: nome || null,
  });
  return {
    status: 'mov_pede_periodo', hangarId: hangar.id, grupoId: msg.grupoId,
    mensagemWhatsapp: `🗓️ Qual período${nome ? ` de *${nome}*` : ''}?\n`
      + '*1* — Hoje\n*2* — Ontem\n*3* — Últimos 7 dias\n*4* — Outro período (escolher as datas)\n\n'
      + 'Responda com o número.',
    notificarAdmin: false, responder: true, etapa: 'movimentacao',
  };
}

// Depois de ter o período, segue: com nome vai direto; sem nome, abre o menu
// credenciados/tudo já com o período.
async function concluirPeriodo(pendente, msg, periodo, aoReceber) {
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  const config = carregarConfig();
  const hangar = config.hangares.find((h) => h.id === pendente.hangarId)
    || { id: pendente.hangarId, bolsaoTechparking: pendente.grupoBolsao };
  if (pendente.nome) return await executarMovimentacao(hangar, msg, 'credenciados', pendente.nome, aoReceber, periodo);
  pendencias.registrar(msg.grupoId, msg.remetenteId, {
    tipo: 'mov_escolha', hangarId: hangar.id, grupoBolsao: hangar.bolsaoTechparking || null,
    dataini: periodo.dataini, dataend: periodo.dataend, periodoLabel: periodo.label,
  });
  return {
    status: 'menu_movimentacao', hangarId: hangar.id, grupoId: msg.grupoId,
    mensagemWhatsapp: `🚪 *Entrada e saída — ${hangar.hangar || hangar.id}* (${periodo.label})\n\n`
      + 'O que você quer ver?\n*1* — Só credenciados\n*2* — Tudo\n\n'
      + 'Responda com o número, ou o *nome* de um credenciado.',
    notificarAdmin: false, responder: true, etapa: 'menu_movimentacao',
  };
}

// Recebe a resposta do menu de período (1/2/3/4), o sub-fluxo de datas (4), ou
// uma data/período digitado direto.
async function resolverPeriodo(pendente, msg, aoReceber) {
  const t = normalizar(msg.texto || '');
  const h = hojeSP();

  // Sub-fluxo "outro período": data inicial e depois data final.
  if (pendente.passo === 'data_inicial') {
    const ini = lerDataUnica(msg.texto);
    if (!ini) return { status: 'mov_periodo_data', hangarId: pendente.hangarId, grupoId: msg.grupoId, mensagemWhatsapp: 'Não entendi. Mande a *data inicial*, ex.: *01/10*.', notificarAdmin: false, responder: true, etapa: 'movimentacao' };
    pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pendente, passo: 'data_final', dataIniYmd: ini });
    return { status: 'mov_periodo_data', hangarId: pendente.hangarId, grupoId: msg.grupoId, mensagemWhatsapp: `Data inicial *${rotuloBr(ini)}*. E a *data final*? (ex.: *05/10*)`, notificarAdmin: false, responder: true, etapa: 'movimentacao' };
  }
  if (pendente.passo === 'data_final') {
    const fim = lerDataUnica(msg.texto);
    if (!fim) return { status: 'mov_periodo_data', hangarId: pendente.hangarId, grupoId: msg.grupoId, mensagemWhatsapp: 'Não entendi. Mande a *data final*, ex.: *05/10*.', notificarAdmin: false, responder: true, etapa: 'movimentacao' };
    return await concluirPeriodo(pendente, msg, montarFaixa(pendente.dataIniYmd, fim), aoReceber);
  }

  // Menu numerado.
  let periodo = null;
  if (/^1\b/.test(t)) periodo = montarFaixa(h, h, 'hoje');
  else if (/^2\b/.test(t)) { const d = addDias(h, -1); periodo = montarFaixa(d, d, 'ontem'); }
  else if (/^3\b/.test(t)) periodo = montarFaixa(addDias(h, -6), h, 'últimos 7 dias');
  else if (/^4\b/.test(t)) {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pendente, passo: 'data_inicial' });
    return { status: 'mov_periodo_data', hangarId: pendente.hangarId, grupoId: msg.grupoId, mensagemWhatsapp: 'Qual a *data inicial*? (ex.: *01/10*)', notificarAdmin: false, responder: true, etapa: 'movimentacao' };
  } else {
    const p = periodoDoTexto(msg.texto); // deixa digitar a data direto também
    if (p.explicito) periodo = p;
  }
  if (!periodo) {
    return {
      status: 'mov_periodo_nao_entendido', hangarId: pendente.hangarId, grupoId: msg.grupoId,
      mensagemWhatsapp: 'Responda *1* (hoje), *2* (ontem), *3* (últimos 7 dias) ou *4* (outro período).',
      notificarAdmin: false, responder: true, etapa: 'movimentacao',
    };
  }
  return await concluirPeriodo(pendente, msg, periodo, aoReceber);
}

// Depois da lista: "VER MAIS" (lista completa) ou "PDF" (relatório). Relê o
// resultado da consulta (na fila, retido ~30 min); não precisa consultar de novo.
async function resolverPosMovimentacao(pendente, msg, aoReceber) {
  const t = normalizar(msg.texto || '');
  const querMais = pendente.truncado && /\b(ver mais|mais|completa|lista completa)\b/.test(t);
  const querPdf = msg.resposta === 'sim' || /\b(pdf|relatorio)\b/.test(t);
  const recusou = msg.resposta === 'nao';
  if (!querPdf && !querMais && !recusou) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return { status: 'ignorado', motivo: 'resposta fora do contexto do relatório', grupoId: msg.grupoId, responder: false };
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (recusou && !querMais) {
    return {
      status: 'mov_pdf_recusado', grupoId: msg.grupoId,
      mensagemWhatsapp: 'Ok, não vou gerar o PDF. 👍', notificarAdmin: false, responder: true, etapa: 'movimentacao',
    };
  }
  const item = filaConsultas.consultar(pendente.consultaId);
  if (!item || !item.resultado || !item.resultado.ok) {
    return {
      status: 'mov_expirou', grupoId: msg.grupoId,
      mensagemWhatsapp: 'A lista expirou. Peça *entrada e saída* de novo para ver a atualizada.',
      notificarAdmin: false, responder: true, etapa: 'movimentacao',
    };
  }
  const config = carregarConfig();
  const hangar = config.hangares.find((h) => h.id === pendente.hangarId) || { id: pendente.hangarId };
  let resultado = item.resultado;
  if (pendente.nomeFiltro) {
    resultado = { ...resultado, movimentos: movimentosDoNome(resultado.movimentos, pendente.nomeFiltro) };
  }
  if (querPdf) {
    if (aoReceber) { try { await aoReceber(msg.grupoId, '📄 Gerando o relatório em PDF...'); } catch (e) { /* conforto */ } }
    return await enviarRelatorioPdf(hangar, msg, pendente.tipoMov, pendente.nomeFiltro, pendente.periodoLabel || 'hoje', resultado);
  }
  const fmt = formatarMovimentacao(resultado, hangar, pendente.tipoMov, pendente.nomeFiltro, 300, pendente.periodoLabel || 'hoje');
  // Depois do "ver mais", ainda deixa oferecer o PDF.
  pendencias.registrar(msg.grupoId, msg.remetenteId, {
    tipo: 'mov_pos', consultaId: pendente.consultaId, hangarId: hangar.id, tipoMov: pendente.tipoMov,
    nomeFiltro: pendente.nomeFiltro, periodoLabel: pendente.periodoLabel, truncado: false,
  });
  return {
    status: 'movimentacao', hangarId: pendente.hangarId, grupoId: msg.grupoId,
    mensagemWhatsapp: `${fmt.texto}\n\nVocê quer receber esse relatório em *PDF*? Responda *SIM* ou *NÃO*.`,
    notificarAdmin: false, responder: true, etapa: 'movimentacao',
  };
}

/**
 * Mensagens vindas de um grupo (ou número) de administração. Além dos comandos
 * de decisão (contingência, faturamento, ticket travado, em
 * responderAutorizacaoPrivada), aqui dá para CONSULTAR qualquer pátio — coisa
 * que no grupo de um hangar sai sozinha (o grupo já é o pátio), mas no hub da
 * administração precisa do nome do hangar junto. E dá para DISPARAR uma
 * mensagem a vários grupos de uma vez (com confirmação antes de enviar).
 */
/**
 * "consultar ticket <número>": o ticket já foi validado? Não valida nem gasta
 * cota. Com pátio (grupo do pátio, ou nomeado pela administração) consulta AO
 * VIVO no ValidPark — que também enxerga o que foi feito à mão no balcão — e
 * soma o nosso histórico, que vale para TODOS os pátios (o número do ticket é
 * global). Sem pátio, só o histórico.
 */
function responderConsultaTicket(ticket, hangar, base) {
  const partes = [];
  let notificarAdmin = false;

  if (hangar) {
    if (contingenciaLigada()) {
      partes.push(`⚠️ O ValidPark está em contingência — não consigo consultar o ticket ${ticket} ao vivo agora.`);
    } else {
      try {
        const previa = rodarScript('consultar-ticket.js', [hangar.id, ticket]);
        partes.push(previa.mensagemWhatsapp || `Não consegui consultar o ticket ${ticket}.`);
        notificarAdmin = previa.notificarAdmin === true;
      } catch (erro) {
        partes.push(`⚠️ Não consegui consultar o ticket ${ticket} no ValidPark agora. Tente de novo em alguns minutos.`);
        notificarAdmin = true;
      }
    }
  }

  const antes = registro.jaValidado(ticket);
  if (antes) {
    partes.push(`📒 No histórico do bot: validado em ${quandoLegivel(antes.em)}${antes.hangarId ? ` no pátio *${antes.hangarId}*` : ''}.`);
  } else if (!hangar) {
    partes.push(`Não há validação do ticket ${ticket} no histórico do bot.\n`
      + `_Para consultar ao vivo no ValidPark, diga o pátio: *consultar ticket ${ticket} aibm*._`);
  } else {
    partes.push('📒 Sem validação deste ticket no histórico do bot.');
  }

  return {
    status: 'consulta_ticket', ...base, ticket,
    jaValidadoNoHistorico: Boolean(antes),
    mensagemWhatsapp: partes.join('\n\n'),
    notificarAdmin, responder: true, etapa: 'consulta_ticket',
  };
}

/**
 * "consultar ticket" por FOTO. Três jeitos, todos só de leitura (não validam, não
 * gastam cota nem "queimam" a foto):
 *  - texto com o número: `consultar ticket 0119...` (ver responderConsultaTicket);
 *  - foto com a legenda "consultar ticket";
 *  - texto "consultar ticket" e, em seguida, a foto (pedido aberto por alguns minutos).
 * Devolve null quando a mensagem não é deste assunto, para o fluxo normal seguir.
 */
async function tratarConsultaTicket(msg, hangar, config, aoReceber) {
  const base = hangar ? { hangarId: hangar.id, grupoId: msg.grupoId } : { grupoId: msg.grupoId };
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emEspera = Boolean(pend && pend.tipo === 'consultar_ticket_foto');
  const pateo = (texto) => hangar || (texto ? acharHangarNoTexto(config, texto) : null);

  if (msg.tipo === 'texto') {
    if (msg.consultaTicket) {
      if (emEspera) pendencias.consumir(msg.grupoId, msg.remetenteId);
      return responderConsultaTicket(msg.consultaTicket.ticket, pateo(msg.texto), base);
    }
    if (interpretarPedidoConsultaTicketFoto(msg.texto)) {
      // Não atropela um pedido de validação em aberto: registrar trocaria a pendência.
      if (pend && !emEspera) {
        return {
          status: 'consulta_ticket_pedir_foto', ...base,
          mensagemWhatsapp: 'Você tem outro pedido em aberto. Para só consultar um ticket, mande a *foto* dele com a legenda *consultar ticket* '
            + '(ou escreva *consultar ticket* e o número de 12 dígitos).',
          notificarAdmin: false, responder: true, etapa: 'consulta_ticket',
        };
      }
      const alvo = pateo(msg.texto);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'consultar_ticket_foto', hangarId: alvo ? alvo.id : null });
      return {
        status: 'consulta_ticket_pedir_foto', ...base,
        mensagemWhatsapp: `📷 Mande agora a *foto do ticket* que eu confiro se já foi validado.${hangar || alvo ? '' : '\n_Se quiser a consulta ao vivo no ValidPark, diga também o pátio (ex.: consultar ticket aibm)._'}\n`
          + `⏱️ Pedido aberto por ${pendencias.VALIDADE_MS / 60000} minutos.`,
        notificarAdmin: false, responder: true, etapa: 'consulta_ticket',
      };
    }
    // Qualquer outra conversa encerra a espera: a pessoa mudou de assunto.
    if (emEspera) pendencias.consumir(msg.grupoId, msg.remetenteId);
    return null;
  }

  if (msg.tipo !== 'imagem') return null;
  const comLegenda = interpretarPedidoConsultaTicketFoto(msg.legenda) || Boolean(interpretarConsultaTicket(msg.legenda));
  if (!emEspera && !comLegenda) return null;

  const numeroNaLegenda = interpretarConsultaTicket(msg.legenda);
  if (emEspera) pendencias.consumir(msg.grupoId, msg.remetenteId);
  const alvo = pateo(msg.legenda) || (emEspera && pend.hangarId ? config.hangares.find((h) => h.id === pend.hangarId) : null) || null;
  if (numeroNaLegenda) return responderConsultaTicket(numeroNaLegenda.ticket, alvo, base);

  if (aoReceber) {
    try { await aoReceber(msg.grupoId, '🔎 Recebi a foto, lendo o ticket...'); } catch (e) { /* aviso é conforto */ }
  }
  let ocr;
  try {
    const imagem = await baixarImagemBase64(msg.messageId);
    ocr = await lerTicket({ base64: imagem.base64, mediaType: imagem.mediaType });
  } catch (erro) {
    return {
      status: 'consulta_ticket_erro', ...base, mensagem: erro.message,
      mensagemWhatsapp: '⚠️ Não consegui ler essa foto agora. Tente de novo em alguns minutos, ou escreva *consultar ticket* e o número.',
      notificarAdmin: true, responder: true, etapa: 'consulta_ticket',
    };
  }
  if (ocr.status !== 'ocr_ok') {
    return {
      status: ocr.status, ...base, mensagem: ocr.mensagem,
      mensagemWhatsapp: ocr.mensagemWhatsapp, notificarAdmin: ocr.notificarAdmin === true, responder: true, etapa: 'consulta_ticket',
    };
  }
  return responderConsultaTicket(ocr.ticket, alvo, base);
}

async function responderNoGrupoAdmin(msg, aoReceber) {
  const config = carregarConfig();

  // Disparo em andamento tem prioridade: o que o admin mandar agora é parte dele
  // (alvos, a mensagem/arte, ou SIM/NÃO). Vale também para IMAGEM — a arte entra
  // aqui —, por isso busca a pendência mesmo quando não é texto.
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  if (pend && String(pend.tipo || '').startsWith('broadcast_')) {
    return await continuarBroadcast(msg, pend, config);
  }
  // Troca de fotos de referência em andamento: as IMAGENS chegam por aqui.
  if (pend && String(pend.tipo || '').startsWith('fotosref_')) {
    const r = await responderFotosPatio(msg, config, aoReceber);
    if (r) return r;
  }
  if (pend && String(pend.tipo || '').startsWith('agendar_')) {
    const r = responderAgendar(msg);
    if (r) return r;
  }
  if (pend && String(pend.tipo || '').startsWith('reiniciar_')
      && !(msg.tipo === 'texto' && interpretarPedidoReiniciar(msg.texto))) {
    return responderReiniciar(msg, pend);
  }
  if (pend && String(pend.tipo || '').startsWith('atualizar_')
      && !(msg.tipo === 'texto' && interpretarPedidoAtualizar(msg.texto))) {
    return responderAtualizar(msg, pend);
  }
  const cmdPatio = responderComandoCriarPatio(msg, config);
  if (cmdPatio) return cmdPatio;
  const cmdCota = responderComandoAdicionarCota(msg, config);
  if (cmdCota) return cmdCota;
  const cmdAjuda = responderAjuda(msg);
  if (cmdAjuda) return cmdAjuda;
  const cmdAgendar = responderAgendar(msg);
  if (cmdAgendar) return cmdAgendar;
  const cmdConsultaTicket = await tratarConsultaTicket(msg, null, config, aoReceber);
  if (cmdConsultaTicket) return cmdConsultaTicket;
  const cmdFat = responderComandoFaturamento(msg, config);
  if (cmdFat) return cmdFat;
  const cmdAnti = responderComandoAntifraude(msg, config);
  if (cmdAnti) return cmdAnti;
  const cmdFotos = await responderFotosPatio(msg, config, aoReceber);
  if (cmdFotos) return cmdFotos;
  // Respostas dos fluxos de movimentação. Mas um PEDIDO NOVO ("entrada e saída…")
  // tem prioridade sobre uma pendência velha — senão uma oferta de PDF antiga
  // engoliria a nova consulta.
  const ehNovaMov = msg.tipo === 'texto' && interpretarPedidoMovimentacao(msg.texto);
  if (!ehNovaMov && pend && pend.tipo === 'mov_escolha') {
    return await resolverMovimentacao(pend, msg, aoReceber);
  }
  if (!ehNovaMov && pend && pend.tipo === 'mov_pos'
      && (msg.resposta === 'sim' || msg.resposta === 'nao' || /\b(pdf|relatorio|ver mais|mais|completa)\b/.test(normalizar(msg.texto || '')))) {
    return await resolverPosMovimentacao(pend, msg, aoReceber);
  }
  if (!ehNovaMov && pend && pend.tipo === 'mov_periodo') {
    return await resolverPeriodo(pend, msg, aoReceber);
  }
  if (msg.tipo === 'texto' && interpretarComandoBroadcast(msg.texto)) {
    return iniciarBroadcast(msg, config);
  }

  const hangar = msg.tipo === 'texto' ? acharHangarNoTexto(config, msg.texto) : null;

  // Entrada e saída (movimentação), nomeando o hangar: "entrada e saída do Solojet".
  // Com um NOME junto ("entrada e saída do Solojet, João"), vai direto a ele.
  if (msg.tipo === 'texto' && interpretarPedidoMovimentacao(msg.texto)) {
    if (!hangar) {
      const nomes = config.hangares.filter((h) => (h.grupoWhatsappId || '').trim()).map((h) => h.hangar || h.id);
      return {
        status: 'mov_sem_hangar', grupoId: msg.grupoId,
        mensagemWhatsapp: `De qual pátio? Diga o nome do hangar junto — ex.: *entrada e saída do Solojet*.\n\nPátios: ${nomes.join(', ')}.`,
        notificarAdmin: false, responder: true, etapa: 'movimentacao',
      };
    }
    const periodo = periodoDoTexto(msg.texto);
    const nome = extrairNomeMovimentacao(msg.texto, hangar);
    if (pediuEscolherPeriodo(msg.texto, periodo)) return perguntarPeriodo(hangar, msg, nome);
    if (nome) return await executarMovimentacao(hangar, msg, 'credenciados', nome, aoReceber, periodo, pedeRelatorioPdf(msg.texto) ? 'pdf' : 'texto');
    return menuMovimentacao(hangar, msg);
  }

  // Crédito da AWS: "crédito aws 79,52 até 03/03/2027" informa; "crédito aws" mostra.
  if (msg.tipo === 'texto') {
    const ca = interpretarCreditoAws(msg.texto);
    if (ca) return responderCreditoAws(msg, ca);
  }

  // Recarga dos créditos da Anthropic. Antes do diagnóstico: "o bot não lê as
  // fotos, recarregar sistema" é um pedido de ação, não uma pergunta de status.
  if (msg.tipo === 'texto' && interpretarPedidoRecargaAnthropic(msg.texto)) {
    return await responderRecargaAnthropic(msg, aoReceber);
  }

  // Reiniciar: "reiniciar sistema" abre o menu (serviços × servidor). Antes do
  // conserto, que só reinicia o que caiu.
  if (msg.tipo === 'texto' && !hangar && interpretarPedidoReiniciar(msg.texto)) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return responderReiniciar(msg, null);
  }

  // Atualizar servidor: menu procurar × instalar (pacotes do Ubuntu).
  if (msg.tipo === 'texto' && !hangar && interpretarPedidoAtualizar(msg.texto)) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return responderAtualizar(msg, null);
  }

  // Conserto: "consertar", "arruma o validador". Age nos problemas seguros.
  // Antes do diagnóstico (que só olha) e com hangar nenhum nomeado.
  if (msg.tipo === 'texto' && !hangar && interpretarPedidoConserto(msg.texto)) {
    return await executarConserto(msg, aoReceber);
  }

  // Investigação: "investigar", "ver os logs". Junta o pacote para a sessão do
  // Claude (Jeito A). Antes do diagnóstico-status.
  if (msg.tipo === 'texto' && !hangar && interpretarPedidoInvestigar(msg.texto)) {
    return await investigarProblema(msg, aoReceber);
  }

  // Relatório das cotas usadas no mês: data, hora e telefone de quem autorizou.
  if (msg.tipo === 'texto') {
    const pedidoRel = interpretarPedidoRelatorioCota(msg.texto);
    if (pedidoRel) return responderRelatorioCota(msg, hangar, config, pedidoRel);
  }

  // Quantas validações ainda restam num pátio: cota do bot + vagas do aeroporto.
  // Lê só arquivos locais (histórico e foto do TechParking): responde na hora,
  // sem abrir o ValidPark. Exige o pátio no texto.
  if (msg.tipo === 'texto' && interpretarPedidoCotaDisponivel(msg.texto)) {
    return responderCotaDisponivel(msg, hangar, config);
  }

  // Diagnóstico: "por que não está funcionando?", "status do sistema". Antes do
  // pátio, mas só quando NENHUM hangar foi nomeado (senão é consulta de pátio).
  if (msg.tipo === 'texto' && !hangar && interpretarPedidoDiagnostico(msg.texto)) {
    if (aoReceber) { try { await aoReceber(msg.grupoId, '🩺 Verificando o sistema...'); } catch (e) { /* aviso é conforto */ } }
    return {
      status: 'diagnostico', grupoId: msg.grupoId,
      mensagemWhatsapp: await diagnosticarSistema(),
      notificarAdmin: false, responder: true, etapa: 'diagnostico',
    };
  }

  // Pedido de pátio: o do parser normal (com verbo) OU, se um hangar foi
  // nomeado, o assunto solto. Nomear o hangar é o que separa consulta de
  // conversa — sem nome, uma palavra solta ("vagas") não vira consulta.
  const pedido = (msg.tipo === 'texto' && (msg.pedidoPatio || (hangar ? assuntoPatioNoHub(msg.texto) : null))) || null;

  if (pedido) {
    if (!hangar) {
      const nomes = config.hangares
        .filter((h) => (h.grupoWhatsappId || '').trim())
        .map((h) => h.hangar || h.id);
      const exemplo = pedido === 'credenciados' ? 'credenciados do Solojet'
        : pedido === 'tickets' ? 'tickets validados do Alljet' : 'como está o pátio do Solojet';
      return {
        status: 'admin_patio_sem_hangar', grupoId: msg.grupoId,
        mensagemWhatsapp: `De qual pátio? Diga o nome do hangar junto — ex.: *${exemplo}*.\n\n`
          + `Pátios: ${nomes.join(', ')}.`,
        notificarAdmin: false, responder: true, etapa: 'admin_patio',
      };
    }
    if (aoReceber) {
      try { await aoReceber(msg.grupoId, `🔎 Consultando o pátio ${hangar.hangar || hangar.id}...`); } catch (e) { /* aviso é conforto */ }
    }
    // Sem menu no hub: o genérico ("status") traz tudo de uma vez, que é o que
    // quem administra quer ao olhar um pátio de fora.
    const formato = pedido === 'credenciados' ? 'credenciados'
      : pedido === 'tickets' ? 'tickets' : 'ambos';
    const patio = await consultarPatio(hangar.id, { formato });
    return {
      status: patio.status, hangarId: hangar.id, grupoId: msg.grupoId,
      mensagemWhatsapp: patio.mensagemWhatsapp,
      notificarAdmin: patio.notificarAdmin === true, responder: true, etapa: `admin_patio_${formato}`,
      vagasDisponiveis: patio.disponiveis ?? null, totalVagas: patio.total ?? null,
    };
  }

  // O número do ticket na resposta ("NÃO 011011080357") só era entendido no
  // PRIVADO: no grupo a frase inteira não era um sim/não, e o bot repetia a lista
  // de pendências para sempre — com dois pedidos ou mais, o grupo não tinha como
  // decidir. Aqui, só no grupo de administração, o número sai da frase antes de
  // interpretar a resposta, como o privado faz. (Em grupo de hangar não: lá o
  // cliente responde a uma pergunta do próprio ticket dele.)
  let alvo = msg;
  if (msg.tipo === 'texto' && msg.texto) {
    const citado = (msg.texto.match(/\b(\d{12})\b/) || [])[1] || null;
    if (citado) alvo = { ...msg, ticketCitado: citado, resposta: interpretarResposta(msg.texto.replace(citado, ' ').trim()) };
  }
  return await responderAutorizacaoPrivada(alvo);
}

// Troca das FOTOS DE REFERÊNCIA de um pátio pelo WhatsApp da administração: o bot
// compara a foto do veículo do cliente com elas (conferência de local do
// antifraude). Passo a passo — escolher o pátio, mandar fotos (uma por
// mensagem ou várias de uma vez) OU um vídeo curto (o bot extrai quadros e mostra
// no grupo), responder PRONTO e confirmar com SIM. As fotos
// ficam numa área de espera até o SIM, e as antigas são copiadas antes de saírem
// (ver lib/referencias-whatsapp.js). Foto errada enfraquece ou trava a conferência
// daquele pátio, por isso a confirmação mostra o que muda.
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto. Imagem só
// importa quando há uma coleta em andamento.
const extrairQuadros = require('./lib/extrair-quadros');
const REGEX_PRONTO = /^\s*(pronto|prontinho|terminei|terminado|acabou|fim|feito|ok)\s*[.!]*\s*$/i;

async function responderFotosPatio(msg, config, aoReceber) {
  const refs = require('./lib/referencias-whatsapp');
  const referencias = require('./lib/referencias');
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && String(pend.tipo || '').startsWith('fotosref_');
  const comando = msg.tipo === 'texto' && interpretarComandoFotosPatio(msg.texto);
  if (!emAndamento && !comando) return null;

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'fotos_patio',
  });
  const nome = (id) => { const h = config.hangares.find((x) => x.id === id); return h ? (h.hangar || id) : id; };
  const plural = (n) => `${n} foto${n === 1 ? '' : 's'}`;
  const MAX = referencias.MAX_IMAGENS;
  const limparColeta = (id) => { try { refs.limparPendentes(id); } catch (e) { /* já limpa */ } };

  // Comando novo sempre recomeça (e larga o que estava na espera).
  if (comando) {
    if (emAndamento && pend.hangarId) limparColeta(pend.hangarId);
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    const lista = hangaresComGrupo(config).map((h) => h.id);
    if (!lista.length) return resposta('fotos_sem_patios', 'Não há nenhum pátio em operação cadastrado.');
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_patio', lista });
    return resposta('fotos_escolher_patio',
      '📷 *Atualizar fotos de referência* — de qual pátio?\n\nResponda o número ou o nome:\n\n'
      + lista.map((id, i) => { const n = refs.contarAtuais(id); return `*${i + 1}* ${nome(id)} — ${n ? `📷 ${plural(n)}` : 'sem fotos'}`; }).join('\n')
      + '\n\n_Para desistir, responda CANCELAR._');
  }

  if (msg.tipo === 'texto' && CANCELAR_BROADCAST.test(msg.texto || '')) {
    if (pend.hangarId) limparColeta(pend.hangarId);
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('fotos_cancelado', 'Ok, nada mudou nas fotos de referência.');
  }

  // 1) escolher o pátio (um só)
  if (pend.tipo === 'fotosref_patio') {
    if (msg.tipo !== 'texto') return resposta('fotos_escolher_patio', 'Primeiro me diga *de qual pátio* (o número ou o nome da lista). _CANCELAR para desistir._');
    const alvos = resolverAlvosBroadcast(msg.texto, pend.lista, config);
    if (alvos.length !== 1) {
      return resposta('fotos_patio_nao_entendido',
        alvos.length > 1 ? 'Uma troca de cada vez: me diga *um só* pátio (o número da lista). _CANCELAR para desistir._'
          : 'Não reconheci o pátio. Responda o *número* da lista ou o nome. _CANCELAR para desistir._');
    }
    const id = alvos[0];
    limparColeta(id);
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_coletando', hangarId: id });
    const n = refs.contarAtuais(id);
    return resposta('fotos_coletando',
      `📷 Pátio *${nome(id)}* — hoje tem ${n ? plural(n) : 'nenhuma foto'} de referência.\n\n`
      + `Mande agora as fotos *novas* (até ${MAX}), uma por mensagem ou várias de uma vez. Elas vão *substituir* as atuais.\n`
      + 'Dica: fotos que mostrem o piso, a parede e o fundo do local, de ângulos diferentes — como o carro aparece estacionado.\n'
      + `Pode mandar também um *vídeo curto* (até ${extrairQuadros.MAX_SEGUNDOS} s, andando devagar): eu tiro os quadros e mostro aqui para você conferir.\n\n`
      + 'Quando terminar, responda *PRONTO*; *LIMPAR* recomeça as fotos. _CANCELAR para desistir._\n'
      + `⏱️ Cada foto renova o prazo de ${pendencias.VALIDADE_MS / 60000} minutos.`);
  }

  // 2) receber as fotos
  if (pend.tipo === 'fotosref_coletando') {
    const id = pend.hangarId;
    if (msg.tipo === 'imagem') {
      let r;
      try {
        const img = await baixarImagemBase64(msg.messageId);
        r = refs.guardarPendente(id, { mimetype: img.mediaType, base64: img.base64, idMensagem: msg.messageId });
      } catch (erro) {
        return resposta('fotos_erro', '⚠️ Não consegui baixar essa foto. Mande de novo.');
      }
      if (!r.ok) return resposta('fotos_recusada', `⚠️ ${r.motivo}`);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_coletando', hangarId: id }); // renova o prazo
      return resposta('fotos_recebida',
        r.total > MAX
          ? `📷 Recebi (${r.total}). Só uso as ${MAX} primeiras. Responda *PRONTO* para continuar.`
          : `📷 Recebi a foto ${r.total} (até ${MAX}). Mande mais ou responda *PRONTO*.`);
    }
    if (msg.tipo === 'texto' && /^\s*(limpar|recomecar|recomeçar|apagar tudo)\s*[.!]*\s*$/i.test(msg.texto || '')) {
      limparColeta(id);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_coletando', hangarId: id });
      return resposta('fotos_limpas', `Limpei o que eu tinha recebido do *${nome(id)}*. Mande as fotos (ou o vídeo) de novo.`);
    }
    if (msg.tipo === 'video') {
      const vagas = MAX - refs.listarPendentes(id).length;
      if (vagas <= 0) return resposta('fotos_recebida', `Já tenho as ${MAX} fotos. Responda *PRONTO* para continuar ou *LIMPAR* para recomeçar.`);
      if (msg.segundos && msg.segundos > extrairQuadros.MAX_SEGUNDOS) {
        return resposta('fotos_recusada', `⚠️ O vídeo tem ${msg.segundos} s — o limite é ${extrairQuadros.MAX_SEGUNDOS} s. Mande um mais curto.`);
      }
      if (msg.tamanhoBytes && msg.tamanhoBytes > extrairQuadros.MAX_BYTES_VIDEO) {
        return resposta('fotos_recusada', `⚠️ O vídeo é pesado demais (${(msg.tamanhoBytes / 1048576).toFixed(0)} MB) — o limite é ${extrairQuadros.MAX_BYTES_VIDEO / 1048576} MB.`);
      }
      if (aoReceber) { try { await aoReceber(msg.grupoId, '🎞️ Recebi o vídeo, tirando os quadros...'); } catch (e) { /* aviso é conforto */ } }
      let quadros;
      try {
        const v = await baixarImagemBase64(msg.messageId);
        quadros = extrairQuadros.extrairQuadros(v.base64, { quantidade: vagas });
      } catch (erro) {
        const motivos = {
          sem_ffmpeg: '⚠️ Não consigo tirar quadros de vídeo: falta instalar o programa *ffmpeg* no servidor (suporte técnico: `sudo apt install ffmpeg`). Mande *fotos* por enquanto.',
          longo: `⚠️ ${erro.message} Mande um vídeo mais curto.`,
          grande: `⚠️ ${erro.message}`,
        };
        return resposta('fotos_recusada', motivos[erro.codigo] || '⚠️ Não consegui ler esse vídeo. Tente de novo ou mande fotos.');
      }
      let guardados = 0;
      for (const [k, q] of quadros.entries()) {
        const r = refs.guardarPendente(id, { mimetype: q.mimetype, base64: q.base64, idMensagem: `${msg.messageId}q${k}` });
        if (r.ok) guardados += 1;
      }
      // Mostra os quadros no grupo: quem aprova precisa ver o que vai valer.
      for (const [k, q] of quadros.entries()) {
        try { await enviarImagem(msg.grupoId, q.base64, { legenda: `Quadro ${k + 1} de ${quadros.length} (${q.instante}s)`, nomeArquivo: `quadro-${k + 1}.jpg` }); } catch (e) { /* a prévia é conforto */ }
      }
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_coletando', hangarId: id }); // renova o prazo
      return resposta('fotos_recebida',
        `🎞️ Tirei *${guardados} quadro${guardados === 1 ? '' : 's'}* do vídeo e mandei acima (${refs.listarPendentes(id).length} de ${MAX} no total).\n`
        + 'Se algum estiver borrado ou não mostrar o pátio, responda *LIMPAR* e mande de novo. Se estiverem bons, responda *PRONTO*.');
    }
    if (msg.tipo === 'texto' && REGEX_PRONTO.test(msg.texto || '')) {
      const qtd = Math.min(refs.listarPendentes(id).length, MAX);
      if (!qtd) return resposta('fotos_nenhuma', 'Ainda não recebi nenhuma foto. Mande as fotos novas ou responda *CANCELAR*.');
      const atuais = refs.contarAtuais(id);
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fotosref_confirma', hangarId: id, qtd });
      return resposta('fotos_confirmar',
        `Vou *substituir* ${atuais ? `as ${plural(atuais)} atuais` : 'as fotos (hoje não há nenhuma)'} do *${nome(id)}* por *${plural(qtd)} nova${qtd === 1 ? '' : 's'}*.\n\n`
        + 'As atuais ficam guardadas numa cópia. ⚠️ Fotos erradas enfraquecem ou travam a conferência de local deste pátio — confira que são do lugar certo.\n\n'
        + 'Confirma? Responda *SIM* ou *NÃO*.');
    }
    return resposta('fotos_aguardando',
      `Estou esperando as fotos do *${nome(id)}*. Mande as imagens e responda *PRONTO*, ou *CANCELAR* para desistir.`);
  }

  // 3) confirmar
  if (msg.tipo !== 'texto' || (msg.resposta !== 'sim' && msg.resposta !== 'nao')) {
    return resposta('fotos_confirma_nao_entendido', 'Responda *SIM* para trocar as fotos ou *NÃO* para cancelar.');
  }
  const id = pend.hangarId;
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') {
    limparColeta(id);
    return resposta('fotos_cancelado', 'Ok, mantive as fotos atuais.');
  }
  let r;
  try { r = refs.aplicar(id); } catch (erro) {
    return { ...resposta('fotos_erro', `⚠️ ${erro.message}`), mensagem: erro.message, notificarAdmin: true };
  }
  return {
    ...resposta('fotos_atualizadas',
      `✅ Fotos de referência do *${nome(id)}* atualizadas: *${plural(r.novas)}* nova${r.novas === 1 ? '' : 's'}`
      + `${r.substituidas ? ` (substituíram ${r.substituidas})` : ''}.\n\nA conferência de local já usa as novas.`),
    mensagem: `Fotos de referência de ${nome(id)} trocadas por ${msg.remetente || msg.grupoId} via WhatsApp (${r.novas} nova(s), ${r.substituidas} substituída(s)).`,
  };
}

// Agendar uma ação de manutenção para um horário: "agendar reiniciar servidor
// domingo 03:00". Confirma ANTES de guardar, mostrando a data por extenso — erro de
// interpretação de horário vira reinício fora de hora. Quem executa é o timer do
// systemd (scripts/executar-agendamentos.js), que avisa o grupo 10 min antes.
// Também: "agendamentos" lista e "cancelar agendamento" cancela. Só administração.
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto.
function responderAgendar(msg) {
  if (msg.tipo !== 'texto' && msg.tipo !== 'texto_privado') return null;
  const ag = require('./lib/agendamentos');
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && String(pend.tipo || '').startsWith('agendar_');
  const cmd = interpretarComandoAgendar(msg.texto);
  const pedidoLista = cmd ? null : interpretarPedidoAgendamentos(msg.texto);
  if (!emAndamento && !cmd && !pedidoLista) return null;
  // "ajuda" no meio de um agendamento segue para a ajuda (o agendamento fica esperando).
  if (emAndamento && !cmd && !pedidoLista && interpretarPedidoAjuda(msg.texto)) return null;

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'agendar',
  });
  const agora = new Date();
  const limpar = () => { if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId); };
  const linhaDe = (j, i) => `*${i + 1}* ${ag.ACOES[j.acao].rotulo[0].toUpperCase()}${ag.ACOES[j.acao].rotulo.slice(1)} — ${ag.formatarQuando(new Date(j.quandoIso), agora)}`;
  const EXEMPLOS = 'Exemplos: *03:00*, *amanhã 04:30*, *domingo 3h*, *15/11 02:00*.';

  const perguntarHorario = (acao, dia, aviso = '') => {
    limpar();
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'agendar_quando', acao, dia: dia === undefined ? null : dia });
    return resposta('agendar_perguntar_horario', `${aviso}Para que horas vou *${ag.ACOES[acao].rotulo}*? ${EXEMPLOS}\\n_CANCELAR para desistir._`);
  };

  // Calcula o horário e pede a confirmação; erros voltam com o motivo.
  const propor = (acao, spec) => {
    const r = ag.calcularQuando(spec, agora);
    if (r.erro === 'hora_invalida') return perguntarHorario(acao, spec.dia, '⚠️ Não entendi esse horário. ');
    if (r.erro === 'ja_passou') return perguntarHorario(acao, null, '⚠️ Esse horário de hoje já passou. ');
    if (r.erro === 'data_invalida') { limpar(); return resposta('agendar_erro', '⚠️ Essa data não existe. Mande o comando de novo, por exemplo: *agendar reiniciar servidor 15/11 03:00*.'); }
    if (r.erro === 'longe') { limpar(); return resposta('agendar_erro', `⚠️ Só agendo até ${ag.MAX_DIAS} dias à frente. Mande o comando de novo com uma data mais próxima.`); }
    limpar();
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'agendar_confirma', acao, quandoIso: r.quando.toISOString() });
    return resposta('agendar_confirmar',
      `🗓️ Vou *${ag.ACOES[acao].rotulo}* em *${ag.formatarQuando(r.quando, agora)}*.\\n`
      + (r.adiouParaAmanha ? '_(o horário de hoje já passou, então marquei para amanhã)_\\n' : '')
      + `\\n${ag.ACOES[acao].impacto} Aviso aqui ${ag.AVISO_MIN} minutos antes.\\n\\nConfirma? Responda *SIM* ou *NÃO*.`);
  };

  const seguir = (acao, spec) => (spec.hora === null || spec.hora === undefined ? perguntarHorario(acao, spec.dia) : propor(acao, spec));

  // ---- comando novo: sempre recomeça
  if (cmd) {
    limpar();
    if (!cmd.acao) {
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'agendar_o_que', hora: cmd.hora, minuto: cmd.minuto, dia: cmd.dia });
      return resposta('agendar_perguntar_acao', 'Agendar o quê?\\n\\n*1* reiniciar os *serviços* (cerca de 1 min)\\n*2* reiniciar o *servidor* (2 a 3 min)\\n*3* instalar as *atualizações*\\n\\n_CANCELAR para desistir._');
    }
    return seguir(cmd.acao, cmd);
  }

  // ---- ver / cancelar o que está agendado
  if (pedidoLista) {
    const ativos = ag.listarAtivos();
    if (!ativos.length) { limpar(); return resposta('agendar_vazio', 'Não há nada agendado.'); }
    const lista = ativos.map(linhaDe).join('\\n');
    if (pedidoLista.tipo === 'listar') return resposta('agendar_lista', `🗓️ *Agendamentos*\\n\\n${lista}\\n\\n_Para cancelar: *cancelar agendamento*._`);
    limpar();
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'agendar_cancelar', ids: ativos.map((j) => j.id) });
    return resposta('agendar_cancelar_qual', `🗓️ *Cancelar qual?*\\n\\n${lista}\\n\\nResponda o *número*, ou *TODOS*. _Para desistir, responda CANCELAR._`);
  }

  // ---- respostas às perguntas em andamento
  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    limpar();
    return resposta('agendar_cancelado', 'Ok, nada foi agendado.');
  }

  if (pend.tipo === 'agendar_o_que') {
    const t = normalizar(msg.texto || '');
    const acao = /^\s*1\b|\bservic/.test(t) ? 'servicos' : /^\s*2\b|\bservidor|\bmaquina/.test(t) ? 'servidor' : /^\s*3\b|\batualiz|\binstal/.test(t) ? 'atualizar' : null;
    if (!acao) return resposta('agendar_acao_nao_entendida', 'Não entendi. Responda *1* (serviços), *2* (servidor) ou *3* (atualizações). _CANCELAR para desistir._');
    return seguir(acao, { hora: pend.hora, minuto: pend.minuto, dia: pend.dia });
  }

  if (pend.tipo === 'agendar_quando') {
    const h = interpretarHorario(msg.texto);
    if (h.hora === null) return resposta('agendar_horario_nao_entendido', `Não entendi o horário. ${EXEMPLOS} _CANCELAR para desistir._`);
    return propor(pend.acao, { hora: h.hora, minuto: h.minuto, dia: h.dia === null ? pend.dia : h.dia });
  }

  if (pend.tipo === 'agendar_cancelar') {
    const t = normalizar(msg.texto || '');
    if (/\btodos?\b/.test(t)) { const n = ag.cancelarTodos(); limpar(); return resposta('agendar_cancelados', `✅ ${n} agendamento(s) cancelado(s).`); }
    const n = Number((t.match(/\b(\d{1,2})\b/) || [])[1]);
    const id = pend.ids[n - 1];
    if (!id) return resposta('agendar_cancelar_nao_entendido', 'Responda o *número* da lista ou *TODOS*. _CANCELAR para desistir._');
    const j = ag.cancelar(id);
    limpar();
    return resposta('agendar_cancelados', j ? `✅ Cancelei: ${ag.ACOES[j.acao].rotulo}, ${ag.formatarQuando(new Date(j.quandoIso), agora)}.` : 'Esse agendamento já não está ativo.');
  }

  // agendar_confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return resposta('agendar_confirma_nao_entendido', 'Responda *SIM* para agendar ou *NÃO* para cancelar.');
  }
  limpar();
  if (msg.resposta === 'nao') return resposta('agendar_cancelado', 'Ok, nada foi agendado.');
  try {
    const j = ag.criar({ acao: pend.acao, quando: new Date(pend.quandoIso), grupoId: msg.grupoId, quem: msg.remetente || null }, agora);
    return {
      ...resposta('agendado', `✅ Agendado: *${ag.ACOES[j.acao].rotulo}* — ${ag.formatarQuando(new Date(j.quandoIso), agora)}.\\n\\nAviso aqui ${ag.AVISO_MIN} minutos antes. *agendamentos* lista; *cancelar agendamento* cancela.`),
      mensagem: `Agendado por ${msg.remetente || msg.grupoId}: ${ag.ACOES[j.acao].rotulo} em ${j.quandoIso}.`,
    };
  } catch (erro) {
    const motivos = { duplicado: 'Já existe esse mesmo agendamento.', limite: `Já há ${ag.MAX_ATIVOS} agendamentos ativos — cancele algum (*cancelar agendamento*).`, passado: 'Esse horário já passou. Mande o comando de novo.', longe: `Só agendo até ${ag.MAX_DIAS} dias à frente.` };
    return resposta('agendar_erro', `⚠️ ${motivos[erro.codigo] || `Não consegui agendar: ${erro.message}`}`);
  }
}

// Índice de comandos da administração: "ajuda" lista tudo; "ajuda <assunto>" dá o
// passo a passo (ver lib/ajuda-admin.js). Só texto, e só na administração.
function responderAjuda(msg) {
  if (msg.tipo !== 'texto' && msg.tipo !== 'texto_privado') return null;
  const pedido = interpretarPedidoAjuda(msg.texto);
  if (!pedido) return null;
  const ajuda = require('./lib/ajuda-admin');
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'ajuda',
  });
  if (!pedido.topico) return resposta('ajuda_indice', ajuda.indice());
  const d = ajuda.detalhe(pedido.topico);
  return d ? resposta('ajuda_detalhe', d)
    : resposta('ajuda_sem_assunto', `Não achei "${pedido.topico}" na ajuda. Mande *ajuda* para ver todos os comandos.`);
}

// Liga/desliga o ANTIFRAUDE pelo WhatsApp da administração: a exigência de foto
// do veículo estacionado no pátio e a conferência do local (`exigeFotoVeiculoNoLocal`).
// Mesmo passo a passo do faturamento — o comando, a escolha dos pátios (TODOS ou
// números) e a confirmação SIM/NÃO —, porque mexe num controle antifraude: ligar
// exige o cliente ir ao carro; DESLIGAR tira a checagem, e quem decide precisa ver
// quais pátios mudam. A lista traz TODOS os pátios, mas só se LIGA onde há o local
// cadastrado (descrição ou fotos de referência): sem ele a conferência não tem com
// o que comparar, todo ticket volta "indeterminado" e NADA valida naquele pátio.
// Também responde à consulta "quais pátios estão com antifraude".
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto.
function responderComandoAntifraude(msg, config) {
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && String(pend.tipo || '').startsWith('antifraude_');
  const comando = msg.tipo === 'imagem' ? null : interpretarComandoAntifraude(msg.texto);
  const consulta = comando === null && msg.tipo !== 'imagem' && interpretarConsultaAntifraude(msg.texto);
  if (!emAndamento && comando === null && !consulta) return null;

  const referenciaDe = require('./lib/conferir-local').referenciaDe;
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'comando_antifraude',
  });
  const hangarDe = (id) => config.hangares.find((x) => x.id === id) || {};
  const nome = (id) => { const h = hangarDe(id); return h.hangar || id; };
  const ligado = (id) => hangarDe(id).exigeFotoVeiculoNoLocal === true;
  const temLocal = (id) => referenciaDe(hangarDe(id)) !== null;
  const verbo = (ligar) => (ligar ? 'LIGAR' : 'DESLIGAR');
  const nomes = (ids) => ids.map(nome).join(', ');
  const todos = () => hangaresComGrupo(config).map((h) => h.id);

  // Consulta: responde sem mexer em nada, nem em um comando que esteja no meio.
  if (consulta) {
    const lista = todos();
    const on = lista.filter(ligado);
    const offComLocal = lista.filter((id) => !ligado(id) && temLocal(id));
    const offSemLocal = lista.filter((id) => !ligado(id) && !temLocal(id));
    const linhas = ['🛡️ *Antifraude* (foto do veículo + conferência do local)', ''];
    linhas.push(on.length ? `🛡️ *Ligado em ${on.length}:* ${nomes(on)}` : '⛔ *Ligado em nenhum pátio.*');
    if (offComLocal.length) linhas.push(`⛔ *Desligado, pode ligar (${offComLocal.length}):* ${nomes(offComLocal)}`);
    if (offSemLocal.length) linhas.push(`⚠️ *Desligado, sem local cadastrado (${offSemLocal.length}):* ${nomes(offSemLocal)} — não dá para ligar sem o local.`);
    linhas.push('', '_Para mudar: *ativar antifraude* ou *desativar antifraude*._');
    return resposta('antifraude_consulta', linhas.join('\n'));
  }

  const pedirConfirmacao = (ligar, alvos, lista) => {
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    // Ligar só onde há o local cadastrado; desligar vale em qualquer pátio.
    const semLocal = ligar ? alvos.filter((id) => !temLocal(id) && !ligado(id)) : [];
    const mudam = alvos.filter((id) => ligado(id) !== ligar && (!ligar || temLocal(id)));
    const avisoSemLocal = semLocal.length
      ? `⚠️ *Não vou ligar* (sem o local cadastrado — a conferência não teria com o que comparar, todo ticket ficaria "indeterminado" e *nenhum validaria*): ${nomes(semLocal.slice(0, 8))}${semLocal.length > 8 ? ` e mais ${semLocal.length - 8}` : ''}.`
      : '';
    if (!mudam.length) {
      if (semLocal.length) {
        return resposta('antifraude_sem_local', `${avisoSemLocal}\n\nPara ligar nesses pátios é preciso cadastrar o local primeiro (suporte técnico).`);
      }
      return resposta('antifraude_sem_mudanca',
        `O antifraude já está *${ligar ? 'ligado' : 'desligado'}* em ${alvos.length === lista.length ? 'todos os pátios' : nomes(alvos)}. Nada a mudar.`);
    }
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'antifraude_confirma', ligar, alvos: mudam, semLocal });
    return resposta('antifraude_confirmar',
      `Vou *${verbo(ligar)}* o antifraude em ${mudam.length === lista.length ? `*todos os ${mudam.length} pátios*` : `*${mudam.length} pátio(s)*`}:\n\n`
      + `${mudam.map((id) => `• ${nome(id)}`).join('\n')}\n\n`
      + (avisoSemLocal ? `${avisoSemLocal}\n\n` : '')
      + (ligar
        ? 'Com o antifraude ligado, o cliente manda a foto do ticket e *depois* a foto do veículo estacionado no pátio. O bot confere o local e só valida se for compatível.\n\n'
        : '⚠️ Com o antifraude *desligado*, o bot valida só com a foto do ticket: *não pede a foto do veículo nem confere o local*. Use só se for mesmo necessário.\n\n')
      + 'Confirma? Responda *SIM* ou *NÃO*.');
  };

  // Comando novo sempre recomeça, mesmo no meio de outro.
  if (comando !== null) {
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    const lista = todos();
    if (!lista.length) return resposta('antifraude_sem_patios', 'Não há nenhum pátio em operação cadastrado.');
    if (/\b(todos|todas|ambos|ambas|os dois)\b/i.test(normalizar(msg.texto || ''))) return pedirConfirmacao(comando, lista, lista);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'antifraude_alvos', ligar: comando, lista });
    return resposta('antifraude_escolher_patios',
      `🛡️ *${verbo(comando)} antifraude*\n\nEm quais pátios? Responda *TODOS*, ou os números separados por vírgula (ex.: _1, 3_):\n\n`
      + lista.map((id, i) => `*${i + 1}* ${nome(id)} — ${ligado(id) ? '🛡️ ligado' : `⛔ desligado${temLocal(id) ? '' : ' ⚠️ sem local'}`}`).join('\n')
      + '\n\n_Para desistir, responda CANCELAR._');
  }

  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('antifraude_cancelado', 'Ok, nada mudou no antifraude.');
  }

  if (pend.tipo === 'antifraude_alvos') {
    const alvos = resolverAlvosBroadcast(msg.texto, pend.lista, config);
    if (!alvos.length) {
      return resposta('antifraude_patios_nao_entendido',
        'Não reconheci os pátios. Responda *TODOS* ou os números da lista (ex.: _1, 3_). _CANCELAR para desistir._');
    }
    return pedirConfirmacao(pend.ligar, alvos, pend.lista);
  }

  // antifraude_confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return resposta('antifraude_confirma_nao_entendido', `Responda *SIM* para ${pend.ligar ? 'ligar' : 'desligar'} o antifraude ou *NÃO* para cancelar.`);
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') return resposta('antifraude_cancelado', 'Ok, nada mudou no antifraude.');

  // Relê o arquivo: entre a pergunta e o SIM o painel pode ter salvo algo — e a
  // trava do local vale de novo aqui, não só na pergunta.
  const atual = carregarConfig();
  const mudados = [];
  const recusados = [];
  for (const id of pend.alvos) {
    const h = atual.hangares.find((x) => x.id === id);
    if (!h) continue;
    if (pend.ligar && referenciaDe(h) === null) { recusados.push(h.hangar || id); continue; }
    h.exigeFotoVeiculoNoLocal = pend.ligar;
    mudados.push(h.hangar || id);
  }
  if (!mudados.length) return resposta('antifraude_sem_local', `Não liguei: ${recusados.join(', ')} está sem o local cadastrado.`);
  const quem = msg.remetente || msg.grupoId;
  try {
    salvarEComitar(atual, `Antifraude (foto do veículo) ${pend.ligar ? 'LIGADO' : 'DESLIGADO'} em ${mudados.join(', ')} por ${quem} (WhatsApp)`, 'Bot do WhatsApp');
  } catch (erro) {
    return {
      ...resposta('erro', '⚠️ Não consegui salvar a mudança do antifraude. Nada mudou — tente de novo.'),
      mensagem: erro.message, notificarAdmin: true,
    };
  }
  return {
    ...resposta(pend.ligar ? 'antifraude_ligado' : 'antifraude_desligado',
      `${pend.ligar ? '🛡️' : '⛔'} Antifraude *${pend.ligar ? 'ligado' : 'desligado'}* em:\n\n${mudados.map((n) => `• ${n}`).join('\n')}`
      + (pend.ligar ? '\n\nA partir de agora o bot pede a foto do veículo antes de validar.' : '\n\nA partir de agora o bot valida só com a foto do ticket.')
      + (recusados.length ? `\n\n⚠️ Não liguei (sem local cadastrado): ${recusados.join(', ')}.` : '')),
    mensagem: `Antifraude ${pend.ligar ? 'LIGADO' : 'DESLIGADO'} em ${mudados.join(', ')} por ${quem} via WhatsApp.`,
  };
}

// Liga/desliga o faturamento por pátio pelo WhatsApp da administração (grupo
// "Adm Bot" ou privado de admin). Mexe na mesma chave do painel,
// `faturamentoDesligado`. O passo a passo é o do disparo: o comando, a escolha
// dos pátios (TODOS, números ou nomes) e a confirmação SIM/NÃO — os dois
// sentidos confirmam, porque o resumo mostra QUAIS pátios mudam, e ligar
// significa boleto real.
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto.
function responderComandoFaturamento(msg, config) {
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && String(pend.tipo || '').startsWith('fatcmd_');
  const comando = msg.tipo === 'imagem' ? null : interpretarComandoFaturamento(msg.texto);
  if (!emAndamento && comando === null) return null;

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'comando_faturamento',
  });
  const nome = (id) => { const h = config.hangares.find((x) => x.id === id); return h ? (h.hangar || id) : id; };
  const estado = (id) => (config.hangares.find((x) => x.id === id) || {}).faturamentoDesligado === true ? 'desligado' : 'ligado';
  const verbo = (ligar) => (ligar ? 'LIGAR' : 'DESLIGAR');

  const pedirConfirmacao = (ligar, alvos, lista) => {
    const mudam = alvos.filter((id) => (estado(id) === 'ligado') !== ligar);
    if (!mudam.length) {
      if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
      return resposta('faturamento_sem_mudanca',
        `O faturamento já está *${ligar ? 'ligado' : 'desligado'}* em ${alvos.length === lista.length ? 'todos os pátios' : alvos.map(nome).join(', ')}. Nada a mudar.`);
    }
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fatcmd_confirma', ligar, alvos: mudam });
    return resposta('faturamento_confirmar',
      `Vou *${verbo(ligar)}* o faturamento em ${mudam.length === lista.length ? `*todos os ${mudam.length} pátios*` : `*${mudam.length} pátio(s)*`}:\n\n`
      + `${mudam.map((id) => `• ${nome(id)}`).join('\n')}\n\n`
      + (ligar
        ? 'Com o faturamento ligado, o bot passa a *oferecer cobrança* (ticket vencido sem cota e pátio sem vaga) — o boleto é real e só sai com o SIM da administração.\n\n'
        : 'Com o faturamento desligado, o bot *não oferece cobrança*: ticket vencido sem cota vai para a administração e pátio sem vaga trava direto.\n\n')
      + 'Confirma? Responda *SIM* ou *NÃO*.');
  };

  // Comando novo sempre recomeça, mesmo no meio de outro.
  if (comando !== null) {
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    const lista = hangaresComGrupo(config).map((h) => h.id);
    if (!lista.length) return resposta('faturamento_sem_patios', 'Não há nenhum pátio em operação cadastrado.');
    // Pátios já citados no comando ("desligar faturamento do VOASP", "...de
    // todos") pulam a lista e vão direto à confirmação.
    const citados = resolverAlvosBroadcast(String(msg.texto || '').replace(/\d+/g, ' '), lista, config);
    if (citados.length) return pedirConfirmacao(comando, citados, lista);
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'fatcmd_alvos', ligar: comando, lista });
    return resposta('faturamento_escolher_patios',
      `💰 *${verbo(comando)} faturamento*\n\nEm quais pátios? Responda *TODOS*, ou os números separados por vírgula (ex.: _1, 3, 5_):\n\n`
      + lista.map((id, i) => `*${i + 1}* ${nome(id)} — ${estado(id) === 'ligado' ? '💰 ligado' : '⛔ desligado'}`).join('\n')
      + '\n\n_Para desistir, responda CANCELAR._');
  }

  if (CANCELAR_BROADCAST.test(msg.texto || '')) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('faturamento_cancelado', 'Ok, nada mudou no faturamento.');
  }

  if (pend.tipo === 'fatcmd_alvos') {
    const alvos = resolverAlvosBroadcast(msg.texto, pend.lista, config);
    if (!alvos.length) {
      return resposta('faturamento_patios_nao_entendido',
        'Não reconheci os pátios. Responda *TODOS* ou os números da lista (ex.: _1, 3_). _CANCELAR para desistir._');
    }
    return pedirConfirmacao(pend.ligar, alvos, pend.lista);
  }

  // fatcmd_confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return resposta('faturamento_confirma_nao_entendido', `Responda *SIM* para ${pend.ligar ? 'ligar' : 'desligar'} o faturamento ou *NÃO* para cancelar.`);
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') return resposta('faturamento_cancelado', 'Ok, nada mudou no faturamento.');

  // Relê o arquivo: entre a pergunta e o SIM o painel pode ter salvo algo.
  const atual = carregarConfig();
  const mudados = [];
  for (const id of pend.alvos) {
    const h = atual.hangares.find((x) => x.id === id);
    if (!h) continue;
    // Ligado é a AUSÊNCIA da chave — o padrão de todo pátio novo.
    if (pend.ligar) delete h.faturamentoDesligado;
    else h.faturamentoDesligado = true;
    mudados.push(h.hangar || id);
  }
  const quem = msg.remetente || msg.grupoId;
  try {
    salvarEComitar(atual, `Faturamento ${pend.ligar ? 'LIGADO' : 'desligado'} em ${mudados.join(', ')} por ${quem} (WhatsApp)`, 'Bot do WhatsApp');
  } catch (erro) {
    return {
      ...resposta('erro', '⚠️ Não consegui salvar a mudança do faturamento. Nada mudou — tente de novo.'),
      mensagem: erro.message, notificarAdmin: true,
    };
  }
  return {
    ...resposta(pend.ligar ? 'faturamento_ligado' : 'faturamento_desligado',
      `${pend.ligar ? '💰' : '⛔'} Faturamento *${pend.ligar ? 'ligado' : 'desligado'}* em:\n\n${mudados.map((n) => `• ${n}`).join('\n')}`),
    mensagem: `Faturamento ${pend.ligar ? 'LIGADO' : 'desligado'} em ${mudados.join(', ')} por ${quem} via WhatsApp.`,
  };
}

// "voa" é como chamam o VOASP: aceita a palavra (3+ letras) que é começo do
// nome de UM só pátio em operação. Mais de um candidato = não adivinha.
function acharHangarPorApelido(config, texto) {
  const palavras = normalizar(texto || '').split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
  const candidatos = config.hangares.filter((h) => (h.grupoWhatsappId || '').trim()
    && palavras.some((w) => [h.hangar, h.id].filter(Boolean).some((n) => normalizar(n).startsWith(w))));
  return candidatos.length === 1 ? candidatos[0] : null;
}

// Relatório das cotas usadas no mês: uma linha por validação, com data, hora
// (horário de São Paulo), ticket, placa e QUEM autorizou — nome e telefone de
// quem respondeu SIM à pergunta da cota. Sai do mesmo histórico que a cota
// conta, então relatório e saldo nunca discordam.
//
// O telefone só existe nas validações feitas depois de 04/11/2026 (antes o
// histórico guardava só o nome); nas anteriores aparece "—".
function responderRelatorioCota(msg, hangar, config, pedido) {
  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'admin_relatorio_cota',
  });
  if (!hangar) hangar = acharHangarPorApelido(config, msg.texto);
  if (!hangar) {
    const nomes = config.hangares.filter((h) => (h.grupoWhatsappId || '').trim() && cotaMensal.limiteBase(h) !== null).map((h) => h.hangar || h.id);
    return resposta('admin_relatorio_cota_sem_hangar',
      `De qual pátio? Diga o nome junto — ex.: *relatório das cotas do VOASP*.\n\nPátios com cota: ${nomes.join(', ') || 'nenhum'}.`);
  }

  const quando = new Date();
  if (pedido.mesAnterior) quando.setMonth(quando.getMonth() - 1, 15);
  const s = cotaMensal.situacao(hangar, quando);
  const linhasMes = registro.ultimos(Infinity, { hangarId: hangar.id, apenasValidados: true })
    .filter((l) => l.em && cotaMensal.mesAtual(l.em) === s.mes)
    .reverse(); // do mais antigo para o mais novo

  const dataHora = (iso) => new Date(iso).toLocaleString('pt-BR', {
    timeZone: cotaMensal.FUSO, day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit',
  }).replace(',', '');
  const LIMITE = 40;
  const mostradas = linhasMes.slice(-LIMITE);

  const cab = [`📋 *Relatório de cotas — ${hangar.hangar || hangar.id}* (${s.mes})`];
  if (s.temCota) {
    cab.push(`Teto: *${s.limite}*${s.extra ? ` (${s.base} + ${s.extra} extras)` : ''} — *${s.usadas} usadas*, ${s.restantes} restantes`);
  } else {
    cab.push(`Sem cota mensal contratada — ${linhasMes.length} validações no mês`);
  }
  if (!linhasMes.length) return resposta('admin_relatorio_cota', `${cab.join('\n')}\n\nNenhuma validação neste mês.`);

  const linhas = mostradas.map((l, i) => {
    const n = linhasMes.length - mostradas.length + i + 1;
    const quem = [l.remetente || 'sem nome', l.telefone ? formatarTelefone(l.telefone) : '—'].join(' · ');
    return `*${n}.* ${dataHora(l.em)} — ticket ${l.ticket || '—'}${l.placa && !l.placaEhGenerica ? ` — ${l.placa}` : ''}\n      👤 ${quem}`;
  });
  const rodape = [];
  if (linhasMes.length > mostradas.length) rodape.push(`_Mostrando as ${mostradas.length} mais recentes de ${linhasMes.length}._`);
  if (linhasMes.some((l) => !l.telefone)) rodape.push('_"—" = validação anterior a 04/11/2026: o histórico guardava só o nome._');
  return resposta('admin_relatorio_cota', `${cab.join('\n')}\n\n${linhas.join('\n')}${rodape.length ? `\n\n${rodape.join('\n')}` : ''}`);
}

// "Quantas validações disponíveis no VOA?" — as duas travas que valem ao mesmo
// tempo: a cota contratada do bot (conta o histórico do mês) e as vagas do
// pátio no aeroporto (foto do TechParking). A que for menor é o que dá para
// validar agora.
function responderCotaDisponivel(msg, hangar, config) {

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'admin_cota',
  });
  if (!hangar) hangar = acharHangarPorApelido(config, msg.texto);
  if (!hangar) {
    const nomes = config.hangares.filter((h) => (h.grupoWhatsappId || '').trim()).map((h) => h.hangar || h.id);
    return resposta('admin_cota_sem_hangar',
      `De qual pátio? Diga o nome junto — ex.: *validações disponíveis do VOASP*.\n\nPátios: ${nomes.join(', ')}.`);
  }
  const cota = cotaMensal.situacao(hangar);
  const linhas = [`📊 *${hangar.hangar || hangar.id}* — validações disponíveis (${cota.mes})`, ''];
  let teto = null;

  if (cota.temCota) {
    linhas.push(`• Cota do mês: *${cota.restantes} de ${cota.limite}* disponíveis (${cota.usadas} usadas)${cota.esgotada ? ' — ⛔ esgotada' : ''}`);
    teto = cota.restantes;
  } else {
    linhas.push('• Cota do mês: sem limite contratado');
  }

  let patio = null;
  if (hangar.bolsaoTechparking) {
    try { patio = snapshotTechparking.patioDoBolsao(hangar.bolsaoTechparking); } catch (e) { /* sem foto */ }
  }
  if (patio && patio.existe && patio.vagas != null && patio.ocupadas != null) {
    const livres = Math.max(0, patio.vagas - patio.ocupadas);
    const minutos = patio.idadeMs != null ? Math.round(patio.idadeMs / 60000) : null;
    linhas.push(`• Pátio no aeroporto (${patio.label}): *${livres} vagas livres* (${patio.ocupadas} de ${patio.vagas} ocupadas)`
      + (patio.fresca ? '' : ` — ⚠️ foto de ${minutos != null ? `${minutos} min` : 'tempo desconhecido'} atrás, pode estar desatualizada`));
    teto = teto === null ? livres : Math.min(teto, livres);
  } else {
    linhas.push(hangar.bolsaoTechparking
      ? `• Pátio no aeroporto (${hangar.bolsaoTechparking}): não consegui ler a lotação agora`
      : '• Pátio no aeroporto: este pátio não está vinculado ao TechParking');
  }

  if (teto !== null) linhas.push('', `👉 Dá para validar *${teto}* agora (vale o menor dos dois números).`);
  return resposta('admin_cota_disponivel', linhas.join('\n'));
}

// Adicionar cota ao pátio pelo WhatsApp da administração. A cota extra vale SÓ
// NO MÊS (decisão do usuário em 04/11/2026): soma ao teto do mês corrente e
// some na virada, sem ninguém desfazer. Fica em `cotaExtraMes: { "AAAA-MM": N }`
// no config, e a cota do bot (lib/cota-mensal.js) já a considera.
//
// Passos: pátio (se não veio no texto) → quantidade (se não veio) → SIM.
// Só pátio COM cota contratada: sem teto, não há o que adicionar.
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto.
function responderComandoAdicionarCota(msg, config) {
  if (msg.tipo === 'imagem') return null;
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && pend.tipo === 'addcota';
  const comando = interpretarComandoAdicionarCota(msg.texto);
  if (!emAndamento && !comando) return null;

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'adicionar_cota',
  });
  const ir = (passo, d, texto, status = 'adicionar_cota_pergunta') => {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'addcota', passo, d });
    return resposta(status, texto);
  };
  const texto = String(msg.texto || '').trim();
  const comCota = config.hangares.filter((h) => (h.grupoWhatsappId || '').trim() && cotaMensal.limiteBase(h) !== null);
  const nomeDe = (h) => h.hangar || h.id;

  const pedirConfirmacao = (hangar, quantidade) => {
    const s = cotaMensal.situacao(hangar);
    return ir('confirma', { hangarId: hangar.id, quantidade }, `➕ *Adicionar cota — confirme*\n\n`
      + `• Pátio: *${nomeDe(hangar)}*\n`
      + `• Adicionar: *${quantidade}* validações, só em ${s.mes}\n`
      + `• Teto do mês: ${s.limite} → *${s.limite + quantidade}* (${s.usadas} usadas)\n\n`
      + `Em ${proximoMes(s.mes)} volta ao teto normal (${s.base}).\nConfirma? Responda *SIM* ou *NÃO*.`, 'adicionar_cota_confirmar');
  };
  const pedirQuantidade = (hangar) => {
    const s = cotaMensal.situacao(hangar);
    return ir('qtd', { hangarId: hangar.id },
      `➕ *${nomeDe(hangar)}* — teto de ${s.mes}: ${s.limite} (${s.usadas} usadas, ${s.restantes} restantes).\n\n`
      + 'Quantas validações você quer *adicionar* neste mês? Responda um número (ex.: _5_).\n\n_Para desistir, responda CANCELAR._');
  };

  // Comando novo sempre recomeça, mesmo no meio de outro.
  if (comando) {
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    if (!comCota.length) return resposta('adicionar_cota_sem_patio', 'Nenhum pátio em operação tem cota mensal contratada — não há o que adicionar.');
    const hangar = acharHangarNoTexto(config, texto) || acharHangarPorApelido(config, texto);
    if (hangar) {
      if (cotaMensal.limiteBase(hangar) === null) {
        return resposta('adicionar_cota_sem_cota', `O pátio *${nomeDe(hangar)}* não tem cota mensal (é sem limite) — não há o que adicionar.`);
      }
      if (comando.quantidade) return pedirConfirmacaoValidada(hangar, comando.quantidade);
      return pedirQuantidade(hangar);
    }
    if (comCota.length === 1) {
      if (comando.quantidade) return pedirConfirmacaoValidada(comCota[0], comando.quantidade);
      return pedirQuantidade(comCota[0]);
    }
    return ir('patio', {}, '➕ *Adicionar cota*\n\nEm qual pátio?\n\n'
      + comCota.map((h, i) => `*${i + 1}* ${nomeDe(h)}`).join('\n') + '\n\nResponda o número ou o nome. _CANCELAR para desistir._');
  }
  if (CANCELAR_BROADCAST.test(texto)) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('adicionar_cota_cancelado', 'Ok, a cota não foi alterada.');
  }

  function pedirConfirmacaoValidada(hangar, quantidade) {
    if (!Number.isInteger(quantidade) || quantidade < 1 || quantidade > 1000) {
      return ir('qtd', { hangarId: hangar.id }, 'A quantidade vai de 1 a 1000. Quantas validações adicionar?', 'adicionar_cota_nao_entendido');
    }
    return pedirConfirmacao(hangar, quantidade);
  }

  const d = pend.d || {};
  if (pend.passo === 'patio') {
    const n = /^\d{1,2}$/.test(texto) ? Number(texto) : null;
    const hangar = (n && comCota[n - 1]) || acharHangarNoTexto(config, texto) || acharHangarPorApelido(config, texto);
    if (!hangar || cotaMensal.limiteBase(hangar) === null) {
      return ir('patio', d, 'Não reconheci o pátio. Responda o *número* da lista ou o *nome*. _CANCELAR para desistir._', 'adicionar_cota_nao_entendido');
    }
    return pedirQuantidade(hangar);
  }

  const hangar = config.hangares.find((h) => h.id === d.hangarId);
  if (!hangar) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('adicionar_cota_cancelado', 'Esse pátio não existe mais. Nada foi alterado.');
  }

  if (pend.passo === 'qtd') {
    if (!/^\d{1,4}$/.test(texto.replace(/\s+/g, ''))) {
      return ir('qtd', d, 'Responda só o *número* de validações a adicionar (ex.: _5_). _CANCELAR para desistir._', 'adicionar_cota_nao_entendido');
    }
    return pedirConfirmacaoValidada(hangar, Number(texto.replace(/\s+/g, '')));
  }

  // confirma
  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    return ir('confirma', d, 'Responda *SIM* para adicionar ou *NÃO* para cancelar.', 'adicionar_cota_nao_entendido');
  }
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (msg.resposta === 'nao') return resposta('adicionar_cota_cancelado', 'Ok, a cota não foi alterada.');

  // Relê o arquivo: entre a pergunta e o SIM o painel pode ter salvo algo.
  const atual = carregarConfig();
  const alvo = atual.hangares.find((h) => h.id === d.hangarId);
  if (!alvo || cotaMensal.limiteBase(alvo) === null) {
    return resposta('adicionar_cota_cancelado', 'O pátio mudou e não tem mais cota mensal. Nada foi alterado.');
  }
  const mes = cotaMensal.mesAtual();
  // Guarda só o mês corrente: os anteriores já expiraram e não pesam mais.
  alvo.cotaExtraMes = { [mes]: cotaMensal.extraDoMes(alvo) + d.quantidade };
  const quem = msg.remetente || msg.grupoId;
  try {
    salvarEComitar(atual, `Cota de ${mes} do ${nomeDe(alvo)}: +${d.quantidade} por ${quem} (WhatsApp)`, 'Bot do WhatsApp');
  } catch (erro) {
    return {
      ...resposta('erro', '⚠️ Não consegui salvar a cota. Nada mudou — tente de novo.'),
      mensagem: erro.message, notificarAdmin: true,
    };
  }
  const s = cotaMensal.situacao(alvo);
  return {
    ...resposta('cota_adicionada', `✅ *${d.quantidade}* validações adicionadas ao *${nomeDe(alvo)}* em ${mes}.\n\n`
      + `Teto do mês: *${s.limite}* (${s.base} contratadas + ${s.extra} extras) — ${s.usadas} usadas, *${s.restantes} restantes*.`),
    hangarId: alvo.id,
    mensagem: `Cota de ${mes} do ${nomeDe(alvo)}: +${d.quantidade} por ${quem} via WhatsApp (teto ${s.limite}).`,
  };
}

function proximoMes(mes) {
  const [a, m] = String(mes).split('-').map(Number);
  const d = new Date(Date.UTC(a, m, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

// Criar pátio pelo WhatsApp da administração (grupo "Adm Bot" ou privado de
// admin). Mesmo cadastro do painel, em conversa: nome, identificador, pátio no
// TechParking, login do ValidPark, cota mensal e grupo — e só o SIM grava.
//
// Pedido do usuário em 04/11/2026: perguntar se o pátio JÁ existe no
// TechParking e se o usuário e a senha JÁ foram criados, em vez de supor.
// Quem responde NÃO cria o pátio mesmo assim; ele nasce marcado com o que falta.
//
// A senha é digitada no chat porque o usuário escolheu assim. Ela fica só na
// pendência (5 min, arquivo do servidor) até o SIM, nunca é repetida pelo bot,
// e vai direto para o .env — que o config nunca recebe. O .env NUNCA é
// sobrescrito: se a variável já existe, o pátio não é criado.
//
// Devolve a resposta, ou null quando a mensagem não é deste assunto.
function responderComandoCriarPatio(msg, config) {
  if (msg.tipo === 'imagem') return null;
  const pend = pendencias.buscar(msg.grupoId, msg.remetenteId);
  const emAndamento = pend && pend.tipo === 'criarpatio';
  const comando = interpretarComandoCriarPatio(msg.texto);
  if (!emAndamento && !comando) return null;

  const resposta = (status, texto) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp: texto,
    notificarAdmin: false, responder: true, etapa: 'criar_patio',
  });
  const ir = (passo, d, texto, status = 'criar_patio_pergunta') => {
    pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'criarpatio', passo, d });
    return resposta(status, texto);
  };
  const texto = String(msg.texto || '').trim();
  const t = normalizar(texto);

  // Comando novo sempre recomeça, mesmo no meio de outro.
  if (comando) {
    if (emAndamento) pendencias.consumir(msg.grupoId, msg.remetenteId);
    return ir('nome', {}, '🏗️ *Criar pátio*\n\nQual o *nome* do pátio? (ex.: _Hangar Aristek_)\n\n_Para desistir, responda CANCELAR._');
  }
  if (CANCELAR_BROADCAST.test(texto)) {
    pendencias.consumir(msg.grupoId, msg.remetenteId);
    return resposta('criar_patio_cancelado', 'Ok, nenhum pátio foi criado.');
  }

  const d = { ...(pend.d || {}) };
  const sim = msg.resposta === 'sim';
  const nao = msg.resposta === 'nao';
  const repete = (aviso, passo) => ir(passo || pend.passo, d, aviso, 'criar_patio_nao_entendido');

  if (pend.passo === 'nome') {
    if (texto.length < 2 || texto.length > 60) return repete('Me diga o *nome* do pátio (até 60 letras). _CANCELAR para desistir._');
    d.nome = texto;
    d.idSugerido = criarPatioLib.slugDe(texto);
    return ir('id', d, `Nome: *${d.nome}*.\n\nO *identificador* (letras minúsculas, números e hífen) é usado nos arquivos e variáveis do sistema.\n`
      + (d.idSugerido ? `Responda *OK* para usar *${d.idSugerido}*, ou digite outro.` : 'Digite um (ex.: _hangar-aristek_).'));
  }

  if (pend.passo === 'id') {
    let id = null;
    if (d.idSugerido && (sim || /^(ok|isso|esse|pode)$/.test(t))) id = d.idSugerido;
    else id = texto.toLowerCase();
    if (!criarPatioLib.idValido(id)) {
      return repete('Identificador inválido: começa com letra, de 2 a 31 caracteres, só letras minúsculas, números e hífen (ex.: _hangar-aristek_).');
    }
    const atual = carregarConfig();
    if (atual.hangares.some((h) => h.id === id)) return repete(`Já existe um pátio com o identificador *${id}*. Digite outro.`);
    d.id = id;
    return ir('tp_existe', d, 'Esse pátio *já está criado no TechParking*? Responda *SIM* ou *NÃO*.');
  }

  if (pend.passo === 'tp_existe') {
    if (!sim && !nao) return repete('Responda *SIM* ou *NÃO*: o pátio já está criado no TechParking?');
    if (nao) {
      d.bolsao = null;
      return ir('login_existe', d, 'Ok, o pátio fica *sem vínculo* com o TechParking (as vagas e a contingência só funcionam depois de vincular).\n\n'
        + 'O *usuário e a senha do ValidPark* deste pátio já foram criados? Responda *SIM* ou *NÃO*.');
    }
    return ir('tp_nome', d, 'Qual o *nome do pátio no TechParking*? (exatamente como aparece lá, ex.: _PATIO VOA BOT_)');
  }

  if (pend.passo === 'tp_nome') {
    const semVerificar = /^(mesmo assim|assim mesmo|seguir|continuar)$/.test(t);
    if (semVerificar && d.tpTentativa) {
      d.bolsao = d.tpTentativa;
      d.tpAviso = 'não conferido na foto do TechParking';
    } else {
      const r = criarPatioLib.buscarPatioTechparking(texto);
      if (r.achou) {
        d.bolsao = r.label;
        d.tpAviso = `${r.vagas != null ? `${r.vagas} vagas, ` : ''}id ${r.id}`;
      } else if (!r.foto) {
        d.bolsao = texto;
        d.tpAviso = 'sem foto do TechParking para conferir';
      } else {
        d.tpTentativa = texto;
        return ir('tp_nome', d, `Não achei *${texto}* entre os pátios do TechParking.`
          + (r.sugestoes.length ? `\n\nParecidos:\n${r.sugestoes.map((x) => `• ${x}`).join('\n')}\n` : '\n')
          + '\nDigite o nome certo, ou responda *MESMO ASSIM* para gravar como você escreveu.', 'criar_patio_nao_entendido');
      }
    }
    return ir('login_existe', d, `TechParking: *${d.bolsao}* (${d.tpAviso}).\n\n`
      + 'O *usuário e a senha do ValidPark* deste pátio já foram criados? Responda *SIM* ou *NÃO*.');
  }

  if (pend.passo === 'login_existe') {
    if (!sim && !nao) return repete('Responda *SIM* ou *NÃO*: o usuário e a senha do ValidPark já foram criados?');
    if (nao) {
      d.usuario = null; d.senha = null;
      return ir('cota', d, 'Ok, o pátio nasce *sem credencial* — ele só passa a validar quando o login for cadastrado (pelo painel).\n\n'
        + 'Qual a *cota mensal de validações*? Responda um número (ex.: _20_) ou *SEM LIMITE*.');
    }
    return ir('usuario', d, 'Qual o *usuário* do ValidPark?');
  }

  if (pend.passo === 'usuario') {
    if (!texto || /\s/.test(texto) || texto.length > 80) return repete('O usuário não pode ter espaços. Digite só o usuário.');
    d.usuario = texto;
    return ir('senha', d, 'Agora a *senha* do ValidPark. Eu não repito a senha em nenhuma mensagem. 🔒');
  }

  if (pend.passo === 'senha') {
    if (!texto || texto.length > 120) return repete('Digite a senha do ValidPark.');
    d.senha = texto;
    return ir('cota', d, '🔒 Recebi. *Apague a mensagem da senha* do grupo depois.\n\n'
      + 'Qual a *cota mensal de validações*? Responda um número (ex.: _20_) ou *SEM LIMITE*.');
  }

  if (pend.passo === 'cota') {
    if (/^\d{1,5}$/.test(t)) {
      d.cota = Number(t);
      if (d.cota > 10000) return repete('A cota vai de 0 a 10000. Responda um número ou *SEM LIMITE*.');
    } else if (/^(sem|sem (limite|cota|teto)|nenhum|nenhuma|ilimitad[oa]|nao tem)$/.test(t)) {
      d.cota = null;
    } else {
      return repete('Responda um número (ex.: _20_) ou *SEM LIMITE*.');
    }
    return ir('grupo', d, 'Qual o *ID do grupo de WhatsApp* do pátio? (termina em _@g.us_)\n'
      + 'Se ainda não tem, responda *DEPOIS* — o pátio só atende quando o grupo for vinculado.');
  }

  if (pend.passo === 'grupo') {
    if (/^(depois|nao sei|ainda nao|pular|sem grupo)$/.test(t)) d.grupo = '';
    else if (/^\d[\d-]*@g\.us$/.test(texto)) d.grupo = texto;
    else return repete('O ID do grupo termina em _@g.us_ (ex.: _120363413246656441@g.us_). Ou responda *DEPOIS*.');
    if (d.grupo) {
      const dono = carregarConfig().hangares.find((h) => (h.grupoWhatsappId || '').trim() === d.grupo);
      if (dono) { d.grupo = ''; return repete(`Esse grupo já pertence ao pátio *${dono.hangar || dono.id}*. Envie outro ID ou responda *DEPOIS*.`); }
    }
    const resumo = [
      `🏗️ *Criar pátio — confirme*`, '',
      `• Nome: *${d.nome}*`,
      `• Identificador: ${d.id}`,
      `• TechParking: ${d.bolsao ? `${d.bolsao} (${d.tpAviso})` : '⚠️ sem vínculo'}`,
      `• Login do ValidPark: ${d.usuario ? `usuário ${d.usuario}, senha informada` : '⚠️ ainda não cadastrado'}`,
      `• Cota mensal: ${d.cota == null ? 'sem limite' : `${d.cota} validações`}`,
      `• Grupo do WhatsApp: ${d.grupo ? d.grupo : '⚠️ ainda não vinculado'}`,
      '', 'Confirma? Responda *SIM* ou *NÃO*.',
    ];
    return ir('confirma', d, resumo.join('\n'), 'criar_patio_confirmar');
  }

  // confirma
  if (!sim && !nao) return repete('Responda *SIM* para criar o pátio ou *NÃO* para cancelar.');
  pendencias.consumir(msg.grupoId, msg.remetenteId);
  if (nao) return resposta('criar_patio_cancelado', 'Ok, nenhum pátio foi criado.');

  // Relê o arquivo: entre a pergunta e o SIM o painel pode ter salvo algo.
  const atual = carregarConfig();
  const quem = msg.remetente || msg.grupoId;
  let hangar;
  try {
    hangar = criarPatioLib.acrescentarHangar(atual, { id: d.id, nome: d.nome, bolsao: d.bolsao, cotaMensal: d.cota, grupoId: d.grupo });
    if (d.usuario && d.senha) {
      criarPatioLib.acrescentarCredenciais([[hangar.usuarioEnvVar, d.usuario], [hangar.senhaEnvVar, d.senha]], 'bot do WhatsApp');
    }
    salvarEComitar(atual, `pátio "${d.nome}" (${d.id}) criado por ${quem} (WhatsApp)`, 'Bot do WhatsApp');
  } catch (erro) {
    return {
      ...resposta('erro', `⚠️ Não criei o pátio: ${erro.message}\n\nNada foi gravado no config.`),
      mensagem: erro.message, notificarAdmin: true,
    };
  }
  const falta = [];
  if (!d.usuario) falta.push('cadastrar o usuário e a senha do ValidPark (painel)');
  if (!d.grupo) falta.push('vincular o grupo do WhatsApp (painel)');
  if (!d.bolsao) falta.push('vincular o pátio do TechParking (painel)');
  falta.push('dados do Asaas, se for faturar (painel)');
  return {
    ...resposta('criar_patio_criado', `✅ Pátio *${d.nome}* criado.\n\n*Falta:*\n${falta.map((x) => `• ${x}`).join('\n')}`),
    hangarId: d.id,
    mensagem: `Pátio ${d.nome} (${d.id}) criado por ${quem} via WhatsApp.`,
  };
}

// Grava a contingência (liga/desliga) e monta a resposta. Preserva
// 'autorizados' (e o que mais houver no bloco) — só ativo/desde/por mudam.
function aplicarContingencia(ligar, quem, grupoId) {
  const config = carregarConfig();
  const atual = config.contingenciaValidPark || {};
  config.contingenciaValidPark = {
    ...atual,
    ativo: ligar,
    desde: ligar ? new Date().toISOString() : null,
    por: ligar ? quem : null,
  };
  try {
    salvarEComitar(config, `Contingência ValidPark ${ligar ? 'LIGADA' : 'desligada'} por ${quem} (WhatsApp)`, 'Bot do WhatsApp');
  } catch (erro) {
    return {
      status: 'erro', grupoId, mensagem: erro.message,
      mensagemWhatsapp: '⚠️ Não consegui salvar a mudança da contingência. Nossa equipe foi avisada.',
      notificarAdmin: true, responder: true, etapa: 'comando_contingencia',
    };
  }
  return {
    status: ligar ? 'contingencia_ligada' : 'contingencia_desligada', grupoId,
    mensagem: `Contingência ${ligar ? 'LIGADA' : 'desligada'} por ${quem} via WhatsApp.`,
    mensagemWhatsapp: ligar
      ? '🔴 *Modo contingência ATIVADO* — validando direto pelo sistema do aeroporto.\n\nA validação dentro do prazo deixa de usar o ValidPark e passa a ser feita pelo coletor, no pátio de cada hangar. A confirmação chega em segundos.\n\n*Desligue assim que o ValidPark voltar* — mande "desligar contingência".'
      : '✅ Contingência do ValidPark *desligada*.\n\nA validação volta a ser feita pelo ValidPark, na hora.',
    notificarAdmin: false, responder: true, etapa: 'comando_contingencia',
  };
}

async function responderAutorizacaoPrivada(msg) {
  const config = carregarConfig();
  const ehAdmin = ehFonteAdmin(config, msg.grupoId);

  // Confirmação pendente de LIGAR a contingência: ativar é mudança de peso, e
  // ligar sem querer validaria tudo fora do ValidPark. Então o "ligar" pergunta
  // antes, e só o SIM aqui ativa de fato. (Desligar não pergunta — na volta do
  // ValidPark quer-se rapidez.)
  const pendCont = pendencias.buscar(msg.grupoId, msg.remetenteId);
  if (pendCont && pendCont.tipo === 'confirmar_contingencia') {
    if (msg.resposta === 'sim') {
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      return aplicarContingencia(true, pendCont.quem || msg.remetente || msg.grupoId, msg.grupoId);
    }
    if (msg.resposta === 'nao') {
      pendencias.consumir(msg.grupoId, msg.remetenteId);
      return {
        status: 'contingencia_cancelada', grupoId: msg.grupoId,
        mensagemWhatsapp: 'Ok, segue no modo normal (ValidPark). Nada mudou.',
        notificarAdmin: false, responder: true, etapa: 'comando_contingencia',
      };
    }
    return {
      status: 'contingencia_confirma_nao_entendido', grupoId: msg.grupoId,
      mensagemWhatsapp: 'Quer mudar para o *modo contingência*? Responda *SIM* para ativar ou *NÃO* para deixar como está.',
      notificarAdmin: false, responder: true, etapa: 'comando_contingencia',
    };
  }

  // Comando de contingência: ligar/desligar o contorno do ValidPark pelo
  // WhatsApp, para quando a queda pega longe do painel. Vem ANTES da porta do
  // admin porque tem autorização PRÓPRIA, mais larga: a administração pode
  // sempre, e também os números em contingenciaValidPark.autorizados — que
  // comandam SÓ a contingência, não aprovam faturamento nem ticket travado.
  const comandoCont = interpretarComandoContingencia(msg.texto);
  if (comandoCont !== null) {
    const atual = config.contingenciaValidPark || {};
    const autorizados = (atual.autorizados || []).map((n) => String(n).trim());
    if (!ehAdmin && !autorizados.includes((msg.grupoId || '').trim())) {
      return { status: 'ignorado', motivo: 'contingência de número não autorizado', grupoId: msg.grupoId, responder: false };
    }
    if ((atual.ativo === true) === comandoCont) {
      return {
        status: 'contingencia_sem_mudanca', grupoId: msg.grupoId,
        mensagemWhatsapp: `A contingência do ValidPark já está *${comandoCont ? 'LIGADA' : 'desligada'}*.`,
        notificarAdmin: false, responder: true, etapa: 'comando_contingencia',
      };
    }
    // LIGAR pergunta antes; desligar é direto.
    if (comandoCont === true) {
      pendencias.registrar(msg.grupoId, msg.remetenteId, { tipo: 'confirmar_contingencia', quem: msg.remetente || msg.grupoId });
      return {
        status: 'contingencia_confirmar', grupoId: msg.grupoId,
        mensagemWhatsapp: '⚠️ Quer mudar para o *modo contingência*?\n\nA validação deixa de usar o ValidPark e passa a ser feita *direto pelo sistema do aeroporto*. Use quando o ValidPark estiver fora do ar.\n\nResponda *SIM* para ativar ou *NÃO* para cancelar.',
        notificarAdmin: false, responder: true, etapa: 'comando_contingencia',
      };
    }
    return aplicarContingencia(false, msg.remetente || msg.grupoId, msg.grupoId);
  }

  // Daqui para baixo é decisão de admin de verdade (faturamento, ticket
  // travado). Número fora da administração não passa.
  if (!ehAdmin) {
    return { status: 'ignorado', motivo: 'privado de número que não é administração', grupoId: msg.grupoId, responder: false };
  }

  // Índice de comandos (mesmo comando do grupo "Adm Bot").
  const cmdAjudaPriv = responderAjuda(msg);
  if (cmdAjudaPriv) return cmdAjudaPriv;
  const cmdAgendarPriv = responderAgendar(msg);
  if (cmdAgendarPriv) return cmdAgendarPriv;

  // Criar pátio (mesmo comando do grupo "Adm Bot").
  const cmdPatio = responderComandoCriarPatio(msg, config);
  if (cmdPatio) return cmdPatio;
  const cmdCota = responderComandoAdicionarCota(msg, config);
  if (cmdCota) return cmdCota;

  // Faturamento por pátio (mesmo comando do grupo "Adm Bot").
  const cmdFat = responderComandoFaturamento(msg, config);
  if (cmdFat) return cmdFat;
  const cmdAnti = responderComandoAntifraude(msg, config);
  if (cmdAnti) return cmdAnti;

  // O admin decide sobre DUAS coisas pelo privado: ticket bloqueado (pátio
  // cheio) e faturamento de ticket vencido. O número do ticket desempata; sem
  // ele, se só um tipo espera, age nele; se os dois esperam, pede o número.
  const fatCitado = msg.ticketCitado ? filaFaturamentos.aguardandoPorTicket(msg.ticketCitado) : null;
  const bloqCitado = msg.ticketCitado ? bloqueados.estaBloqueado(msg.ticketCitado) : null;
  const fats = filaFaturamentos.aguardandoUnicos(); // pedidos repetidos do mesmo ticket contam como um
  const blocks = bloqueados.listar({ apenasAtivos: true });

  if (msg.resposta !== 'sim' && msg.resposta !== 'nao') {
    // Imagem ou vídeo solto no grupo de administração não é uma resposta a pedido
    // nenhum: fica em silêncio (antes disparava "não entendi" a cada foto postada).
    if (msg.tipo !== 'texto' && msg.tipo !== 'texto_privado') {
      return { status: 'ignorado', motivo: 'mídia sem texto no grupo de administração', grupoId: msg.grupoId, responder: false };
    }
    const total = fats.length + blocks.length;
    if (!total) {
      return { status: 'ignorado', motivo: 'privado sem decisão e sem nada aguardando', grupoId: msg.grupoId, responder: false };
    }
    // No GRUPO de administração, uma mensagem que o bot não entende (conversa, um
    // comando com erro de digitação) NÃO despeja a lista inteira de novo: dava a
    // impressão de o bot estar travado nela. Só um lembrete curto, com o caminho
    // para ver a lista (*pendências*). No privado, a lista segue como sempre.
    if (msg.tipo === 'texto' && !interpretarPedidoPendencias(msg.texto)) {
      return {
        status: 'autorizacao_nao_entendida', grupoId: msg.grupoId,
        mensagemWhatsapp: `Não entendi essa mensagem. Há ${total} pedido(s) aguardando decisão — mande *pendências* para ver, ou *ajuda* para os comandos.`,
        notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
      };
    }
    const linhasFat = fats.slice(0, 5).map((f) => `• 💰 ${f.ticket} — ${f.hangarId}, faturar R$ ${formatarReais(f.valor)}`);
    const linhasBloq = blocks.slice(0, 5).map((b) => `• 🚫 ${b.ticket} — ${b.hangarNome || b.hangarId}, pátio cheio`);
    const exemplo = (fats[0] || blocks[0] || {}).ticket || '011809140000';
    return {
      // No grupo, a lista só sai quando pedida (*pendências*); no privado segue o status de sempre.
      status: msg.tipo === 'texto' ? 'autorizacao_pendencias' : 'autorizacao_nao_entendida', grupoId: msg.grupoId,
      mensagemWhatsapp: `Há ${total} pedido(s) aguardando sua decisão:\n\n`
        + linhasFat.concat(linhasBloq).join('\n')
        + '\n\nResponda *SIM* para autorizar ou *NÃO* para recusar.'
        + (total > 1 ? `\nCom mais de um, diga o número do ticket: _SIM ${exemplo}_` : ''),
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  // Escolhe o alvo. Faturamento tem prioridade quando o número casa com um.
  let tipo = null;
  let alvoFat = null;
  let alvoBloq = null;
  if (msg.ticketCitado) {
    if (fatCitado) { tipo = 'faturamento'; alvoFat = fatCitado; }
    else if (bloqCitado) { tipo = 'bloqueio'; alvoBloq = bloqCitado; }
  } else if (fats.length + blocks.length === 1) {
    if (fats.length === 1) { tipo = 'faturamento'; alvoFat = fats[0]; }
    else { tipo = 'bloqueio'; alvoBloq = blocks[0]; }
  } else if (fats.length + blocks.length > 1) {
    return {
      status: 'autorizacao_ambigua', grupoId: msg.grupoId,
      mensagemWhatsapp: 'Há mais de um pedido aguardando. Diga o número do ticket: _SIM 011809140000_.',
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  if (!tipo) {
    return {
      status: 'autorizacao_sem_alvo', grupoId: msg.grupoId,
      mensagemWhatsapp: msg.ticketCitado
        ? `O ticket ${msg.ticketCitado} não está aguardando decisão — pode já ter sido resolvido.`
        : 'Não há nada aguardando sua decisão no momento.',
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  const quem = msg.remetente || msg.grupoId;

  if (tipo === 'faturamento') {
    return aprovarOuRecusarFaturamento(alvoFat, msg.resposta === 'sim', quem, config, msg.grupoId);
  }

  // --- ticket bloqueado (pátio cheio) ---
  try {
    if (msg.resposta === 'sim') {
      bloqueados.autorizar(alvoBloq.ticket, quem);
      // Autorizar o bloqueio VALIDA o ticket: enfileira para o coletor.
      filaValidacoes.enfileirar({ ticket: alvoBloq.ticket, grupoId: alvoBloq.grupoId, hangarId: alvoBloq.hangarId, motivo: 'bloqueio_liberado', autorizadoPor: quem });
      return {
        status: 'bloqueio_autorizado', grupoId: msg.grupoId, ticket: alvoBloq.ticket,
        grupoDeOrigem: alvoBloq.grupoId,
        mensagemWhatsapp: `✅ Ticket *${alvoBloq.ticket}* liberado (${alvoBloq.hangarNome || alvoBloq.hangarId}). Vou validá-lo e avisei o grupo.`,
        avisarGrupoDeOrigem: `✅ O ticket ${alvoBloq.ticket} foi *autorizado* pela administração. Estou validando.`,
        notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
      };
    }
    bloqueados.manterBloqueado(alvoBloq.ticket, quem);
    return {
      status: 'bloqueio_mantido', grupoId: msg.grupoId, ticket: alvoBloq.ticket,
      grupoDeOrigem: alvoBloq.grupoId,
      mensagemWhatsapp: `🚫 Ticket *${alvoBloq.ticket}* segue bloqueado (${alvoBloq.hangarNome || alvoBloq.hangarId}). Avisei o grupo.`,
      avisarGrupoDeOrigem: `🚫 O ticket ${alvoBloq.ticket} *não foi autorizado* pela administração. Para pagar, use o totem de autopagamento no terminal do aeroporto.`,
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  } catch (erro) {
    return {
      status: 'erro', grupoId: msg.grupoId, mensagem: erro.message,
      mensagemWhatsapp: `⚠️ Não consegui registrar a decisão: ${erro.message}`,
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }
}

/**
 * O aval do admin sobre um faturamento. SIM emite o boleto (Asaas) e libera a
 * validação; NÃO recusa. O boleto real é o ÚLTIMO passo — nunca antes daqui.
 *
 * FATURAMENTO_SIMULAR=true pula a chamada ao Asaas e finge o boleto, para
 * testar o fluxo inteiro sem cobrar. Com a chave de PRODUÇÃO no servidor, é
 * assim que se testa sem emitir dinheiro real.
 */
async function aprovarOuRecusarFaturamento(fat, aprovado, quem, config, adminGrupoId) {
  const hangar = config.hangares.find((h) => h.id === fat.hangarId) || { id: fat.hangarId };

  if (!aprovado) {
    filaFaturamentos.decidir(fat.id, { aprovado: false, quem });
    return {
      status: 'faturamento_recusado', grupoId: adminGrupoId, ticket: fat.ticket,
      grupoDeOrigem: fat.grupoId,
      mensagemWhatsapp: `🚫 Faturamento do ticket *${fat.ticket}* recusado. Avisei o grupo.`,
      avisarGrupoDeOrigem: `🚫 O faturamento do ticket ${fat.ticket} não foi autorizado. Para pagar, use o totem de autopagamento no terminal do aeroporto.`,
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  // Defesa contra cobrar DUAS vezes: se este ticket já tem boleto real emitido
  // (por outro pedido), não emite outro — só fecha este.
  const jaCobrado = filaFaturamentos.jaFaturado(fat.ticket);
  if (jaCobrado) {
    filaFaturamentos.decidir(fat.id, { aprovado: false, quem, resultado: { duplicadoDe: jaCobrado.id, motivo: 'ticket já faturado' } });
    return {
      status: 'faturamento_ja_emitido', grupoId: adminGrupoId, ticket: fat.ticket,
      mensagemWhatsapp: `ℹ️ O ticket *${fat.ticket}* já tem boleto emitido (${new Date(jaCobrado.decididoEm).toLocaleDateString('pt-BR')}). Não emiti outro.`,
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  const simular = String(process.env.FATURAMENTO_SIMULAR || '').toLowerCase() === 'true';
  let boleto;
  try {
    if (simular) {
      boleto = { simulado: true, id: `sim_${fat.id.slice(0, 8)}`, value: fat.valor, bankSlipUrl: null };
    } else {
      boleto = await asaas.criarCobrancaBoleto({
        hangar,
        valor: fat.valor,
        descricao: `Estacionamento SBJD — ticket ${fat.ticket} (fora do prazo)`,
        dataVencimento: new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10),
      });
    }
  } catch (erro) {
    // Falhou emitir: NÃO marca como faturado, para você poder tentar de novo.
    // Não valida nem avisa o grupo — nada aconteceu.
    return {
      status: 'faturamento_erro', grupoId: adminGrupoId, ticket: fat.ticket,
      mensagem: `Falha ao emitir boleto do ticket ${fat.ticket}: ${erro.message}`,
      mensagemWhatsapp: `⚠️ Não consegui emitir o boleto do ticket ${fat.ticket}: ${erro.message}\n\n`
        + 'O pedido continua aguardando — dá para tentar de novo. '
        + (/cadastro|CNPJ/i.test(erro.message) ? 'Falta o cadastro do hangar no Asaas.' : ''),
      notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
    };
  }

  filaFaturamentos.decidir(fat.id, { aprovado: true, quem, resultado: { id: boleto.id, valor: boleto.value, url: boleto.bankSlipUrl || null, simulado: boleto.simulado === true } });
  // Boleto emitido: agora sim libera a validação no coletor.
  filaValidacoes.enfileirar({ ticket: fat.ticket, grupoId: fat.grupoId, hangarId: fat.hangarId, motivo: 'faturamento', autorizadoPor: quem });

  return {
    status: 'faturamento_autorizado', grupoId: adminGrupoId, ticket: fat.ticket,
    grupoDeOrigem: fat.grupoId,
    mensagemWhatsapp: `✅ Boleto do ticket *${fat.ticket}* ${boleto.simulado ? '(SIMULADO) ' : ''}emitido — R$ ${formatarReais(fat.valor)}. `
      + 'Estou validando o ticket e avisei o grupo.',
    avisarGrupoDeOrigem: `✅ O ticket ${fat.ticket} foi autorizado e faturado pela administração. Estou validando — aviso aqui quando ficar pronto.`,
    notificarAdmin: false, responder: true, etapa: 'autorizacao_privada',
  };
}

function suspeitaDeNumeroTrocado(hangar, msg, ocr, consulta) {
  if (!ocr.conferencia || ocr.conferencia.ok !== false) return null;

  const naoEncontrado = consulta.status !== 'consulta_ok';
  const entradaDivergente = conferirEntradaComPapel(consulta.entrada, ocr.dataEmissaoIso);
  // Ticket já utilizado é resposta legítima do site e assunto de outro ramo do
  // fluxo — aqui só interessa se o número EXISTE e bate com o papel.
  if (!naoEncontrado && !entradaDivergente) return null;

  return {
    status: 'ocr_numero_suspeito',
    hangarId: hangar.id,
    grupoId: msg.grupoId,
    ticket: ocr.ticket,
    mensagem: `Número e data impressa não conferem entre si (${ocr.conferencia.motivo}), `
      + `e no site ${naoEncontrado ? `o ticket não foi encontrado (${consulta.status})` : `a entrada é ${consulta.entrada}`}. `
      + 'Provável dígito trocado na leitura.',
    mensagemWhatsapp: `⚠️ Não consegui confirmar o número do ticket ${ocr.ticket}. `
      + 'Pode reenviar a foto, mais de perto e com o papel bem iluminado?',
    notificarAdmin: true,
    responder: true,
    etapa: 'conferencia_numero',
  };
}

/**
 * A entrada que o ValidPark mostra bate com a data impressa no papel?
 *
 * Devolve true quando DIVERGEM — é o caso que interessa. Sem entrada no site
 * não há o que comparar, e aí não se acusa: ausência de informação não é
 * prova de erro.
 *
 * Tolerância de 2 minutos: papel e sistema são o mesmo evento, mas o site
 * mostra segundos e o arredondamento entre os dois não é garantido.
 */
function conferirEntradaComPapel(entradaDoSite, dataEmissaoIso) {
  if (!entradaDoSite || !dataEmissaoIso) return false;
  const m = String(entradaDoSite).match(/(\d{2})\/(\d{2})\/(\d{4})\s+(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return false;
  const doSite = new Date(`${m[3]}-${m[2]}-${m[1]}T${m[4]}:${m[5]}:${m[6]}-03:00`).getTime();
  const doPapel = new Date(dataEmissaoIso).getTime();
  if (!Number.isFinite(doSite) || !Number.isFinite(doPapel)) return false;
  return Math.abs(doSite - doPapel) > 2 * 60 * 1000;
}

/** Data e hora em horário de São Paulo, para ler no WhatsApp. */
/** Data e hora em horário de São Paulo, para ler no WhatsApp. */
function quandoLegivel(iso) {
  try {
    return new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' });
  } catch (e) {
    return iso;
  }
}

/**
 * O que fazer depois de resolver a identificação: a cota, se houver, e então
 * a validação. A placa genérica é aplicada AQUI, porque quem respondeu "não"
 * nunca informou placa nenhuma e o ValidPark não aceita campo vazio.
 */
async function seguirAposIdentificar(hangar, msg, pedido) {
  if (!pedido.placa) {
    pedido.placa = hangar.placaGenerica || 'AAA0000';
    pedido.placaEhGenerica = true;
  }
  const comCota = perguntarCotaSePreciso(hangar, msg, pedido);
  if (comCota) return comCota;
  return validar(hangar, msg, pedido, false);
}

/**
 * Se o hangar tem cota mensal, guarda o pedido e devolve a pergunta. Devolve
 * null quando não há cota — e aí quem chamou segue o fluxo normal.
 *
 * Extraída para servir aos DOIS caminhos que chegam aqui: o ticket recém-lido,
 * e o ticket que estava esperando a placa. Deixar a pergunta só no primeiro
 * fazia um hangar com placa obrigatória E cota validar sem perguntar nada.
 */
function perguntarCotaSePreciso(hangar, msg, pedido) {
  const cota = cotaMensal.situacao(hangar);
  if (!cota.temCota) return null;

  pendencias.registrar(msg.grupoId, msg.remetenteId, { ...pedido, tipo: 'usar_cota_mensal' });
  return {
    status: 'requer_decisao_cota_mensal',
    hangarId: hangar.id,
    grupoId: msg.grupoId,
    ticket: pedido.ticket,
    placa: pedido.placa,
    cotaLimite: cota.limite,
    cotaRestantes: cota.restantes,
    mensagemWhatsapp: `Recebi o ticket ${pedido.ticket}`
      + `${pedido.placa ? `, placa ${pedido.placa}` : ''}. `
      + `Validar vai usar *1 das ${cota.limite} validações do mês* deste pátio — restam ${cota.restantes}.`
      + '\n\nPosso validar? Responda *SIM* ou *NÃO*.',
    notificarAdmin: false,
    responder: true,
    etapa: 'decisao_cota_mensal',
  };
}

/**
 * O que devolver quando `processar` estoura.
 *
 * Um erro aqui costuma ser bug nosso, e até 16/09/2026 o cliente não recebia
 * NADA: mandava o ticket e o grupo ficava mudo. Silêncio no WhatsApp é lido
 * como "ainda processando", então a pessoa espera em vez de procurar a
 * administração — foi exatamente o que aconteceu no AIBM 1, com um bug que só
 * disparava quando a consulta prévia dizia que o ticket não servia.
 *
 * Responder exige saber PARA ONDE. Só respondemos em grupo de hangar
 * CADASTRADO: sem essa condição, um erro numa mensagem qualquer viraria
 * mensagem do bot em conversa que não é nossa.
 */
function resultadoDeErro(erro, payloadBase64) {
  const resultado = {
    status: 'erro',
    mensagem: erro.message,
    mensagemWhatsapp: '⚠️ Não conseguimos processar sua mensagem no momento. Nossa equipe foi avisada.',
    notificarAdmin: true,
    responder: false,
  };
  try {
    const body = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf-8'));
    const grupoId = body && body.data && body.data.key && body.data.key.remoteJid;
    if (grupoId && String(grupoId).endsWith('@g.us')) {
      const hangarDoGrupo = buscarHangarPorGrupo(carregarConfig(), grupoId); // lança se não for nosso
      resultado.grupoId = grupoId;
      resultado.hangarId = hangarDoGrupo.id;
      resultado.responder = true;
    }
  } catch (e) {
    // Payload ilegível ou grupo não cadastrado: segue mudo, que para esses
    // casos é o comportamento certo.
  }
  return resultado;
}

async function main() {
  const [payloadBase64, ...flags] = process.argv.slice(2);
  const enviar = flags.includes('--enviar');

  if (!payloadBase64) {
    console.log(JSON.stringify({
      status: 'parametros_invalidos',
      mensagem: 'Uso: node scripts/processar-mensagem.js <payloadBase64> [--enviar]',
      responder: false,
      notificarAdmin: true,
    }));
    return;
  }

  let resultado;
  try {
    const body = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf-8'));
    // O aviso só existe quando estamos de fato conversando com o WhatsApp.
    resultado = await processar(body, {
      aoReceber: enviar ? (grupoId, texto) => enviarTexto(grupoId, texto) : null,
      aoNotificarAdmin: enviar ? (destino, texto) => enviarTexto(destino, texto) : null,
    });
  } catch (erro) {
    resultado = resultadoDeErro(erro, payloadBase64);

    // Até 08/10/2026 este caminho só devolvia o json: a exceção não ficava no
    // histórico do painel e a administração não era avisada — dizia "nossa
    // equipe foi avisada" sem que ninguém tivesse sido. Os dois são
    // acessórios e nunca podem derrubar a resposta ao cliente.
    registro.registrar(resultado);
    if (enviar && resultado.grupoId) {
      try {
        const hangarDoErro = buscarHangarPorGrupo(carregarConfig(), resultado.grupoId);
        await avisarAdmin(hangarDoErro, resultado, (destino, texto) => enviarTexto(destino, texto));
      } catch (e) { /* aviso à administração é acessório */ }
    }
  }

  if (enviar && resultado.responder && resultado.grupoId && resultado.mensagemWhatsapp) {
    try {
      await enviarTexto(resultado.grupoId, resultado.mensagemWhatsapp);
      resultado.enviado = true;
    } catch (erro) {
      // Falhar no envio não pode derrubar o resultado: o ticket pode já ter
      // sido validado, e essa informação precisa aparecer no log do n8n.
      resultado.enviado = false;
      resultado.erroEnvio = erro.message;
      resultado.notificarAdmin = true;
    }
  }

  console.log(JSON.stringify(resultado));
}

if (require.main === module) {
  main();
}

module.exports = { processar, avisarAdmin, escalar, resultadoDeErro, STATUS_QUE_ESCALAM, periodoDoTexto, extrairNomeMovimentacao, movimentosDoNome };
