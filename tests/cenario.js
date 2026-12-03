/**
 * cenario.js — monta o estado que um teste precisa, e devolve tudo no fim.
 *
 * POR QUE ISTO EXISTE
 * Os testes leem config/hangares.json e os arquivos de data/, que são REAIS: o
 * config é versionado e o painel o edita o tempo todo. Cada vez que uma chave
 * mudou em produção, testes quebraram sem nada de errado no sistema —
 * `exigeFotoVeiculoNoLocal` derrubou treze asserções de uma vez, e
 * `perguntarIdentificacao` derrubou cinco arquivos inteiros.
 *
 * Teste que depende de decisão operacional não testa a regra: testa a
 * configuração de hoje. Aqui cada um declara o que precisa, e o que não declara
 * fica no padrão previsível — não no que estiver ligado no painel.
 *
 * A restauração é registrada em `process.on('exit')` além do finally: config é
 * versionado, e um teste que morra no meio não pode deixá-lo sujo.
 */

const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const CONFIG = 'config/hangares.json';
const DADOS = ['data/validacoes.jsonl', 'data/pendencias.json', 'data/fotos-usadas.json', 'data/aviso-patio.json', 'data/mensagens-vistas.json'];

// Estado de um hangar "comum": sem pergunta nenhuma, sem cota, sem foto. É o
// ponto de partida de quase todo teste, e declarar o contrário é explícito.
const PADRAO = {
  perguntarPlaca: false,
  perguntarIdentificacao: false,
  exigeFotoVeiculoNoLocal: false,
  placaObrigatoria: false,
};

/**
 * @param {object} hangares  { solojet: { cotaMensalValidacoes: 20 }, ... }
 *   Cada chave é um id de hangar; o valor sobrescreve campos dele. Os campos de
 *   PADRAO são aplicados antes, então só é preciso citar o que foge do comum.
 * @param {boolean} zerarDados  esvazia histórico, pendências e fotos usadas.
 */
// Trava de segurança: NÃO rodar contra um sistema ao vivo. Os testes gravam em
// `config/hangares.json` e em `data/` REAIS. Com o coletor do aeroporto puxando
// a fila a cada poucos segundos, uma validação de teste chega a ser executada de
// verdade e o servidor avisa o grupo do cliente — aconteceu em 01/10/2026. Se há
// um snapshot fresco, há um coletor ativo: este é um ambiente de produção, não
// de teste. `FORCE_TEST=1` destrava para quem tem certeza do que faz.
function pareSeAoVivo() {
  if (process.env.FORCE_TEST === '1') return;
  try {
    const snap = JSON.parse(fs.readFileSync(path.join(RAIZ, 'data', 'techparking-snapshot.json'), 'utf-8'));
    const idadeMin = (Date.now() - new Date(snap.recebidoEm).getTime()) / 60000;
    if (idadeMin >= 0 && idadeMin < 3) {
      console.error(`PULADO: coletor AO VIVO (snapshot de ${idadeMin.toFixed(1)} min). `
        + 'Os testes gravam em config/ e data/ reais — rodar aqui mexeria na produção '
        + '(o coletor executaria validações de teste). Rode no seu computador. '
        + 'FORCE_TEST=1 destrava, por sua conta e risco.');
      process.exit(0);
    }
  } catch (e) { /* sem snapshot legível: ambiente de teste, pode seguir */ }
}

// Foto do estado ORIGINAL, tirada na primeira chamada. Teste que monta o cenário
// mais de uma vez (confirmar-veiculo) fotografava o config já alterado e o
// "restaurava" sujo, deixando chaves de teste no arquivo versionado.
let original = null;

function montar({ hangares = {}, zerarDados = true } = {}) {
  pareSeAoVivo();
  if (!original) {
    original = {};
    for (const arquivo of [CONFIG, ...DADOS]) {
      const p = path.join(RAIZ, arquivo);
      original[arquivo] = fs.existsSync(p) ? fs.readFileSync(p, 'utf-8') : null;
    }
  }
  const guardado = original;

  let restaurado = false;
  const restaurar = () => {
    if (restaurado) return;
    restaurado = true;
    for (const [arquivo, conteudo] of Object.entries(guardado)) {
      const p = path.join(RAIZ, arquivo);
      if (conteudo === null) { try { fs.unlinkSync(p); } catch (e) { /* já não existe */ } }
      else fs.writeFileSync(p, conteudo);
    }
  };
  process.on('exit', restaurar);
  process.on('uncaughtException', (e) => { restaurar(); console.error(e); process.exit(1); });

  const cfg = JSON.parse(guardado[CONFIG]);
  for (const h of cfg.hangares) Object.assign(h, PADRAO);
  for (const [id, campos] of Object.entries(hangares)) {
    const h = cfg.hangares.find((x) => x.id === id);
    if (!h) throw new Error(`Cenário pede o hangar "${id}", que não existe no config.`);
    Object.assign(h, campos);
  }
  fs.writeFileSync(path.join(RAIZ, CONFIG), `${JSON.stringify(cfg, null, 2)}\n`);

  if (zerarDados) {
    for (const arquivo of DADOS) {
      fs.mkdirSync(path.dirname(path.join(RAIZ, arquivo)), { recursive: true });
      fs.writeFileSync(path.join(RAIZ, arquivo), arquivo.endsWith('.jsonl') ? '' : '{}');
    }
  }

  return { restaurar, RAIZ };
}

module.exports = { montar, RAIZ, PADRAO };
