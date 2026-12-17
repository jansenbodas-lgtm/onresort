// Campanhas antigas (/antigos): leads do CRM antigo (CRM-RAFAEL-CARLA.html, Firebase).
// Ficam SEPARADOS do CRM principal: tabelas próprias, fora do quadro, dos contadores,
// dos relatórios Meta/Google, dos CSVs e de qualquer envio de conversão (Google Ads / Meta Ads).
// Este módulo não importa nada de google.js nem meta.js, de propósito.

export const ETAPAS_ANTIGAS = ["novo", "qualificando", "morno", "quente", "proposta", "fechado", "adormecido", "descartado"];
export const NOME_ETAPA = { novo: "Novo", qualificando: "Em Radar", morno: "Visita Agendada", quente: "Visitou", proposta: "Em Negociação", fechado: "Contrato Assinado", adormecido: "Adormecido", descartado: "Descartado" };
const USUARIOS = ["rafael", "carla"];
const CAMPOS = ["nome", "tel", "email", "origem", "parceiro", "usuario", "estagio", "produto", "orcamento", "followup", "followup_time"];

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS antigos (id INTEGER PRIMARY KEY AUTOINCREMENT, fb_id TEXT UNIQUE, nome TEXT NOT NULL, tel TEXT, tel_digitos TEXT,
    email TEXT, origem TEXT, parceiro TEXT, usuario TEXT, estagio TEXT NOT NULL DEFAULT 'novo', produto TEXT, orcamento TEXT,
    followup TEXT, followup_time TEXT, captado_em TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))`,
  `CREATE TABLE IF NOT EXISTS antigos_hist (id INTEGER PRIMARY KEY AUTOINCREMENT, antigo_id INTEGER NOT NULL, data TEXT NOT NULL,
    tipo TEXT NOT NULL DEFAULT 'nota', texto TEXT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_antigos_hist ON antigos_hist(antigo_id)`
];
let ok = false;
async function ensure(db) {
  if (ok) return;
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  ok = true;
}
const now = () => new Date().toISOString();
const clean = (v, max = 300) => (v == null ? null : String(v).trim().slice(0, max) || null);
const digitos = (t) => String(t || "").replace(/\D/g, "");
// chave de comparação de telefone: últimos 8 dígitos (ignora DDI, DDD e o 9 extra)
const chaveTel = (t) => { const d = digitos(t); return d.length >= 8 ? d.slice(-8) : null; };
const dataISO = (v) => { const s = clean(v, 10); return s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; };
const hora = (v) => { const s = clean(v, 5); return s && /^\d{2}:\d{2}$/.test(s) ? s : null; };

function valores(b) {
  const row = {};
  for (const k of CAMPOS) {
    if (!(k in b)) continue;
    if (k === "estagio") { if (!ETAPAS_ANTIGAS.includes(b[k])) throw new Error("Etapa inválida."); row[k] = b[k]; }
    else if (k === "usuario") row[k] = USUARIOS.includes(b[k]) ? b[k] : "rafael";
    else if (k === "followup") row[k] = dataISO(b[k]);
    else if (k === "followup_time") row[k] = hora(b[k]);
    else if (k === "nome") { row[k] = clean(b[k], 160); if (!row[k]) throw new Error("Informe o nome."); }
    else row[k] = clean(b[k], 300);
  }
  if ("tel" in row) row.tel_digitos = digitos(row.tel) || null;
  return row;
}
async function obter(db, id) {
  const l = await db.prepare("SELECT * FROM antigos WHERE id = ?").bind(id).first();
  if (!l) return null;
  const { results } = await db.prepare("SELECT * FROM antigos_hist WHERE antigo_id = ? ORDER BY data, id").bind(id).all();
  return { ...l, historico: results };
}

/* Importação única do Firebase: recebe os documentos da coleção "leads" do CRM antigo.
   Não duplica: pula quem já foi importado, quem já está no CRM principal pelo telefone e
   junta num lead só os cadastros repetidos do CRM antigo (mesmo telefone e mesmo nome). */
const normNome = (n) => String(n || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase().replace(/\s+/g, " ");
async function importar(db, docs) {
  const { results: principais } = await db.prepare("SELECT id, nome, telefone, telefone_digitos FROM leads").all();
  const noPrincipal = new Map();
  principais.forEach((l) => { const k = chaveTel(l.telefone_digitos || l.telefone); if (k) noPrincipal.set(k, l); });
  const { results: jaAqui } = await db.prepare("SELECT id, fb_id, nome, tel_digitos FROM antigos").all();
  const fbs = new Set(jaAqui.map((l) => l.fb_id));
  const pessoa = (tel, nome) => { const k = chaveTel(tel); return k ? k + "|" + normNome(nome) : null; };
  const pessoasAqui = new Set(jaAqui.map((l) => pessoa(l.tel_digitos, l.nome)).filter(Boolean));
  const res = { importados: 0, ja_importados: 0, mesclados: [], no_crm_principal: [] };
  // agrupa cadastros repetidos; fica o mais recente (empate: o que tem mais histórico)
  const grupos = new Map();
  for (const d of docs.slice(0, 2000)) {
    if (!clean(d.id, 80) || !clean(d.nome, 160)) continue;
    const g = pessoa(d.tel, d.nome) || "id|" + d.id;
    (grupos.get(g) || grupos.set(g, []).get(g)).push(d);
  }
  for (const [g, lista] of grupos) {
    lista.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0) || ((b.history || []).length - (a.history || []).length));
    const d = lista[0], outros = lista.slice(1);
    if (lista.some((x) => fbs.has(String(x.id))) || pessoasAqui.has(g)) { res.ja_importados += lista.length; continue; }
    const k = chaveTel(d.tel);
    if (k && noPrincipal.has(k)) { res.no_crm_principal.push({ nome: d.nome, tel: d.tel, lead_principal: noPrincipal.get(k).id }); continue; }
    const criado = Number(d.createdAt) || null;
    // mesma regra do CRM antigo: sem data de entrada ou antes de 2023 → Adormecido (menos Contrato Assinado/Descartado)
    let est = ETAPAS_ANTIGAS.includes(d.estagio) ? d.estagio : "novo";
    if ((!criado || criado < 1672531200000) && est !== "fechado" && est !== "descartado") est = "adormecido";
    const captado = criado ? new Date(criado).toISOString() : null;
    const row = valores({ nome: d.nome, tel: d.tel, email: d.email, origem: d.origem, parceiro: d.parceiro, usuario: d.usuario, estagio: est,
      produto: d.produto || (outros.find((o) => o.produto) || {}).produto, orcamento: d.orcamento, followup: d.followup, followup_time: d.followupTime });
    const cols = [...Object.keys(row), "fb_id", "captado_em", "created_at"];
    const vals = [...Object.values(row), String(d.id), captado, captado || now()];
    const r = await db.prepare(`INSERT INTO antigos (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...vals).run();
    const id = r.meta.last_row_id;
    const hist = [];
    lista.forEach((x) => (Array.isArray(x.history) ? x.history : []).forEach((h) => { if (h && clean(h.text, 4000)) hist.push([clean(h.date, 40) || captado || now(), clean(h.text, 4000)]); }));
    const ops = hist.map((h) => db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'nota', ?)").bind(id, h[0], h[1]));
    let txt = "Importado do CRM antigo (Firebase)";
    if (outros.length) {
      txt += ". Estava cadastrado " + lista.length + " vezes com o mesmo telefone; os cadastros foram juntados aqui com todas as notas. Os outros cadastros: " +
        outros.map((o) => [NOME_ETAPA[o.estagio] || o.estagio, o.produto, o.origem].filter(Boolean).join(", ")).join(" | ");
      res.mesclados.push({ nome: d.nome, tel: d.tel, cadastros: lista.length });
    }
    ops.push(db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'sistema', ?)").bind(id, now(), txt));
    await db.batch(ops);
    res.importados++;
  }
  return res;
}

