-- CRM unificado de todos os empreendimentos
CREATE TABLE IF NOT EXISTS empreendimentos (
  slug TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  cor TEXT,
  meta_pixel_id TEXT,
  site_url TEXT,
  ativo INTEGER NOT NULL DEFAULT 1,
  ordem INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  empreendimento TEXT NOT NULL DEFAULT 'geral',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  nome TEXT NOT NULL, telefone TEXT NOT NULL, telefone_digitos TEXT, email TEXT,
  interesse TEXT, objetivo TEXT, stage TEXT NOT NULL DEFAULT 'novo', origem TEXT, cta TEXT,
  unidade TEXT, valor REAL, visita_em TEXT, proxima_acao TEXT, motivo_perda TEXT, observacoes TEXT,
  utm_source TEXT, utm_medium TEXT, utm_campaign TEXT, utm_term TEXT, utm_content TEXT, gclid TEXT, fbclid TEXT,
  referrer TEXT, pagina TEXT, cidade TEXT, user_agent TEXT, fbp TEXT, fbc TEXT, client_ip TEXT,
  legado TEXT
);
CREATE INDEX IF NOT EXISTS idx_leads_emp_tel ON leads(empreendimento, telefone_digitos);
CREATE INDEX IF NOT EXISTS idx_leads_tel ON leads(telefone_digitos);
CREATE INDEX IF NOT EXISTS idx_leads_stage ON leads(stage);
CREATE INDEX IF NOT EXISTS idx_leads_updated ON leads(updated_at);

CREATE TABLE IF NOT EXISTS atividades (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  tipo TEXT NOT NULL DEFAULT 'nota',
  texto TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ativ_lead ON atividades(lead_id);

INSERT OR IGNORE INTO empreendimentos (slug, nome, cor, meta_pixel_id, site_url, ordem) VALUES
  ('on-resort', 'ON Resort Cidade Jardim', '#d2601a', '650460263189144', 'https://onresort.lancamentobarra.com.br', 1),
  ('swell', 'Swell', '#2c7bb6', NULL, NULL, 2),
  ('coupe', 'Coupé', '#6b4fbb', NULL, NULL, 3),
  ('aulateste2', 'aulateste2', '#64748b', NULL, NULL, 4);
