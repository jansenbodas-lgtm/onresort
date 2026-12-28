// CRM unificado de todos os empreendimentos (crm.lancamentobarra.com.br)
// - "/"                    painel (login padrão admin/admin; CRM_SENHA substitui a senha)
// - POST /api/leads        público (landing pages enviam leads com "empreendimento")
// - /api/leads...          leitura, edição, notas, CSV e CSV Google Ads (com login)
// - POST /api/acesso       público: os sites de lançamento contam visitas e páginas (sem dados pessoais)
// - /api/acessos          acessos dos sites (todos, portal ou um site; ?dias=N ou ?periodo=ontem) (com login)
// - /api/imovometro       relatório do Imovômetro do portal: entrada, mensal, renda, idade (com login)
// - /api/empreendimentos   lista e cadastro de empreendimentos (com login)
import ADMIN_HTML from "./admin.html";
import VENDAS_HTML from "./vendas.html";
import ANTIGOS_HTML from "./antigos.html";
import { handleAntigos } from "./antigos.js";
import { handleVendas, copiarParaVendas, aniversariantes, avisosAniversario } from "./vendas.js";
import { sendLead as metaLead, sendStage as metaStage, metaEnabled, STAGE_EVENT } from "./meta.js";
import { metaAdsEnabled, relatorioMeta, analiseMeta, listarSugestoesMeta, criarSugestaoMeta, aplicarSugestaoMeta, recusarSugestaoMeta } from "./metaads.js";
import { listarSugestoes, criarSugestao, aplicarSugestao, recusarSugestao } from "./sugestoes.js";
import { enviarEtapaGoogle, googleEnabled, buscarConversoes, relatorioGoogle, analiseCampanha, nomesGoogle, conjuntoDoLead, origemGoogle } from "./google.js";

export const STAGES = ["novo", "tentando_contato", "consegui_falar", "visita_marcada", "visitou", "negociacao", "proposta", "venda", "sem_interesse", "perdido"];
export const STAGE_LABEL = {
  novo: "Novo lead",
  tentando_contato: "Tentando contato",
  consegui_falar: "Consegui falar",
  visita_marcada: "Marcou visita",
  visitou: "Visitou",
  negociacao: "Negociação",
  proposta: "Fez proposta",
  venda: "Venda fechada",
  sem_interesse: "Sem interesse",
  perdido: "Perdido"
};
const EDITABLE = ["nome", "telefone", "email", "interesse", "objetivo", "origem", "cta", "unidade", "valor", "visita_em", "proxima_acao", "motivo_perda", "observacoes"];
const TIPOS_ATIVIDADE = ["nota", "ligacao", "whatsapp", "email", "visita"];
const UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gclid", "fbclid"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS empreendimentos (slug TEXT PRIMARY KEY, nome TEXT NOT NULL, cor TEXT, meta_pixel_id TEXT, site_url TEXT, ativo INTEGER NOT NULL DEFAULT 1, ordem INTEGER NOT NULL DEFAULT 100, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
  `CREATE TABLE IF NOT EXISTS leads (id INTEGER PRIMARY KEY AUTOINCREMENT, empreendimento TEXT NOT NULL DEFAULT 'geral', created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), nome TEXT NOT NULL, telefone TEXT NOT NULL, telefone_digitos TEXT, email TEXT, interesse TEXT, objetivo TEXT, stage TEXT NOT NULL DEFAULT 'novo', origem TEXT, cta TEXT, unidade TEXT, valor REAL, visita_em TEXT, proxima_acao TEXT, motivo_perda TEXT, observacoes TEXT, utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT, gclid TEXT, fbclid TEXT, referrer TEXT, pagina TEXT, cidade TEXT, user_agent TEXT, fbp TEXT, fbc TEXT, client_ip TEXT, legado TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_emp_tel ON leads(empreendimento, telefone_digitos)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_tel ON leads(telefone_digitos)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_stage ON leads(stage)`,
  `CREATE INDEX IF NOT EXISTS idx_leads_updated ON leads(updated_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_legado ON leads(legado) WHERE legado IS NOT NULL`,
  `CREATE TABLE IF NOT EXISTS atividades (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), tipo TEXT NOT NULL DEFAULT 'nota', texto TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_ativ_lead ON atividades(lead_id)`,
  `CREATE TABLE IF NOT EXISTS negociacoes (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), unidade TEXT, tipologia TEXT, valor_tabela REAL, valor_proposta REAL, entrada REAL, condicao TEXT, validade TEXT, status TEXT NOT NULL DEFAULT 'em_analise', observacoes TEXT, legado TEXT)`,
  `CREATE INDEX IF NOT EXISTS idx_neg_lead ON negociacoes(lead_id)`,
  // leads importados que foram excluídos no CRM: a importação não os traz de volta
  `CREATE TABLE IF NOT EXISTS lixeira (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER, nome TEXT, telefone TEXT, empreendimento TEXT, stage TEXT, excluido_em TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), dados TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS legado_excluido (legado TEXT PRIMARY KEY, excluido_em TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`
];
let schemaOk = false;
async function ensureSchema(db) {
  if (schemaOk) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  // colunas novas em bancos já existentes (ignora o erro se já existir)
  try { await db.prepare("ALTER TABLE leads ADD COLUMN sem_meta INTEGER NOT NULL DEFAULT 0").run(); } catch (e) {}
  schemaOk = true;
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400"
};
const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), {
  status,
  headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra }
});
const clean = (v, max = 500) => (v == null ? null : String(v).trim().slice(0, max) || null);
const now = () => new Date().toISOString();
const digitsOf = (t) => String(t || "").replace(/\D/g, "");
const slugify = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

async function readBody(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) return request.json();
  if (type.includes("form")) return Object.fromEntries(await request.formData());
  try { return JSON.parse(await request.text()); } catch { return {}; }
}

/* ---------- Autenticação (HTTP Basic) ---------- */
function same(a, b) {
  const ea = new TextEncoder().encode(a), eb = new TextEncoder().encode(b);
  let diff = ea.length ^ eb.length;
  for (let i = 0; i < Math.max(ea.length, eb.length); i++) diff |= (ea[i] || 0) ^ (eb[i] || 0);
  return diff === 0;
}
function isAdmin(request, env) {
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Basic ")) return false;
  let dec = "";
  try { dec = atob(auth.slice(6)); } catch { return false; }
  const i = dec.indexOf(":");
  return i > -1 && same(dec.slice(0, i), env.CRM_USUARIO || "admin") && same(dec.slice(i + 1), env.CRM_SENHA || "admin");
}
const unauthorized = () => new Response("Acesso restrito ao CRM", {
  status: 401,
  headers: { "www-authenticate": 'Basic realm="CRM Empreendimentos", charset="UTF-8"', "content-type": "text/plain; charset=utf-8" }
});

/* ---------- Empreendimentos ---------- */
async function getEmp(db, slug) {
  return db.prepare("SELECT * FROM empreendimentos WHERE slug = ?").bind(slug).first();
}
// empreendimento desconhecido vindo de uma landing nova é criado na hora
async function ensureEmp(db, slug, nome, pixel) {
  let emp = await getEmp(db, slug);
  if (!emp) {
    const px = String(pixel || "").replace(/\D/g, "").slice(0, 20) || null; // só vale na criação
    await db.prepare("INSERT OR IGNORE INTO empreendimentos (slug, nome, cor, meta_pixel_id) VALUES (?, ?, ?, ?)").bind(slug, clean(nome, 80) || slug, "#94a3b8", px).run();
    emp = await getEmp(db, slug);
  }
  return emp;
}
async function listEmps(env) {
  const { results } = await env.DB.prepare("SELECT * FROM empreendimentos ORDER BY ordem, nome").all();
  return json({ ok: true, empreendimentos: results });
}
async function createEmp(request, env) {
  const b = await readBody(request);
  const nome = clean(b.nome, 80);
  const slug = slugify(b.slug || b.nome);
  if (!nome || slug.length < 2) return json({ ok: false, error: "Informe nome e código do empreendimento." }, 400);
  if (await getEmp(env.DB, slug)) return json({ ok: false, error: "Já existe um empreendimento com esse código." }, 409);
  await env.DB.prepare("INSERT INTO empreendimentos (slug, nome, cor, meta_pixel_id, site_url) VALUES (?, ?, ?, ?, ?)")
    .bind(slug, nome, clean(b.cor, 9) || "#94a3b8", clean(b.meta_pixel_id, 30), clean(b.site_url, 200)).run();
  return json({ ok: true, slug }, 201);
}
async function updateEmp(slug, request, env) {
  if (!(await getEmp(env.DB, slug))) return json({ ok: false, error: "Empreendimento não encontrado." }, 404);
  const b = await readBody(request);
  const sets = [], vals = [];
  for (const k of ["nome", "cor", "meta_pixel_id", "site_url"]) {
    if (k in b) { sets.push(`${k} = ?`); vals.push(k === "nome" ? (clean(b[k], 80) || slug) : clean(b[k], 200)); }
  }
  if ("ativo" in b) { sets.push("ativo = ?"); vals.push(b.ativo && b.ativo !== "0" ? 1 : 0); }
  if (!sets.length) return json({ ok: false, error: "Nada para atualizar." }, 400);
  await env.DB.prepare(`UPDATE empreendimentos SET ${sets.join(", ")} WHERE slug = ?`).bind(...vals, slug).run();
  return json({ ok: true });
}

