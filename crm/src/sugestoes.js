// Sugestões de mudança em campanhas do Google Ads, aplicadas só com confirmação no CRM.
//
// Fluxo: uma sugestão (lista de itens) é cadastrada -> o CRM mostra cada item com o
// "antes -> depois" -> o usuário marca o que quer e clica em Aplicar -> o CRM faz um
// teste completo no Google (validateOnly) e, só se tudo passar, aplica de verdade.
// Cada aplicação fica registrada aqui e no Histórico de alterações do Google Ads.
//
// Tipos de item aceitos (lista fechada):
//   adicionar_palavras  { grupo_id, palavras: [{ texto, correspondencia: EXACT|PHRASE|BROAD }] }
//   pausar_palavra      { grupo_id, criterio_id, texto }
//   negativas_campanha  { palavras: [{ texto, correspondencia }] }
//   presenca            {}                      região: só quem está/costuma estar no local
//   cpa_desejado        { valor }               R$ (Maximizar conversões / CPA desejado)
//   orcamento           { valor }               R$ por dia
//   horario             { dias: [...], inicio, fim }   horas inteiras (0-24)
//   criar_campanha      campanha de pesquisa completa, criada PAUSADA (ver normalizarCriacao)
//   renda_familiar      { faixas: { INCOME_RANGE_90_UP: "incluir"|"excluir"|<ajuste em %>, ... } }
//                       vale para todos os grupos da campanha; "Desconhecido" nunca é excluído
import { gaql, mutate, mutateGeral, customerId } from "./google.js";

const DIAS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const DIA_PT = { MONDAY: "seg", TUESDAY: "ter", WEDNESDAY: "qua", THURSDAY: "qui", FRIDAY: "sex", SATURDAY: "sáb", SUNDAY: "dom" };
const MATCH = ["EXACT", "PHRASE", "BROAD"];
const MATCH_PT = { EXACT: "exata", PHRASE: "frase", BROAD: "ampla" };
const TIPOS = ["adicionar_palavras", "pausar_palavra", "negativas_campanha", "presenca", "cpa_desejado", "orcamento", "horario", "criar_campanha", "renda_familiar"];
export const RENDA = {
  INCOME_RANGE_90_UP: "10% mais ricos", INCOME_RANGE_80_90: "11–20%", INCOME_RANGE_70_80: "21–30%", INCOME_RANGE_60_70: "31–40%",
  INCOME_RANGE_50_60: "41–50%", INCOME_RANGE_0_50: "50% de menor renda", INCOME_RANGE_UNDETERMINED: "Desconhecido"
};
const brl = (v) => "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const micros = (v) => String(Math.round(Number(v) * 100) * 10000);
const reais = (m) => Math.round(Number(m || 0) / 10000) / 100;
const num = (v) => String(v || "").replace(/\D/g, "");

export const SCHEMA_SUGESTOES = `CREATE TABLE IF NOT EXISTS google_sugestoes (id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), campanha_id TEXT NOT NULL, campanha_nome TEXT,
  titulo TEXT NOT NULL, motivo TEXT, itens TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', resultado TEXT, aplicada_em TEXT)`;

