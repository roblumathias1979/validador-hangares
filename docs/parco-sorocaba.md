# Validador em Sorocaba (sistema Parco)

Estado: **esqueleto**. O código já separa "qual sistema" de "como validar"
(`scripts/lib/sistemas/`), mas a integração com a Parco **não existe** — nada
foi levantado dela ainda.

## O que já está pronto

- Campo `"sistema"` por pátio em `config/hangares.json`. Ausente = `validpark`
  (os 16 pátios de Jundiaí não mudam). `"parco"` desvia o login para
  `scripts/lib/sistemas/parco.js`.
- Esse adaptador hoje **falha de propósito** com `sistema_nao_implementado`,
  para um pátio da Parco nunca cair no fluxo do ValidPark por engano.

## O que preciso da Parco (nada disso eu consigo ver daqui)

1. **Tem API?** Link da documentação, URL base e como autentica (token, login).
   Se tiver, integro por HTTP, sem Chromium (mais leve que o ValidPark).
2. **Se não tiver API:** URL do login e, logado, prints do DevTools (aba Network
   e Elements) de: login, busca de ticket, tela de validar, resposta de erro.
3. **Regras de negócio** (no ValidPark eram: placa no modal, tolerância
   obrigatória, janela de 2h, prazo de 20 dias, cota fora do prazo):
   quais valem na Parco? O ticket da Parco carrega a data impressa como o do
   ValidPark? (isso alimenta a conferência do OCR em `ocr-ticket.js`).
4. **Credenciais** por pátio (só os nomes das variáveis vão no config; valores
   no `.env` do servidor, nunca no git).
5. **Grupos de WhatsApp** de cada pátio de Sorocaba e o grupo de administração.

## Colocar no ar no servidor de Sorocaba (roteiro)

O servidor atual (AWS, Jundiaí) está descrito em `README.md` e `infra/`. Em
Sorocaba, depois que o adaptador existir:

```bash
git clone <repo> ~/validador-hangares && cd ~/validador-hangares
git checkout <branch-com-o-adaptador-parco>
npm install && npx playwright install --with-deps chromium   # só se usar navegador
cp .env.example .env    # preencher: credenciais, ANTHROPIC_API_KEY, N8N_ENCRYPTION_KEY, PAINEL_SENHA
```

Depois: instalar n8n **1.123.77** (não 2.x) e a Evolution API com os arquivos
de `infra/` (ajustando caminhos `/home/ubuntu/...` ao usuário de Sorocaba),
parear um número de WhatsApp novo e preencher `grupoWhatsappId` dos pátios.

⚠️ Pontos de atenção:
- `config/hangares.json` hoje lista os 16 pátios de Jundiaí. Em Sorocaba use um
  config só com os pátios locais, para o painel e a varredura não tentarem
  logar no ValidPark com pátio que não existe.
- Usar o **mesmo número de WhatsApp** nos dois servidores derruba um deles.
- O webhook do n8n não tem autenticação (ver README); não abrir a porta 5678.