/* ---------- Meta (pixel do empreendimento) ---------- */
function metaEnvFor(env, emp) {
  return emp && emp.meta_pixel_id ? { ...env, META_PIXEL_ID: emp.meta_pixel_id } : { ...env, META_PIXEL_ID: "" };
}
function metaInBackground(env, ctx, leadId, fn) {
  ctx.waitUntil((async () => {
    try {
      const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
      if (!lead || lead.sem_meta) return; // cadastro manual que não veio de anúncio do Meta
      const emp = await getEmp(env.DB, lead.empreendimento);
      const menv = metaEnvFor(env, emp);
      if (!metaEnabled(menv)) return;
      const r = await fn(menv, lead);
      const nomes = (r.names || []).join(" + ");
      await logActivity(env.DB, leadId, "meta", r.ok ? `Meta Ads: ${nomes} enviado` : `Meta Ads: falha ao enviar ${nomes} (${r.error})`);
    } catch (err) {
      console.error("meta", err);
    }
  })());
}
// Etapas enviadas ao Google Ads (ações de conversão de importação com os mesmos nomes CRM_*)
const GOOGLE_STAGES = ["consegui_falar", "visita_marcada", "visitou", "negociacao", "proposta", "venda"];
function googleInBackground(env, ctx, leadId, stage) {
  if (!googleEnabled(env) || !GOOGLE_STAGES.includes(stage)) return;
  ctx.waitUntil((async () => {
    try {
      const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
      if (!lead) return;
      const r = await enviarEtapaGoogle(env, lead, STAGE_EVENT[stage], {
        valor: null // valores de proposta/venda ficam só no CRM (não vão ao Google)
      });
      if (r.ok) await logActivity(env.DB, leadId, "google", `Google Ads: ${r.nome} enviado`);
      else if (r.error) await logActivity(env.DB, leadId, "google", `Google Ads: falha ao enviar ${r.nome} (${r.error})`);
      else if (r.skipped && r.motivo !== "lead não veio de anúncio do Google") await logActivity(env.DB, leadId, "google", `Google Ads: ${r.nome} não enviado (${r.motivo})`);
    } catch (err) {
      console.error("google", err);
      try { await logActivity(env.DB, leadId, "google", `Google Ads: falha (${err.message})`); } catch {}
    }
  })());
}
// Lead novo do portal: repete pelo servidor a conversão que a tag do site já dispara, para o Google
// receber também os cliques de iPhone que chegam só com gbraid (a tag sozinha não os contou).
// É a MESMA ação de conversão e o MESMO transaction_id da tag (event_id), então o Google conta uma vez só.
// Vale para todos os leads do portal vindos de anúncio, não só iPhone: se a maioria dos IDs não
// casar com a tag, o Google acusa contagem em excesso.
function googleLeadPortal(env, ctx, leadId, eventId, origem) {
  const conversionId = String(env.GOOGLE_LEAD_CONVERSAO_ID || "").replace(/\D/g, "");
  if (!conversionId || !googleEnabled(env)) return;
  if (!/^Portal apartamentos/.test(origem) || !/^lead_\d+_[a-z0-9]+$/.test(eventId || "")) return;
  ctx.waitUntil((async () => {
    try {
      const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
      if (!lead) return;
      const r = await enviarEtapaGoogle(env, lead, "Lead do site", { conversionId, transactionId: eventId, quando: lead.created_at });
      if (r.ok) await logActivity(env.DB, leadId, "google", "Google Ads: Lead do site enviado");
      else if (r.error) await logActivity(env.DB, leadId, "google", `Google Ads: falha ao enviar Lead do site (${r.error})`);
    } catch (err) {
      console.error("google lead", err);
      try { await logActivity(env.DB, leadId, "google", `Google Ads: falha ao enviar Lead do site (${err.message})`); } catch {}
    }
  })());
}
async function googleTeste(env) {
  if (!googleEnabled(env)) {
    return json({ ok: false, error: "Faltam os Secrets GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET e GOOGLE_REFRESH_TOKEN no Worker crm." });
  }
  try {
    const map = await buscarConversoes(env);
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
    await env.DB.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES ('google_conversoes', ?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em")
      .bind(JSON.stringify(map), Date.now()).run();
    const etapas = GOOGLE_STAGES.map((st) => ({ etapa: STAGE_LABEL[st], conversao: STAGE_EVENT[st], encontrada: !!map[STAGE_EVENT[st]] }));
    return json({ ok: true, conta: env.GOOGLE_ADS_CUSTOMER_ID, etapas, total_conversoes: Object.keys(map).length });
  } catch (err) {
    return json({ ok: false, error: err.message });
  }
}

// Envia ao Google as etapas que ainda não foram (leads importados ou anteriores à ligação com o Google).
// Usa o horário real de cada etapa (histórico). O transactionId evita contar duas vezes.
async function googleReenviar(url, env) {
  if (!googleEnabled(env)) return json({ ok: false, error: "Google Ads não configurado no Worker crm." });
  const emp = slugify(url.searchParams.get("emp") || "");
  const desde = new Date(Date.now() - 90 * 86400000).toISOString();
  const stmt = env.DB.prepare(`SELECT * FROM leads WHERE created_at >= ? AND ((gclid IS NOT NULL AND gclid <> '') OR pagina LIKE '%gbraid=%' OR pagina LIKE '%wbraid=%') ${emp ? "AND empreendimento = ?" : ""} ORDER BY id`);
  const { results: leads } = await (emp ? stmt.bind(desde, emp) : stmt.bind(desde)).all();
  const labelToStage = Object.fromEntries(Object.entries(STAGE_LABEL).map(([k, v]) => [v, k]));
  const resumo = { leads: leads.length, enviadas: 0, ja_enviadas: 0, falhas: 0, puladas: 0, detalhes: [] };
  for (const lead of leads) {
    const { results: ativ } = await env.DB.prepare("SELECT tipo, texto, created_at FROM atividades WHERE lead_id = ? AND tipo IN ('etapa','google') ORDER BY created_at, id").bind(lead.id).all();
    const quando = {};
    for (const a of ativ) if (a.tipo === "etapa") { const st = labelToStage[String(a.texto).split("→").pop().trim()]; if (st && !quando[st]) quando[st] = a.created_at; }
    if (!quando[lead.stage]) quando[lead.stage] = lead.updated_at;
    const jaFoi = new Set(ativ.filter((a) => a.tipo === "google" && / enviado$/.test(a.texto)).map((a) => (a.texto.match(/(CRM_\w+)/) || [])[1]));
    for (const st of GOOGLE_STAGES) {
      if (!quando[st]) continue;
      const nome = STAGE_EVENT[st];
      if (jaFoi.has(nome)) { resumo.ja_enviadas++; continue; }
      const r = await enviarEtapaGoogle(env, lead, nome, { quando: quando[st], valor: null });
      if (r.ok) { resumo.enviadas++; await logActivity(env.DB, lead.id, "google", `Google Ads: ${nome} enviado`); }
      else if (r.error) { resumo.falhas++; await logActivity(env.DB, lead.id, "google", `Google Ads: falha ao enviar ${nome} (${r.error})`); }
      else resumo.puladas++;
      resumo.detalhes.push({ lead: lead.id, nome: lead.nome, conversao: nome, resultado: r.ok ? "enviado" : (r.error || r.motivo) });
    }
  }
  return json({ ok: true, ...resumo });
}

// período (datas de Brasília) a partir de ?periodo=hoje|ontem ou ?dias=N
function periodoSP(url) {
  const hoje = diaSP(new Date().toISOString()), ontem = diaSP(new Date(Date.now() - 86400000).toISOString());
  const periodo = url.searchParams.get("periodo");
  const dias = Math.min(Math.max(parseInt(url.searchParams.get("dias") || "30", 10) || 30, 1), 90);
  let de, ate;
  const dataOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(new Date(s + "T12:00:00Z"));
  if (periodo === "hoje") { de = ate = hoje; }
  else if (periodo === "ontem") { de = ate = ontem; }
  else if (periodo === "custom" && dataOk(url.searchParams.get("de"))) {
    // personalizado: datas escolhidas (AAAA-MM-DD); até hoje e no máximo 1 ano
    de = url.searchParams.get("de"); ate = dataOk(url.searchParams.get("ate")) ? url.searchParams.get("ate") : de;
    if (ate < de) [de, ate] = [ate, de];
    if (ate > hoje) ate = hoje;
    if (de > ate) de = ate;
    const minimo = diaSP(new Date(new Date(ate + "T12:00:00-03:00").getTime() - 365 * 86400000).toISOString());
    if (de < minimo) de = minimo;
  }
  else { de = diaSP(new Date(Date.now() - (dias - 1) * 86400000).toISOString()); ate = hoje; }
  return { de, ate, hoje, desde: new Date(`${de}T00:00:00-03:00`).toISOString(), ateFim: new Date(`${ate}T23:59:59.999-03:00`).toISOString() };
}
const ORIGEM_META = ["facebook", "fb", "instagram", "ig", "meta", "facebook_ads", "facebookads", "an", "msg"];
function contaLead(alvo, l) {
  alvo.leads++;
  if (ETAPAS_QUALIFICADAS.includes(l.stage)) alvo.qualificados++;
  if (STAGES.indexOf(l.stage) >= STAGES.indexOf("visita_marcada") && ETAPAS_QUALIFICADAS.includes(l.stage)) alvo.visitas++;
  if (["negociacao", "proposta", "venda"].includes(l.stage)) alvo.propostas++;
  if (l.stage === "venda") { alvo.vendas++; alvo.valor_vendas += Number(l.valor) || 0; }
}

// Relatório Meta: gasto de cada campanha × qualidade dos leads no CRM.
// O lead é ligado à campanha pelo utm_campaign do link (nome ou ID da campanha da Meta).
async function metaRelatorio(url, env) {
  if (!metaAdsEnabled(env)) return json({ ok: false, error: "Falta o Secret META_ADS_TOKEN (e a variável META_AD_ACCOUNT_ID) no Worker crm." });
  const p = periodoSP(url);
  const emp = slugify(url.searchParams.get("emp") || "");
  const chave = `meta_relatorio_${p.de}_${p.ate}`;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
  let rel, quando = Date.now();
  const cache = await env.DB.prepare("SELECT valor, atualizado_em FROM config WHERE chave = ?").bind(chave).first();
  if (cache && Date.now() - cache.atualizado_em < (p.ate === p.hoje ? 5 : 20) * 60000 && url.searchParams.get("atualizar") !== "1") { rel = JSON.parse(cache.valor); quando = cache.atualizado_em; }
  else {
    try { rel = await relatorioMeta(env, { de: p.de, ate: p.ate }); }
    catch (err) { return json({ ok: false, error: err.message }); }
    await env.DB.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em")
      .bind(chave, JSON.stringify(rel), Date.now()).run();
  }
  const { results: leads } = await env.DB.prepare(
    `SELECT id, empreendimento, stage, valor, utm_source, utm_campaign, fbclid, fbc, created_at FROM leads
     WHERE created_at >= ? AND created_at <= ? AND (fbclid IS NOT NULL AND fbclid <> '' OR lower(coalesce(utm_source,'')) IN (${ORIGEM_META.map(() => "?").join(",")}))`)
    .bind(p.desde, p.ateFim, ...ORIGEM_META).all();
  const base = (c) => ({ ...c, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0, valor_vendas: 0 });
  const porId = {}, porNome = {};
  rel.campanhas.forEach((c) => { porId[c.id] = base(c); porNome[String(c.nome).trim().toLowerCase()] = porId[c.id]; });
  const naoId = base({ id: "", nome: "Lead da Meta sem campanha identificada (falta o parâmetro de URL)", custo: 0, cliques: 0, leads_meta: 0 });
  for (const l of leads) {
    if (emp && l.empreendimento !== emp) continue;
    const u = String(l.utm_campaign || "").trim();
    contaLead(porId[u] || porNome[u.toLowerCase()] || naoId, l);
  }
  const campanhas = Object.values(porId).concat(naoId.leads ? [naoId] : []).map((c) => ({
    ...c,
    custo_por_lead: c.id && c.leads ? Math.round(c.custo / c.leads * 100) / 100 : null,
    custo_por_qualificado: c.id && c.qualificados ? Math.round(c.custo / c.qualificados * 100) / 100 : null
  })).sort((a, b) => b.custo - a.custo);
  const tot = campanhas.reduce((t, c) => { for (const k of ["custo", "cliques", "leads_meta", "leads", "qualificados", "visitas", "propostas", "vendas"]) t[k] += Number(c[k]) || 0; return t; },
    { custo: 0, cliques: 0, leads_meta: 0, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0 });
  tot.custo = Math.round(tot.custo * 100) / 100;
  return json({ ok: true, de: p.de, ate: p.ate, conta: rel.conta, empreendimento: emp || null, atualizado_em: quando, totais: tot, campanhas, publico: rel.publico, posicoes: rel.posicoes });
}
async function handleMeta(parts, m, request, env, url) {
  if (!metaAdsEnabled(env)) return json({ ok: false, error: "Falta o Secret META_ADS_TOKEN (e a variável META_AD_ACCOUNT_ID) no Worker crm." });
  try {
    if (parts[1] === "relatorio" && m === "GET") return metaRelatorio(url, env);
    if (parts[1] === "analise" && m === "GET") { const p = periodoSP(url); return json({ ok: true, ...(await analiseMeta(env, url.searchParams.get("campanha") || "", p)) }); }
    if (parts[1] === "sugestoes") {
      if (parts.length === 2 && m === "GET") return json(await listarSugestoesMeta(env));
      if (parts.length === 2 && m === "POST") return json(await criarSugestaoMeta(env, await readBody(request)), 201);
      const sid = Number(parts[2]);
      if (!Number.isInteger(sid) || sid <= 0) return json({ ok: false, error: "ID inválido." }, 400);
      if (parts[3] === "aplicar" && m === "POST") { const b = await readBody(request); return json(await aplicarSugestaoMeta(env, sid, b.itens)); }
      if (parts[3] === "testar" && m === "POST") { const b = await readBody(request); return json(await aplicarSugestaoMeta(env, sid, b.itens, { soTeste: true })); }
      if (parts[3] === "recusar" && m === "POST") return json(await recusarSugestaoMeta(env, sid));
    }
    return json({ ok: false, error: "Rota não encontrada." }, 404);
  } catch (err) {
    return json({ ok: false, error: err.message }, 400);
  }
}

// Relatório: custo de cada campanha do Google × qualidade dos leads no CRM
const ETAPAS_QUALIFICADAS = ["consegui_falar", "visita_marcada", "visitou", "negociacao", "proposta", "venda"];
const diaSP = (iso) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date(iso));
async function googleRelatorio(url, env) {
  if (!googleEnabled(env)) return json({ ok: false, error: "Google Ads não configurado no Worker crm." });
  // período em datas de Brasília: hoje, ontem ou os últimos N dias (incluindo hoje)
  const hoje = diaSP(new Date().toISOString()), ontem = diaSP(new Date(Date.now() - 86400000).toISOString());
  const periodo = url.searchParams.get("periodo");
  const dias = Math.min(Math.max(parseInt(url.searchParams.get("dias") || "30", 10) || 30, 1), 90);
  let de, ate;
  const dataOk = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || "") && !isNaN(new Date(s + "T12:00:00Z"));
  if (periodo === "hoje") { de = ate = hoje; }
  else if (periodo === "ontem") { de = ate = ontem; }
  else if (periodo === "custom") {
    // personalizado: datas escolhidas (AAAA-MM-DD); até hoje e no máximo 1 ano
    de = url.searchParams.get("de"); ate = url.searchParams.get("ate") || de;
    if (!dataOk(de) || !dataOk(ate)) return json({ ok: false, error: "Escolha as datas do período." }, 400);
    if (ate < de) [de, ate] = [ate, de];
    if (ate > hoje) ate = hoje;
    if (de > ate) de = ate;
    const minimo = diaSP(new Date(new Date(ate + "T12:00:00-03:00").getTime() - 365 * 86400000).toISOString());
    if (de < minimo) de = minimo;
  }
  else { de = diaSP(new Date(Date.now() - (dias - 1) * 86400000).toISOString()); ate = hoje; }
  const emp = slugify(url.searchParams.get("emp") || "");
  const chave = `google_relatorio_${de}_${ate}`;
  await env.DB.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
  const desde = new Date(`${de}T00:00:00-03:00`).toISOString(), ateFim = new Date(`${ate}T23:59:59.999-03:00`).toISOString();
  const { results: leads } = await env.DB.prepare(
    "SELECT id, empreendimento, stage, valor, gclid, created_at FROM leads WHERE gclid IS NOT NULL AND gclid <> '' AND created_at >= ? AND created_at <= ?").bind(desde, ateFim).all();
  let rel, quando = Date.now();
  const cache = await env.DB.prepare("SELECT valor, atualizado_em FROM config WHERE chave = ?").bind(chave).first();
  if (cache && Date.now() - cache.atualizado_em < (ate === hoje ? 5 : 20) * 60000 && url.searchParams.get("atualizar") !== "1") { rel = JSON.parse(cache.valor); quando = cache.atualizado_em; }
  else {
    const gclidsPorDia = {};
    for (const l of leads) {
      const d = diaSP(l.created_at), antes = diaSP(new Date(new Date(l.created_at).getTime() - 86400000).toISOString());
      for (const x of [d, antes]) (gclidsPorDia[x] = gclidsPorDia[x] || []).push(l.gclid);
    }
    try { rel = await relatorioGoogle(env, { de, ate, gclidsPorDia }); }
    catch (err) { return json({ ok: false, error: err.message }); }
    await env.DB.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em")
      .bind(chave, JSON.stringify(rel), Date.now()).run();
  }
  const porId = {};
  rel.campanhas.forEach((c) => { porId[c.id] = { ...c, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0, valor_vendas: 0 }; });
  const naoId = { id: "", nome: "Lead com gclid sem campanha identificada", custo: 0, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0, valor_vendas: 0 };
  for (const l of leads) {
    if (emp && l.empreendimento !== emp) continue;
    const c = rel.gclidCampanha[l.gclid];
    let alvo = c ? porId[c.id] : naoId;
    if (c && !alvo) alvo = porId[c.id] = { id: c.id, nome: c.nome, custo: 0, impressoes: 0, cliques: 0, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0, valor_vendas: 0 };
    alvo.leads++;
    const i = STAGES.indexOf(l.stage);
    if (ETAPAS_QUALIFICADAS.includes(l.stage)) alvo.qualificados++;
    if (i >= STAGES.indexOf("visita_marcada") && ETAPAS_QUALIFICADAS.includes(l.stage)) alvo.visitas++;
    if (["negociacao", "proposta", "venda"].includes(l.stage)) alvo.propostas++;
    if (l.stage === "venda") { alvo.vendas++; alvo.valor_vendas += Number(l.valor) || 0; }
  }
  const campanhas = Object.values(porId).concat(naoId.leads ? [naoId] : []).map((c) => ({
    ...c,
    custo_por_lead: c.id && c.leads ? Math.round(c.custo / c.leads * 100) / 100 : null,
    custo_por_qualificado: c.id && c.qualificados ? Math.round(c.custo / c.qualificados * 100) / 100 : null
  })).sort((a, b) => b.custo - a.custo);
  const tot = campanhas.reduce((t, c) => { for (const k of ["custo", "cliques", "leads", "qualificados", "visitas", "propostas", "vendas"]) t[k] += Number(c[k]) || 0; return t; },
    { custo: 0, cliques: 0, leads: 0, qualificados: 0, visitas: 0, propostas: 0, vendas: 0 });
  tot.custo = Math.round(tot.custo * 100) / 100;
  return json({ ok: true, de: rel.de, ate: rel.ate, conta: env.GOOGLE_ADS_CUSTOMER_ID, empreendimento: emp || null,
    atualizado_em: quando, totais: tot, campanhas, termos: rel.termos, renda: rel.renda || [] });
}