/* ---------- Estado atual da campanha (para o "antes") ---------- */
async function estado(env, campanhaId) {
  const [c] = await gaql(env, `SELECT campaign.name, campaign.status, campaign.bidding_strategy_type, campaign.maximize_conversions.target_cpa_micros,
    campaign.target_cpa.target_cpa_micros, campaign.geo_target_type_setting.positive_geo_target_type, campaign_budget.resource_name,
    campaign_budget.amount_micros, campaign_budget.explicitly_shared FROM campaign WHERE campaign.id = ${campanhaId}`);
  if (!c) throw new Error("Campanha não encontrada na conta.");
  const sched = await gaql(env, `SELECT campaign_criterion.ad_schedule.day_of_week FROM campaign_criterion WHERE campaign.id = ${campanhaId} AND campaign_criterion.type = 'AD_SCHEDULE'`);
  const grupos = await gaql(env, `SELECT ad_group.id, ad_group.name FROM ad_group WHERE campaign.id = ${campanhaId} AND ad_group.status != 'REMOVED'`);
  const rendaRows = await gaql(env, `SELECT ad_group.id, ad_group_criterion.resource_name, ad_group_criterion.income_range.type, ad_group_criterion.negative, ad_group_criterion.bid_modifier
    FROM ad_group_criterion WHERE campaign.id = ${campanhaId} AND ad_group_criterion.type = 'INCOME_RANGE' AND ad_group_criterion.status != 'REMOVED' AND ad_group.status != 'REMOVED'`);
  const renda = {};
  rendaRows.forEach((r) => {
    const g = String(r.adGroup.id), c = r.adGroupCriterion;
    (renda[g] = renda[g] || {})[c.incomeRange.type] = { rn: c.resourceName, negativo: !!c.negative, ajuste: c.bidModifier ? Math.round((c.bidModifier - 1) * 100) : 0 };
  });
  return {
    nome: c.campaign.name,
    lance: c.campaign.biddingStrategyType,
    cpa: c.campaign.maximizeConversions && c.campaign.maximizeConversions.targetCpaMicros ? reais(c.campaign.maximizeConversions.targetCpaMicros)
      : c.campaign.targetCpa && c.campaign.targetCpa.targetCpaMicros ? reais(c.campaign.targetCpa.targetCpaMicros) : null,
    geo: (c.campaign.geoTargetTypeSetting || {}).positiveGeoTargetType,
    orcamento: reais(c.campaignBudget && c.campaignBudget.amountMicros),
    orcamento_rn: c.campaignBudget && c.campaignBudget.resourceName,
    orcamento_compartilhado: !!(c.campaignBudget && c.campaignBudget.explicitlyShared),
    tem_horario: sched.length > 0,
    renda,
    grupos: Object.fromEntries(grupos.map((g) => [String(g.adGroup.id), g.adGroup.name]))
  };
}

