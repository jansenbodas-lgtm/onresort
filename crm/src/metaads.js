// Meta Ads (Facebook/Instagram) no CRM: relatório, análise e sugestões aplicadas só com confirmação.
//
// Secret (Workers > crm > Settings > Variables and Secrets):
//   META_ADS_TOKEN   token de um usuário do sistema da Meta com ads_read e ads_management
//                    (o token "Apimeta" da API de Conversões não serve: só envia eventos)
// Variáveis (wrangler.jsonc): META_AD_ACCOUNT_ID (só números), META_GRAPH_VERSION (padrão v23.0)
// Teste local: META_GRAPH_URL aponta para um servidor simulado.

const reais = (v) => Math.round(Number(v || 0) * 100) / 100;
const brl = (v) => "R$ " + Number(v).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const num = (v) => String(v || "").replace(/\D/g, "");

export function metaAdsEnabled(env) { return !!(env.META_ADS_TOKEN && num(env.META_AD_ACCOUNT_ID)); }
const conta = (env) => "act_" + num(env.META_AD_ACCOUNT_ID);

async function graph(env, path, params = {}, method = "GET") {
  const base = (env.META_GRAPH_URL || "https://graph.facebook.com") + "/" + (env.META_GRAPH_VERSION || "v23.0");
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null) qs.set(k, typeof v === "string" ? v : JSON.stringify(v));
  const auth = { authorization: "Bearer " + env.META_ADS_TOKEN };
  const r = method === "GET"
    ? await fetch(`${base}/${path}?${qs}`, { headers: auth })
    : await fetch(`${base}/${path}`, { method, headers: { ...auth, "content-type": "application/x-www-form-urlencoded" }, body: qs });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.error) {
    const e = d.error || {};
    throw new Error("Meta: " + (e.error_user_msg || e.message || `HTTP ${r.status}`) + (e.error_user_title ? ` (${e.error_user_title})` : ""));
  }
  return d;
}
async function todas(env, path, params) {
  const out = [];
  let d = await graph(env, path, { limit: 200, ...params });
  out.push(...(d.data || []));
  let pag = 0;
  while (d.paging && d.paging.cursors && d.paging.next && pag++ < 20) {
    d = await graph(env, path, { limit: 200, ...params, after: d.paging.cursors.after });
    out.push(...(d.data || []));
  }
  return out;
}
// leads contados pela Meta: Lead do pixel/servidor ou formulário instantâneo
function leadsMeta(actions) {
  const a = Object.fromEntries((actions || []).map((x) => [x.action_type, Number(x.value || 0)]));
  return a.lead ?? a["offsite_conversion.fb_pixel_lead"] ?? a["onsite_conversion.lead_grouped"] ?? 0;
}
const metr = (x) => ({
  custo: reais(x.spend), impressoes: Number(x.impressions || 0), cliques: Number(x.inline_link_clicks || x.clicks || 0),
  alcance: Number(x.reach || 0), leads_meta: leadsMeta(x.actions)
});
const CAMPOS = "spend,impressions,reach,clicks,inline_link_clicks,actions";

/* ---------- Relatório por campanha ---------- */
export async function relatorioMeta(env, { de, ate }) {
  const tr = { since: de, until: ate };
  const ins = await todas(env, `${conta(env)}/insights`, { level: "campaign", fields: "campaign_id,campaign_name," + CAMPOS, time_range: tr });
  const camps = await todas(env, `${conta(env)}/campaigns`, { fields: "id,name,effective_status,daily_budget,lifetime_budget,objective" });
  const info = Object.fromEntries(camps.map((c) => [c.id, c]));
  const campanhas = ins.map((x) => {
    const c = info[x.campaign_id] || {};
    return { id: x.campaign_id, nome: x.campaign_name, status: c.effective_status || "", objetivo: c.objective || "",
      orcamento_dia: c.daily_budget ? reais(Number(c.daily_budget) / 100) : null, ...metr(x) };
  });
  let publico = [], posicoes = [];
  try {
    publico = (await todas(env, `${conta(env)}/insights`, { level: "account", fields: CAMPOS, breakdowns: "age,gender", time_range: tr }))
      .map((x) => ({ idade: x.age, genero: x.gender, ...metr(x) }));
  } catch (err) { publico = { erro: err.message }; }
  try {
    posicoes = (await todas(env, `${conta(env)}/insights`, { level: "account", fields: CAMPOS, breakdowns: "publisher_platform,platform_position", time_range: tr }))
      .map((x) => ({ plataforma: x.publisher_platform, posicao: x.platform_position, ...metr(x) }));
  } catch (err) { posicoes = { erro: err.message }; }
  return { de, ate, conta: num(env.META_AD_ACCOUNT_ID), campanhas, publico, posicoes };
}