export async function handleAntigos(parts, m, request, env, readBody, json) {
  const db = env.DB;
  await ensure(db);
  // /api/antigos (GET lista, POST novo lead), /api/antigos/importar, /api/antigos/:id, /api/antigos/:id/notas
  if (parts.length === 1 && m === "GET") {
    const { results: leads } = await db.prepare("SELECT * FROM antigos ORDER BY captado_em DESC, id DESC").all();
    const { results: hist } = await db.prepare("SELECT * FROM antigos_hist ORDER BY data, id").all();
    const por = {};
    hist.forEach((h) => (por[h.antigo_id] = por[h.antigo_id] || []).push(h));
    return json({ ok: true, etapas: ETAPAS_ANTIGAS.map((s) => ({ id: s, nome: NOME_ETAPA[s] })), leads: leads.map((l) => ({ ...l, historico: por[l.id] || [] })) });
  }
  if (parts.length === 1 && m === "POST") {
    const b = await readBody(request);
    let row;
    try { row = valores({ estagio: "novo", usuario: "rafael", ...b, nome: b.nome }); } catch (e) { return json({ ok: false, error: e.message }, 400); }
    if (!row.followup) row.followup_time = null;
    // avisa se o telefone já existe aqui ou no CRM principal; "forcar" cadastra mesmo assim
    const k = chaveTel(row.tel);
    if (!k) return json({ ok: false, error: "Informe o telefone com DDD." }, 400);
    if (!b.forcar) {
      const aqui = await db.prepare("SELECT id, nome, estagio FROM antigos WHERE substr(tel_digitos, -8) = ? LIMIT 1").bind(k).first();
      if (aqui) return json({ ok: false, duplicado: true, error: `Este telefone já está em Campanhas antigas: ${aqui.nome} (${NOME_ETAPA[aqui.estagio] || aqui.estagio}).` }, 409);
      const { results: principais } = await db.prepare("SELECT nome, telefone, telefone_digitos FROM leads").all();
      const la = principais.find((l) => chaveTel(l.telefone_digitos || l.telefone) === k);
      if (la) return json({ ok: false, duplicado: true, error: `Este telefone já está no CRM de campanhas novas: ${la.nome}.` }, 409);
    }
    const t = now(), nota = clean(b.nota, 4000);
    const cols = [...Object.keys(row), "captado_em", "created_at", "updated_at"];
    const r = await db.prepare(`INSERT INTO antigos (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`).bind(...Object.values(row), t, t, t).run();
    const novo = r.meta.last_row_id;
    const ops = [db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'sistema', ?)").bind(novo, t, "Lead cadastrado manualmente")];
    if (nota) ops.push(db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'nota', ?)").bind(novo, t, nota));
    await db.batch(ops);
    return json({ ok: true, lead: await obter(db, novo) }, 201);
  }
  if (parts[1] === "importar" && m === "POST") {
    const b = await readBody(request);
    if (!Array.isArray(b.leads)) return json({ ok: false, error: "Envie { leads: [...] }." }, 400);
    return json({ ok: true, ...(await importar(db, b.leads)) });
  }
  const id = Number(parts[1]);
  if (!Number.isInteger(id) || id <= 0) return json({ ok: false, error: "ID inválido." }, 400);
  const atual = await db.prepare("SELECT * FROM antigos WHERE id = ?").bind(id).first();
  if (!atual) return json({ ok: false, error: "Lead não encontrado." }, 404);
  if (parts.length === 2 && m === "GET") return json({ ok: true, lead: await obter(db, id) });
  if (parts.length === 2 && m === "PATCH") {
    const b = await readBody(request);
    let row;
    try { row = valores(b); } catch (e) { return json({ ok: false, error: e.message }, 400); }
    const ks = Object.keys(row).filter((k) => row[k] !== atual[k]);
    if (!ks.length) return json({ ok: true, lead: await obter(db, id) });
    const ops = [db.prepare(`UPDATE antigos SET ${ks.map((k) => k + " = ?").join(", ")}, updated_at = ? WHERE id = ?`).bind(...ks.map((k) => row[k]), now(), id)];
    // só registra no histórico do próprio lead; nenhum evento vai para Google Ads ou Meta Ads
    if (ks.includes("estagio")) ops.push(db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'etapa', ?)").bind(id, now(), `Etapa: ${NOME_ETAPA[atual.estagio] || atual.estagio} → ${NOME_ETAPA[row.estagio]}`));
    if (ks.includes("usuario")) ops.push(db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'sistema', ?)").bind(id, now(), `Responsável: ${row.usuario === "carla" ? "Carla" : "Rafael"}`));
    if (ks.includes("followup") && row.followup) ops.push(db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'sistema', ?)").bind(id, now(), `Follow-up agendado para ${row.followup.split("-").reverse().join("/")}${row.followup_time || atual.followup_time ? " às " + (row.followup_time || atual.followup_time) : ""}`));
    await db.batch(ops);
    return json({ ok: true, lead: await obter(db, id) });
  }
  if (parts[2] === "notas" && m === "POST") {
    const b = await readBody(request);
    const t = clean(b.texto, 4000);
    if (!t) return json({ ok: false, error: "Escreva a nota." }, 400);
    await db.batch([
      db.prepare("INSERT INTO antigos_hist (antigo_id, data, tipo, texto) VALUES (?, ?, 'nota', ?)").bind(id, now(), t),
      db.prepare("UPDATE antigos SET updated_at = ? WHERE id = ?").bind(now(), id)
    ]);
    return json({ ok: true, lead: await obter(db, id) }, 201);
  }
  return json({ ok: false, error: "Rota não encontrada." }, 404);
}
