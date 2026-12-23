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

const chaveDoPedido = (p) => [p.documento, p.unidadeId, p.checkin, p.checkout, p.total].join('|');

function registroEm(arquivo) {
  return {
    ultimo(chave) {
      if (!fs.existsSync(arquivo)) return null;
      return fs.readFileSync(arquivo, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
        .filter((r) => r.chave === chave).pop() || null;
    },
    anotar(chave, situacao, extra = {}) {
      fs.mkdirSync(path.dirname(arquivo), { recursive: true });
      fs.appendFileSync(arquivo, `${JSON.stringify({ quando: new Date().toISOString(), chave, situacao, ...extra })}\n`);
    },
  };
}

const bloqueia = (r) => r && ['tentando', 'emitida', 'incerta'].includes(r.situacao);

async function conduzirNota(msg, deps = {}) {
  const config = deps.config || lerConfig();
  const registro = deps.registro || registroEm(path.join(RAIZ, 'data', 'notas-emitidas.jsonl'));
  const pend = deps.pendencias || pendencias;
  const emitirNota = deps.emitirNota || require('./nfse-site').emitirNota;
  const responder = (status, mensagemWhatsapp) => ({
    status, grupoId: msg.grupoId, mensagemWhatsapp, responder: Boolean(mensagemWhatsapp), notificarAdmin: false, etapa: 'nota_fiscal',
  });

  if (msg.tipo !== 'texto') return responder('nota_ignorada', null);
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

  if (ehPedidoDeNota(msg.texto)) {
    if (aberta && !completando) return responder('nota_ocupado', `Ainda há um pedido aguardando resposta (${aberta.pedido.nome}). Responda SIM ou NÃO e mande este de novo.`);
    return avaliar(extrairCampos(msg.texto), msg.remetenteId);
  }

  if (completando) {
    const informados = extrairCampos(msg.texto);
    const temRotulo = Object.keys(informados).length > 0;
    // Resposta solta só vale de quem fez o pedido; com rótulo ("CEP: ...") vale de qualquer um.
    if (!temRotulo && msg.remetenteId !== aberta.autor) return responder('nota_ignorada', null);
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

  if (!aberta || (msg.resposta !== 'sim' && msg.resposta !== 'nao')) return responder('nota_ignorada', null);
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
      aoClicar: () => { clicou = true; registro.anotar(chave, 'tentando'); },
    });
    if (!r.emitida) return responder('nota_teste', `Modo de teste: preenchi a nota de ${pedido.nome} até a revisão. *Não foi emitida.*`);
    registro.anotar(chave, 'emitida', { chaveNfse: r.chave });
    return responder('nota_emitida', `✅ Nota de ${pedido.nome} emitida (R$ ${pedido.total.toFixed(2).replace('.', ',')}).\nChave: ${r.chave}\nConsultar: https://www.nfse.gov.br/ConsultaPublica/?tpc=1&chave=${r.chave}\n`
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
