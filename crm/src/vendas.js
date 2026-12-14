// CRM de negócios fechados (/vendas)
// - Quando um lead vai para "Venda fechada", ele é copiado para cá (uma venda por lead).
// - Valores (venda, comissão, parcelas) ficam SÓ aqui: nada disso é enviado ao Google nem à Meta.
// - Previsão de recebimento: parcelas da comissão por mês (YYYY-MM), marcadas como recebidas.
// - Aniversários: lista de quem faz aniversário hoje e nos próximos dias (para mandar mensagem).
// - Aviso automático (todo dia às 8h, Brasília): WhatsApp para o corretor da venda e e-mail para o dono.
//   WhatsApp pelo CallMeBot: Secrets CALLMEBOT_RAFAEL e CALLMEBOT_CARLA (a chave que cada corretor recebe).
//   E-mail pelo Email Service da Cloudflare: binding AVISO_EMAIL (destino verificado) e variável AVISO_EMAIL_DE.

// corretores das vendas (WhatsApp com DDI)
export const CORRETORES = {
  rafael: { nome: "Rafael Bodas", telefone: "5521996903909", chave: "CALLMEBOT_RAFAEL" },
  carla: { nome: "Carla Jansen", telefone: "5521983799691", chave: "CALLMEBOT_CARLA" }
};