/* ---------- Validação e descrição de cada item ---------- */
function limparPalavras(lista, max = 50) {
  if (!Array.isArray(lista) || !lista.length) throw new Error("Informe as palavras.");
  return lista.slice(0, max).map((p) => {
    const texto = String(p.texto || "").toLowerCase().replace(/[^\p{L}\p{N} &'.-]/gu, " ").replace(/\s+/g, " ").trim().slice(0, 80);
    const correspondencia = MATCH.includes(p.correspondencia) ? p.correspondencia : "EXACT";
    if (!texto) throw new Error("Palavra vazia.");
    return { texto, correspondencia };
  });
}
function normalizarItem(it, est) {
  if (!it || !TIPOS.includes(it.tipo)) throw new Error("Tipo de mudança não permitido: " + (it && it.tipo));
  const x = { tipo: it.tipo };
  switch (it.tipo) {
    case "adicionar_palavras":
      x.grupo_id = num(it.grupo_id);
      if (!est.grupos[x.grupo_id]) throw new Error("Grupo de anúncios não encontrado nesta campanha.");
      x.palavras = limparPalavras(it.palavras);
      x.descricao = `Adicionar ${x.palavras.length} palavra(s)-chave no grupo "${est.grupos[x.grupo_id]}": ` + x.palavras.map((p) => `${p.texto} (${MATCH_PT[p.correspondencia]})`).join(", ");
      break;
    case "pausar_palavra":
      x.grupo_id = num(it.grupo_id); x.criterio_id = num(it.criterio_id); x.texto = String(it.texto || "").slice(0, 80);
      if (!x.grupo_id || !x.criterio_id) throw new Error("Palavra a pausar sem identificação.");
      x.descricao = `Pausar a palavra-chave "${x.texto}"`;
      break;
    case "negativas_campanha":
      x.palavras = limparPalavras(it.palavras);
      x.descricao = `Bloquear ${x.palavras.length} pesquisa(s) na campanha: ` + x.palavras.map((p) => `${p.texto} (${MATCH_PT[p.correspondencia]})`).join(", ");
      break;
    case "presenca":
      x.antes = est.geo;
      x.descricao = `Região: ${est.geo === "PRESENCE" ? "já está em" : "“Presença ou interesse” →"} “Presença” (só quem está ou costuma estar no local)`;
      break;
    case "cpa_desejado": {
      x.valor = Number(String(it.valor).replace(",", "."));
      if (!(x.valor >= 1 && x.valor <= 5000)) throw new Error("CPA desejado inválido.");
      if (!["MAXIMIZE_CONVERSIONS", "TARGET_CPA"].includes(est.lance)) throw new Error("A campanha não usa lance por conversões (CPA desejado não se aplica).");
      x.antes = est.cpa;
      x.descricao = `CPA desejado: ${est.cpa == null ? "sem meta" : brl(est.cpa)} → ${brl(x.valor)}`;
      break;
    }
    case "orcamento":
      x.valor = Number(String(it.valor).replace(",", "."));
      if (!(x.valor >= 1 && x.valor <= 2000)) throw new Error("Orçamento inválido.");
      if (est.orcamento_compartilhado) throw new Error("O orçamento desta campanha é compartilhado com outras; altere no Google Ads.");
      x.antes = est.orcamento;
      x.descricao = `Orçamento diário: ${brl(est.orcamento)} → ${brl(x.valor)}`;
      break;
    case "renda_familiar": {
      x.faixas = {};
      for (const [k, v] of Object.entries(it.faixas || {})) {
        if (!RENDA[k]) throw new Error("Faixa de renda desconhecida: " + k);
        if (v === "excluir") {
          if (k === "INCOME_RANGE_UNDETERMINED") throw new Error("A faixa “Desconhecido” não pode ser excluída (tem muita gente qualificada ali).");
          x.faixas[k] = "excluir";
        } else if (v === "incluir") x.faixas[k] = "incluir";
        else {
          const pct = Math.round(Number(v));
          if (!(pct >= -90 && pct <= 300)) throw new Error("Ajuste de lance deve ficar entre −90% e +300%.");
          if (est.lance && est.lance !== "MANUAL_CPC") throw new Error("Ajuste de lance por renda só funciona com CPC manual; com lance automático use incluir/excluir.");
          x.faixas[k] = pct;
        }
      }
      if (!Object.keys(x.faixas).length) throw new Error("Informe as faixas de renda.");
      const agora = Object.values(est.renda || {})[0] || {};
      x.descricao = "Renda familiar (todos os grupos): " + Object.entries(x.faixas).map(([k, v]) => {
        const a = agora[k];
        const antes = !a ? "?" : a.negativo ? "excluída" : a.ajuste ? `incluída (${a.ajuste > 0 ? "+" : ""}${a.ajuste}%)` : "incluída";
        const depois = v === "excluir" ? "excluída" : v === "incluir" ? "incluída" : `incluída (${v > 0 ? "+" : ""}${v}%)`;
        return `${RENDA[k]}: ${antes} → ${depois}`;
      }).join(" · ");
      break;
    }
    case "horario": {
      x.dias = (Array.isArray(it.dias) && it.dias.length ? it.dias : DIAS).filter((d) => DIAS.includes(d));
      x.inicio = Math.trunc(Number(it.inicio)); x.fim = Math.trunc(Number(it.fim));
      if (!x.dias.length || !(x.inicio >= 0 && x.inicio < 24) || !(x.fim > x.inicio && x.fim <= 24)) throw new Error("Horário inválido.");
      if (est.tem_horario) throw new Error("A campanha já tem programação de horário; ajuste no Google Ads.");
      x.descricao = `Horário dos anúncios: 24 h → ${x.dias.length === 7 ? "todos os dias" : x.dias.map((d) => DIA_PT[d]).join(", ")}, das ${x.inicio}h às ${x.fim}h`;
      break;
    }
  }
  return x;
}

/* ---------- Criar campanha de pesquisa (nasce PAUSADA) ----------
 * { tipo: "criar_campanha", nome, orcamento, lance: "MAXIMIZE_CONVERSIONS"|"MANUAL_CPC", cpa_desejado?,
 *   locais: ["Rio de Janeiro", "1001773", ...], presenca: true, horario?: { inicio, fim, dias? },
 *   negativas?: [{ texto, correspondencia }], url_sufixo?,
 *   grupos: [{ nome, cpc?, palavras: [{ texto, correspondencia }],
 *              anuncio: { titulos: [3-15, até 30 letras], descricoes: [2-4, até 90], url_final, caminho1?, caminho2? } }] } */
const curto = (v, max) => String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
const aspas = (v) => String(v).replace(/\\/g, "").replace(/'/g, "\\'");
async function resolverLocais(env, locais) {
  if (!Array.isArray(locais) || !locais.length) throw new Error("Informe a região (ex.: Rio de Janeiro).");
  const out = [];
  for (const l of locais.slice(0, 20)) {
    const id = num(l);
    const q = id && String(l).trim() === id
      ? `SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.target_type FROM geo_target_constant WHERE geo_target_constant.id = ${id}`
      : `SELECT geo_target_constant.id, geo_target_constant.canonical_name, geo_target_constant.target_type FROM geo_target_constant WHERE geo_target_constant.name = '${aspas(curto(l, 80))}' AND geo_target_constant.country_code = 'BR' AND geo_target_constant.status = 'ENABLED'`;
    const rs = await gaql(env, q);
    const ordem = ["City", "Neighborhood", "State", "Municipality", "Region", "Country"];
    rs.sort((a, b) => (ordem.indexOf(a.geoTargetConstant.targetType) + 99) % 99 - (ordem.indexOf(b.geoTargetConstant.targetType) + 99) % 99);
    if (!rs.length) throw new Error(`Região não encontrada no Google: "${l}".`);
    out.push({ id: String(rs[0].geoTargetConstant.id), nome: rs[0].geoTargetConstant.canonicalName });
  }
  return out;
}
async function normalizarCriacao(env, it) {
  const x = { tipo: "criar_campanha" };
  x.nome = curto(it.nome, 120);
  if (x.nome.length < 3) throw new Error("Informe o nome da campanha.");
  x.orcamento = Number(String(it.orcamento).replace(",", "."));
  if (!(x.orcamento >= 1 && x.orcamento <= 2000)) throw new Error("Orçamento inválido.");
  x.lance = it.lance === "MANUAL_CPC" ? "MANUAL_CPC" : "MAXIMIZE_CONVERSIONS";
  if (x.lance === "MAXIMIZE_CONVERSIONS" && it.cpa_desejado != null && it.cpa_desejado !== "") {
    x.cpa_desejado = Number(String(it.cpa_desejado).replace(",", "."));
    if (!(x.cpa_desejado >= 1 && x.cpa_desejado <= 5000)) throw new Error("CPA desejado inválido.");
  }
  x.presenca = it.presenca !== false;
  x.locais = it.locais && it.locais[0] && it.locais[0].id ? it.locais : await resolverLocais(env, it.locais);
  if (it.horario) {
    const h = it.horario;
    x.horario = { dias: (Array.isArray(h.dias) && h.dias.length ? h.dias : DIAS).filter((d) => DIAS.includes(d)), inicio: Math.trunc(Number(h.inicio)), fim: Math.trunc(Number(h.fim)) };
    if (!x.horario.dias.length || !(x.horario.inicio >= 0 && x.horario.inicio < 24) || !(x.horario.fim > x.horario.inicio && x.horario.fim <= 24)) throw new Error("Horário inválido.");
  }
  x.negativas = Array.isArray(it.negativas) && it.negativas.length ? limparPalavras(it.negativas, 300) : [];
  x.url_sufixo = curto(it.url_sufixo || "utm_source=google&utm_medium=cpc&utm_campaign={campaignid}&utm_term={keyword}", 250);
  if (!Array.isArray(it.grupos) || !it.grupos.length || it.grupos.length > 10) throw new Error("Informe de 1 a 10 grupos de anúncios.");
  x.grupos = it.grupos.map((g, gi) => {
    const nome = curto(g.nome, 80) || `Grupo ${gi + 1}`;
    const a = g.anuncio || {};
    const titulos = (a.titulos || []).map((t) => curto(t, 40)).filter(Boolean);
    const descricoes = (a.descricoes || []).map((t) => curto(t, 100)).filter(Boolean);
    titulos.forEach((t) => { if (t.length > 30) throw new Error(`Título com mais de 30 letras no grupo "${nome}": ${t}`); });
    descricoes.forEach((t) => { if (t.length > 90) throw new Error(`Descrição com mais de 90 letras no grupo "${nome}": ${t}`); });
    if (titulos.length < 3 || titulos.length > 15) throw new Error(`O anúncio do grupo "${nome}" precisa de 3 a 15 títulos.`);
    if (descricoes.length < 2 || descricoes.length > 4) throw new Error(`O anúncio do grupo "${nome}" precisa de 2 a 4 descrições.`);
    const url = curto(a.url_final, 400);
    if (!/^https:\/\/[^\s]+$/.test(url)) throw new Error(`URL final inválida no grupo "${nome}".`);
    const c1 = curto(a.caminho1, 15), c2 = curto(a.caminho2, 15);
    const cpc = g.cpc != null && g.cpc !== "" ? Number(String(g.cpc).replace(",", ".")) : null;
    if (x.lance === "MANUAL_CPC" && !(cpc >= 0.1 && cpc <= 100)) throw new Error(`Informe o CPC máximo do grupo "${nome}".`);
    return { nome, cpc, palavras: limparPalavras(g.palavras), anuncio: { titulos, descricoes, url_final: url, caminho1: c1, caminho2: c2 } };
  });
  const nPal = x.grupos.reduce((t, g) => t + g.palavras.length, 0);
  x.descricao = `Criar a campanha de pesquisa “${x.nome}” (nasce PAUSADA): orçamento ${brl(x.orcamento)}/dia · ` +
    (x.lance === "MANUAL_CPC" ? "CPC manual" : "Maximizar conversões" + (x.cpa_desejado ? ` com CPA desejado de ${brl(x.cpa_desejado)}` : "")) +
    ` · região: ${x.locais.map((l) => l.nome.split(",")[0]).join(", ")} (${x.presenca ? "presença" : "presença ou interesse"})` +
    ` · ${x.grupos.length} grupo(s), ${nPal} palavra(s), ${x.grupos.length} anúncio(s)` +
    (x.negativas.length ? ` · ${x.negativas.length} pesquisa(s) bloqueada(s)` : "") +
    (x.horario ? ` · ${x.horario.dias.length === 7 ? "todos os dias" : x.horario.dias.map((d) => DIA_PT[d]).join(", ")}, das ${x.horario.inicio}h às ${x.horario.fim}h` : " · 24 h");
  x.detalhes = x.grupos.map((g) => `Grupo “${g.nome}”${g.cpc ? ` (CPC máx. ${brl(g.cpc)})` : ""}\n  Palavras: ${g.palavras.map((p) => `${p.texto} (${MATCH_PT[p.correspondencia]})`).join(", ")}\n  Títulos: ${g.anuncio.titulos.join(" | ")}\n  Descrições: ${g.anuncio.descricoes.join(" | ")}\n  Página: ${g.anuncio.url_final}${g.anuncio.caminho1 ? ` (/${g.anuncio.caminho1}${g.anuncio.caminho2 ? "/" + g.anuncio.caminho2 : ""})` : ""}`).join("\n") +
    (x.negativas.length ? `\nBloqueadas: ${x.negativas.map((p) => p.texto).join(", ")}` : "") + `\nRegião: ${x.locais.map((l) => l.nome).join("; ")}`;
  return x;
}
function operacoesCriacao(env, x) {
  const cid = customerId(env);
  const budget = `customers/${cid}/campaignBudgets/-1`, camp = `customers/${cid}/campaigns/-2`;
  const ops = [];
  ops.push({ campaignBudgetOperation: { create: { resourceName: budget, name: `${x.nome} · ${new Date().toISOString().slice(0, 16)}`, amountMicros: micros(x.orcamento), deliveryMethod: "STANDARD", explicitlyShared: false } } });
  const c = {
    resourceName: camp, name: x.nome, status: "PAUSED", advertisingChannelType: "SEARCH", campaignBudget: budget,
    networkSettings: { targetGoogleSearch: true, targetSearchNetwork: false, targetContentNetwork: false, targetPartnerSearchNetwork: false },
    geoTargetTypeSetting: { positiveGeoTargetType: x.presenca ? "PRESENCE" : "PRESENCE_OR_INTEREST" },
    containsEuPoliticalAdvertising: "DOES_NOT_CONTAIN_EU_POLITICAL_ADVERTISING",
    finalUrlSuffix: x.url_sufixo
  };
  if (x.lance === "MANUAL_CPC") c.manualCpc = {};
  else c.maximizeConversions = x.cpa_desejado ? { targetCpaMicros: micros(x.cpa_desejado) } : {};
  ops.push({ campaignOperation: { create: c } });
  x.locais.forEach((l) => ops.push({ campaignCriterionOperation: { create: { campaign: camp, location: { geoTargetConstant: `geoTargetConstants/${l.id}` } } } }));
  ops.push({ campaignCriterionOperation: { create: { campaign: camp, language: { languageConstant: "languageConstants/1014" } } } }); // português
  if (x.horario) x.horario.dias.forEach((d) => ops.push({ campaignCriterionOperation: { create: { campaign: camp, adSchedule: { dayOfWeek: d, startHour: x.horario.inicio, startMinute: "ZERO", endHour: x.horario.fim, endMinute: "ZERO" } } } }));
  x.negativas.forEach((p) => ops.push({ campaignCriterionOperation: { create: { campaign: camp, negative: true, keyword: { text: p.texto, matchType: p.correspondencia } } } }));
  x.grupos.forEach((g, gi) => {
    const ag = `customers/${cid}/adGroups/-${gi + 3}`;
    const agc = { resourceName: ag, campaign: camp, name: g.nome, status: "ENABLED", type: "SEARCH_STANDARD" };
    if (g.cpc) agc.cpcBidMicros = micros(g.cpc);
    ops.push({ adGroupOperation: { create: agc } });
    g.palavras.forEach((p) => ops.push({ adGroupCriterionOperation: { create: { adGroup: ag, status: "ENABLED", keyword: { text: p.texto, matchType: p.correspondencia } } } }));
    const rsa = { headlines: g.anuncio.titulos.map((t) => ({ text: t })), descriptions: g.anuncio.descricoes.map((t) => ({ text: t })) };
    if (g.anuncio.caminho1) rsa.path1 = g.anuncio.caminho1;
    if (g.anuncio.caminho1 && g.anuncio.caminho2) rsa.path2 = g.anuncio.caminho2;
    ops.push({ adGroupAdOperation: { create: { adGroup: ag, status: "ENABLED", ad: { finalUrls: [g.anuncio.url_final], responsiveSearchAd: rsa } } } });
  });
  return ops;
}

function operacoesRenda(env, it, est) {
  const cid = customerId(env), ops = [];
  for (const gid of Object.keys(est.grupos)) {
    const atual = (est.renda || {})[gid] || {};
    const ag = `customers/${cid}/adGroups/${gid}`;
    for (const [tipo, alvo] of Object.entries(it.faixas)) {
      const a = atual[tipo];
      const querNeg = alvo === "excluir";
      const mod = typeof alvo === "number" ? String(Math.round((1 + alvo / 100) * 100) / 100) : null;
      if (a && a.negativo === querNeg) {
        if (mod != null) ops.push({ adGroupCriterionOperation: { update: { resourceName: a.rn, bidModifier: Number(mod) }, updateMask: "bid_modifier" } });
        continue;
      }
      if (a) ops.push({ adGroupCriterionOperation: { remove: a.rn } });
      const c = { adGroup: ag, incomeRange: { type: tipo }, status: "ENABLED" };
      if (querNeg) c.negative = true; else if (mod != null) c.bidModifier = Number(mod);
      ops.push({ adGroupCriterionOperation: { create: c } });
    }
  }
  return ops;
}

/* ---------- Operações da API para cada item ---------- */
function operacoes(env, campanhaId, it, est) {
  const cid = customerId(env);
  const camp = `customers/${cid}/campaigns/${campanhaId}`;
  switch (it.tipo) {
    case "adicionar_palavras":
      return ["adGroupCriteria", it.palavras.map((p) => ({ create: { adGroup: `customers/${cid}/adGroups/${it.grupo_id}`, status: "ENABLED", keyword: { text: p.texto, matchType: p.correspondencia } } }))];
    case "pausar_palavra":
      return ["adGroupCriteria", [{ update: { resourceName: `customers/${cid}/adGroupCriteria/${it.grupo_id}~${it.criterio_id}`, status: "PAUSED" }, updateMask: "status" }]];
    case "negativas_campanha":
      return ["campaignCriteria", it.palavras.map((p) => ({ create: { campaign: camp, negative: true, keyword: { text: p.texto, matchType: p.correspondencia } } }))];
    case "presenca":
      return ["campaigns", [{ update: { resourceName: camp, geoTargetTypeSetting: { positiveGeoTargetType: "PRESENCE" } }, updateMask: "geo_target_type_setting.positive_geo_target_type" }]];
    case "cpa_desejado":
      return est.lance === "TARGET_CPA"
        ? ["campaigns", [{ update: { resourceName: camp, targetCpa: { targetCpaMicros: micros(it.valor) } }, updateMask: "target_cpa.target_cpa_micros" }]]
        : ["campaigns", [{ update: { resourceName: camp, maximizeConversions: { targetCpaMicros: micros(it.valor) } }, updateMask: "maximize_conversions.target_cpa_micros" }]];
    case "orcamento":
      return ["campaignBudgets", [{ update: { resourceName: est.orcamento_rn, amountMicros: micros(it.valor) }, updateMask: "amount_micros" }]];
    case "horario":
      return ["campaignCriteria", it.dias.map((d) => ({ create: { campaign: camp, adSchedule: {
        dayOfWeek: d, startHour: it.inicio, startMinute: "ZERO", endHour: it.fim, endMinute: "ZERO" } } }))];
  }
  throw new Error("Tipo desconhecido.");
}

/* ---------- API ---------- */
const parse = (s) => { try { return JSON.parse(s || "null"); } catch { return null; } };
function linha(r) { return { ...r, itens: parse(r.itens) || [], resultado: parse(r.resultado) }; }

export async function listarSugestoes(env) {
  await env.DB.prepare(SCHEMA_SUGESTOES).run();
  const { results } = await env.DB.prepare("SELECT * FROM google_sugestoes ORDER BY (status = 'pendente') DESC, id DESC LIMIT 100").all();
  return { ok: true, sugestoes: results.map(linha) };
}

export async function criarSugestao(env, b) {
  await env.DB.prepare(SCHEMA_SUGESTOES).run();
  if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 20) throw new Error("Informe de 1 a 20 itens.");
  const criacoes = b.itens.filter((it) => it && it.tipo === "criar_campanha").length;
  if (criacoes && criacoes !== b.itens.length) throw new Error("Uma sugestão de campanha nova não pode misturar outros tipos de mudança.");
  let campanhaId, est, itens;
  if (criacoes) {
    campanhaId = "nova";
    itens = [];
    for (const it of b.itens) itens.push(await normalizarCriacao(env, it));
    est = { nome: itens.map((i) => i.nome).join(" + ") + " (nova)" };
  } else {
    campanhaId = num(b.campanha_id);
    if (!campanhaId) throw new Error("Informe a campanha.");
    est = await estado(env, campanhaId);
    itens = b.itens.map((it) => normalizarItem(it, est));
  }
  const titulo = String(b.titulo || "Sugestões para " + est.nome).slice(0, 160);
  const r = await env.DB.prepare("INSERT INTO google_sugestoes (campanha_id, campanha_nome, titulo, motivo, itens) VALUES (?, ?, ?, ?, ?)")
    .bind(campanhaId, est.nome, titulo, String(b.motivo || "").slice(0, 4000) || null, JSON.stringify(itens)).run();
  return { ok: true, id: r.meta.last_row_id, campanha: est.nome, itens: itens.map((i) => i.descricao) };
}

export async function recusarSugestao(env, id) {
  await env.DB.prepare("UPDATE google_sugestoes SET status = 'recusada', aplicada_em = ? WHERE id = ? AND status = 'pendente'").bind(new Date().toISOString(), id).run();
  return { ok: true };
}

// aplica os itens escolhidos: primeiro testa tudo (validateOnly); se algo falhar, nada muda
export async function aplicarSugestao(env, id, escolhidos, { soTeste = false } = {}) {
  const row = await env.DB.prepare("SELECT * FROM google_sugestoes WHERE id = ?").bind(id).first();
  if (!row) throw new Error("Sugestão não encontrada.");
  if (row.status !== "pendente") throw new Error("Esta sugestão já foi " + row.status + ".");
  const todos = parse(row.itens) || [];
  const idx = Array.isArray(escolhidos) && escolhidos.length ? escolhidos.map(Number).filter((i) => Number.isInteger(i) && todos[i]) : todos.map((_, i) => i);
  if (!idx.length) throw new Error("Escolha ao menos um item.");
  let ops;
  if (row.campanha_id === "nova") {
    ops = [];
    for (const i of idx) { const it = await normalizarCriacao(env, todos[i]); ops.push({ i, it, geral: operacoesCriacao(env, it) }); }
  } else {
    const est = await estado(env, row.campanha_id);
    // revalida com o estado de agora (a campanha pode ter mudado desde a sugestão)
    ops = idx.map((i) => {
      const it = normalizarItem(todos[i], est);
      if (it.tipo === "renda_familiar") {
        const geral = operacoesRenda(env, it, est);
        if (!geral.length) throw new Error(`"${it.descricao}": nada a mudar, a campanha já está assim.`);
        return { i, it, geral };
      }
      return { i, it, op: operacoes(env, row.campanha_id, it, est) };
    });
  }
  const executar = (o, validar) => (o.geral ? mutateGeral(env, o.geral, validar) : mutate(env, o.op[0], o.op[1], validar));
  for (const o of ops) {
    try { await executar(o, true); }
    catch (err) { throw new Error(`Teste no Google recusou "${o.it.descricao}": ${err.message}. Nada foi alterado.`); }
  }
  if (soTeste) return { ok: true, teste: true, itens: ops.map((o) => o.it.descricao) };
  const resultado = [];
  for (const o of ops) {
    const { i, it } = o;
    try {
      const d = await executar(o, false);
      const recursos = (d.results || []).map((x) => x.resourceName)
        .concat((d.mutateOperationResponses || []).map((x) => Object.values(x)[0] && Object.values(x)[0].resourceName).filter(Boolean));
      resultado.push({ item: i, ok: true, descricao: it.descricao, recursos });
    } catch (err) {
      resultado.push({ item: i, ok: false, descricao: it.descricao, erro: err.message });
    }
  }
  const okTodos = resultado.every((r) => r.ok);
  await env.DB.prepare("UPDATE google_sugestoes SET status = ?, resultado = ?, aplicada_em = ? WHERE id = ?")
    .bind(okTodos ? "aplicada" : "parcial", JSON.stringify(resultado), new Date().toISOString(), id).run();
  return { ok: true, status: okTodos ? "aplicada" : "parcial", resultado };
}