/* ---------- Análise de uma campanha (conjuntos, anúncios, público) ---------- */
export async function analiseMeta(env, campanhaId, { de, ate }) {
  const id = num(campanhaId), tr = { since: de, until: ate };
  const out = { campanha_id: id, de, ate };
  const tentativas = {
    campanha: () => graph(env, id, { fields: "id,name,objective,effective_status,daily_budget,lifetime_budget,bid_strategy,special_ad_categories" }),
    conjuntos: () => todas(env, `${id}/adsets`, { fields: "id,name,effective_status,daily_budget,optimization_goal,bid_strategy,targeting{age_min,age_max,genders,geo_locations,flexible_spec,custom_audiences,excluded_custom_audiences,publisher_platforms},promoted_object" }),
    anuncios: () => todas(env, `${id}/ads`, { fields: "id,name,effective_status,adset_id,creative{title,body,object_url,url_tags,thumbnail_url}" }),
    desempenho_conjuntos: () => todas(env, `${id}/insights`, { level: "adset", fields: "adset_id,adset_name,frequency,cpm," + CAMPOS, time_range: tr }),
    desempenho_anuncios: () => todas(env, `${id}/insights`, { level: "ad", fields: "ad_id,ad_name,adset_name,ctr,frequency," + CAMPOS, time_range: tr }),
    idade_genero: () => todas(env, `${id}/insights`, { fields: CAMPOS, breakdowns: "age,gender", time_range: tr }),
    posicionamentos: () => todas(env, `${id}/insights`, { fields: CAMPOS, breakdowns: "publisher_platform,platform_position", time_range: tr }),
    aparelhos: () => todas(env, `${id}/insights`, { fields: CAMPOS, breakdowns: "device_platform", time_range: tr }),
    regioes: () => todas(env, `${id}/insights`, { fields: CAMPOS, breakdowns: "region", time_range: tr })
  };
  for (const [k, fn] of Object.entries(tentativas)) {
    try { out[k] = await fn(); } catch (err) { out[k] = { erro: err.message }; }
  }
  return out;
}

/* ---------- Sugestões (aplicadas só com confirmação) ----------
 * Tipos: status   { nivel: campanha|conjunto|anuncio, id, status: ACTIVE|PAUSED }
 *        orcamento { nivel: campanha|conjunto, id, valor }  (R$ por dia; só onde já há orçamento diário) */
export const SCHEMA_META_SUG = `CREATE TABLE IF NOT EXISTS meta_sugestoes (id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), campanha_id TEXT, campanha_nome TEXT,
  titulo TEXT NOT NULL, motivo TEXT, itens TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pendente', resultado TEXT, aplicada_em TEXT)`;
const NIVEL = { campanha: "a campanha", conjunto: "o conjunto", anuncio: "o anúncio" };
const ST = { ACTIVE: "ativo", PAUSED: "pausado" };
const parse = (s) => { try { return JSON.parse(s || "null"); } catch { return null; } };

async function objeto(env, id) {
  return graph(env, id, { fields: "id,name,effective_status,status,daily_budget,lifetime_budget,account_id" });
}
async function normalizar(env, it) {
  if (!it || !["status", "orcamento"].includes(it.tipo)) throw new Error("Tipo de mudança não permitido: " + (it && it.tipo));
  const nivel = ["campanha", "conjunto", "anuncio"].includes(it.nivel) ? it.nivel : null;
  if (!nivel) throw new Error("Informe o nível (campanha, conjunto ou anúncio).");
  const id = num(it.id);
  if (!id) throw new Error("Informe o ID.");
  const o = await objeto(env, id);
  if (o.account_id && num(o.account_id) !== num(env.META_AD_ACCOUNT_ID)) throw new Error("Esse item não é da conta de anúncios configurada.");
  const x = { tipo: it.tipo, nivel, id, nome: o.name };
  if (it.tipo === "status") {
    x.status = it.status === "ACTIVE" ? "ACTIVE" : "PAUSED";
    x.descricao = `${x.status === "PAUSED" ? "Pausar" : "Ativar"} ${NIVEL[nivel]} “${o.name}” (hoje: ${ST[o.status] || o.effective_status || o.status})`;
  } else {
    if (nivel === "anuncio") throw new Error("Anúncio não tem orçamento; use campanha ou conjunto.");
    x.valor = Number(String(it.valor).replace(",", "."));
    if (!(x.valor >= 6 && x.valor <= 5000)) throw new Error("Orçamento diário inválido (mínimo R$ 6).");
    if (!o.daily_budget) throw new Error(`${NIVEL[nivel]} “${o.name}” não usa orçamento diário; altere no Gerenciador de Anúncios.`);
    x.antes = reais(Number(o.daily_budget) / 100);
    x.descricao = `Orçamento diário ${nivel === "campanha" ? "da campanha" : "do conjunto"} “${o.name}”: ${brl(x.antes)} → ${brl(x.valor)}`;
  }
  return x;
}
function params(it) {
  return it.tipo === "status" ? { status: it.status } : { daily_budget: String(Math.round(it.valor * 100)) };
}