function notify(env, ctx, data) {
  if (!env.LEAD_WEBHOOK_URL) return;
  ctx.waitUntil(fetch(env.LEAD_WEBHOOK_URL, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
  }).catch(() => {}));
}

/* ---------- Leads ---------- */
async function logActivity(db, leadId, tipo, texto) {
  await db.prepare("INSERT INTO atividades (lead_id, tipo, texto) VALUES (?, ?, ?)").bind(leadId, tipo, texto).run();
}

async function getLead(db, id) {
  const lead = await db.prepare("SELECT * FROM leads WHERE id = ?").bind(id).first();
  if (!lead) return null;
  const { results } = await db.prepare("SELECT * FROM atividades WHERE lead_id = ? ORDER BY created_at DESC, id DESC").bind(id).all();
  const { results: outros } = await db.prepare(
    "SELECT id, empreendimento, stage FROM leads WHERE telefone_digitos = ? AND id <> ? ORDER BY id"
  ).bind(lead.telefone_digitos, id).all();
  const { results: negociacoes } = await db.prepare("SELECT * FROM negociacoes WHERE lead_id = ? ORDER BY id DESC").bind(id).all();
  return { ...lead, atividades: results, outros, negociacoes };
}

async function createLead(request, env, admin, ctx) {
  const b = await readBody(request);
  if (clean(b.website)) return json({ ok: true }, 200, CORS); // honeypot
  const nome = clean(b.nome, 120);
  const telefone = clean(b.telefone, 40);
  const digits = digitsOf(telefone);
  if (!nome || nome.length < 2 || digits.length < 10) return json({ ok: false, error: "Informe nome e telefone válidos." }, 400, CORS);
  const email = clean(b.email, 160);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return json({ ok: false, error: "E-mail inválido." }, 400, CORS);
  const empSlug = slugify(b.empreendimento);
  if (!empSlug) return json({ ok: false, error: "Informe o empreendimento." }, 400, CORS);
  const emp = await ensureEmp(env.DB, empSlug, b.empreendimento_nome, b.empreendimento_pixel);

  const manual = admin && (b.manual === true || b.manual === "1" || b.manual === "true");
  const origem = clean(b.origem, 160) || (manual ? "Cadastro manual" : "site");
  const cta = clean(b.cta, 120);
  const interesse = clean(b.interesse, 80);
  const via = manual ? `cadastro manual (${origem})` : `site · ${origem}`;
  // cadastro manual só vai para o Meta se o corretor marcar que veio de anúncio do Meta
  const veioMeta = b.veio_meta === true || b.veio_meta === "1" || b.veio_meta === "true" || b.veio_meta === "on";
  const semMeta = manual && !veioMeta;
  // dados do navegador: quando a landing encaminha pelo próprio servidor, vêm no corpo
  const fbp = manual ? null : clean(b.fbp, 200);
  const fbc = manual ? null : clean(b.fbc, 300);
  const clientIp = manual ? null : clean(b.client_ip || request.headers.get("cf-connecting-ip"), 64);
  const userAgent = manual ? null : clean(b.client_user_agent || request.headers.get("user-agent"), 300);
  const eventId = clean(b.event_id, 80);
  const sourceUrl = clean(b.pagina, 400);

  const dup = await env.DB.prepare("SELECT id FROM leads WHERE empreendimento = ? AND telefone_digitos = ? ORDER BY id DESC LIMIT 1").bind(empSlug, digits).first();
  if (dup) {
    await env.DB.prepare(`UPDATE leads SET nome = COALESCE(?, nome), email = COALESCE(?, email), interesse = COALESCE(?, interesse),
        objetivo = COALESCE(?, objetivo), fbp = COALESCE(?, fbp), fbc = COALESCE(?, fbc), client_ip = COALESCE(?, client_ip),
        user_agent = COALESCE(?, user_agent), updated_at = ? WHERE id = ?`)
      .bind(manual ? null : nome, email, interesse, clean(b.objetivo, 40), fbp, fbc, clientIp, userAgent, now(), dup.id).run();
    await logActivity(env.DB, dup.id, "sistema", `Novo contato pelo ${via}${interesse ? ` (${interesse})` : ""}`);
    notify(env, ctx, { id: dup.id, duplicado: true, empreendimento: emp.nome, nome, telefone, email, interesse, origem });
    if (manual && veioMeta) await env.DB.prepare("UPDATE leads SET sem_meta = 0 WHERE id = ?").bind(dup.id).run();
    if (!semMeta) metaInBackground(env, ctx, dup.id, (menv, lead) => metaLead(menv, lead, { eventId, novo: false, manual, sourceUrl }));
    return json({ ok: true, id: dup.id, duplicado: true }, 200, CORS);
  }

  const cf = request.cf || {};
  const row = {
    empreendimento: empSlug,
    nome, telefone, telefone_digitos: digits, email, interesse,
    objetivo: clean(b.objetivo, 40),
    stage: admin && STAGES.includes(b.stage) ? b.stage : "novo",
    origem, cta,
    observacoes: admin ? clean(b.observacoes, 4000) : null,
    unidade: manual ? clean(b.unidade, 120) : null,
    proxima_acao: manual ? clean(b.proxima_acao, 300) : null,
    visita_em: manual ? clean(b.visita_em, 40) : null,
    referrer: manual ? null : clean(b.referrer, 300),
    pagina: manual ? null : sourceUrl,
    cidade: manual ? null : clean(b.cidade, 120) || [cf.city, cf.region].filter(Boolean).join(" / ") || null,
    user_agent: userAgent, fbp, fbc, client_ip: clientIp,
    sem_meta: semMeta ? 1 : 0
  };
  UTM.forEach((k) => (row[k] = clean(b[k], 160)));
  const cols = Object.keys(row);
  const r = await env.DB.prepare(`INSERT INTO leads (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .bind(...cols.map((c) => row[c])).run();
  const id = r.meta.last_row_id;
  await logActivity(env.DB, id, "sistema", manual ? `Lead cadastrado manualmente · origem: ${origem}` : `Lead recebido pelo ${via}`);
  if (manual) await logActivity(env.DB, id, "meta", semMeta ? "Meta Ads: não envia (cadastro manual que não veio de anúncio do Meta)" : "Meta Ads: cadastro manual marcado como vindo de anúncio do Meta");
  notify(env, ctx, { id, duplicado: false, empreendimento: emp.nome, nome, telefone, email, interesse, objetivo: row.objetivo, origem });
  metaInBackground(env, ctx, id, (menv, lead) => metaLead(menv, lead, { eventId, novo: true, manual, sourceUrl }));
  if (!manual) googleLeadPortal(env, ctx, id, eventId, origem);
  return json({ ok: true, id }, 201, CORS);
}

// Conversões off-line para o Google Ads (gclid + etapas), horário de Brasília
function horaBrasilia(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}
async function googleOfflineCsv(env, emp) {
  const where = emp ? "AND empreendimento = ?" : "";
  const stmt = env.DB.prepare(`SELECT id, gclid, created_at, valor FROM leads WHERE gclid IS NOT NULL AND gclid <> '' ${where} ORDER BY id`);
  const { results: leads } = await (emp ? stmt.bind(emp) : stmt).all();
  const labelToStage = Object.fromEntries(Object.entries(STAGE_LABEL).map(([k, v]) => [v, k]));
  const rows = [];
  for (const l of leads) {
    rows.push([l.gclid, STAGE_EVENT.novo, horaBrasilia(l.created_at), "", ""]);
    const { results: ativ } = await env.DB.prepare("SELECT texto, created_at FROM atividades WHERE lead_id = ? AND tipo = 'etapa' ORDER BY id").bind(l.id).all();
    for (const a of ativ) {
      const st = labelToStage[String(a.texto).split("→").pop().trim()];
      if (!st || st === "novo") continue;
      const comValor = false; // valores de proposta/venda ficam só no CRM
      rows.push([l.gclid, STAGE_EVENT[st], horaBrasilia(a.created_at), comValor ? String(l.valor) : "", comValor ? "BRL" : ""]);
    }
  }
  const csv = ["Parameters:TimeZone=America/Sao_Paulo", "Google Click ID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency",
    ...rows.map((r) => r.join(","))].join("\r\n");
  return new Response(csv, {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="google-ads-conversoes-offline${emp ? "-" + emp : ""}-${now().slice(0, 10)}.csv"`,
      "cache-control": "no-store"
    }
  });
}

