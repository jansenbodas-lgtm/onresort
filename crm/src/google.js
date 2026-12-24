// Envio das etapas do CRM para o Google Ads como conversões off-line (Data Manager API).
//
// Como funciona:
// - Só leads que vieram de anúncio do Google (com gclid) e com até 90 dias.
// - O nome da etapa (ex.: CRM_MarcouVisita) é a ação de conversão criada no Google Ads
//   (Metas > Conversões, tipo "Importação de cliques"). O ID numérico de cada ação é
//   descoberto sozinho pela Google Ads API e guardado no banco.
// - E-mail e telefone vão com hash SHA-256 (conversões otimizadas para leads).
//
// Secrets (Workers > crm > Settings > Variables and Secrets):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN
// Variáveis (wrangler.jsonc): GOOGLE_ADS_CUSTOMER_ID (10 dígitos)
// Opcionais: GOOGLE_ADS_LOGIN_CUSTOMER_ID (se a conta é acessada por uma MCC),
//   GOOGLE_ADS_API_VERSION (padrão v26), GOOGLE_CONVERSOES ("CRM_Visitou=123,CRM_VendaFechada=456"
//   para informar IDs manualmente), GOOGLE_VALIDATE_ONLY ("1" testa sem registrar).
//   GOOGLE_OAUTH_URL / GOOGLE_DM_URL / GOOGLE_ADS_URL só para testes locais.

const MAX_DIAS_GCLID = 90;
const REFRESH_IDS_MS = 6 * 60 * 60 * 1000; // revalida os IDs das conversões a cada 6 h
const MIN_RETRY_MS = 10 * 60 * 1000; // não consulta a API mais que 1x a cada 10 min por falta de ID

export function googleEnabled(env) {
  return !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN && customerId(env));
}
export const customerId = (env) => String(env.GOOGLE_ADS_CUSTOMER_ID || "").replace(/\D/g, "");

/* ---------- OAuth ---------- */
let tokenCache = null;
export async function accessToken(env) {
  if (tokenCache && tokenCache.exp > Date.now() + 60000) return tokenCache.token;
  const r = await fetch(env.GOOGLE_OAUTH_URL || "https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: String(env.GOOGLE_CLIENT_ID).trim(),
      client_secret: String(env.GOOGLE_CLIENT_SECRET).trim(),
      refresh_token: String(env.GOOGLE_REFRESH_TOKEN).trim()
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.access_token) throw new Error("autorização do Google recusada: " + (d.error_description || d.error || r.status));
  tokenCache = { token: d.access_token, exp: Date.now() + (d.expires_in || 3600) * 1000 };
  return tokenCache.token;
}