export const SCHEMA_VENDAS = [
  `CREATE TABLE IF NOT EXISTS vendas (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER UNIQUE,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    empreendimento TEXT, nome TEXT NOT NULL, email TEXT, telefone TEXT, aniversario TEXT, cpf TEXT, endereco TEXT,
    data_venda TEXT, unidade TEXT, valor_venda REAL, comissao_pct REAL, valor_comissao REAL,
    status TEXT NOT NULL DEFAULT 'ativa', observacoes TEXT)`,
  `CREATE TABLE IF NOT EXISTS vendas_parcelas (id INTEGER PRIMARY KEY AUTOINCREMENT, venda_id INTEGER NOT NULL,
    mes TEXT NOT NULL, valor REAL NOT NULL, descricao TEXT, pago INTEGER NOT NULL DEFAULT 0, pago_em TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
  `CREATE INDEX IF NOT EXISTS idx_parc_venda ON vendas_parcelas(venda_id)`,
  `CREATE INDEX IF NOT EXISTS idx_parc_mes ON vendas_parcelas(mes)`
];
let vendasOk = false;
async function ensure(db) {
  if (vendasOk) return;
  await db.batch(SCHEMA_VENDAS.map((s) => db.prepare(s)));
  // colunas novas em tabelas que já existem
  for (const col of ["corretor TEXT", "pais TEXT", "representante TEXT", "canal TEXT", "regiao TEXT", "sexo TEXT", "profissao TEXT", "autonomos TEXT"]) { try { await db.prepare(`ALTER TABLE vendas ADD COLUMN ${col}`).run(); } catch {} }
  vendasOk = true;
}
const now = () => new Date().toISOString();
const clean = (v, max = 300) => (v == null ? null : String(v).trim().slice(0, max) || null);
function money(v) {
  if (v === "" || v == null) return null;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const n = Number(String(v).replace(/[^\d,.-]/g, "").replace(/\./g, "").replace(",", "."));
  return Number.isNaN(n) ? null : n;
}
const pct = (v) => { const n = money(v); return n == null ? null : Math.max(0, Math.min(100, n)); };
const dataISO = (v) => { const s = clean(v, 10); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const mesISO = (v) => { const s = clean(v, 7); return s && /^\d{4}-(0[1-9]|1[0-2])$/.test(s) ? s : null; };
// aniversário: aceita AAAA-MM-DD ou --MM-DD (sem ano)
const aniv = (v) => { const s = clean(v, 10); if (!s) return null; if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s; const m = s.match(/^-{0,2}(\d{2})-(\d{2})$/); return m ? `--${m[1]}-${m[2]}` : null; };
const hojeSP = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());

/* ---------- Previsão automática da comissão ---------- */
// Toda venda ativa com comissão aparece na "Previsão por mês" sem precisar lançar parcelas:
// se a venda não tem parcelas, o CRM cria uma parcela automática com a comissão inteira no mês da venda.
// Enquanto for a única parcela e não estiver recebida, ela acompanha o valor da comissão (o mês pode ser
// trocado à mão e é mantido). Ao lançar ou dividir parcelas, ou mudar o valor dela à mão, ela deixa de ser automática.
export const DESC_AUTO = "Comissão (automática)";
async function previsaoAuto(db, vendaId) {
  const v = await db.prepare("SELECT id, status, data_venda, valor_comissao FROM vendas WHERE id = ?").bind(vendaId).first();
  if (!v) return;
  const { results: ps } = await db.prepare("SELECT * FROM vendas_parcelas WHERE venda_id = ?").bind(vendaId).all();
  const valor = Number(v.valor_comissao) || 0;
  const mes = (v.data_venda || hojeSP()).slice(0, 7);
  if (!ps.length) {
    if (v.status === "ativa" && valor > 0)
      await db.prepare("INSERT INTO vendas_parcelas (venda_id, mes, valor, descricao) VALUES (?, ?, ?, ?)").bind(vendaId, mes, valor, DESC_AUTO).run();
    return;
  }
  const auto = ps.length === 1 && ps[0].descricao === DESC_AUTO && !ps[0].pago ? ps[0] : null;
  if (!auto) return;
  if (v.status !== "ativa" || valor <= 0) { await db.prepare("DELETE FROM vendas_parcelas WHERE id = ?").bind(auto.id).run(); return; }
  if (auto.valor !== valor) await db.prepare("UPDATE vendas_parcelas SET valor = ? WHERE id = ?").bind(valor, auto.id).run();
}
async function previsaoAutoTodas(db) {
  const { results } = await db.prepare(`SELECT v.id FROM vendas v WHERE (v.status = 'ativa' AND v.valor_comissao > 0
    AND NOT EXISTS (SELECT 1 FROM vendas_parcelas p WHERE p.venda_id = v.id))
    OR EXISTS (SELECT 1 FROM vendas_parcelas p WHERE p.venda_id = v.id AND p.descricao = ? AND p.pago = 0)`).bind(DESC_AUTO).all();
  for (const r of results) await previsaoAuto(db, r.id);
}

/* ---------- Cópia automática quando o lead fecha ---------- */
export async function copiarParaVendas(db, leadId) {
  await ensure(db);
  const l = await db.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
  if (!l) return null;
  const ja = await db.prepare("SELECT id FROM vendas WHERE lead_id = ?").bind(leadId).first();
  if (ja) {
    // voltou para "Venda fechada" depois de sair: reativa, sem mexer nos valores já lançados
    await db.prepare("UPDATE vendas SET status = 'ativa', updated_at = ? WHERE id = ? AND status <> 'ativa'").bind(now(), ja.id).run();
    return ja.id;
  }
  const r = await db.prepare(`INSERT INTO vendas (lead_id, empreendimento, nome, email, telefone, data_venda, unidade, valor_venda)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(leadId, l.empreendimento, l.nome, l.email, l.telefone, hojeSP(), l.unidade, l.valor ?? null).run();
  await previsaoAuto(db, r.meta.last_row_id);
  return r.meta.last_row_id;
}
// leads que já estavam em "Venda fechada" antes do CRM de vendas existir
async function sincronizar(db) {
  await ensure(db);
  const { results } = await db.prepare("SELECT l.id FROM leads l LEFT JOIN vendas v ON v.lead_id = l.id WHERE l.stage = 'venda' AND v.id IS NULL").all();
  for (const r of results) await copiarParaVendas(db, r.id);
}

/* ---------- Aniversários ---------- */
function proximoAniversario(an, hoje) {
  const m = String(an).match(/(\d{2})-(\d{2})$/);
  if (!m) return null;
  const [y] = hoje.split("-").map(Number);
  let d = `${y}-${m[1]}-${m[2]}`;
  if (m[1] === "02" && m[2] === "29" && !(y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0))) d = `${y}-02-28`;
  if (d < hoje) d = `${y + 1}-${m[1]}-${m[2] === "29" && m[1] === "02" ? "28" : m[2]}`;
  return d;
}
export async function aniversariantes(db, dias = 7) {
  await ensure(db);
  const hoje = hojeSP();
  const { results } = await db.prepare("SELECT id, nome, telefone, email, aniversario, empreendimento, status, corretor FROM vendas WHERE aniversario IS NOT NULL AND aniversario <> ''").all();
  const lim = new Date(new Date(hoje + "T12:00:00Z").getTime() + dias * 86400000).toISOString().slice(0, 10);
  return results.map((v) => {
    const prox = proximoAniversario(v.aniversario, hoje);
    const ano = /^\d{4}/.test(v.aniversario) ? Number(v.aniversario.slice(0, 4)) : null;
    return { ...v, proximo: prox, hoje: prox === hoje, idade: ano && prox ? Number(prox.slice(0, 4)) - ano : null };
  }).filter((v) => v.proximo && v.proximo <= lim).sort((a, b) => a.proximo.localeCompare(b.proximo));
}