async function listLeads(url, env) {
  const emp = slugify(url.searchParams.get("emp") || "");
  if (url.searchParams.get("formato") === "google") return googleOfflineCsv(env, emp);
  const where = emp ? "WHERE l.empreendimento = ?" : "";
  const stmt = env.DB.prepare(
    `SELECT l.*, (SELECT texto FROM atividades a WHERE a.lead_id = l.id AND a.tipo NOT IN ('sistema','etapa','meta','google','negociacao') ORDER BY a.id DESC LIMIT 1) AS ultima_nota,
            (SELECT COUNT(*) FROM atividades a WHERE a.lead_id = l.id AND a.tipo = 'sistema') AS contatos,
            (SELECT COUNT(*) FROM leads o WHERE o.telefone_digitos = l.telefone_digitos AND o.id <> l.id) AS outros
     FROM leads l ${where} ORDER BY l.updated_at DESC LIMIT 5000`
  );
  const { results } = await (emp ? stmt.bind(emp) : stmt).all();
  if (url.searchParams.get("formato") === "csv") {
    const { results: emps } = await env.DB.prepare("SELECT slug, nome FROM empreendimentos").all();
    const nomeEmp = Object.fromEntries(emps.map((e) => [e.slug, e.nome]));
    const cols = ["id", "empreendimento", "created_at", "updated_at", "nome", "telefone", "email", "interesse", "objetivo", "stage", "origem", "cta", "unidade", "valor", "visita_em", "proxima_acao", "motivo_perda", "observacoes", "ultima_nota", "cidade", ...UTM, "pagina"];
    const esc = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const val = (r, c) => (c === "stage" ? STAGE_LABEL[r[c]] || r[c] : c === "empreendimento" ? nomeEmp[r[c]] || r[c] : r[c]);
    const csv = "﻿" + [cols.join(";"), ...results.map((r) => cols.map((c) => esc(val(r, c))).join(";"))].join("\r\n");
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="leads${emp ? "-" + emp : ""}-${now().slice(0, 10)}.csv"`,
        "cache-control": "no-store"
      }
    });
  }
  if (googleEnabled(env) && results.some((r) => /google/i.test(r.utm_source || ""))) {
    const nomes = await nomesGoogle(env).catch(() => null);
    results.forEach((r) => { const o = conjuntoDoLead(nomes, r); if (o) r.anuncio = o; });
  }
  return json({ ok: true, stages: STAGES.map((s) => ({ id: s, label: STAGE_LABEL[s] })), leads: results });
}

async function updateLead(id, request, env, ctx) {
  const current = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(id).first();
  if (!current) return json({ ok: false, error: "Lead não encontrado." }, 404);
  const b = await readBody(request);
  const sets = [], vals = [];
  for (const k of EDITABLE) {
    if (!(k in b)) continue;
    let v;
    if (k === "valor") {
      v = b[k] === "" || b[k] == null ? null : Number(String(b[k]).replace(/[^\d,.-]/g, "").replace(/\./g, "").replace(",", "."));
      if (Number.isNaN(v)) v = null;
    } else v = clean(b[k], k === "observacoes" ? 4000 : 300);
    if ((k === "nome" || k === "telefone") && !v) continue;
    sets.push(`${k} = ?`); vals.push(v);
    if (k === "telefone") { sets.push("telefone_digitos = ?"); vals.push(digitsOf(v)); }
  }
  if ("sem_meta" in b) { sets.push("sem_meta = ?"); vals.push(b.sem_meta === true || b.sem_meta === 1 || b.sem_meta === "1" ? 1 : 0); }
  if ("empreendimento" in b) {
    const novoEmp = slugify(b.empreendimento);
    if (novoEmp && novoEmp !== current.empreendimento) {
      if (!(await getEmp(env.DB, novoEmp))) return json({ ok: false, error: "Empreendimento não encontrado." }, 400);
      sets.push("empreendimento = ?"); vals.push(novoEmp);
      await logActivity(env.DB, id, "sistema", `Empreendimento alterado: ${current.empreendimento} → ${novoEmp}`);
    }
  }
  const mudouEtapa = b.stage && STAGES.includes(b.stage) && b.stage !== current.stage;
  if (mudouEtapa) {
    sets.push("stage = ?"); vals.push(b.stage);
    await logActivity(env.DB, id, "etapa", `${STAGE_LABEL[current.stage] || current.stage} → ${STAGE_LABEL[b.stage]}`);
  }
  if (sets.length) {
    sets.push("updated_at = ?"); vals.push(now());
    await env.DB.prepare(`UPDATE leads SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, id).run();
  }
  if (mudouEtapa && b.stage === "venda") await copiarParaVendas(env.DB, id);
  if (mudouEtapa) {
    metaInBackground(env, ctx, id, (menv, lead) => metaStage(menv, lead));
    googleInBackground(env, ctx, id, b.stage);
  }
  return json({ ok: true, lead: await getLead(env.DB, id) });
}

