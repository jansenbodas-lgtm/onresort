// CRM de negócios fechados (/vendas)
// - Quando um lead vai para "Venda fechada", ele é copiado para cá (uma venda por lead).
// - Valores (venda, comissão, parcelas) ficam SÓ aqui: nada disso é enviado ao Google nem à Meta.
// - Previsão de recebimento: parcelas da comissão por mês (YYYY-MM), marcadas como recebidas.
// - Aniversários: lista de quem faz aniversário hoje e nos próximos dias (para mandar mensagem).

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
  const { results } = await db.prepare("SELECT id, nome, telefone, email, aniversario, empreendimento, status FROM vendas WHERE aniversario IS NOT NULL AND aniversario <> ''").all();
  const lim = new Date(new Date(hoje + "T12:00:00Z").getTime() + dias * 86400000).toISOString().slice(0, 10);
  return results.map((v) => {
    const prox = proximoAniversario(v.aniversario, hoje);
    const ano = /^\d{4}/.test(v.aniversario) ? Number(v.aniversario.slice(0, 4)) : null;
    return { ...v, proximo: prox, hoje: prox === hoje, idade: ano && prox ? Number(prox.slice(0, 4)) - ano : null };
  }).filter((v) => v.proximo && v.proximo <= lim).sort((a, b) => a.proximo.localeCompare(b.proximo));
}

/* ---------- API ---------- */
const CAMPOS = ["empreendimento", "nome", "email", "telefone", "aniversario", "cpf", "endereco", "data_venda", "unidade", "valor_venda", "comissao_pct", "valor_comissao", "status", "observacoes"];
function valores(b, atual = {}) {
  const row = {};
  for (const k of CAMPOS) {
    if (!(k in b)) continue;
    if (k === "valor_venda" || k === "valor_comissao") row[k] = money(b[k]);
    else if (k === "comissao_pct") row[k] = pct(b[k]);
    else if (k === "data_venda") row[k] = dataISO(b[k]);
    else if (k === "aniversario") row[k] = aniv(b[k]);
    else if (k === "status") row[k] = ["ativa", "distratada"].includes(b[k]) ? b[k] : "ativa";
    else row[k] = clean(b[k], k === "observacoes" || k === "endereco" ? 2000 : 160);
  }
  // comissão calculada pelo percentual quando o valor não foi informado
  // (ou o campo veio vazio); usa o valor de venda novo ou o que já estava salvo
  const venda = "valor_venda" in row ? row.valor_venda : atual.valor_venda;
  const p = "comissao_pct" in row ? row.comissao_pct : atual.comissao_pct;
  const vazio = !("valor_comissao" in b) || row.valor_comissao == null;
  if (vazio && p != null && venda != null && ("comissao_pct" in row || "valor_venda" in row)) row.valor_comissao = Math.round(venda * p) / 100;
  return row;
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
    const { results: vendas } = await db.prepare("SELECT * FROM vendas ORDER BY data_venda DESC, id DESC").all();
    const { results: parcelas } = await db.prepare("SELECT * FROM vendas_parcelas ORDER BY mes, id").all();
    const porVenda = {};
    parcelas.forEach((p) => (porVenda[p.venda_id] = porVenda[p.venda_id] || []).push(p));
    return json({ ok: true, hoje: hojeSP(), vendas: vendas.map((v) => ({ ...v, parcelas: porVenda[v.id] || [] })), aniversarios: await aniversariantes(db, 30) });
  }
  if (parts[1] === "aniversarios" && m === "GET") return json({ ok: true, hoje: hojeSP(), aniversarios: await aniversariantes(db, 7) });
  if (parts.length === 1 && m === "POST") {
    const b = await readBody(request);
    const row = valores(b);
    if (!row.nome) return json({ ok: false, error: "Informe o nome do cliente." }, 400);
    row.data_venda = row.data_venda || hojeSP();
    const cols = Object.keys(row);
    const r = await db.prepare(`INSERT INTO vendas (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...cols.map((c) => row[c])).run();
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
      if ("valor" in b) { const x = money(b.valor); if (x == null) return json({ ok: false, error: "Valor inválido." }, 400); sets.push("valor = ?"); vals.push(x); }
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
    await db.batch(lista.map((p) => db.prepare("INSERT INTO vendas_parcelas (venda_id, mes, valor, descricao) VALUES (?, ?, ?, ?)").bind(id, p.mes, p.valor, p.descricao)));
    return json({ ok: true, venda: await obter(db, id) }, 201);
  }
  return json({ ok: false, error: "Método não permitido." }, 405);
}