/* ---------- API ---------- */
const CAMPOS = ["corretor", "empreendimento", "nome", "email", "telefone", "aniversario", "cpf", "endereco", "data_venda", "unidade", "valor_venda", "comissao_pct", "valor_comissao", "status", "observacoes", "pais", "representante", "canal", "regiao", "sexo", "profissao", "autonomos"];
function valores(b, atual = {}) {
  const row = {};
  for (const k of CAMPOS) {
    if (!(k in b)) continue;
    if (k === "valor_venda" || k === "valor_comissao") row[k] = money(b[k]);
    else if (k === "comissao_pct") row[k] = pct(b[k]);
    else if (k === "data_venda") row[k] = dataISO(b[k]);
    else if (k === "aniversario") row[k] = aniv(b[k]);
    else if (k === "status") row[k] = ["ativa", "distratada"].includes(b[k]) ? b[k] : "ativa";
    else if (k === "corretor") row[k] = CORRETORES[b[k]] ? b[k] : null;
    else if (k === "autonomos") row[k] = autonomos(b[k]);
    else row[k] = clean(b[k], k === "observacoes" || k === "endereco" ? 2000 : k === "representante" ? 500 : 160);
  }
  // comissão calculada pelo percentual quando o valor não foi informado
  // (ou o campo veio vazio); usa o valor de venda novo ou o que já estava salvo
  const venda = "valor_venda" in row ? row.valor_venda : atual.valor_venda;
  const p = "comissao_pct" in row ? row.comissao_pct : atual.comissao_pct;
  const vazio = !("valor_comissao" in b) || row.valor_comissao == null;
  if (vazio && p != null && venda != null && ("comissao_pct" in row || "valor_venda" in row)) row.valor_comissao = Math.round(venda * p) / 100;
  return row;
}
// outros autônomos do PV (para o relatório de comissões): [{nome, bruto, liquido, venc:[{data, valor}]}]
// valores em venc já são o líquido de cada um; venc com data até hoje conta como recebido
function autonomos(v) {
  if (v == null || v === "") return null;
  let a = v;
  if (typeof a === "string") { try { a = JSON.parse(a); } catch { return null; } }
  if (!Array.isArray(a)) return null;
  const out = a.slice(0, 20).map((x) => ({
    nome: clean(x && x.nome, 80), bruto: money(x && x.bruto), liquido: money(x && x.liquido),
    venc: (Array.isArray(x && x.venc) ? x.venc : []).slice(0, 24).map((p) => ({ data: dataISO(p && p.data), valor: money(p && p.valor) })).filter((p) => p.data && p.valor != null)
  })).filter((x) => x.nome);
  return out.length ? JSON.stringify(out) : null;
}
async function obter(db, id) {
  const v = await db.prepare("SELECT * FROM vendas WHERE id = ?").bind(id).first();
  if (!v) return null;
  const { results } = await db.prepare("SELECT * FROM vendas_parcelas WHERE venda_id = ? ORDER BY mes, id").bind(id).all();
  return { ...v, parcelas: results };
}

