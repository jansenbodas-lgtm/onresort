-- Propostas (negociações) por lead. O Worker também cria a tabela sozinho.
CREATE TABLE IF NOT EXISTS negociacoes (id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), unidade TEXT, tipologia TEXT, valor_tabela REAL, valor_proposta REAL, entrada REAL, condicao TEXT, validade TEXT, status TEXT NOT NULL DEFAULT 'em_analise', observacoes TEXT, legado TEXT);
CREATE INDEX IF NOT EXISTS idx_neg_lead ON negociacoes(lead_id);