async function addNote(id, request, env) {
  const b = await readBody(request);
  const texto = clean(b.texto, 4000);
  if (!texto) return json({ ok: false, error: "Escreva a anotação." }, 400);
  const exists = await env.DB.prepare("SELECT id FROM leads WHERE id = ?").bind(id).first();
  if (!exists) return json({ ok: false, error: "Lead não encontrado." }, 404);
  const tipo = TIPOS_ATIVIDADE.includes(b.tipo) ? b.tipo : "nota";
  await logActivity(env.DB, id, tipo, texto);
  await env.DB.prepare("UPDATE leads SET updated_at = ? WHERE id = ?").bind(now(), id).run();
  return json({ ok: true, lead: await getLead(env.DB, id) }, 201);
}

/* ---------- Negociação (propostas por lead) ---------- */
export const NEG_STATUS = ["em_analise", "contraproposta", "aceita", "recusada", "expirada"];
export const NEG_LABEL = { em_analise: "Em análise", contraproposta: "Contraproposta", aceita: "Aceita", recusada: "Recusada", expirada: "Expirada" };
const NEG_FIELDS = ["unidade", "tipologia", "valor_tabela", "valor_proposta", "entrada", "condicao", "validade", "status", "observacoes"];
const MONEY = ["valor_tabela", "valor_proposta", "entrada"];
function money(v) {
  if (v === "" || v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[^\d,.-]/g, "").replace(/\./g, "").replace(",", "."));
  return Number.isNaN(n) ? null : n;
}
const brl = (v) => (v == null ? "—" : "R$ " + Number(v).toLocaleString("pt-BR", { maximumFractionDigits: 0 }));
function negValues(b) {
  const row = {};
  for (const k of NEG_FIELDS) {
    if (!(k in b)) continue;
    if (MONEY.includes(k)) row[k] = money(b[k]);
    else if (k === "status") row[k] = NEG_STATUS.includes(b[k]) ? b[k] : "em_analise";
    else row[k] = clean(b[k], k === "condicao" || k === "observacoes" ? 4000 : 160);
  }
  return row;
}
function negResumo(n) {
  const desc = n.valor_tabela && n.valor_proposta ? Math.round((1 - n.valor_proposta / n.valor_tabela) * 1000) / 10 : null;
  return [n.unidade && `unidade ${n.unidade}`, n.tipologia, `proposta ${brl(n.valor_proposta)}`,
    n.valor_tabela ? `tabela ${brl(n.valor_tabela)}` : null, desc != null ? `desconto ${desc.toLocaleString("pt-BR")}%` : null]
    .filter(Boolean).join(" · ");
}
const ANTES_PROPOSTA = ["novo", "tentando_contato", "consegui_falar", "visita_marcada", "visitou", "negociacao"];

// muda a etapa do lead (histórico + eventos Meta e Google), usado pela negociação
async function setStage(env, ctx, lead, stage, extra = {}) {
  const sets = ["stage = ?", "updated_at = ?"], vals = [stage, now()];
  for (const [k, v] of Object.entries(extra)) { sets.push(`${k} = ?`); vals.push(v); }
  await env.DB.prepare(`UPDATE leads SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, lead.id).run();
  if (stage !== lead.stage) {
    await logActivity(env.DB, lead.id, "etapa", `${STAGE_LABEL[lead.stage] || lead.stage} → ${STAGE_LABEL[stage]}`);
    if (stage === "venda") await copiarParaVendas(env.DB, lead.id);
    metaInBackground(env, ctx, lead.id, (menv, l) => metaStage(menv, l));
    googleInBackground(env, ctx, lead.id, stage);
  }
}

async function listNegociacoes(url, env) {
  const emp = slugify(url.searchParams.get("emp") || "");
  const stmt = env.DB.prepare(
    `SELECT n.*, l.nome, l.telefone, l.email, l.stage, l.interesse, l.empreendimento FROM negociacoes n JOIN leads l ON l.id = n.lead_id
     ${emp ? "WHERE l.empreendimento = ?" : ""} ORDER BY n.updated_at DESC LIMIT 3000`);
  const { results } = await (emp ? stmt.bind(emp) : stmt).all();
  return json({ ok: true, status: NEG_STATUS.map((s) => ({ id: s, label: NEG_LABEL[s] })), negociacoes: results });
}

async function createNegociacao(leadId, request, env, ctx) {
  const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
  if (!lead) return json({ ok: false, error: "Lead não encontrado." }, 404);
  const b = await readBody(request);
  const row = negValues(b);
  if (row.valor_proposta == null) return json({ ok: false, error: "Informe o valor proposto." }, 400);
  row.status = row.status || "em_analise";
  row.lead_id = leadId;
  const cols = Object.keys(row);
  const r = await env.DB.prepare(`INSERT INTO negociacoes (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
    .bind(...cols.map((c) => row[c])).run();
  await logActivity(env.DB, leadId, "negociacao", `Proposta registrada (${NEG_LABEL[row.status]}): ${negResumo(row)}` + (row.condicao ? `\nCondição: ${row.condicao}` : ""));
  // a proposta leva o lead para "Fez proposta" e atualiza valor/unidade do lead
  const extra = { valor: row.valor_proposta };
  if (row.unidade) extra.unidade = row.unidade;
  if (ANTES_PROPOSTA.includes(lead.stage)) await setStage(env, ctx, lead, "proposta", extra);
  else await env.DB.prepare("UPDATE leads SET valor = ?, unidade = COALESCE(?, unidade), updated_at = ? WHERE id = ?")
    .bind(row.valor_proposta, row.unidade || null, now(), leadId).run();
  return json({ ok: true, id: r.meta.last_row_id, lead: await getLead(env.DB, leadId) }, 201);
}

async function updateNegociacao(id, request, env, ctx) {
  const cur = await env.DB.prepare("SELECT * FROM negociacoes WHERE id = ?").bind(id).first();
  if (!cur) return json({ ok: false, error: "Negociação não encontrada." }, 404);
  const b = await readBody(request);
  const row = negValues(b);
  if ("valor_proposta" in row && row.valor_proposta == null) return json({ ok: false, error: "Informe o valor proposto." }, 400);
  const keys = Object.keys(row);
  if (keys.length) {
    await env.DB.prepare(`UPDATE negociacoes SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`)
      .bind(...keys.map((k) => row[k]), now(), id).run();
  }
  const neg = await env.DB.prepare("SELECT * FROM negociacoes WHERE id = ?").bind(id).first();
  const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(neg.lead_id).first();
  const mudouStatus = row.status && row.status !== cur.status;
  const mudouValor = "valor_proposta" in row && row.valor_proposta !== cur.valor_proposta;
  if (mudouStatus) await logActivity(env.DB, neg.lead_id, "negociacao", `Proposta: ${NEG_LABEL[cur.status]} → ${NEG_LABEL[neg.status]} · ${negResumo(neg)}`);
  else if (mudouValor) await logActivity(env.DB, neg.lead_id, "negociacao", `Proposta atualizada: ${negResumo(neg)}`);
  if (mudouValor && neg.status !== "recusada" && neg.status !== "expirada")
    await env.DB.prepare("UPDATE leads SET valor = ?, updated_at = ? WHERE id = ?").bind(neg.valor_proposta, now(), lead.id).run();
  // proposta aceita + confirmação no CRM => venda fechada com o valor da proposta
  if (mudouStatus && neg.status === "aceita" && (b.fechar_venda === true || b.fechar_venda === "true")) {
    const extra = { valor: neg.valor_proposta };
    if (neg.unidade) extra.unidade = neg.unidade;
    await setStage(env, ctx, lead, "venda", extra);
  }
  return json({ ok: true, negociacao: neg, lead: await getLead(env.DB, lead.id) });
}

async function handleNegociacoes(parts, m, request, env, url, ctx) {
  if (parts.length === 1 && m === "GET") return listNegociacoes(url, env);
  const id = Number(parts[1]);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "ID inválido." }, 400);
  if (parts.length === 2 && m === "PATCH") return updateNegociacao(id, request, env, ctx);
  if (parts.length === 2 && m === "DELETE") {
    const n = await env.DB.prepare("SELECT * FROM negociacoes WHERE id = ?").bind(id).first();
    if (!n) return json({ ok: false, error: "Negociação não encontrada." }, 404);
    await env.DB.prepare("DELETE FROM negociacoes WHERE id = ?").bind(id).run();
    await logActivity(env.DB, n.lead_id, "negociacao", `Proposta excluída: ${negResumo(n)}`);
    return json({ ok: true, lead: await getLead(env.DB, n.lead_id) });
  }
  return json({ ok: false, error: "Método não permitido." }, 405);
}

/* ---------- Importação dos CRMs antigos (um banco por empreendimento) ----------
 * Lê direto dos bancos D1 antigos (bindings OLD_*) e copia leads + histórico.
 * Pode ser executada várias vezes: cada lead antigo é marcado em "legado" e não duplica. */
const FONTES = [
  { binding: "OLD_ONRESORT", slug: "on-resort", nome: "ON Resort Cidade Jardim" },
  { binding: "OLD_SWELL", slug: "swell", nome: "Swell" },
  { binding: "OLD_COUPE", slug: "coupe", nome: "Coupé" },
  { binding: "OLD_AULATESTE2", slug: "peninsula", nome: "Endless Península", legado: "aulateste2" }
];
const COLS_LEAD = ["created_at", "updated_at", "nome", "telefone", "telefone_digitos", "email", "interesse", "objetivo", "stage", "origem", "cta",
  "unidade", "valor", "visita_em", "proxima_acao", "motivo_perda", "observacoes", ...UTM, "referrer", "pagina", "cidade", "user_agent", "fbp", "fbc", "client_ip"];