/* ---------- IDs das ações de conversão ---------- */
async function getConfig(db, chave) {
  await db.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
  const row = await db.prepare("SELECT valor, atualizado_em FROM config WHERE chave = ?").bind(chave).first();
  return row ? { valor: JSON.parse(row.valor || "null"), em: row.atualizado_em } : null;
}
async function setConfig(db, chave, valor) {
  await db.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em")
    .bind(chave, JSON.stringify(valor), Date.now()).run();
}
function idsManuais(env) {
  const out = {};
  String(env.GOOGLE_CONVERSOES || "").split(/[,;\n]/).forEach((p) => {
    const [k, v] = p.split("=").map((s) => (s || "").trim());
    if (k && /^\d+$/.test(v || "")) out[k] = v;
  });
  return out;
}
export async function buscarConversoes(env) {
  const version = env.GOOGLE_ADS_API_VERSION || "v26";
  const base = env.GOOGLE_ADS_URL || "https://googleads.googleapis.com";
  const headers = { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, "");
  const r = await fetch(`${base}/${version}/customers/${customerId(env)}/googleAds:search`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      query: "SELECT conversion_action.id, conversion_action.name, conversion_action.type, conversion_action.status FROM conversion_action WHERE conversion_action.status = 'ENABLED'"
    })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = Array.isArray(d) ? d[0] : d;
    throw new Error("Google Ads API: " + ((e && e.error && e.error.message) || r.status));
  }
  const map = {};
  (d.results || []).forEach((x) => {
    const ca = x.conversionAction || {};
    if (ca.name && ca.id) map[ca.name.trim()] = { id: String(ca.id), tipo: ca.type };
  });
  return map;
}
async function idDaConversao(env, nome) {
  const manual = idsManuais(env)[nome];
  if (manual) return manual;
  const cache = await getConfig(env.DB, "google_conversoes");
  const fresco = cache && Date.now() - cache.em < REFRESH_IDS_MS;
  if (cache && cache.valor && cache.valor[nome] && fresco) return cache.valor[nome].id;
  if (cache && cache.valor && !cache.valor[nome] && Date.now() - cache.em < MIN_RETRY_MS) return null;
  try {
    const map = await buscarConversoes(env);
    await setConfig(env.DB, "google_conversoes", map);
    return map[nome] ? map[nome].id : null;
  } catch (err) {
    if (cache && cache.valor && cache.valor[nome]) return cache.valor[nome].id; // usa o último conhecido
    throw err;
  }
}