export async function listarSugestoesMeta(env) {
  await env.DB.prepare(SCHEMA_META_SUG).run();
  const { results } = await env.DB.prepare("SELECT * FROM meta_sugestoes ORDER BY (status = 'pendente') DESC, id DESC LIMIT 100").all();
  return { ok: true, sugestoes: results.map((r) => ({ ...r, itens: parse(r.itens) || [], resultado: parse(r.resultado) })) };
}
export async function criarSugestaoMeta(env, b) {
  await env.DB.prepare(SCHEMA_META_SUG).run();
  if (!Array.isArray(b.itens) || !b.itens.length || b.itens.length > 30) throw new Error("Informe de 1 a 30 itens.");
  const itens = [];
  for (const it of b.itens) itens.push(await normalizar(env, it));
  const campId = num(b.campanha_id) || null;
  let nome = b.campanha_nome || null;
  if (campId && !nome) { try { nome = (await objeto(env, campId)).name; } catch {} }
  const r = await env.DB.prepare("INSERT INTO meta_sugestoes (campanha_id, campanha_nome, titulo, motivo, itens) VALUES (?, ?, ?, ?, ?)")
    .bind(campId, nome, String(b.titulo || "Sugestões Meta").slice(0, 160), String(b.motivo || "").slice(0, 4000) || null, JSON.stringify(itens)).run();
  return { ok: true, id: r.meta.last_row_id, itens: itens.map((i) => i.descricao) };
}
export async function recusarSugestaoMeta(env, id) {
  await env.DB.prepare("UPDATE meta_sugestoes SET status = 'recusada', aplicada_em = ? WHERE id = ? AND status = 'pendente'").bind(new Date().toISOString(), id).run();
  return { ok: true };
}
// testa tudo na Meta (validate_only); só se tudo passar, aplica de verdade
export async function aplicarSugestaoMeta(env, id, escolhidos, { soTeste = false } = {}) {
  const row = await env.DB.prepare("SELECT * FROM meta_sugestoes WHERE id = ?").bind(id).first();
  if (!row) throw new Error("Sugestão não encontrada.");
  if (row.status !== "pendente") throw new Error("Esta sugestão já foi " + row.status + ".");
  const todos = parse(row.itens) || [];
  const idx = Array.isArray(escolhidos) && escolhidos.length ? escolhidos.map(Number).filter((i) => Number.isInteger(i) && todos[i]) : todos.map((_, i) => i);
  if (!idx.length) throw new Error("Escolha ao menos um item.");
  const itens = [];
  for (const i of idx) itens.push({ i, it: await normalizar(env, todos[i]) }); // revalida com o estado atual
  for (const { it } of itens) {
    try { await graph(env, it.id, { ...params(it), execution_options: ["validate_only"] }, "POST"); }
    catch (err) { throw new Error(`Teste na Meta recusou "${it.descricao}": ${err.message}. Nada foi alterado.`); }
  }
  if (soTeste) return { ok: true, teste: true, itens: itens.map((x) => x.it.descricao) };
  const resultado = [];
  for (const { i, it } of itens) {
    try { await graph(env, it.id, params(it), "POST"); resultado.push({ item: i, ok: true, descricao: it.descricao }); }
    catch (err) { resultado.push({ item: i, ok: false, descricao: it.descricao, erro: err.message }); }
  }
  const okTodos = resultado.every((r) => r.ok);
  await env.DB.prepare("UPDATE meta_sugestoes SET status = ?, resultado = ?, aplicada_em = ? WHERE id = ?")
    .bind(okTodos ? "aplicada" : "parcial", JSON.stringify(resultado), new Date().toISOString(), id).run();
  return { ok: true, status: okTodos ? "aplicada" : "parcial", resultado };
}
