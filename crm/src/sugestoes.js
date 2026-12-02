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
import { gaql, mutate, customerId } from "./google.js";

const DIAS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];
const DIA_PT = { MONDAY: "seg", TUESDAY: "ter", WEDNESDAY: "qua", THURSDAY: "qui", FRIDAY: "sex", SATURDAY: "sáb", SUNDAY: "dom" };
const MATCH = ["EXACT", "PHRASE", "BROAD"];
const MATCH_PT = { EXACT: "exata", PHRASE: "frase", BROAD: "ampla" };
const TIPOS = ["adicionar_palavras", "pausar_palavra", "negativas_campanha", "presenca", "cpa_desejado", "orcamento", "horario"];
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
    grupos: Object.fromEntries(grupos.map((g) => [String(g.adGroup.id), g.adGroup.name]))
  };
}

/* ---------- Validação e descrição de cada item ---------- */
function limparPalavras(lista) {
  if (!Array.isArray(lista) || !lista.length) throw new Error("Informe as palavras.");
  return lista.slice(0, 50).map((p) => {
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
  const campanhaId = num(b.campanha_id);
  if (!campanhaId) throw new Error("Informe a campanha.");
  if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 20) throw new Error("Informe de 1 a 20 itens.");
  const est = await estado(env, campanhaId);
  const itens = b.itens.map((it) => normalizarItem(it, est));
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
export async function aplicarSugestao(env, id, escolhidos) {
  const row = await env.DB.prepare("SELECT * FROM google_sugestoes WHERE id = ?").bind(id).first();
  if (!row) throw new Error("Sugestão não encontrada.");
  if (row.status !== "pendente") throw new Error("Esta sugestão já foi " + row.status + ".");
  const todos = parse(row.itens) || [];
  const idx = Array.isArray(escolhidos) && escolhidos.length ? escolhidos.map(Number).filter((i) => Number.isInteger(i) && todos[i]) : todos.map((_, i) => i);
  if (!idx.length) throw new Error("Escolha ao menos um item.");
  const est = await estado(env, row.campanha_id);
  // revalida com o estado de agora (a campanha pode ter mudado desde a sugestão)
  const itens = idx.map((i) => ({ i, it: normalizarItem(todos[i], est) }));
  const ops = itens.map(({ i, it }) => ({ i, it, op: operacoes(env, row.campanha_id, it, est) }));
  for (const { it, op } of ops) {
    try { await mutate(env, op[0], op[1], true); }
    catch (err) { throw new Error(`Teste no Google recusou "${it.descricao}": ${err.message}. Nada foi alterado.`); }
  }
  const resultado = [];
  for (const { i, it, op } of ops) {
    try {
      const d = await mutate(env, op[0], op[1], false);
      resultado.push({ item: i, ok: true, descricao: it.descricao, recursos: (d.results || []).map((x) => x.resourceName) });
    } catch (err) {
      resultado.push({ item: i, ok: false, descricao: it.descricao, erro: err.message });
    }
  }
  const okTodos = resultado.every((r) => r.ok);
  await env.DB.prepare("UPDATE google_sugestoes SET status = ?, resultado = ?, aplicada_em = ? WHERE id = ?")
    .bind(okTodos ? "aplicada" : "parcial", JSON.stringify(resultado), new Date().toISOString(), id).run();
  return { ok: true, status: okTodos ? "aplicada" : "parcial", resultado };
}
