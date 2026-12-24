// Conversa do grupo de notas: pedido -> resumo -> SIM de um aprovador -> emissão -> chave da nota.
const fs = require('fs');
const path = require('path');
const pendencias = require('./pendencias');
const { ehPedidoDeNota, conferirCampos, extrairCampos, montarResumo, ROTULOS } = require('./pedido-nota');

const RAIZ = path.join(__dirname, '..', '..');
const unidades = require('../../config/unidades-nota.json').unidades;
const CHAVE_PENDENCIA = 'nota'; // um pedido por vez no grupo, para o SIM não ter dúvida

const lerConfig = () => JSON.parse(fs.readFileSync(path.join(RAIZ, 'config', 'nota-fiscal.json'), 'utf-8'));
const soDigitos = (t) => String(t || '').split('@')[0].replace(/\D/g, '');

function ehGrupoDeNotas(grupoId, config = lerConfig()) {
  return Boolean(config.grupoWhatsappId) && grupoId === config.grupoWhatsappId;
}

function aprovadores(config) {
  const admins = JSON.parse(fs.readFileSync(path.join(RAIZ, 'config', 'hangares.json'), 'utf-8')).adminsWhatsapp || [];
  return [...(config.aprovadores || []), ...admins.filter((a) => !String(a).endsWith('@g.us'))].map(soDigitos).filter(Boolean);
}

const semAcento = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const reais = (v) => Number(v).toFixed(2).replace('.', ',');
const diaMes = (iso) => String(iso || '').slice(0, 10).split('-').reverse().slice(0, 2).join('/');
const linkConsulta = (chaveNfse) => `https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=${chaveNfse}`;

// Situação atual de cada pedido já tentado. Registros antigos só têm a chave
// "documento|unidade|checkin|checkout|total"; dela saem os dados que faltarem.
function notasDoGrupo(registros) {
  const porPedido = new Map();
  for (const r of registros) porPedido.set(r.chave, { ...porPedido.get(r.chave), ...r });
  return [...porPedido.values()]
    .filter((r) => ['tentando', 'emitida', 'incerta'].includes(r.situacao))
    .map((r) => {
      const [documento, unidadeId, checkin, checkout, total] = r.chave.split('|');
      const unidade = unidades.find((u) => u.id === unidadeId);
      return { documento, unidadeNome: unidade ? unidade.nome : unidadeId, checkin, checkout, total, ...r };
    });
}

// "notas" ou "consultar notas" lista as últimas; "notas fulano" (nome, CPF/CNPJ ou placa) procura.
function responderConsulta(termo, registros) {
  const busca = semAcento(termo);
  const numeros = busca.replace(/[.\-/\s]/g, '');
  const achadas = notasDoGrupo(registros).filter((n) => !busca
    || semAcento(n.nome).includes(busca) || semAcento(n.placa).includes(busca)
    || (/^\d{11,14}$/.test(numeros) && n.documento === numeros));
  if (!achadas.length) {
    return `Nenhuma nota ${busca ? `encontrada para "${termo}"` : 'registrada'} entre as pedidas neste grupo.\n`
      + 'Notas feitas direto no site não entram aqui.';
  }
  const linhas = achadas.slice(-10).reverse().map((n) => `• ${n.nome || n.documento} - R$ ${reais(n.total)} - `
    + `${n.unidadeNome} (${diaMes(n.checkin)} a ${diaMes(n.checkout)})\n  `
    + (n.situacao === 'emitida'
      ? `✅ emitida em ${new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' }).format(new Date(n.quando))}${n.chaveNfse ? `\n  ${linkConsulta(n.chaveNfse)}` : ''}`
      : '⚠️ sem confirmação, confira no Emissor Nacional'));
  const corte = achadas.length > 10 ? ` (últimas 10 de ${achadas.length})` : '';
  return `*Notas deste grupo*${corte}:\n${linhas.join('\n')}`;
}

const AJUDA = 'Para emitir uma nota, mande os dados numa só mensagem:\nNome\nCPF ou CNPJ\nEndereço\nCEP\nHotel\n'
  + 'Quantidade de diárias e valor\nCheck-in\nCheck-out\nPlaca\nVeículo\n\nPara ver as emitidas, escreva *consultar notas*.';
// Agradecimento, cumprimento ou só emoji: responder a isso só faria barulho.
const CONVERSA = /^(ok(ay)?|obrigad[oa]|valeu|blz|beleza|bom dia|boa tarde|boa noite|perfeito|certo|show)[\s!.,]*$/i;

const chaveDoPedido = (p) => [p.documento, p.unidadeId, p.checkin, p.checkout, p.total].join('|');