// copia as propostas (negociações) de um lead antigo; não duplica (marca "legado")
async function importarNegs(env, db, slug, oldId, novoId) {
  let negs = [];
  try { ({ results: negs } = await db.prepare("SELECT * FROM negociacoes WHERE lead_id = ? ORDER BY id").bind(oldId).all()); } catch { return 0; }
  let n = 0;
  for (const x of negs) {
    const legado = `${slug}:${x.id}`;
    if (await env.DB.prepare("SELECT id FROM negociacoes WHERE legado = ?").bind(legado).first()) continue;
    await env.DB.prepare(`INSERT INTO negociacoes (lead_id, created_at, updated_at, unidade, tipologia, valor_tabela, valor_proposta, entrada, condicao, validade, status, observacoes, legado)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(novoId, x.created_at || now(), x.updated_at || now(), x.unidade ?? null, x.tipologia ?? null,
      x.valor_tabela ?? null, x.valor_proposta ?? null, x.entrada ?? null, x.condicao ?? null, x.validade ?? null,
      NEG_STATUS.includes(x.status) ? x.status : "em_analise", x.observacoes ?? null, legado).run();
    n++;
  }
  return n;
}
// CRM antigo do portal apartamentos.lancamentobarra.com.br (outro formato de tabela)
const PORTAL_SLUG = { "coupe-tower": "coupe", endless: "peninsula", geral: "apartamentos" };
const PORTAL_ETAPA = { "Novo": "novo", "Em atendimento": "consegui_falar", "Visita agendada": "visita_marcada", "Proposta": "proposta", "Vendido": "venda", "Perdido": "perdido" };
async function migrarPortal(env) {
  const db = env.OLD_APARTAMENTOS;
  if (!db) return { empreendimento: "Portal apartamentos", status: "banco antigo não ligado" };
  let leads = [];
  try { ({ results: leads } = await db.prepare("SELECT * FROM leads ORDER BY criado_em").all()); }
  catch { return { empreendimento: "Portal apartamentos", status: "sem tabela de leads" }; }
  let novos = 0, ja = 0, excluidos = 0;
  for (const l of leads) {
    const legado = `apartamentos:${l.id}`;
    if (await env.DB.prepare("SELECT 1 FROM legado_excluido WHERE legado = ?").bind(legado).first()) { excluidos++; continue; }
    if (await env.DB.prepare("SELECT id FROM leads WHERE legado = ?").bind(legado).first()) { ja++; continue; }
    const slugPortal = l.empreendimento_slug || "geral";
    const slug = slugify(PORTAL_SLUG[slugPortal] || slugPortal) || "apartamentos";
    await ensureEmp(env.DB, slug, slugPortal === "geral" ? "Portal Imóveis na Barra" : l.empreendimento, env.PORTAL_META_PIXEL_ID || "650460263189144");
    // mesma pessoa já no CRM unificado neste empreendimento: não duplica, só anota
    const dup = await env.DB.prepare("SELECT id FROM leads WHERE empreendimento = ? AND telefone_digitos = ? LIMIT 1").bind(slug, digitsOf(l.telefone)).first();
    if (dup) {
      // marca para não anotar de novo na próxima importação
      await env.DB.prepare("INSERT OR IGNORE INTO legado_excluido (legado) VALUES (?)").bind(legado).run();
      await logActivity(env.DB, dup.id, "sistema", `Também estava no CRM antigo do portal apartamentos (etapa lá: ${l.status || "Novo"})` + (l.notas ? `
Notas: ${l.notas}` : ""));
      ja++; continue;
    }
    let u = {};
    try { u = JSON.parse(l.utm || "{}") || {}; } catch {}
    const row = {
      empreendimento: slug, legado, created_at: l.criado_em || now(), updated_at: l.atualizado_em || l.criado_em || now(),
      nome: l.nome || "Sem nome", telefone: l.telefone || "", telefone_digitos: digitsOf(l.telefone), email: l.email || null,
      interesse: l.tipologia || null, stage: PORTAL_ETAPA[l.status] || "novo",
      origem: "Portal apartamentos · " + (l.origem || "Site"), cta: l.busca || "Pop-up WhatsApp", observacoes: l.notas || null
    };
    UTM.forEach((k) => { if (u[k]) row[k] = String(u[k]).slice(0, 160); });
    const cols = Object.keys(row);
    const r = await env.DB.prepare(`INSERT INTO leads (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row[c] ?? null)).run();
    await env.DB.prepare("INSERT INTO atividades (lead_id, tipo, texto) VALUES (?, 'sistema', ?)")
      .bind(r.meta.last_row_id, `Importado do CRM antigo do portal apartamentos (etapa lá: ${l.status || "Novo"})`).run();
    novos++;
  }
  return { empreendimento: "Portal apartamentos", total: leads.length, importados: novos, ja_existiam: ja, excluidos };
}

async function migrar(env) {
  const relatorio = [];
  for (const f of FONTES) {
    const db = env[f.binding];
    if (!db) { relatorio.push({ empreendimento: f.nome, status: "banco antigo não ligado" }); continue; }
    let leads = [];
    try { ({ results: leads } = await db.prepare("SELECT * FROM leads ORDER BY id").all()); }
    catch { relatorio.push({ empreendimento: f.nome, status: "sem tabela de leads" }); continue; }
    await ensureEmp(env.DB, f.slug, f.nome);
    let novos = 0, ja = 0, propostas = 0, excluidos = 0;
    for (const l of leads) {
      const legado = `${f.legado || f.slug}:${l.id}`;
      if (await env.DB.prepare("SELECT 1 FROM legado_excluido WHERE legado = ?").bind(legado).first()) { excluidos++; continue; }
      const existente = await env.DB.prepare("SELECT id FROM leads WHERE legado = ?").bind(legado).first();
      if (existente) { ja++; propostas += await importarNegs(env, db, f.slug, l.id, existente.id); continue; }
      const row = { empreendimento: f.slug, legado };
      for (const c of COLS_LEAD) if (l[c] !== undefined) row[c] = l[c];
      if (!row.telefone_digitos) row.telefone_digitos = digitsOf(l.telefone);
      if (!STAGES.includes(row.stage)) row.stage = "novo";
      const cols = Object.keys(row);
      const r = await env.DB.prepare(`INSERT INTO leads (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`)
        .bind(...cols.map((c) => row[c] ?? null)).run();
      const novoId = r.meta.last_row_id;
      let ativ = [];
      try { ({ results: ativ } = await db.prepare("SELECT * FROM atividades WHERE lead_id = ? ORDER BY id").bind(l.id).all()); } catch {}
      const stmts = ativ.map((a) => env.DB.prepare("INSERT INTO atividades (lead_id, created_at, tipo, texto) VALUES (?, ?, ?, ?)")
        .bind(novoId, a.created_at || now(), a.tipo || "nota", a.texto || ""));
      stmts.push(env.DB.prepare("INSERT INTO atividades (lead_id, tipo, texto) VALUES (?, 'sistema', ?)").bind(novoId, `Importado do CRM antigo (${f.nome}, lead #${l.id})`));
      await env.DB.batch(stmts);
      propostas += await importarNegs(env, db, f.slug, l.id, novoId);
      novos++;
    }
    relatorio.push({ empreendimento: f.nome, total: leads.length, importados: novos, ja_existiam: ja, propostas, excluidos });
  }
  relatorio.push(await migrarPortal(env));
  return json({ ok: true, relatorio });
}

/* ---------- Acessos dos sites ----------
 * - Portal apartamentos: tabela "acessos" do banco apartamentos-crm (visitas, páginas, imóveis, contatos, leads).
 * - Sites de lançamento (empreendimentos com "Site" preenchido): cada página manda POST /api/acesso
 *   {site, eventos:[{t:"visita"|"pagina"}]} e o CRM conta por dia na tabela acessos_sites (sem dados pessoais).
 *   Formulários enviados = leads que chegaram pelo próprio site (campo "pagina" do lead no domínio do site).
 */
const diaBR = (d = new Date()) => new Date(d.getTime() - 3 * 3600e3).toISOString().slice(0, 10);
// período pedido pela tela: ?dias=N (até hoje) ou ?periodo=ontem
function periodoAcessos(url) {
  if (url.searchParams.get("periodo") === "ontem") { const d = diaBR(new Date(Date.now() - 864e5)); return { de: d, ate: d, dias: 1, ontem: true }; }
  const dias = Math.min(Math.max(parseInt(url.searchParams.get("dias"), 10) || 30, 1), 730);
  return { de: diaBR(new Date(Date.now() - (dias - 1) * 864e5)), ate: diaBR(), dias, ontem: false };
}
const ACESSO_BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|facebookexternalhit|whatsapp|monitor|curl|wget|python|node-fetch/i;
let acessosSitesOk = false;
async function tabelaAcessosSites(db) {
  if (acessosSitesOk) return;
  await db.prepare(`CREATE TABLE IF NOT EXISTS acessos_sites (dia TEXT NOT NULL, site TEXT NOT NULL, tipo TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (dia, site, tipo))`).run();
  acessosSitesOk = true;
}
const hostDe = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };
// sites de lançamento = empreendimentos ativos com endereço do site cadastrado
async function sitesLancamento(db) {
  const { results } = await db.prepare("SELECT slug, nome, site_url FROM empreendimentos WHERE ativo = 1 AND site_url IS NOT NULL AND site_url <> '' ORDER BY ordem, nome").all();
  return results.map((e) => ({ site: e.slug, nome: e.nome, host: hostDe(e.site_url) })).filter((e) => e.host);
}
// público: chamado pelas páginas dos sites (sendBeacon, texto simples, sem preflight)
async function registrarAcessoSite(request, env) {
  const ok = () => new Response(null, { status: 204, headers: CORS });
  const ua = request.headers.get("user-agent") || "";
  if (!ua || ACESSO_BOT.test(ua)) return ok();
  let b = {}; try { b = JSON.parse(await request.text()); } catch {}
  const site = String(b.site || "").toLowerCase().slice(0, 60);
  if (!/^[a-z0-9-]+$/.test(site)) return ok();
  const s = (await sitesLancamento(env.DB)).find((x) => x.site === site);
  if (!s) return ok();
  // só aceita de páginas do próprio site
  const origem = hostDe(request.headers.get("origin") || request.headers.get("referer") || "");
  if (origem && origem !== s.host && !origem.endsWith("." + s.host)) return ok();
  const tipos = (Array.isArray(b.eventos) ? b.eventos : []).slice(0, 3).map((e) => e && e.t).filter((t) => t === "visita" || t === "pagina");
  if (!tipos.length) return ok();
  await tabelaAcessosSites(env.DB);
  const dia = diaBR();
  await env.DB.batch(tipos.map((t) => env.DB.prepare(`INSERT INTO acessos_sites (dia, site, tipo, n) VALUES (?, ?, ?, 1)
    ON CONFLICT (dia, site, tipo) DO UPDATE SET n = n + 1`).bind(dia, site, t)));
  return ok();
}
// visitas, páginas e formulários de um site de lançamento, por dia
async function acessosLancamento(env, s, de, ate) {
  await tabelaAcessosSites(env.DB);
  const porDia = {};
  const z = (d) => porDia[d] || (porDia[d] = { visita: 0, pagina: 0, lead: 0 });
  const { results: ac } = await env.DB.prepare("SELECT dia, tipo, n FROM acessos_sites WHERE site = ? AND dia >= ? AND dia <= ?").bind(s.site, de, ate).all();
  ac.forEach((r) => { if (r.tipo in z(r.dia)) z(r.dia)[r.tipo] += r.n; });
  const { results: ld } = await env.DB.prepare(`SELECT date(created_at, '-3 hours') dia, pagina FROM leads
    WHERE empreendimento = ? AND pagina IS NOT NULL AND date(created_at, '-3 hours') >= ? AND date(created_at, '-3 hours') <= ?`).bind(s.site, de, ate).all();
  ld.forEach((r) => { const h = hostDe(r.pagina); if (h === s.host || h.endsWith("." + s.host)) z(r.dia).lead++; });
  return porDia;
}
const diasEntre = (de, ate) => { const out = []; for (let t = Date.parse(de + "T12:00:00Z"); t <= Date.parse(ate + "T12:00:00Z"); t += 864e5) out.push(new Date(t).toISOString().slice(0, 10)); return out; };