/* ---------- Dados do cliente (hash) ---------- */
const enc = new TextEncoder();
async function sha256hex(v) {
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(v));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function normEmail(e) {
  let s = String(e || "").replace(/\s+/g, "").toLowerCase();
  const i = s.lastIndexOf("@");
  if (i < 1) return "";
  let local = s.slice(0, i);
  const dom = s.slice(i + 1);
  if (dom === "gmail.com" || dom === "googlemail.com") local = local.split("+")[0].replace(/\./g, "");
  return local + "@" + dom;
}
function normFone(t) {
  let d = String(t || "").replace(/\D/g, "");
  if (d.length === 10 || d.length === 11) d = "55" + d;
  return d.length >= 12 ? "+" + d : "";
}
function gbraidDaPagina(pagina) {
  try {
    const u = new URL(pagina);
    return { gbraid: u.searchParams.get("gbraid") || null, wbraid: u.searchParams.get("wbraid") || null };
  } catch { return {}; }
}
function dataISO(iso) {
  const d = iso ? new Date(iso) : new Date();
  return (isNaN(d) ? new Date() : d).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Envia a conversão da etapa do lead. Retorna { ok, skipped?, motivo?, nome, requestId?, error? }.
 */
export async function enviarEtapaGoogle(env, lead, nomeConversao, opts = {}) {
  const nome = nomeConversao;
  if (!googleEnabled(env)) return { ok: false, skipped: true, nome, motivo: "Google Ads não configurado" };
  const extras = gbraidDaPagina(lead.pagina);
  const adIdentifiers = {};
  if (lead.gclid) adIdentifiers.gclid = lead.gclid;
  else if (extras.gbraid) adIdentifiers.gbraid = extras.gbraid;
  else if (extras.wbraid) adIdentifiers.wbraid = extras.wbraid;
  if (!Object.keys(adIdentifiers).length) return { ok: false, skipped: true, nome, motivo: "lead não veio de anúncio do Google" };
  const idade = (Date.now() - new Date(lead.created_at).getTime()) / 86400000;
  if (idade > MAX_DIAS_GCLID) return { ok: false, skipped: true, nome, motivo: "clique com mais de 90 dias" };

  const conversionId = opts.conversionId || await idDaConversao(env, nome);
  if (!conversionId) return { ok: false, skipped: true, nome, motivo: `ação de conversão "${nome}" não existe no Google Ads` };

  const userIdentifiers = [];
  const em = normEmail(lead.email);
  if (em) userIdentifiers.push({ emailAddress: await sha256hex(em) });
  const ph = normFone(lead.telefone_digitos || lead.telefone);
  if (ph) userIdentifiers.push({ phoneNumber: await sha256hex(ph) });

  const event = {
    adIdentifiers,
    eventTimestamp: dataISO(opts.quando),
    transactionId: opts.transactionId || `crm-${lead.id}-${nome}`,
    eventSource: "WEB"
  };
  if (opts.valor) { event.conversionValue = Number(opts.valor); event.currency = "BRL"; }
  if (userIdentifiers.length) event.userData = { userIdentifiers };

  const destination = {
    operatingAccount: { accountType: "GOOGLE_ADS", accountId: customerId(env) },
    productDestinationId: conversionId
  };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) {
    destination.loginAccount = { accountType: "GOOGLE_ADS", accountId: String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, "") };
  }
  const body = {
    destinations: [destination],
    encoding: "HEX",
    consent: { adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_GRANTED" },
    events: [event],
    validateOnly: env.GOOGLE_VALIDATE_ONLY === "1"
  };
  const r = await fetch((env.GOOGLE_DM_URL || "https://datamanager.googleapis.com") + "/v1/events:ingest", {
    method: "POST",
    headers: { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    // junta os motivos detalhados que o Google devolve (ex.: conversão criada há pouco tempo)
    const det = [];
    const walk = (x) => { if (!x || typeof x !== "object") return; for (const [k, v] of Object.entries(x)) {
      if (typeof v === "string" && /reason|message|errorCode|description/i.test(k) && v !== (d.error && d.error.message)) det.push(v); else walk(v); } };
    walk(d.error && d.error.details);
    const msg = ((d.error && d.error.message) || `HTTP ${r.status}`) + (det.length ? " · " + [...new Set(det)].slice(0, 4).join(" · ") : "");
    return { ok: false, nome, error: msg.slice(0, 400) };
  }
  return { ok: true, nome, requestId: d.requestId };
}

/* ---------- Relatório de campanhas (Google Ads API, somente leitura) ---------- */
export async function gaql(env, query) {
  const version = env.GOOGLE_ADS_API_VERSION || "v26";
  const base = env.GOOGLE_ADS_URL || "https://googleads.googleapis.com";
  const headers = { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, "");
  const out = [];
  let pageToken;
  do {
    const r = await fetch(`${base}/${version}/customers/${customerId(env)}/googleAds:search`, {
      method: "POST", headers, body: JSON.stringify(pageToken ? { query, pageToken } : { query })
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = Array.isArray(d) ? d[0] : d;
      throw new Error("Google Ads API: " + ((e && e.error && e.error.message) || r.status));
    }
    out.push(...(d.results || []));
    pageToken = d.nextPageToken;
  } while (pageToken && out.length < 20000);
  return out;
}
const reais = (micros) => Math.round(Number(micros || 0) / 10000) / 100;
const dia = (d) => d.toISOString().slice(0, 10);

/**
 * Custos e resultados por campanha no período + termos de pesquisa mais caros
 * + de qual campanha veio cada gclid informado (para cruzar com os leads do CRM).
 */
export async function relatorioGoogle(env, { dias = 30, de, ate, gclidsPorDia = {} } = {}) {
  // datas no fuso da conta (Brasília); sem de/ate, usa os últimos N dias
  const deD = de || dia(new Date(Date.now() - (dias - 1) * 86400000)), ateD = ate || dia(new Date());
  const periodo = `segments.date BETWEEN '${deD}' AND '${ateD}'`;
  const camp = await gaql(env, `SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type,
      campaign_budget.amount_micros, metrics.cost_micros, metrics.impressions, metrics.clicks, metrics.conversions
      FROM campaign WHERE ${periodo} AND metrics.impressions > 0`);
  const campanhas = camp.map((x) => ({
    id: String(x.campaign.id), nome: x.campaign.name, status: x.campaign.status, tipo: x.campaign.advertisingChannelType,
    orcamento_dia: reais(x.campaignBudget && x.campaignBudget.amountMicros),
    custo: reais(x.metrics.costMicros), impressoes: Number(x.metrics.impressions || 0),
    cliques: Number(x.metrics.clicks || 0), conversoes_google: Math.round(Number(x.metrics.conversions || 0) * 10) / 10
  }));
  let termos = [];
  try {
    const t = await gaql(env, `SELECT search_term_view.search_term, campaign.name, metrics.cost_micros, metrics.clicks, metrics.conversions
        FROM search_term_view WHERE ${periodo} AND metrics.clicks > 0 ORDER BY metrics.cost_micros DESC LIMIT 60`);
    termos = t.map((x) => ({
      termo: x.searchTermView.searchTerm, campanha: x.campaign.name, custo: reais(x.metrics.costMicros),
      cliques: Number(x.metrics.clicks || 0), conversoes_google: Math.round(Number(x.metrics.conversions || 0) * 10) / 10
    }));
  } catch (err) { termos = { erro: err.message }; }
  let renda = [];
  try {
    const rr = await gaql(env, `SELECT campaign.name, ad_group_criterion.income_range.type, metrics.cost_micros, metrics.clicks, metrics.conversions
        FROM income_range_view WHERE ${periodo} AND metrics.impressions > 0`);
    const ag = {};
    rr.forEach((x) => {
      const k = x.campaign.name + "|" + x.adGroupCriterion.incomeRange.type;
      const o = ag[k] = ag[k] || { campanha: x.campaign.name, faixa: x.adGroupCriterion.incomeRange.type, custo: 0, cliques: 0, conversoes_google: 0 };
      o.custo += reais(x.metrics.costMicros); o.cliques += Number(x.metrics.clicks || 0); o.conversoes_google += Number(x.metrics.conversions || 0);
    });
    renda = Object.values(ag).map((o) => ({ ...o, custo: Math.round(o.custo * 100) / 100, conversoes_google: Math.round(o.conversoes_google * 10) / 10 }));
  } catch (err) { renda = { erro: err.message }; }
  // gclid -> campanha (click_view só aceita um dia por consulta; só os dias com leads)
  const gclidCampanha = {};
  for (const [d, gclids] of Object.entries(gclidsPorDia).slice(0, 90)) {
    try {
      const lista = gclids.slice(0, 200).map((g) => `'${String(g).replace(/[^\w-]/g, "")}'`).join(",");
      const rows = await gaql(env, `SELECT click_view.gclid, campaign.id, campaign.name FROM click_view
          WHERE segments.date = '${d}' AND click_view.gclid IN (${lista})`);
      rows.forEach((x) => { gclidCampanha[x.clickView.gclid] = { id: String(x.campaign.id), nome: x.campaign.name }; });
    } catch {}
  }
  return { de: deD, ate: ateD, campanhas, termos, renda, gclidCampanha };
}

/* ---------- Análise detalhada de uma campanha (somente leitura) ---------- */
export async function analiseCampanha(env, campanhaId, dias = 30) {
  const id = String(campanhaId).replace(/\D/g, "");
  const fim = new Date(), ini = new Date(Date.now() - (dias - 1) * 86400000);
  const P = `segments.date BETWEEN '${dia(ini)}' AND '${dia(fim)}'`;
  const C = `campaign.id = ${id}`;
  const M = "metrics.impressions, metrics.clicks, metrics.cost_micros, metrics.conversions, metrics.all_conversions";
  const Q = {
    campanha: `SELECT campaign.name, campaign.status, campaign.advertising_channel_type, campaign.bidding_strategy_type,
      campaign.maximize_conversions.target_cpa_micros, campaign.target_cpa.target_cpa_micros, campaign.manual_cpc.enhanced_cpc_enabled,
      campaign.network_settings.target_search_network, campaign.network_settings.target_partner_search_network, campaign.network_settings.target_content_network,
      campaign.geo_target_type_setting.positive_geo_target_type, campaign_budget.amount_micros, ${M},
      metrics.ctr, metrics.average_cpc, metrics.search_impression_share, metrics.search_budget_lost_impression_share, metrics.search_rank_lost_impression_share,
      metrics.search_top_impression_share, metrics.search_absolute_top_impression_share
      FROM campaign WHERE ${C} AND ${P}`,
    grupos: `SELECT ad_group.id, ad_group.name, ad_group.status, ad_group.cpc_bid_micros, ${M} FROM ad_group WHERE ${C} AND ${P}`,
    palavras: `SELECT ad_group.name, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status,
      ad_group_criterion.quality_info.quality_score, ad_group_criterion.quality_info.search_predicted_ctr, ad_group_criterion.quality_info.creative_quality_score,
      ad_group_criterion.quality_info.post_click_quality_score, ${M} FROM keyword_view WHERE ${C} AND ${P}`,
    palavras_todas: `SELECT ad_group.id, ad_group.name, ad_group_criterion.criterion_id, ad_group_criterion.keyword.text, ad_group_criterion.keyword.match_type, ad_group_criterion.status, ad_group_criterion.negative
      FROM ad_group_criterion WHERE ${C} AND ad_group_criterion.type = 'KEYWORD' AND ad_group_criterion.status != 'REMOVED'`,
    termos: `SELECT search_term_view.search_term, search_term_view.status, ad_group.name, ${M} FROM search_term_view WHERE ${C} AND ${P} ORDER BY metrics.cost_micros DESC LIMIT 300`,
    anuncios: `SELECT ad_group.name, ad_group_ad.ad.id, ad_group_ad.status, ad_group_ad.ad_strength, ad_group_ad.policy_summary.approval_status,
      ad_group_ad.ad.final_urls, ad_group_ad.ad.responsive_search_ad.headlines, ad_group_ad.ad.responsive_search_ad.descriptions, ${M}
      FROM ad_group_ad WHERE ${C} AND ${P}`,
    dispositivos: `SELECT segments.device, ${M} FROM campaign WHERE ${C} AND ${P}`,
    dias_semana: `SELECT segments.day_of_week, ${M} FROM campaign WHERE ${C} AND ${P}`,
    horas: `SELECT segments.hour_of_day, ${M} FROM campaign WHERE ${C} AND ${P}`,
    conversoes: `SELECT segments.conversion_action_name, metrics.conversions, metrics.all_conversions FROM campaign WHERE ${C} AND ${P}`,
    negativas: `SELECT campaign_criterion.keyword.text, campaign_criterion.keyword.match_type FROM campaign_criterion
      WHERE ${C} AND campaign_criterion.negative = TRUE AND campaign_criterion.type = 'KEYWORD'`,
    listas_negativas: `SELECT campaign_shared_set.shared_set, shared_set.name, shared_set.member_count FROM campaign_shared_set WHERE ${C} AND campaign_shared_set.status = 'ENABLED'`,
    locais_alvo: `SELECT campaign_criterion.location.geo_target_constant, campaign_criterion.negative, campaign_criterion.bid_modifier FROM campaign_criterion
      WHERE ${C} AND campaign_criterion.type = 'LOCATION'`,
    programacao: `SELECT campaign_criterion.ad_schedule.day_of_week, campaign_criterion.ad_schedule.start_hour, campaign_criterion.ad_schedule.end_hour
      FROM campaign_criterion WHERE ${C} AND campaign_criterion.type = 'AD_SCHEDULE'`,
    cidades: `SELECT segments.geo_target_city, geographic_view.location_type, ${M} FROM geographic_view WHERE ${C} AND ${P} ORDER BY metrics.cost_micros DESC LIMIT 40`,
    renda: `SELECT ad_group_criterion.income_range.type, ${M} FROM income_range_view WHERE ${C} AND ${P}`,
    renda_criterios: `SELECT ad_group.id, ad_group_criterion.criterion_id, ad_group_criterion.income_range.type, ad_group_criterion.negative, ad_group_criterion.bid_modifier, ad_group_criterion.status
      FROM ad_group_criterion WHERE ${C} AND ad_group_criterion.type = 'INCOME_RANGE'`,
    recursos: `SELECT campaign_asset.field_type, asset.type, asset.sitelink_asset.link_text, asset.callout_asset.callout_text, asset.call_asset.phone_number, campaign_asset.status
      FROM campaign_asset WHERE ${C} AND campaign_asset.status != 'REMOVED'`
  };
  const out = { campanha_id: id, de: dia(ini), ate: dia(fim) };
  for (const [k, q] of Object.entries(Q)) {
    try { out[k] = await gaql(env, q.replace(/\s+/g, " ")); }
    catch (err) { out[k] = { erro: err.message }; }
  }
  // nomes dos locais (alvo e cidades de onde vieram os cliques)
  try {
    const rn = new Set();
    (Array.isArray(out.locais_alvo) ? out.locais_alvo : []).forEach((x) => x.campaignCriterion && x.campaignCriterion.location && rn.add(x.campaignCriterion.location.geoTargetConstant));
    (Array.isArray(out.cidades) ? out.cidades : []).forEach((x) => x.segments && x.segments.geoTargetCity && rn.add(x.segments.geoTargetCity));
    const lista = [...rn].filter(Boolean).slice(0, 100);
    if (lista.length) {
      const g = await gaql(env, `SELECT geo_target_constant.resource_name, geo_target_constant.canonical_name FROM geo_target_constant WHERE geo_target_constant.resource_name IN (${lista.map((r) => `'${r}'`).join(",")})`);
      out.nomes_locais = Object.fromEntries(g.map((x) => [x.geoTargetConstant.resourceName, x.geoTargetConstant.canonicalName]));
    }
  } catch (err) { out.nomes_locais = { erro: err.message }; }
  return out;
}

/* ---------- Alterações em campanhas (mutate) ---------- */
// detalhes do erro do Google Ads (googleAdsFailure) em texto
export function erroGoogleAds(d, status) {
  const e = Array.isArray(d) ? d[0] : d;
  const base = (e && e.error && e.error.message) || `HTTP ${status}`;
  const det = [];
  const walk = (x) => { if (!x || typeof x !== "object") return; for (const [k, v] of Object.entries(x)) {
    if (typeof v === "string" && /^(message|reason)$/i.test(k) && v !== base) det.push(v); else walk(v); } };
  walk(e && e.error && e.error.details);
  return (base + (det.length ? " · " + [...new Set(det)].slice(0, 4).join(" · ") : "")).slice(0, 500);
}
export async function mutate(env, servico, operations, validateOnly = false) {
  const version = env.GOOGLE_ADS_API_VERSION || "v26";
  const base = env.GOOGLE_ADS_URL || "https://googleads.googleapis.com";
  const headers = { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, "");
  const r = await fetch(`${base}/${version}/customers/${customerId(env)}/${servico}:mutate`, {
    method: "POST", headers, body: JSON.stringify({ operations, validateOnly })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(erroGoogleAds(d, r.status));
  return d;
}

// várias operações de tipos diferentes numa chamada só (tudo ou nada), com IDs temporários
export async function mutateGeral(env, mutateOperations, validateOnly = false) {
  const version = env.GOOGLE_ADS_API_VERSION || "v26";
  const base = env.GOOGLE_ADS_URL || "https://googleads.googleapis.com";
  const headers = { authorization: "Bearer " + (await accessToken(env)), "content-type": "application/json" };
  if (env.GOOGLE_ADS_LOGIN_CUSTOMER_ID) headers["login-customer-id"] = String(env.GOOGLE_ADS_LOGIN_CUSTOMER_ID).replace(/\D/g, "");
  const r = await fetch(`${base}/${version}/customers/${customerId(env)}/googleAds:mutate`, {
    method: "POST", headers, body: JSON.stringify({ mutateOperations, validateOnly })
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(erroGoogleAds(d, r.status));
  return d;
}

/* ---------- De qual campanha / conjunto (grupo de anúncios) o lead veio ---------- */
const NOMES_MS = 6 * 3600 * 1000;
export async function nomesGoogle(env, forcar = false) {
  const c = await getConfig(env.DB, "google_nomes");
  if (c && c.valor && !forcar && Date.now() - c.em < NOMES_MS) return c.valor;
  const rows = await gaql(env, "SELECT campaign.id, campaign.name, ad_group.id, ad_group.name FROM ad_group WHERE ad_group.status != 'REMOVED'");
  const v = { campanhas: {}, grupos: {} };
  rows.forEach((x) => { v.campanhas[String(x.campaign.id)] = x.campaign.name; v.grupos[String(x.adGroup.id)] = x.adGroup.name; });
  await setConfig(env.DB, "google_nomes", v);
  return v;
}
const soNum = (v) => /^\d{5,}$/.test(String(v || "").trim()) ? String(v).trim() : "";
// nomes já em cache, sem chamar o Google (para a lista/pipeline)
export function conjuntoDoLead(nomes, l) {
  if (!nomes || !/google/i.test(l.utm_source || "")) return null;
  const g = soNum(l.utm_content), c = soNum(l.utm_campaign);
  if (!g && !c) return null;
  return { campanha: (c && nomes.campanhas[c]) || l.utm_campaign || "", conjunto: (g && nomes.grupos[g]) || l.utm_content || "" };
}
// ficha do lead: pelos UTMs; sem UTM, pelo clique (gclid) no relatório de cliques do Google
export async function origemGoogle(env, l) {
  if (/google/i.test(l.utm_source || "") && (soNum(l.utm_content) || soNum(l.utm_campaign))) {
    let nomes = await nomesGoogle(env);
    const g = soNum(l.utm_content), c = soNum(l.utm_campaign);
    if ((g && !nomes.grupos[g]) || (c && !nomes.campanhas[c])) nomes = await nomesGoogle(env, true);
    return { campanha: (c && nomes.campanhas[c]) || l.utm_campaign || "", conjunto: (g && nomes.grupos[g]) || l.utm_content || "", palavra: l.utm_term || "", fonte: "link do anúncio" };
  }
  const gclid = String(l.gclid || "").replace(/[^\w-]/g, "");
  if (!gclid) return null;
  const cache = await getConfig(env.DB, "google_gclid_origem");
  const mapa = (cache && cache.valor) || {};
  if (mapa[gclid]) return mapa[gclid];
  const base = new Date(l.created_at || Date.now());
  if (Date.now() - base.getTime() > 89 * 864e5) return null; // o Google só guarda os cliques dos últimos 90 dias
  for (const delta of [0, -1, 1]) {
    const d = new Date(base.getTime() + delta * 864e5).toISOString().slice(0, 10);
    const rows = await gaql(env, `SELECT campaign.name, ad_group.name, click_view.keyword_info.text FROM click_view WHERE segments.date = '${d}' AND click_view.gclid = '${gclid}'`).catch(() => []);
    if (rows.length) {
      const x = rows[0];
      const o = { campanha: x.campaign.name, conjunto: x.adGroup && x.adGroup.name || "", palavra: (x.clickView && x.clickView.keywordInfo && x.clickView.keywordInfo.text) || "", fonte: "clique do Google (gclid)" };
      mapa[gclid] = o;
      const chaves = Object.keys(mapa);
      if (chaves.length > 2000) delete mapa[chaves[0]];
      await setConfig(env.DB, "google_gclid_origem", mapa);
      return o;
    }
  }
  return null;
}