function registroEm(arquivo) {
  const listar = () => (fs.existsSync(arquivo)
    ? fs.readFileSync(arquivo, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : []);
  return {
    listar,
    ultimo: (chave) => listar().filter((r) => r.chave === chave).pop() || null,
    anotar(chave, situacao, extra = {}) {
      fs.mkdirSync(path.dirname(arquivo), { recursive: true });
      fs.appendFileSync(arquivo, `${JSON.stringify({ quando: new Date().toISOString(), chave, situacao, ...extra })}\n`);
    },
  };
}

const bloqueia = (r) => r && ['tentando', 'emitida', 'incerta'].includes(r.situacao);

async function conduzirNota(msg, deps = {}) {
  try {
    return await conduzir(msg, deps);
  } catch (erro) {
    return {
      status: 'nota_erro', grupoId: msg.grupoId, mensagem: erro.message, responder: true, notificarAdmin: false, etapa: 'nota_fiscal',
      mensagemWhatsapp: '⚠️ Deu um erro ao ler o pedido. Confira em *consultar notas* e mande de novo.',
    };
  }
}

async function conduzir(msg, deps) {
  const config = deps.config || lerConfig();
  const registro = deps.registro || registroEm(path.join(RAIZ, 'data', 'notas-emitidas.jsonl'));
  const pend = deps.pendencias || pendencias;
  const emitirNota = deps.emitirNota || require('./nfse-site').emitirNota;
  const responder = (status, mensagemWhatsapp) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp, responder: Boolean(mensagemWhatsapp), notificarAdmin: false, etapa: 'nota_fiscal',
  });

  if (msg.tipo !== 'texto') {
    return responder('nota_nao_texto', 'Não consigo ler foto, áudio ou arquivo. Mande os dados da nota *em texto*.');
  }
  const aberta = pend.buscar(msg.grupoId, CHAVE_PENDENCIA);

  // Confere os campos: se faltar algo, pergunta um de cada vez; completo, mostra o resumo.
  const avaliar = (campos, autor) => {
    const lido = conferirCampos(campos);
    if (!lido.ok) {
      const campo = lido.comProblema[0];
      pend.registrar(msg.grupoId, CHAVE_PENDENCIA, { tipo: 'completar_nota', campos, campo, autor });
      const restam = new Set(lido.comProblema).size - 1;
      const pergunta = campo === 'unidade'
        ? `${campos.unidade ? `${lido.problemas[0]}\n` : ''}*Qual a unidade que deseja emitir a nota?*\n`
          + `${unidades.map((u, i) => `${i + 1} - ${u.nome}`).join('\n')}\nResponda com o número ou o nome`
        : `${lido.problemas[0]}\nResponda só com: *${ROTULOS[campo]}*`;
      return responder('nota_incompleta', `${pergunta}`
        + `${restam ? ` (depois faltam mais ${restam})` : ''}\nPara desistir, responda NÃO.`);
    }
    if (bloqueia(registro.ultimo(chaveDoPedido(lido.pedido)))) {
      pend.consumir(msg.grupoId, CHAVE_PENDENCIA);
      return responder('nota_repetida', 'Este pedido já foi emitido (ou a emissão ficou sem confirmação). Confira no Emissor Nacional antes de pedir de novo.');
    }
    pend.registrar(msg.grupoId, CHAVE_PENDENCIA, { tipo: 'emitir_nota', pedido: lido.pedido });
    return responder('nota_aguardando_sim', `${montarResumo(lido.pedido)}\nEmitente: ${config.cnpj}`);
  };
  const completando = aberta && aberta.tipo === 'completar_nota';

  const consulta = String(msg.texto).trim().match(/^(?:consultar\s+notas?|notas)(?:\s+emitidas)?(?:\s+(?:de\s+|da\s+|do\s+)?([^\n]+))?$/i);
  if (consulta) return responder('nota_consulta', responderConsulta((consulta[1] || '').trim(), registro.listar()));

  if (ehPedidoDeNota(msg.texto)) {
    if (aberta && !completando) return responder('nota_ocupado', `Ainda há um pedido aguardando resposta (${aberta.pedido.nome}). Responda SIM ou NÃO e mande este de novo.`);
    const novos = extrairCampos(msg.texto);
    // Correção de um pedido em aberto (sem documento, ou o mesmo): junta. Outro documento: é outro pedido.
    const soDoc = (t) => String(t || '').replace(/\D/g, '');
    const mesmo = completando && (!novos.documento || !aberta.campos.documento || soDoc(novos.documento) === soDoc(aberta.campos.documento));
    return avaliar(mesmo ? { ...aberta.campos, ...novos } : novos, mesmo ? aberta.autor : msg.remetenteId);
  }

  if (completando) {
    const informados = extrairCampos(msg.texto);
    const temRotulo = Object.keys(informados).length > 0;
    // Resposta solta só vale de quem fez o pedido; com rótulo ("CEP: ...") vale de qualquer um.
    if (!temRotulo && msg.remetenteId !== aberta.autor) {
      if (CONVERSA.test(String(msg.texto).trim())) return responder('nota_ignorada', null);
      return responder('nota_incompleta', `Há um pedido esperando *${ROTULOS[aberta.campo]}*, de outra pessoa. `
        + `Para completar, escreva: ${ROTULOS[aberta.campo]}: (o dado). Para um pedido novo, mande os dados completos.`);
    }
    if (msg.resposta === 'nao') {
      pend.consumir(msg.grupoId, CHAVE_PENDENCIA);
      return responder('nota_cancelada', 'Pedido cancelado. Nada foi emitido.');
    }
    // Um SIM antes da hora não vira valor de campo.
    if (!temRotulo && msg.resposta === 'sim') return responder('nota_incompleta', `Ainda falta: *${ROTULOS[aberta.campo]}*.`);
    const novos = temRotulo ? informados : { [aberta.campo]: String(msg.texto).trim() };
    // Unidade escolhida pelo número da lista.
    if (!temRotulo && aberta.campo === 'unidade') {
      const escolhida = unidades[Number(String(msg.texto).trim()) - 1];
      if (escolhida) novos.unidade = escolhida.nome;
    }
    return avaliar({ ...aberta.campos, ...novos }, aberta.autor);
  }

  if (!aberta || (msg.resposta !== 'sim' && msg.resposta !== 'nao')) {
    const texto = String(msg.texto).trim();
    if (CONVERSA.test(texto) || !/[\p{L}\p{N}]/u.test(texto)) return responder('nota_ignorada', null);
    if (aberta) return responder('nota_aguardando_sim', `Não entendi. Há um pedido de ${aberta.pedido.nome} aguardando: responda *SIM* para emitir ou *NÃO* para cancelar.`);
    if (msg.resposta === 'sim' || msg.resposta === 'nao') {
      return responder('nota_sem_pedido', 'Não há pedido aguardando resposta (o prazo é de 5 minutos). Mande os dados de novo.');
    }
    return responder('nota_instrucoes', `Não entendi como um pedido de nota.\n${AJUDA}`);
  }
  if (!aprovadores(config).includes(soDigitos(msg.remetenteTelefone || msg.remetenteId))) {
    return responder('nota_sem_permissao', 'Só um administrador pode aprovar ou cancelar a nota.');
  }
  const consumida = pend.consumir(msg.grupoId, CHAVE_PENDENCIA);
  if (!consumida) return responder('nota_ignorada', null);
  if (msg.resposta === 'nao') return responder('nota_cancelada', 'Pedido cancelado. Nada foi emitido.');

  const { pedido } = consumida;
  const chave = chaveDoPedido(pedido);
  if (bloqueia(registro.ultimo(chave))) return responder('nota_repetida', 'Este pedido já foi emitido. Não emiti de novo.');

  let clicou = false;
  try {
    const r = await emitirNota(pedido, config, {
      emitir: config.emissaoLigada === true,
      aoClicar: () => {
        clicou = true;
        registro.anotar(chave, 'tentando', { nome: pedido.nome, placa: pedido.placa });
      },
    });
    if (!r.emitida) return responder('nota_teste', `Modo de teste: preenchi a nota de ${pedido.nome} até a revisão. *Não foi emitida.*`);
    registro.anotar(chave, 'emitida', { chaveNfse: r.chave });
    return responder('nota_emitida', `✅ Nota de ${pedido.nome} emitida (R$ ${pedido.total.toFixed(2).replace('.', ',')}).\nChave: ${r.chave}\nConsultar: ${linkConsulta(r.chave)}\n`
      + 'PDF: no Emissor Nacional, em NFS-e Emitidas, use *Download DANFSe* (o site pede "Sou humano").');
  } catch (erro) {
    if (clicou) registro.anotar(chave, 'incerta', { erro: erro.message });
    return {
      ...responder('nota_erro', clicou
        ? '⚠️ Cliquei em emitir, mas não confirmei o resultado. *Não peça de novo*: confira no Emissor Nacional.'
        : `⚠️ Não emiti a nota: ${erro.message}`),
      mensagem: erro.message,
    };
  }
}

module.exports = { ehGrupoDeNotas, conduzirNota };