async function acessosSite(url, env) {
  const { de, ate, dias, ontem } = periodoAcessos(url);
  const lanc = await sitesLancamento(env.DB);
  const sites = [{ site: "apartamentos", nome: "Portal apartamentos", host: "apartamentos.lancamentobarra.com.br" }, ...lanc];
  const pedido = String(url.searchParams.get("site") || "");
  const base = { ok: true, de, ate, dias, ontem, site: pedido, sites: sites.map(({ site, nome, host }) => ({ site, nome, host })) };
  // um site de lançamento
  const s = lanc.find((x) => x.site === pedido);
  if (s) {
    const porDia = await acessosLancamento(env, s, de, ate);
    const zero = () => ({ visita: 0, pagina: 0, produto: 0, contato: 0, lead: 0 });
    const totais = zero(), serie = diasEntre(de, ate).map((d) => { const x = { dia: d, ...zero(), ...(porDia[d] || {}) }; ["visita", "pagina", "lead"].forEach((k) => (totais[k] += x[k])); return x; });
    return json({ ...base, tipo: "lancamento", totais, serie, ranking: [], rankingPorDia: {} });
  }
  // portal (sozinho ou somado aos sites de lançamento em "todos")
  const portal = await acessosPortal(env, de, ate);
  if (pedido === "apartamentos") return json({ ...base, tipo: "portal", ...portal });
  const porSite = [{ site: "apartamentos", nome: "Portal apartamentos", visita: portal.totais.visita, pagina: portal.totais.pagina, lead: portal.totais.lead }];
  const serie = portal.serie.map((x) => ({ ...x }));
  const idx = Object.fromEntries(serie.map((x, i) => [x.dia, i]));
  const totais = { ...portal.totais };
  for (const l of lanc) {
    const porDia = await acessosLancamento(env, l, de, ate);
    const t = { site: l.site, nome: l.nome, visita: 0, pagina: 0, lead: 0 };
    for (const [d, x] of Object.entries(porDia)) {
      ["visita", "pagina", "lead"].forEach((k) => { t[k] += x[k]; totais[k] += x[k]; if (d in idx) serie[idx[d]][k] += x[k]; });
    }
    porSite.push(t);
  }
  return json({ ...base, site: "", tipo: "todos", totais, serie, porSite, ranking: portal.ranking, rankingPorDia: portal.rankingPorDia, portal: portal.totais, funil: portal.funil });
}

async function acessosPortal(env, de, ate) {
  const db = env.OLD_APARTAMENTOS;
  let results = [];
  try { ({ results } = await db.prepare("SELECT dia, tipo, slug, n FROM acessos WHERE dia >= ? AND dia <= ?").bind(de, ate).all()); }
  catch { results = []; } // tabela ainda não criada (nenhuma visita)
  // form_prazo = respondeu "quando pretende comprar" · form_dados = começou a digitar nome/telefone · form_erro = tentou enviar com nome/telefone inválido
  const zero = () => ({ visita: 0, pagina: 0, produto: 0, contato: 0, form_prazo: 0, form_dados: 0, form_erro: 0, lead: 0 });
  const totais = zero(), porDia = {}, rank = {}, rankDia = {};
  const somaRank = (alvo, r) => { (alvo[r.slug] || (alvo[r.slug] = { slug: r.slug, produto: 0, contato: 0, lead: 0 }))[r.tipo] += r.n; };
  for (const r of results) {
    if (!(r.tipo in totais)) continue;
    totais[r.tipo] += r.n;
    (porDia[r.dia] || (porDia[r.dia] = zero()))[r.tipo] += r.n;
    if (r.slug && (r.tipo === "produto" || r.tipo === "contato" || r.tipo === "lead")) { somaRank(rank, r); somaRank(rankDia[r.dia] || (rankDia[r.dia] = {}), r); }
  }
  const ordena = (o) => Object.values(o).sort((a, b) => b.produto - a.produto || b.contato - a.contato || b.lead - a.lead);
  const serie = diasEntre(de, ate).map((d) => ({ dia: d, ...(porDia[d] || zero()) }));
  const rankingPorDia = Object.fromEntries(Object.entries(rankDia).map(([d, o]) => [d, ordena(o)]));
  // funil do formulário: só dias desde que as etapas passaram a ser contadas, para os percentuais não misturarem períodos
  const funil = { desde: FUNIL_DESDE, contato: 0, form_prazo: 0, form_dados: 0, form_erro: 0, lead: 0 };
  for (const x of serie) if (x.dia >= FUNIL_DESDE) for (const k of ["contato", "form_prazo", "form_dados", "form_erro", "lead"]) funil[k] += x[k];
  return { totais, serie, ranking: ordena(rank), rankingPorDia, funil };
}
const FUNIL_DESDE = "2026-12-21";

/* ---------- Imovômetro do portal apartamentos (tabela "imo_sim": números de cada simulação, sem dados pessoais) ---------- */
async function imovometroRelatorio(url, env) {
  const db = env.OLD_APARTAMENTOS;
  if (!db) return json({ ok: false, error: "Banco do portal (apartamentos-crm) não está ligado ao CRM." });
  const { de, ate, dias } = periodoAcessos(url);
  let sims = [], ac = [];
  try { ({ results: sims } = await db.prepare("SELECT * FROM imo_sim WHERE dia >= ? AND dia <= ? ORDER BY id DESC LIMIT 20000").bind(de, ate).all()); } catch { sims = []; }
  try { ({ results: ac } = await db.prepare("SELECT tipo, SUM(n) n FROM acessos WHERE dia >= ? AND dia <= ? AND tipo IN ('imovometro','imo_contato','visita') GROUP BY tipo").bind(de, ate).all()); } catch { ac = []; }
  const acn = Object.fromEntries(ac.map((r) => [r.tipo, r.n]));
  const vals = (k) => sims.map((x) => x[k]).filter((v) => v > 0).sort((a, b) => a - b);
  const resumo = (k) => { const v = vals(k); if (!v.length) return { n: 0 }; const md = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    return { n: v.length, media: Math.round(v.reduce((a, b) => a + b, 0) / v.length), mediana: Math.round(md), min: v[0], max: v[v.length - 1] }; };
  const faixas = (k, cortes, rot) => { const v = vals(k), out = cortes.map((c, i) => ({ faixa: rot(i), n: 0 })); out.push({ faixa: rot(cortes.length), n: 0 });
    for (const x of v) { let i = cortes.findIndex((c) => x < c); if (i < 0) i = cortes.length; out[i].n++; } return out; };
  const mil = (v) => v >= 1e6 ? "R$ " + (v / 1e6).toLocaleString("pt-BR") + " mi" : "R$ " + Math.round(v / 1e3) + " mil";
  const rotMoeda = (c) => (i) => i === 0 ? "até " + mil(c[0]) : i === c.length ? "acima de " + mil(c[c.length - 1]) : mil(c[i - 1]) + " a " + mil(c[i]);
  const cE = [50e3, 100e3, 200e3, 400e3, 800e3], cM = [2e3, 4e3, 7e3, 12e3, 20e3], cR = [5e3, 10e3, 20e3, 40e3, 80e3], cI = [30, 40, 50, 60];
  const top = {};
  for (const x of sims) { let t = []; try { t = JSON.parse(x.top || "[]"); } catch {} for (const id of t) top[id] = (top[id] || 0) + 1; }
  const pessoas = new Set(sims.map((x) => x.sessao).filter(Boolean)).size;
  // o que a pessoa procura: na planta, pronto ou os dois (simulações antigas, sem a pergunta, ficam como "não informado")
  const med = (arr) => { const v = arr.filter((x) => x > 0).sort((a, b) => a - b); if (!v.length) return 0; return Math.round(v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2); };
  const procura = ["planta", "pronto", "ambos", ""].map((tp) => {
    const g = sims.filter((x) => (x.tipo || "") === tp);
    return { tipo: tp || "nao_informado", simulacoes: g.length, pessoas: new Set(g.map((x) => x.sessao).filter(Boolean)).size,
      ent: med(g.map((x) => x.ent)), men: med(g.map((x) => x.men)), renda: med(g.map((x) => x.renda)), idade: med(g.map((x) => x.idade)),
      sem_resultado: g.filter((x) => !x.n_ok).length };
  }).filter((x) => x.simulacoes);
  return json({ ok: true, de, ate, dias,
    totais: { visitas_site: acn.visita || 0, viram_imovometro: acn.imovometro || 0, simulacoes: sims.length, pessoas, contatos: acn.imo_contato || 0,
      com_fgts: sims.filter((x) => x.fgts > 0).length, com_conjuge: sims.filter((x) => x.conjuge).length, sem_resultado: sims.filter((x) => !x.n_ok).length },
    resumo: { ent: resumo("ent"), men: resumo("men"), sem: resumo("sem"), fgts: resumo("fgts"), renda: resumo("renda"), idade: resumo("idade") },
    faixas: { ent: faixas("ent", cE, rotMoeda(cE)), men: faixas("men", cM, rotMoeda(cM)), renda: faixas("renda", cR, rotMoeda(cR)),
      idade: faixas("idade", cI, (i) => i === 0 ? "até 29 anos" : i === cI.length ? "60 anos ou mais" : cI[i - 1] + " a " + (cI[i] - 1) + " anos") },
    procura,
    imoveis: Object.entries(top).map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n).slice(0, 15),
    ultimas: sims.slice(0, 100).map((x) => ({ em: x.criado_em, tipo: x.tipo || "", ent: x.ent, men: x.men, sem: x.sem, fgts: x.fgts, renda: x.renda, idade: x.idade, conjuge: !!x.conjuge, n_ok: x.n_ok })) });
}

