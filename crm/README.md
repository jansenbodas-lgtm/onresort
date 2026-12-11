# CRM unificado · crm.lancamentobarra.com.br

Um só CRM para os leads de todos os empreendimentos (ON Resort, Swell, Coupé, aulateste2 e os próximos).

- **Painel:** `https://crm.lancamentobarra.com.br` · login padrão **admin / admin** (o Secret `CRM_SENHA` troca a senha).
- **Seletor de empreendimento** no topo (ou "Todos"), com indicadores, pipeline, lista e CSVs filtrados.
- **Um card por empreendimento:** se a mesma pessoa (mesmo telefone) se cadastrar em dois empreendimentos, cada um tem seu card e sua etapa; a ficha avisa e leva ao outro card.
- **Empreendimentos:** botão no topo para cadastrar, renomear, escolher cor, pixel da Meta, site e ativar/desativar. Empreendimento desconhecido enviado por uma landing é criado automaticamente.
- **Importar leads dos CRMs antigos:** botão na tela de Empreendimentos. Copia leads e histórico dos bancos `onresort-crm`, `swell-crm`, `coupe-crm` e `aulateste2-crm`. Pode repetir sem duplicar (cada lead antigo fica marcado).
- **Meta:** evento padrão Lead + eventos personalizados por etapa (`CRM_*`), usando o **pixel de cada empreendimento** e o token do Secret `Apimeta`. Empreendimento sem pixel não envia eventos.
- **Google Ads (automático):** quando um lead que veio de anúncio do Google (gclid/gbraid) muda para Consegui falar, Marcou visita, Visitou, Negociação, Fez proposta ou Venda fechada, o CRM envia a conversão `CRM_*` correspondente pela **Data Manager API** para a conta 522-172-9215 (com valor em proposta/venda e e-mail/telefone com hash). Os IDs das ações são descobertos pela Google Ads API. Cada envio fica no histórico (🔎 Google Ads). O botão **"Testar conexão com o Google Ads"** (tela de Empreendimentos) confere a conexão e quais ações existem.
  - Secrets: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`. Variável `GOOGLE_ADS_CUSTOMER_ID` no `wrangler.jsonc`.
  - O projeto do Google Cloud precisa do nível de acesso **Explorer** na Google Ads API (para descobrir os IDs). Alternativa: Secret/variável `GOOGLE_CONVERSOES` = `CRM_MarcouVisita=123,CRM_VendaFechada=456`.
- **Negociação e Propostas:** etapa "Negociação" no pipeline (evento `CRM_Negociacao` na Meta e no Google Ads) e aba **Propostas** com as propostas de cada lead (unidade, valor de tabela, valor proposto, desconto, entrada, condição, validade e status: em análise, contraproposta, aceita, recusada, expirada). Registrar uma proposta leva o lead para "Fez proposta"; marcar como aceita pode fechar a venda com o valor da proposta. A importação dos CRMs antigos também traz as propostas.
- **Relatório Google:** botão no topo do painel. Mostra o gasto de cada campanha (7, 30 ou 90 dias) ao lado dos leads que ela trouxe e de quantos viraram lead bom, visita, proposta e venda (ligação pelo gclid), mais os termos de pesquisa que mais gastaram. Somente leitura pela Google Ads API (nível de acesso Exploração). "Copiar para análise" copia o relatório em texto.
- **Meta Ads (Relatório Meta e Sugestões):** gasto, cliques e leads de cada campanha da conta `META_AD_ACCOUNT_ID` (JANSEN&BODAS 1) cruzados com o CRM (leads bons, visitas, vendas), mais idade/gênero e posicionamentos. O lead é ligado à campanha pelo `utm_campaign` do link (nome ou ID da campanha). As Sugestões também aceitam a Meta: pausar/ativar campanha, conjunto ou anúncio e mudar orçamento diário, com teste na Meta (validate_only) antes de aplicar.
  - Secret `META_ADS_TOKEN`: token de usuário do sistema com `ads_read` e `ads_management` (o `Apimeta` só envia eventos).
  - Parâmetros de URL nos anúncios: `utm_source=facebook&utm_medium=paid&utm_campaign={{campaign.name}}&utm_term={{adset.name}}&utm_content={{ad.name}}`
- **Acessos do site:** botão no topo do painel. Mostra visitas, páginas vistas, imóveis vistos e cliques em contato do portal apartamentos.lancamentobarra.com.br (hoje, 7, 30, 90 dias ou 12 meses), gráfico por dia e o ranking dos imóveis mais clicados. Lê a tabela `acessos` do banco `apartamentos-crm` (binding `OLD_APARTAMENTOS`); os nomes vêm do `data.js` do portal. Aba **Imovômetro**: quantos viram e simularam, contatos gerados, mediana/média/faixas de entrada, mensal, semestral, FGTS, renda e idade, imóveis que mais couberam e as últimas simulações (tabela `imo_sim`, só números, sem dados pessoais).
- **Negócios fechados (`/vendas`):** quando o lead vai para "Venda fechada", ele é copiado para o CRM de vendas (uma venda por lead; também dá para criar venda à mão). Ficha do cliente (nome, e-mail, telefone, aniversário, CPF, endereço), valor da venda, % e valor da comissão, previsão de recebimento por mês (parcelas, com "dividir em N vezes" e marcar recebido), alerta de aniversário (faixa no topo, botão "Mandar parabéns" no WhatsApp e selo 🎂 no CRM de leads) e CSV. **Nenhum valor (proposta, venda, comissão) é enviado ao Google ou à Meta** — os eventos de etapa continuam, sem valor.
- **CSV Google Ads:** exporta as mesmas conversões off-line para upload manual, se preferir.

## Deploy (Workers Builds)
1. Cloudflare → Workers & Pages → **Create → Import a repository** → este repositório.
2. **Project name:** `crm` · **Root directory:** `crm` · **Build command:** (vazio) · **Deploy command:** `npx wrangler deploy`.
3. O `wrangler.jsonc` já cria o domínio `crm.lancamentobarra.com.br` e liga o banco `crm-unificado` e os bancos antigos.
4. Em **Settings → Variables and Secrets**, adicione o Secret `Apimeta` (token da API de Conversões) e, quando quiser, `CRM_SENHA`.

## Ligar uma landing page
POST JSON para `https://crm.lancamentobarra.com.br/api/leads` (CORS liberado):

```json
{ "empreendimento": "swell", "nome": "…", "telefone": "…", "email": "…", "interesse": "…",
  "origem": "…", "cta": "…", "event_id": "…", "fbp": "…", "fbc": "…", "pagina": "…",
  "utm_source": "…", "utm_campaign": "…", "gclid": "…" }
```

Landings que rodam em Worker podem encaminhar pelo servidor (como o ON Resort faz em `src/worker.js`, função `forwardToCrm`), enviando também `client_ip`, `client_user_agent` e `cidade`.