export async function handleVendas(parts, m, request, env, readBody, json) {
  const db = env.DB;
  await ensure(db);
  // /api/vendas, /api/vendas/:id, /api/vendas/:id/parcelas, /api/vendas/parcelas/:id, /api/vendas/aniversarios
  if (parts.length === 1 && m === "GET") {
    await sincronizar(db);
    await previsaoAutoTodas(db);
    const { results: vendas } = await db.prepare("SELECT * FROM vendas ORDER BY data_venda DESC, id DESC").all();
    const { results: parcelas } = await db.prepare("SELECT * FROM vendas_parcelas ORDER BY mes, id").all();
    const porVenda = {};
    parcelas.forEach((p) => (porVenda[p.venda_id] = porVenda[p.venda_id] || []).push(p));
    return json({ ok: true, hoje: hojeSP(), vendas: vendas.map((v) => ({ ...v, parcelas: porVenda[v.id] || [] })), aniversarios: await aniversariantes(db, 30),
      corretores: Object.entries(CORRETORES).map(([id, c]) => ({ id, nome: c.nome, whatsapp: !!env[c.chave] })), email_aviso: !!env.AVISO_EMAIL });
  }
  if (parts[1] === "aniversarios" && m === "GET") return json({ ok: true, hoje: hojeSP(), aniversarios: await aniversariantes(db, 7) });
  // botão "Testar avisos": manda uma mensagem de teste por cada canal configurado
  if (parts[1] === "avisos" && parts[2] === "testar" && m === "POST") return json({ ok: true, ...(await testarAvisos(env)) });
  // reenvia hoje (mesmo se já enviado) — para conferir depois de configurar
  if (parts[1] === "avisos" && parts[2] === "agora" && m === "POST") return json({ ok: true, ...(await avisosAniversario(env, { forcar: true })) });
  if (parts.length === 1 && m === "POST") {
    const b = await readBody(request);
    const row = valores(b);
    if (!row.nome) return json({ ok: false, error: "Informe o nome do cliente." }, 400);
    row.data_venda = row.data_venda || hojeSP();
    const cols = Object.keys(row);
    const r = await db.prepare(`INSERT INTO vendas (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row[c])).run();
    await previsaoAuto(db, r.meta.last_row_id);
    return json({ ok: true, venda: await obter(db, r.meta.last_row_id) }, 201);
  }
  if (parts[1] === "parcelas") {
    const pid = Number(parts[2]);
    if (!Number.isInteger(pid) || pid <= 0) return json({ ok: false, error: "ID inválido." }, 400);
    const p = await db.prepare("SELECT * FROM vendas_parcelas WHERE id = ?").bind(pid).first();
    if (!p) return json({ ok: false, error: "Parcela não encontrada." }, 404);
    if (m === "DELETE") { await db.prepare("DELETE FROM vendas_parcelas WHERE id = ?").bind(pid).run(); return json({ ok: true, venda: await obter(db, p.venda_id) }); }
    if (m === "PATCH") {
      const b = await readBody(request);
      const sets = [], vals = [];
      if ("mes" in b) { const x = mesISO(b.mes); if (!x) return json({ ok: false, error: "Mês inválido." }, 400); sets.push("mes = ?"); vals.push(x); }
      if ("valor" in b) { const x = money(b.valor); if (x == null) return json({ ok: false, error: "Valor inválido." }, 400); sets.push("valor = ?"); vals.push(x);
        if (p.descricao === DESC_AUTO && !("descricao" in b)) { sets.push("descricao = ?"); vals.push("Comissão"); } }
      if ("descricao" in b) { sets.push("descricao = ?"); vals.push(clean(b.descricao, 160)); }
      if ("pago" in b) { const pg = b.pago === true || b.pago === 1 || b.pago === "1" || b.pago === "true"; sets.push("pago = ?", "pago_em = ?"); vals.push(pg ? 1 : 0, pg ? (dataISO(b.pago_em) || hojeSP()) : null); }
      if (!sets.length) return json({ ok: false, error: "Nada para atualizar." }, 400);
      await db.prepare(`UPDATE vendas_parcelas SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, pid).run();
      return json({ ok: true, venda: await obter(db, p.venda_id) });
    }
    return json({ ok: false, error: "Método não permitido." }, 405);
  }
  const id = Number(parts[1]);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "ID inválido." }, 400);
  const v = await obter(db, id);
  if (!v) return json({ ok: false, error: "Venda não encontrada." }, 404);
  if (parts.length === 2 && m === "GET") return json({ ok: true, venda: v });
  if (parts.length === 2 && m === "PATCH") {
    const row = valores(await readBody(request), v);
    const keys = Object.keys(row);
    if (keys.length) await db.prepare(`UPDATE vendas SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`).bind(...keys.map((k) => row[k]), now(), id).run();
    await previsaoAuto(db, id);
    return json({ ok: true, venda: await obter(db, id) });
  }
  if (parts.length === 2 && m === "DELETE") {
    await db.batch([db.prepare("DELETE FROM vendas_parcelas WHERE venda_id = ?").bind(id), db.prepare("DELETE FROM vendas WHERE id = ?").bind(id)]);
    return json({ ok: true });
  }
  // parcelas: uma só ({mes, valor, descricao}) ou várias de uma vez ({total, vezes, primeiro_mes})
  if (parts[2] === "parcelas" && m === "POST") {
    const b = await readBody(request);
    const lista = [];
    if (b.vezes) {
      const vezes = Math.min(Math.max(parseInt(b.vezes, 10) || 1, 1), 120);
      const total = money(b.total ?? v.valor_comissao);
      const ini = mesISO(b.primeiro_mes);
      if (total == null || total <= 0) return json({ ok: false, error: "Informe o total a dividir (ou preencha o valor da comissão)." }, 400);
      if (!ini) return json({ ok: false, error: "Informe o mês da primeira parcela." }, 400);
      const cada = Math.floor(total * 100 / vezes) / 100;
      let [y, mo] = ini.split("-").map(Number);
      for (let i = 0; i < vezes; i++) {
        const valor = i === vezes - 1 ? Math.round((total - cada * (vezes - 1)) * 100) / 100 : cada;
        lista.push({ mes: `${y}-${String(mo).padStart(2, "0")}`, valor, descricao: vezes > 1 ? `Comissão ${i + 1}/${vezes}` : "Comissão" });
        mo++; if (mo > 12) { mo = 1; y++; }
      }
    } else {
      const mes = mesISO(b.mes), valor = money(b.valor);
      if (!mes) return json({ ok: false, error: "Informe o mês previsto." }, 400);
      if (valor == null || valor <= 0) return json({ ok: false, error: "Informe o valor." }, 400);
      lista.push({ mes, valor, descricao: clean(b.descricao, 160) });
    }
    // parcelas lançadas à mão substituem a parcela automática (não soma duas vezes)
    await db.prepare("DELETE FROM vendas_parcelas WHERE venda_id = ? AND descricao = ? AND pago = 0").bind(id, DESC_AUTO).run();
    await db.batch(lista.map((p) => db.prepare("INSERT INTO vendas_parcelas (venda_id, mes, valor, descricao) VALUES (?, ?, ?, ?)").bind(id, p.mes, p.valor, p.descricao)));
    return json({ ok: true, venda: await obter(db, id) }, 201);
  }
  return json({ ok: false, error: "Método não permitido." }, 405);
}

