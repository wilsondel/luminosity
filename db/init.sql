-- Esquema de Luminosity. Idempotente: se puede ejecutar varias veces
-- (Docker lo ejecuta al crear el volumen; `npm run db:migrate` lo aplica a una BD existente).

CREATE EXTENSION IF NOT EXISTS vector;

-- ------------------------------------------------------------------
-- Archivos subidos y su análisis (borrador editable)
-- ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS files (
  id          SERIAL PRIMARY KEY,
  name        TEXT        NOT NULL,
  mime_type   TEXT        NOT NULL,
  size        INTEGER     NOT NULL,
  data        BYTEA       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Resultado del análisis con LLM (tipo de documento + datos extraídos).
-- JSON (no JSONB) para conservar el orden de las claves al mostrarlo.
ALTER TABLE files ADD COLUMN IF NOT EXISTS analysis JSON;

-- ------------------------------------------------------------------
-- Documentos confirmados: datos estructurados
-- ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documentos (
  id             SERIAL PRIMARY KEY,
  file_id        INTEGER     NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
  tipo           TEXT        NOT NULL CHECK (tipo IN ('factura', 'recibo', 'contrato')),
  resumen        TEXT,
  idioma         TEXT,
  confianza      REAL,
  modelo         TEXT,
  texto          TEXT        NOT NULL,
  texto_fuente   TEXT        NOT NULL CHECK (texto_fuente IN ('pdf', 'ocr')),
  confirmado_en  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS facturas (
  documento_id           INTEGER PRIMARY KEY REFERENCES documentos(id) ON DELETE CASCADE,
  numero                 TEXT          NOT NULL,
  fecha_emision          DATE          NOT NULL,
  fecha_vencimiento      DATE,
  emisor_nombre          TEXT          NOT NULL,
  emisor_identificacion  TEXT          NOT NULL,
  emisor_direccion       TEXT,
  cliente_nombre         TEXT          NOT NULL,
  cliente_identificacion TEXT,
  cliente_direccion      TEXT,
  subtotal               NUMERIC(16,2) NOT NULL,
  descuento              NUMERIC(16,2),
  total                  NUMERIC(16,2) NOT NULL,
  moneda                 CHAR(3)       NOT NULL,
  forma_pago             TEXT
);

CREATE TABLE IF NOT EXISTS recibos (
  documento_id            INTEGER PRIMARY KEY REFERENCES documentos(id) ON DELETE CASCADE,
  numero                  TEXT,
  fecha                   DATE          NOT NULL,
  hora                    TIME,
  comercio_nombre         TEXT          NOT NULL,
  comercio_identificacion TEXT,
  comercio_direccion      TEXT,
  subtotal                NUMERIC(16,2),
  descuento               NUMERIC(16,2),
  propina                 NUMERIC(16,2),
  total                   NUMERIC(16,2) NOT NULL,
  moneda                  CHAR(3)       NOT NULL,
  metodo_pago             TEXT
);

CREATE TABLE IF NOT EXISTS contratos (
  documento_id   INTEGER PRIMARY KEY REFERENCES documentos(id) ON DELETE CASCADE,
  titulo         TEXT    NOT NULL,
  tipo_contrato  TEXT,
  lugar          TEXT,
  fecha_firma    DATE    NOT NULL,
  fecha_inicio   DATE,
  fecha_fin      DATE,
  duracion       TEXT,
  objeto         TEXT    NOT NULL,
  valor          NUMERIC(16,2),
  moneda         CHAR(3),
  forma_pago     TEXT
);

-- Ítems e impuestos (facturas y recibos)
CREATE TABLE IF NOT EXISTS documento_items (
  id               SERIAL PRIMARY KEY,
  documento_id     INTEGER       NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
  posicion         INTEGER       NOT NULL,
  descripcion      TEXT          NOT NULL,
  cantidad         NUMERIC(14,4),
  precio_unitario  NUMERIC(16,2),
  total            NUMERIC(16,2) NOT NULL,
  UNIQUE (documento_id, posicion)
);

CREATE TABLE IF NOT EXISTS documento_impuestos (
  id            SERIAL PRIMARY KEY,
  documento_id  INTEGER       NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
  posicion      INTEGER       NOT NULL,
  nombre        TEXT          NOT NULL,
  tasa          NUMERIC(7,4),
  valor         NUMERIC(16,2) NOT NULL,
  UNIQUE (documento_id, posicion)
);

-- Partes y cláusulas (contratos)
CREATE TABLE IF NOT EXISTS contrato_partes (
  id              SERIAL PRIMARY KEY,
  documento_id    INTEGER NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
  posicion        INTEGER NOT NULL,
  nombre          TEXT    NOT NULL,
  identificacion  TEXT,
  rol             TEXT    NOT NULL,
  UNIQUE (documento_id, posicion)
);

CREATE TABLE IF NOT EXISTS contrato_clausulas (
  id            SERIAL PRIMARY KEY,
  documento_id  INTEGER NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
  posicion      INTEGER NOT NULL,
  texto         TEXT    NOT NULL,
  UNIQUE (documento_id, posicion)
);

-- ------------------------------------------------------------------
-- Texto del documento como embeddings (pgvector)
-- ------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS documento_chunks (
  id            SERIAL PRIMARY KEY,
  documento_id  INTEGER      NOT NULL REFERENCES documentos(id) ON DELETE CASCADE,
  posicion      INTEGER      NOT NULL,
  contenido     TEXT         NOT NULL,
  embedding     vector(1536) NOT NULL, -- openai/text-embedding-3-small
  UNIQUE (documento_id, posicion)
);

CREATE INDEX IF NOT EXISTS documento_chunks_embedding_idx
  ON documento_chunks USING hnsw (embedding vector_cosine_ops);

-- ------------------------------------------------------------------
-- Consultas SQL generadas por el chat
--
-- El SQL del LLM se ejecuta con search_path = consulta, donde solo existen
-- estas vistas: nunca ve el binario de los archivos, el texto completo ni los
-- embeddings. Además corre en una transacción READ ONLY con statement_timeout
-- y, si la base lo permite, con el rol sin privilegios luminosity_reader
-- (ver src/lib/text-to-sql.ts).
-- ------------------------------------------------------------------
CREATE SCHEMA IF NOT EXISTS consulta;
CREATE OR REPLACE VIEW consulta.documentos AS
  SELECT id, file_id, tipo, resumen, idioma, confianza, modelo, texto_fuente, confirmado_en FROM public.documentos;
CREATE OR REPLACE VIEW consulta.files AS SELECT id, name, mime_type, created_at FROM public.files;
CREATE OR REPLACE VIEW consulta.facturas AS SELECT * FROM public.facturas;
CREATE OR REPLACE VIEW consulta.recibos AS SELECT * FROM public.recibos;
CREATE OR REPLACE VIEW consulta.contratos AS SELECT * FROM public.contratos;
CREATE OR REPLACE VIEW consulta.documento_items AS SELECT * FROM public.documento_items;
CREATE OR REPLACE VIEW consulta.documento_impuestos AS SELECT * FROM public.documento_impuestos;
CREATE OR REPLACE VIEW consulta.contrato_partes AS SELECT * FROM public.contrato_partes;
CREATE OR REPLACE VIEW consulta.contrato_clausulas AS SELECT * FROM public.contrato_clausulas;

-- Rol sin privilegios (opcional): en bases administradas compartidas el usuario
-- puede no tener permiso para crear roles; en ese caso se omite.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'luminosity_reader') THEN
    CREATE ROLE luminosity_reader NOLOGIN;
  END IF;
  IF NOT pg_has_role(current_user, 'luminosity_reader', 'MEMBER') THEN
    EXECUTE format('GRANT luminosity_reader TO %I', current_user);
  END IF;
  REVOKE ALL ON ALL TABLES IN SCHEMA public FROM luminosity_reader;
  GRANT USAGE ON SCHEMA consulta TO luminosity_reader;
  GRANT SELECT ON ALL TABLES IN SCHEMA consulta TO luminosity_reader;
EXCEPTION WHEN insufficient_privilege OR invalid_grant_operation OR undefined_object THEN
  RAISE NOTICE 'Rol luminosity_reader no disponible (%): el chat usará vistas + READ ONLY.', SQLERRM;
END $$;
