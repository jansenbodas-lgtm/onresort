// Follow-up dos leads
// - O corretor escreve nas Observações do lead a data do primeiro contato (ex.: "Primeiro contato 10/12").
// - 1º follow-up: 2 dias depois dessa data. 2º follow-up: 3 dias depois do 1º (5 dias depois do contato).
// - Cada aviso some quando é marcado como feito (botão "Feito") ou quando uma ligação, WhatsApp, e-mail ou
//   visita é registrada no histórico do lead a partir do dia do aviso.
// - Leads em "Venda fechada", "Sem interesse" ou "Perdido" não geram aviso.
// - Avisos: na tela do CRM (botão "🔔 Follow-up") e por e-mail todo dia às 8h (Brasília), junto com os de aniversário.

export const DIAS_FOLLOWUP = [2, 3]; // 1º: +2 dias do contato; 2º: +3 dias depois do 1º
const FECHADOS = ["venda", "sem_interesse", "perdido"];
const CONTATOS = ["ligacao", "whatsapp", "email", "visita"];

const hojeSP = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
const somaDias = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const diaSP = (ts) => { const d = new Date(ts); return isNaN(d) ? null : new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(d); };

// data do primeiro contato escrita nas observações: dd/mm, dd/mm/aa ou dd/mm/aaaa (também com ponto ou hífen).
// Se houver mais de uma data, usa a que vem depois da palavra "contato"; se não, a primeira do texto.
export function dataContato(obs, hoje = hojeSP()) {
  const txt = String(obs || "");
  if (!txt) return null;
  const re = /(?:^|[^\d])(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{4}|\d{2}))?(?!\d)/g;
  const achadas = [];
  let m;
  while ((m = re.exec(txt))) {
    const d = +m[1], mo = +m[2];
    if (d < 1 || d > 31 || mo < 1 || mo > 12) continue;
    if (/^\s*(quartos?|qtos?|su[ií]tes?|vagas?|dorm|banheiros?|salas?|lofts?)/i.test(txt.slice(m.index + m[0].length))) continue; // "2/3 quartos" não é data
    let y = m[3] ? +m[3] : +hoje.slice(0, 4);
    if (m[3] && m[3].length === 2) y += 2000;
    let iso = `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    const t = Date.parse(iso + "T12:00:00Z");
    if (isNaN(t) || new Date(t).getUTCDate() !== d) continue; // 31/02 etc.
    // sem ano e no futuro (ex.: escreveu 28/12 em janeiro): é do ano passado
    if (!m[3] && iso > somaDias(hoje, 1)) iso = `${y - 1}${iso.slice(4)}`;
    achadas.push({ iso, pos: m.index });
  }
  if (!achadas.length) return null;
  const k = txt.toLowerCase().indexOf("contato");
  const depois = k > -1 ? achadas.find((a) => a.pos >= k) : null;
  return (depois || achadas[0]).iso;
}

let colunasOk = false;
export async function ensureFollowup(db) {
  if (colunasOk) return;
  for (const c of ["followup1_ok TEXT", "followup2_ok TEXT"]) { try { await db.prepare(`ALTER TABLE leads ADD COLUMN ${c}`).run(); } catch {} }
  colunasOk = true;
}

// situação do follow-up de um lead (ultimoContato = último dia com ligação/WhatsApp/e-mail/visita no histórico)
export function situacao(l, ultimoContato, hoje = hojeSP()) {
  const contato = dataContato(l.observacoes, hoje);
  if (!contato) return { contato: null };
  const v1 = somaDias(contato, DIAS_FOLLOWUP[0]), v2 = somaDias(v1, DIAS_FOLLOWUP[1]);
  // "feito" vale para o vencimento atual (se a data do contato mudar, os avisos voltam a contar)
  const ok1 = l.followup1_ok === v1 || (ultimoContato && ultimoContato >= v1);
  const ok2 = l.followup2_ok === v2 || (ultimoContato && ultimoContato >= v2);
  const base = { contato, vence1: v1, vence2: v2, feito1: !!ok1, feito2: !!ok2 };
  if (FECHADOS.includes(l.stage)) return { ...base, pendente: null };
  const n = !ok1 ? 1 : !ok2 ? 2 : 0;
  if (!n) return { ...base, pendente: null };
  const vence = n === 1 ? v1 : v2;
  return { ...base, pendente: { n, vence, status: vence < hoje ? "atrasado" : vence === hoje ? "hoje" : "proximo" } };
}

async function ultimosContatos(db, ids) {
  const out = {};
  if (!ids.length) return out;
  const { results } = await db.prepare(`SELECT lead_id, MAX(created_at) ult FROM atividades WHERE tipo IN (${CONTATOS.map(() => "?").join(",")})
    AND lead_id IN (${ids.map(() => "?").join(",")}) GROUP BY lead_id`).bind(...CONTATOS, ...ids).all();
  results.forEach((r) => (out[r.lead_id] = diaSP(r.ult)));
  return out;
}

// todos os follow-ups pendentes (atrasados, de hoje e dos próximos dias)
export async function listarFollowups(db) {
  await ensureFollowup(db);
  const hoje = hojeSP();
  const { results: leads } = await db.prepare(`SELECT id, nome, telefone, empreendimento, stage, observacoes, followup1_ok, followup2_ok FROM leads
    WHERE observacoes IS NOT NULL AND observacoes <> '' AND stage NOT IN ('venda','sem_interesse','perdido')`).all();
  const comData = leads.filter((l) => dataContato(l.observacoes, hoje));
  const ult = await ultimosContatos(db, comData.map((l) => l.id));
  const itens = [];
  for (const l of comData) {
    const s = situacao(l, ult[l.id], hoje);
    if (s.pendente) itens.push({ id: l.id, nome: l.nome, telefone: l.telefone, empreendimento: l.empreendimento, stage: l.stage, contato: s.contato, ...s.pendente });
  }
  itens.sort((a, b) => a.vence.localeCompare(b.vence) || a.n - b.n || a.nome.localeCompare(b.nome));
  return { hoje, itens };
}

// situação de um lead (para a ficha do lead)
export async function followupDoLead(db, lead) {
  await ensureFollowup(db);
  const ult = await ultimosContatos(db, [lead.id]);
  return situacao(lead, ult[lead.id]);
}

// botão "Feito": guarda o vencimento que foi cumprido
export async function marcarFeito(db, lead, n) {
  await ensureFollowup(db);
  const s = situacao(lead, null);
  if (!s.contato) throw new Error("Escreva nas observações a data do primeiro contato (ex.: 10/12).");
  const col = n === 2 ? "followup2_ok" : "followup1_ok", vence = n === 2 ? s.vence2 : s.vence1;
  await db.prepare(`UPDATE leads SET ${col} = ? WHERE id = ?`).bind(vence, lead.id).run();
  const d8 = (x) => x.split("-").reverse().join("/");
  await db.prepare("INSERT INTO atividades (lead_id, tipo, texto) VALUES (?, 'sistema', ?)").bind(lead.id, `${n}º follow-up feito (previsto para ${d8(vence)})`).run();
}

/* ---------- Aviso diário por e-mail (8h) ---------- */
const escH = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
export async function avisosFollowup(env, enviarEmail, { forcar = false } = {}) {
  const db = env.DB;
  const { hoje, itens } = await listarFollowups(db);
  const vencidos = itens.filter((x) => x.status !== "proximo");
  const rel = { hoje, pendentes: vencidos.length, email: null };
  if (!vencidos.length) return rel;
  await db.prepare("CREATE TABLE IF NOT EXISTS config (chave TEXT PRIMARY KEY, valor TEXT, atualizado_em INTEGER)").run();
  const chave = `followup_aviso_${hoje}`;
  if (!forcar && await db.prepare("SELECT 1 FROM config WHERE chave = ?").bind(chave).first()) return { ...rel, ja_enviado: true };
  let nomes = {};
  try { const { results } = await db.prepare("SELECT slug, nome FROM empreendimentos").all(); nomes = Object.fromEntries(results.map((e) => [e.slug, e.nome])); } catch {}
  const d8 = (x) => x.split("-").reverse().join("/");
  const linha = (x) => `${x.nome} · ${nomes[x.empreendimento] || x.empreendimento} · ${x.n}º follow-up ${x.status === "hoje" ? "hoje" : "atrasado desde " + d8(x.vence)} (contato em ${d8(x.contato)})`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;color:#222"><h2 style="color:#123d24">🔔 Follow-ups para fazer hoje</h2>` +
    vencidos.map((x) => `<p style="margin:0 0 12px"><b>${escH(x.nome)}</b> · ${escH(nomes[x.empreendimento] || x.empreendimento)}<br>` +
      `${x.n}º follow-up ${x.status === "hoje" ? "<b>hoje</b>" : `<b style="color:#b3261e">atrasado</b> (era ${d8(x.vence)})`} · primeiro contato em ${d8(x.contato)}<br>` +
      `Telefone: ${escH(x.telefone || "—")} · <a href="https://crm.lancamentobarra.com.br/?lead=${x.id}">abrir no CRM</a></p>`).join("") +
    `<p style="color:#666;font-size:13px">Enviado pelo CRM. O aviso some quando você marca "Feito" ou registra uma ligação, WhatsApp, e-mail ou visita no lead.</p></div>`;
  rel.email = await enviarEmail(env, `🔔 ${vencidos.length} follow-up(s) para hoje: ${vencidos.slice(0, 3).map((x) => x.nome.split(" ")[0]).join(", ")}${vencidos.length > 3 ? "…" : ""}`, html, vencidos.map(linha).join("\n"));
  if (rel.email && rel.email.ok) await db.prepare("INSERT INTO config (chave, valor, atualizado_em) VALUES (?, '1', ?) ON CONFLICT(chave) DO UPDATE SET atualizado_em = excluded.atualizado_em").bind(chave, Date.now()).run();
  return rel;
}