async function handleApi(request, env, url, ctx) {
  if (!env.DB) return json({ ok: false, error: "Banco de dados não configurado (binding DB)." }, 500);
  await ensureSchema(env.DB);
  const parts = url.pathname.replace(/\/+$/, "").split("/").slice(2);
  const m = request.method;
  const admin = isAdmin(request, env);

  if (parts[0] === "health") return json({ ok: true });
  if (parts[0] === "leads" && parts.length === 1 && m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (parts[0] === "leads" && parts.length === 1 && m === "POST") return createLead(request, env, admin, ctx); // público
  if (parts[0] === "acesso" && parts.length === 1 && m === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (parts[0] === "acesso" && parts.length === 1 && m === "POST") return registrarAcessoSite(request, env); // público (contagem dos sites)
  if (!admin) return unauthorized();

  if (parts[0] === "migrar" && m === "POST") return migrar(env);
  if (parts[0] === "acessos" && m === "GET") return acessosSite(url, env);
  if (parts[0] === "imovometro" && m === "GET") return imovometroRelatorio(url, env);
  if (parts[0] === "google" && parts[1] === "teste") return googleTeste(env);
  if (parts[0] === "google" && parts[1] === "relatorio") return googleRelatorio(url, env);
  if (parts[0] === "meta") return handleMeta(parts, m, request, env, url);
  if (parts[0] === "vendas") return handleVendas(parts, m, request, env, readBody, json);
  // Campanhas antigas: área separada, sem eventos de anúncio
  if (parts[0] === "antigos") return handleAntigos(parts, m, request, env, readBody, json);
  if (parts[0] === "google" && parts[1] === "sugestoes") {
    if (!googleEnabled(env)) return json({ ok: false, error: "Google Ads não configurado no Worker crm." });
    try {
      if (parts.length === 2 && m === "GET") return json(await listarSugestoes(env));
      if (parts.length === 2 && m === "POST") return json(await criarSugestao(env, await readBody(request)), 201);
      const sid = Number(parts[2]);
      if (!Number.isInteger(sid) || sid <= 0) return json({ ok: false, error: "ID inválido." }, 400);
      if (parts[3] === "aplicar" && m === "POST") { const b = await readBody(request); return json(await aplicarSugestao(env, sid, b.itens)); }
      if (parts[3] === "recusar" && m === "POST") return json(await recusarSugestao(env, sid));
      if (parts[3] === "testar" && m === "POST") { const b = await readBody(request); return json(await aplicarSugestao(env, sid, b.itens, { soTeste: true })); }
      return json({ ok: false, error: "Método não permitido." }, 405);
    } catch (err) {
      return json({ ok: false, error: err.message }, 400);
    }
  }
  if (parts[0] === "google" && parts[1] === "analise" && m === "GET") {
    if (!googleEnabled(env)) return json({ ok: false, error: "Google Ads não configurado no Worker crm." });
    const dias = Math.min(Math.max(parseInt(url.searchParams.get("dias") || "30", 10) || 30, 1), 90);
    return json({ ok: true, ...(await analiseCampanha(env, url.searchParams.get("campanha") || "", dias)) });
  }
  if (parts[0] === "google" && parts[1] === "reenviar" && m === "POST") return googleReenviar(url, env);
  if (parts[0] === "empreendimentos") {
    if (parts.length === 1 && m === "GET") return listEmps(env);
    if (parts.length === 1 && m === "POST") return createEmp(request, env);
    if (parts.length === 2 && m === "PATCH") return updateEmp(slugify(decodeURIComponent(parts[1])), request, env);
    return json({ ok: false, error: "Método não permitido." }, 405);
  }
  if (parts[0] === "lixeira") return handleLixeira(parts, m, env);
  if (parts[0] === "negociacoes") return handleNegociacoes(parts, m, request, env, url, ctx);
  if (parts[0] !== "leads") return json({ ok: false, error: "Rota não encontrada." }, 404);
  if (parts.length === 1 && m === "GET") return listLeads(url, env);

  const id = Number(parts[1]);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "ID inválido." }, 400);
  if (parts.length === 2) {
    if (m === "GET") {
      const l = await getLead(env.DB, id);
      if (l && googleEnabled(env)) l.anuncio = await origemGoogle(env, l).catch(() => null);
      return l ? json({ ok: true, lead: l }) : json({ ok: false, error: "Lead não encontrado." }, 404);
    }
    if (m === "PATCH") return updateLead(id, request, env, ctx);
    if (m === "DELETE") {
      const alvo = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(id).first();
      if (!alvo) return json({ ok: false, error: "Lead não encontrado." }, 404);
      // guarda tudo na lixeira antes de apagar (pode ser restaurado em até 30 dias)
      const { results: ats } = await env.DB.prepare("SELECT * FROM atividades WHERE lead_id = ?").bind(id).all();
      const { results: ngs } = await env.DB.prepare("SELECT * FROM negociacoes WHERE lead_id = ?").bind(id).all();
      await env.DB.prepare("INSERT INTO lixeira (lead_id, nome, telefone, empreendimento, stage, excluido_em, dados) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .bind(id, alvo.nome, alvo.telefone, alvo.empreendimento, alvo.stage, now(), JSON.stringify({ lead: alvo, atividades: ats, negociacoes: ngs })).run();
      if (alvo && alvo.legado) await env.DB.prepare("INSERT OR IGNORE INTO legado_excluido (legado) VALUES (?)").bind(alvo.legado).run();
      await env.DB.batch([
        env.DB.prepare("DELETE FROM atividades WHERE lead_id = ?").bind(id),
        env.DB.prepare("DELETE FROM negociacoes WHERE lead_id = ?").bind(id),
        env.DB.prepare("DELETE FROM leads WHERE id = ?").bind(id)
      ]);
      return json({ ok: true });
    }
  }
  if (parts.length === 3 && parts[2] === "notas" && m === "POST") return addNote(id, request, env);
  if (parts.length === 3 && parts[2] === "negociacoes" && m === "POST") return createNegociacao(id, request, env, ctx);
  return json({ ok: false, error: "Método não permitido." }, 405);
}

export default {
  // todo dia às 8h (Brasília): avisos de aniversário dos clientes (WhatsApp do corretor + e-mail)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(avisosAniversario(env).then((r) => console.log("avisos de aniversário", JSON.stringify(r))).catch((err) => console.error("avisos", err)));
  },
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        return await handleApi(request, env, url, ctx);
      } catch (err) {
        console.error(err);
        return json({ ok: false, error: "Erro interno." }, 500, CORS);
      }
    }
    if (url.pathname === "/robots.txt") return new Response("User-agent: *\nDisallow: /\n", { headers: { "content-type": "text/plain" } });
    if (url.pathname === "/vendas" || url.pathname === "/vendas/") {
      if (!isAdmin(request, env)) return unauthorized();
      return new Response(VENDAS_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" }
      });
    }
    if (url.pathname === "/antigos" || url.pathname === "/antigos/") {
      if (!isAdmin(request, env)) return unauthorized();
      return new Response(ANTIGOS_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" }
      });
    }
    if (url.pathname === "/" || url.pathname === "/admin" || url.pathname.startsWith("/admin/")) {
      if (!isAdmin(request, env)) return unauthorized();
      return new Response(ADMIN_HTML, {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-robots-tag": "noindex, nofollow" }
      });
    }
    return new Response("Não encontrado", { status: 404 });
  }
};


/* ---------- Lixeira: leads excluídos ficam 30 dias e podem voltar ---------- */
const LIXEIRA_DIAS = 30;
async function colunas(db, tabela) {
  const { results } = await db.prepare(`PRAGMA table_info(${tabela})`).all();
  return new Set(results.map((c) => c.name));
}
function insertDe(db, tabela, cols, obj, semId) {
  const ks = Object.keys(obj).filter((k) => cols.has(k) && !(semId && k === "id"));
  return db.prepare(`INSERT INTO ${tabela} (${ks.join(", ")}) VALUES (${ks.map(() => "?").join(", ")})`).bind(...ks.map((k) => obj[k]));
}
async function handleLixeira(parts, m, env) {
  const db = env.DB;
  const limite = new Date(Date.now() - LIXEIRA_DIAS * 864e5).toISOString();
  await db.prepare("DELETE FROM lixeira WHERE excluido_em < ?").bind(limite).run();
  if (parts.length === 1 && m === "GET") {
    const { results } = await db.prepare("SELECT id, lead_id, nome, telefone, empreendimento, stage, excluido_em FROM lixeira ORDER BY id DESC LIMIT 500").all();
    return json({ ok: true, dias: LIXEIRA_DIAS, itens: results });
  }
  const lid = Number(parts[1]);
  if (!Number.isInteger(lid) || lid <= 0) return json({ ok: false, error: "ID inválido." }, 400);
  const item = await db.prepare("SELECT * FROM lixeira WHERE id = ?").bind(lid).first();
  if (!item) return json({ ok: false, error: "Item não está mais na lixeira." }, 404);
  if (parts.length === 2 && m === "DELETE") {
    await db.prepare("DELETE FROM lixeira WHERE id = ?").bind(lid).run();
    return json({ ok: true });
  }
  if (parts.length === 3 && parts[2] === "restaurar" && m === "POST") {
    const d = JSON.parse(item.dados || "{}");
    const lead = d.lead || {};
    const [cL, cA, cN] = await Promise.all([colunas(db, "leads"), colunas(db, "atividades"), colunas(db, "negociacoes")]);
    // volta com o mesmo número, se ninguém tiver ocupado
    const ocupado = await db.prepare("SELECT id FROM leads WHERE id = ?").bind(lead.id).first();
    const r = await insertDe(db, "leads", cL, { ...lead, updated_at: now() }, !!ocupado).run();
    const novoId = ocupado ? r.meta.last_row_id : lead.id;
    const ops = [];
    (d.atividades || []).forEach((a) => ops.push(insertDe(db, "atividades", cA, { ...a, lead_id: novoId }, true)));
    (d.negociacoes || []).forEach((n) => ops.push(insertDe(db, "negociacoes", cN, { ...n, lead_id: novoId }, true)));
    ops.push(db.prepare("INSERT INTO atividades (lead_id, tipo, texto) VALUES (?, 'sistema', ?)").bind(novoId, "Lead restaurado da lixeira (tinha sido excluído em " + item.excluido_em.slice(0, 10).split("-").reverse().join("/") + ")"));
    if (lead.legado) ops.push(db.prepare("DELETE FROM legado_excluido WHERE legado = ?").bind(lead.legado));
    ops.push(db.prepare("DELETE FROM lixeira WHERE id = ?").bind(lid));
    await db.batch(ops);
    return json({ ok: true, id: novoId });
  }
  return json({ ok: false, error: "Método não permitido." }, 405);
}
