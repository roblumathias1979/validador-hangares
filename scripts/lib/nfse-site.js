// Emite a NFS-e pelo site do Emissor Nacional (login com usuário e senha).
// Só clica em "Emitir NFS-e" quando chamado com emitir=true.
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env'), override: true });

const BASE = 'https://www.nfse.gov.br/EmissorNacional';

const reais = (v) => v.toFixed(2).replace('.', ',');
const dataBr = (iso) => iso.split('-').reverse().join('/');

function descricaoDoServico(p) {
  return `Estacionamento - ${p.diarias} diária(s) de ${dataBr(p.checkin)} a ${dataBr(p.checkout)} - ${p.unidadeNome}`
    + ` - Veículo ${[p.modelo, 'placa ' + p.placa].filter(Boolean).join(' ')}`;
}

const marcar = (page, nome, valor) => page.locator(`label:has(input[name="${nome}"][value="${valor}"])`).click();

// Lista suspensa com busca (select2): abre, digita e escolhe.
async function escolher(page, id, busca) {
  await page.locator(`#${id} + .select2-container`).click();
  await page.locator('.select2-search__field').last().fill(busca);
  await page.locator('.select2-results__option', { hasText: busca }).first().click();
}

async function avancar(page, destino) {
  await page.getByRole('button', { name: 'Avançar' }).click();
  try {
    await page.waitForURL(new RegExp(`/DPS/${destino}`), { timeout: 30000 });
  } catch (e) {
    const faltando = await page.locator('.input-validation-error').evaluateAll((els) => els.map((x) => x.name));
    throw new Error(`O site não avançou para "${destino}". Campos recusados: ${faltando.join(', ') || 'não informado'}`);
  }
}

async function login(page) {
  const { NFSE_USUARIO, NFSE_SENHA } = process.env;
  if (!NFSE_USUARIO || !NFSE_SENHA) throw new Error('NFSE_USUARIO / NFSE_SENHA não preenchidos no .env.');
  await page.goto(`${BASE}/Login`);
  await page.getByPlaceholder('CPF/CNPJ').fill(NFSE_USUARIO);
  await page.locator('input[type=password]').fill(NFSE_SENHA);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await page.waitForURL(/\/Dashboard|\/EmissorNacional\/?$/, { timeout: 30000 })
    .catch(() => { throw new Error('Não consegui entrar no Emissor Nacional (senha, CAPTCHA ou site fora do ar).'); });
}

async function preencher(page, pedido, config) {
  const hoje = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date());

  await page.goto(`${BASE}/DPS/Pessoas`);
  await page.locator('#DataCompetencia').fill(hoje);
  await page.locator('#DataCompetencia').press('Tab');
  await marcar(page, 'PreencherInfoIBSCBS', '0');
  await marcar(page, 'TipoEmitente', '1');
  await page.waitForFunction(() => document.querySelector('#Prestador_Inscricao')?.value);

  const logado = await page.locator('#Prestador_Inscricao').inputValue();
  if (logado.replace(/\D/g, '') !== config.cnpj.replace(/\D/g, '')) {
    throw new Error(`Login é do CNPJ ${logado}, mas a configuração pede ${config.cnpj}.`);
  }

  await page.evaluate((v) => window.jQuery('#SimplesNacional_RegimeApuracaoTributosSN').val(v).trigger('change'), config.regimeApuracaoSN);
  // Com IBS/CBS = Não o site deixa esta pergunta desativada (e não a exige).
  if (await page.locator('input[name="EhCompraGovernamental"][value="0"]').isEnabled()) {
    await marcar(page, 'EhCompraGovernamental', '0');
  }
  await marcar(page, 'Tomador.LocalDomicilio', '1');
  await page.locator('#Tomador_Inscricao').fill(pedido.documento);
  await page.locator('#btn_Tomador_Inscricao_pesquisar').click();
  await page.waitForFunction(() => document.querySelector('#Tomador_Nome')?.value, null, { timeout: 30000 })
    .catch(() => { throw new Error('O site não encontrou o nome para esse CPF/CNPJ.'); });
  const nomeNoSite = await page.locator('#Tomador_Nome').inputValue();
  await avancar(page, 'Servico');

  await escolher(page, 'LocalPrestacao_CodigoMunicipioPrestacao', config.municipio);
  await escolher(page, 'ServicoPrestado_CodigoTributacaoNacional', config.codigoServico);
  await marcar(page, 'ServicoPrestado.HaExportacaoImunidadeNaoIncidencia', '0');
  await page.locator('#ServicoPrestado_Descricao').fill(descricaoDoServico(pedido));
  await avancar(page, 'Tributacao');

  await page.locator('#Valores_ValorServico').fill(reais(pedido.total));
  await page.locator('#Valores_ValorServico').press('Tab');
  await marcar(page, 'ISSQN.HaRetencao', '0');
  await marcar(page, 'ValorTributos.TipoValorTributos', '4');
  await page.locator('#ValorTributos_AliquotaSN').fill(config.aliquotaSimples);
  await avancar(page, 'EmitirNFSe');

  const revisao = await page.locator('body').innerText();
  if (!revisao.includes(`R$ ${reais(pedido.total)}`)) throw new Error('A tela de revisão não mostra o valor esperado.');
  return { nomeNoSite };
}

// aoClicar() roda imediatamente antes do clique que não tem volta.
async function emitirNota(pedido, config, { emitir = false, aoClicar = () => {} } = {}) {
  const { chromium } = require('playwright');
  const navegador = await chromium.launch({ headless: true });
  try {
    const page = await navegador.newPage();
    await login(page);
    const { nomeNoSite } = await preencher(page, pedido, config);
    if (!emitir) return { emitida: false, nomeNoSite };

    aoClicar();
    await page.locator('#btnProsseguir').click();
    // Tela pós-emissão ainda não vista: procura o link do PDF.
    const link = page.locator('a[href*="/Notas/Download/DANFSe/"]').first();
    await link.waitFor({ state: 'attached', timeout: 60000 });
    const href = await link.getAttribute('href');
    const resposta = await page.context().request.get(new URL(href, BASE).toString());
    const pdf = await resposta.body();
    if (pdf.subarray(0, 4).toString() !== '%PDF') throw new Error('O arquivo baixado não é um PDF.');
    return { emitida: true, nomeNoSite, chave: href.split('/').pop(), pdf };
  } finally {
    await navegador.close();
  }
}

module.exports = { emitirNota, descricaoDoServico };