/* ---------- Avisos de aniversário (WhatsApp do corretor + e-mail) ---------- */
const primeiro = (n) => String(n || "").trim().split(/\s+/)[0];
function waLink(tel, msg) { let d = String(tel || "").replace(/\D/g, ""); if (d.length <= 11) d = "55" + d; return `https://wa.me/${d}?text=${encodeURIComponent(msg)}`; }
const msgCliente = (a) => `Olá, ${primeiro(a.nome)}! Feliz aniversário! 🎉 Desejo um novo ano cheio de saúde, alegrias e conquistas. Um grande abraço!`;
async function whatsapp(env, corretorId, texto) {
  const c = CORRETORES[corretorId];
  if (!c) return { ok: false, motivo: "sem corretor" };
  const chave = env[c.chave];
  if (!chave) return { ok: false, motivo: `falta o Secret ${c.chave}` };
  const url = `${env.CALLMEBOT_URL || "https://api.callmebot.com"}/whatsapp.php?phone=${c.telefone}&text=${encodeURIComponent(texto)}&apikey=${encodeURIComponent(chave)}`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const t = await r.text();
    return r.ok && !/error|invalid|not/i.test(t.slice(0, 300)) ? { ok: true } : { ok: false, motivo: `CallMeBot: ${t.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160)}` };
  } catch (err) { return { ok: false, motivo: err.message }; }
}
async function email(env, assunto, html, texto) {
  if (!env.AVISO_EMAIL) return { ok: false, motivo: "falta configurar o e-mail (binding AVISO_EMAIL)" };
  try {
    await env.AVISO_EMAIL.send({ from: env.AVISO_EMAIL_DE || "crm@lancamentobarra.com.br", to: env.AVISO_EMAIL_PARA || "jansenbodas@gmail.com", subject: assunto, html, text: texto });
    return { ok: true };
  } catch (err) { return { ok: false, motivo: err.message }; }
}
const escH = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export async function avisosAniversario(env, { forcar = false } = {}) {
  const db = env.DB;
  await ensure(db);
  await db.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
  const hoje = hojeSP();
  const lista = (await aniversariantes(db, 0)).filter((a) => a.hoje && a.status !== "distratada");
  try {
    const { results: emps } = await db.prepare("SELECT slug, nome FROM empreendimentos").all();
    const nomes = Object.fromEntries(emps.map((e) => [e.slug, e.nome]));
    lista.forEach((a) => { if (a.empreendimento && nomes[a.empreendimento]) a.empreendimento = nomes[a.empreendimento]; });
  } catch {}
  const relatorio = { hoje, aniversariantes: lista.length, whatsapp: [], email: null };
  const novos = [];
  for (const a of lista) {
    const chave = `aniv_aviso_${hoje}_${a.id}`;
    if (!forcar && await db.prepare("SELECT 1 FROM config WHERE chave = ?").bind(chave).first()) continue;
    novos.push(a);
    const c = CORRETORES[a.corretor];
    const texto = `🎂 Hoje é aniversário de ${a.nome}${a.idade ? ` (${a.idade} anos)` : ""}, cliente${a.empreendimento ? ` do ${a.empreendimento}` : ""}.\n` +
      (a.telefone ? `Mande os parabéns: ${waLink(a.telefone, msgCliente(a))}` : "Sem telefone cadastrado.");
    const r = await whatsapp(env, a.corretor, texto);
    relatorio.whatsapp.push({ cliente: a.nome, corretor: c ? c.nome : "sem corretor definido", ...r });
    await db.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES (?, ?, ?) ON CONFLICT(chave) DO UPDATE SET valor = excluded.valor, atualizado_em = excluded.atualizado_em")
      .bind(chave, JSON.stringify(r), Date.now()).run();
  }
  if (novos.length) {
    const linhas = novos.map((a) => {
      const c = CORRETORES[a.corretor];
      return { a, c, link: a.telefone ? waLink(a.telefone, msgCliente(a)) : null };
    });
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222"><h2 style="color:#123d24">🎂 Aniversário de cliente hoje</h2>` +
      linhas.map(({ a, c, link }) => `<p style="margin:0 0 14px"><b>${escH(a.nome)}</b>${a.idade ? ` (${a.idade} anos)` : ""}<br>` +
        `Empreendimento: ${escH(a.empreendimento || "—")} · Corretor(a): ${escH(c ? c.nome : "não definido")}<br>` +
        `Telefone: ${escH(a.telefone || "—")}${a.email ? ` · E-mail: ${escH(a.email)}` : ""}<br>` +
        (link ? `<a href="${link}" style="display:inline-block;margin-top:6px;background:#25d366;color:#053b1f;padding:8px 14px;border-radius:20px;text-decoration:none;font-weight:bold">Mandar parabéns no WhatsApp</a>` : "") + `</p>`).join("") +
      `<p style="color:#666;font-size:13px">Enviado pelo CRM · <a href="https://crm.lancamentobarra.com.br/vendas">abrir Negócios fechados</a></p></div>`;
    const texto = linhas.map(({ a, c, link }) => `${a.nome}${a.idade ? ` (${a.idade} anos)` : ""} · ${a.empreendimento || "—"} · corretor(a): ${c ? c.nome : "não definido"} · ${a.telefone || "sem telefone"}${link ? `\n${link}` : ""}`).join("\n\n");
    relatorio.email = await email(env, `🎂 Aniversário hoje: ${novos.map((a) => primeiro(a.nome)).join(", ")}`, html, texto);
  }
  return relatorio;
}

export async function testarAvisos(env) {
  const out = { email: null, whatsapp: {} };
  out.email = await email(env, "Teste do CRM: avisos de aniversário", "<p>Se você recebeu este e-mail, os avisos de aniversário do CRM estão funcionando. ✅</p>", "Se você recebeu este e-mail, os avisos de aniversário do CRM estão funcionando.");
  for (const id of Object.keys(CORRETORES)) out.whatsapp[CORRETORES[id].nome] = await whatsapp(env, id, "✅ Teste do CRM: os avisos de aniversário de clientes vão chegar aqui.");
  return out;
}
