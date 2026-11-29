# Luminosity

**Repositorio:** [github.com/wilsondel/luminosity](https://github.com/wilsondel/luminosity)  
**Demo:** [luminosity.seenode.app](https://luminosity.seenode.app), desplegada en Seenode  
**Video:** [youtu.be/HjkjQP7Zq4o](https://youtu.be/HjkjQP7Zq4o)

> ⚠️ La demo está publicada **de forma temporal** y puede dejar de estar disponible en cualquier
> momento. Para usar la app de forma permanente, ejecútala en local siguiendo
> [Puesta en marcha](#puesta-en-marcha).

App de una sola página para subir imágenes o PDFs, ver su vista previa y
**clasificarlos (factura / recibo / contrato) extrayendo sus datos en JSON** con un
LLM de visión vía [OpenRouter](https://openrouter.ai) (por defecto `deepseek/deepseek-v4.1-flash`).
Construida con **Next.js 16** (App Router, Tailwind) y **PostgreSQL + pgvector** en Docker.

Flujo: **subir → analizar (LLM) → revisar/corregir → confirmar → preguntar**. Al confirmar, los datos
pasan a tablas relacionales (`facturas`, `recibos`, `contratos`, ítems, impuestos, partes…)
y el texto del documento se guarda como embeddings en `documento_chunks` (pgvector).

## Requisitos

- Node.js 20+
- Docker y Docker Compose

## Puesta en marcha

```bash
# 1. Levantar PostgreSQL + pgvector (crea el esquema con db/init.sql en un volumen nuevo)
docker compose up -d
npm run db:migrate   # aplica db/init.sql a una base existente (idempotente)

# 2. Variables de entorno: copia el ejemplo y pon tu OPENROUTER_API_KEY
cp .env.example .env.local

# 3. Instalar dependencias y arrancar
npm install
npm run dev
```

Abre http://localhost:3000.

## Estructura

| Ruta | Descripción |
| --- | --- |
| `docker-compose.yml` | Servicio `db` (`pgvector/pgvector:pg17`, puerto 5432) |
| `db/init.sql` | Esquema completo (idempotente) · `scripts/migrate.mjs` lo aplica |
| `src/lib/db.ts` | Pool de conexión `pg` y límites (tipos permitidos, 20 MB) |
| `src/app/api/files/route.ts` | `GET` lista archivos · `POST` sube un archivo (`multipart/form-data`, campo `file`) |
| `src/app/api/files/[id]/route.ts` | `GET` devuelve el archivo · `DELETE` lo elimina |
| `src/app/api/files/[id]/analyze/route.ts` | `POST` envía el archivo al LLM y guarda el JSON |
| `src/app/api/files/[id]/analysis/route.ts` | `PUT` guarda los datos corregidos a mano (se revalidan) |
| `src/app/api/files/[id]/confirm/route.ts` | `POST` confirma: tablas estructuradas + embeddings, en una transacción |
| `src/app/api/documents/route.ts` | `GET` lista de documentos guardados (leída de las tablas) |
| `src/app/api/documents/[id]/route.ts` | `DELETE` quita un documento guardado (conserva el archivo) |
| `src/lib/documents.ts` | Confirmación transaccional y consultas de documentos guardados |
| `src/lib/embeddings.ts` | Fragmentación del texto y embeddings vía OpenRouter |
| `src/lib/pdf.ts` | pdf.js en Node: abrir PDFs y extraer su texto |
| `src/components/SavedDocuments.tsx` | Lista de documentos guardados |
| `src/app/api/chat/route.ts` | `POST { pregunta, historial }` → respuesta con citas |
| `src/lib/chat.ts` | Router semántico/SQL, búsqueda en pgvector y respuesta citada |
| `src/lib/text-to-sql.ts` | Generación, validación y ejecución de solo lectura del SQL |
| `src/lib/llm.ts` | Cliente de chat completions de OpenRouter |
| `src/components/ChatPanel.tsx` | Interfaz del chat (pestaña **Preguntar**) |
| `src/lib/schemas.ts` | **Esquemas Zod**: extracción (→ JSON Schema del LLM) y validación por tipo |
| `src/lib/analyze.ts` | Rasterizado (PDF → PNG con pdf.js, máx. 5 páginas), prompt y llamada a OpenRouter |
| `src/lib/upload.ts` | Validación de subidas (tipo, tamaño, firma real del archivo) |
| `src/components/DocumentForm.tsx` | Formulario editable con validación en vivo |
| `src/components/fields.ts` | Qué campos se muestran por tipo y en qué secciones |
| `tests/` | Tests con Vitest (ver abajo) |
| `src/components/Uploader.tsx` | Zona de arrastrar/soltar, lista y vista previa |
| `src/app/page.tsx` | Página principal |

Tipos aceptados: PNG, JPEG, GIF, WebP, SVG y PDF.

## Análisis con IA

Al subir un archivo se llama automáticamente a `POST /api/files/:id/analyze`:

1. El archivo se convierte a PNG (los PDF se rasterizan página a página en el servidor,
   porque los modelos de visión solo aceptan imágenes).
2. Se envía al modelo con *structured outputs* (JSON Schema estricto) y `temperature: 0`.
3. El resultado se guarda en Postgres y se muestra en pantalla:

```json
{
  "tipo": "factura | recibo | contrato | otro",
  "confianza": 0.95,
  "idioma": "es",
  "resumen": "…",
  "datos": { "...campos según el tipo..." },
  "modelo": "deepseek/deepseek-v4.1-flash",
  "analizadoEn": "2026-11-29T15:04:59.274Z"
}
```

Campos de `datos` por tipo:

- **factura**: numero, fecha_emision, fecha_vencimiento, emisor, cliente, items, subtotal, impuestos, total, moneda, forma_pago
- **recibo**: numero, fecha, hora, comercio, items, subtotal, impuestos, propina, total, moneda, metodo_pago
- **contrato**: titulo, tipo_contrato, lugar, fecha_firma, fecha_inicio, fecha_fin, duracion, partes, objeto, valor, moneda, forma_pago, clausulas_clave

Para usar otro modelo cambia `OPENROUTER_MODEL` en `.env.local` (debe aceptar imágenes y `response_format`).

## Confirmar y guardar

El botón **Confirmar y guardar** solo se habilita cuando todos los campos son válidos.
`POST /api/files/:id/confirm`:

1. Revalida los datos en el servidor (si hay errores → 422 con `errores`).
2. Obtiene el texto: el **texto embebido del PDF** (todas las páginas) si existe; si es una
   imagen o un PDF escaneado, la **transcripción OCR** que devuelve el LLM (`texto`).
3. Divide el texto en fragmentos de ~1000 caracteres (150 de solapamiento) y genera un
   embedding por fragmento con `openai/text-embedding-3-small` (1536 dimensiones) vía OpenRouter.
4. En **una transacción** escribe el documento, sus tablas y los vectores. Si algo falla no
   queda nada a medias. Confirmar de nuevo reemplaza la versión anterior.

```
files ─1:1─ documentos ─┬─ facturas | recibos | contratos   (1:1 según el tipo)
                        ├─ documento_items, documento_impuestos   (facturas y recibos)
                        ├─ contrato_partes, contrato_clausulas    (contratos)
                        └─ documento_chunks (contenido, embedding vector(1536), índice HNSW coseno)
```

Ejemplo de búsqueda semántica directamente en SQL:

```sql
SELECT d.tipo, k.contenido, k.embedding <=> '[…vector de la consulta…]' AS distancia
FROM documento_chunks k JOIN documentos d ON d.id = k.documento_id
ORDER BY distancia LIMIT 5;
```

La pestaña **Guardados** lista los documentos confirmados (referencia, fecha, emisor/partes,
monto, fragmentos y origen del texto) y permite abrirlos o quitarlos.

## Chat (pestaña Preguntar)

```
pregunta ─► router (LLM, salida estructurada) ─┬─ "sql"       → text-to-SQL sobre las tablas
                                                └─ "semantica" → embedding de la pregunta → top-8 fragmentos (pgvector)
                                                          │
                                                          ▼
                                     respuesta del LLM citando [n] = documento de origen
```

- **Router**: elige `sql` para cálculos, totales, conteos, rankings y filtros por fecha/monto/emisor;
  `semantica` para preguntas sobre el contenido (cláusulas, condiciones, partes…). También reescribe la
  pregunta para que se entienda sin el historial (se envían los últimos 6 mensajes).
- **Semántica**: los fragmentos se agrupan por documento; cada documento es una fuente `[n]` y la
  respuesta muestra el fragmento recuperado y su similitud.
- **SQL**: el modelo recibe el esquema y los valores existentes de las columnas de texto (para mapear
  "la cafetería" → `CAFE AROMA`). La consulta debe devolver `documento_id` (o `documento_ids` con
  `array_agg` en agregados), que se usan para citar. Si falla, no permite citar o devuelve 0 filas con
  filtros, se le devuelve el problema al modelo y reintenta (máx. 3). La interfaz muestra la consulta,
  su explicación y el resultado.
- **Seguridad del SQL generado** (defensa en capas):
  1. Validación estática: una sola sentencia `SELECT`/`WITH`, sin comentarios, palabras de escritura
     (`INSERT`, `DELETE`, `INTO`, `FOR UPDATE`…) ni funciones `pg_*`.
  2. Se ejecuta como subconsulta en una transacción `READ ONLY` que siempre se revierte.
  3. Con el rol `luminosity_reader`, que solo puede leer las tablas estructuradas (no el binario de los
     archivos, ni el texto completo, ni los embeddings).
  4. `statement_timeout` de 5 s y máximo 200 filas.

## Validación (Zod)

`src/lib/schemas.ts` define, por cada tipo, dos esquemas:

- **Extracción**: todos los campos anulables; se convierte con `z.toJSONSchema` en el
  esquema estricto que se envía al LLM. Si el modelo responde otra forma → error 502.
- **Validación**: reglas de negocio. El resultado (`validacion: { valido, errores }`) usa
  rutas con puntos (`"items.0.total"`) para marcar cada campo.

| Regla | Factura | Recibo | Contrato |
| --- | --- | --- | --- |
| Obligatorios | número, fecha de emisión, emisor (nombre + identificación), cliente (nombre), ≥1 ítem con cantidad y precio, subtotal, total, moneda | fecha, comercio, total, moneda | título, fecha de firma, objeto, ≥2 partes con nombre y rol |
| Formatos | fechas `AAAA-MM-DD` reales, moneda ISO de 3 letras, montos ≥ 0 | + hora `HH:MM` | fechas, moneda |
| Coherencia | ítem = cantidad × precio · subtotal = Σ ítems · total = subtotal − descuento + impuestos · vencimiento ≥ emisión | igual + propina (precio unitario opcional) | fin ≥ inicio · valor requiere moneda |

Los montos se comparan con una tolerancia de redondeo (máx. entre 0,05 y 0,5 %).

En la interfaz el documento se ve a la izquierda y los datos a la derecha: los campos
inválidos se marcan en rojo, se revalidan al escribir y se guardan con **Guardar cambios**.

## Tests

```bash
npm test            # schemas + API (OpenRouter simulado), ~20 s
npm run test:llm    # E2E con el modelo real de OpenRouter (usa la API key, cuesta céntimos)
```

- Requieren el Postgres de Docker en marcha. Usan una base aparte, **`luminosity_test`**,
  que se crea y reinicia sola (`tests/global-setup.ts`); nunca tocan la base de desarrollo.
- `tests/schemas.test.ts`: cada regla de validación de factura, recibo y contrato.
- `tests/api.test.ts`: flujo completo llamando a los route handlers reales — PDF/imagen
  válidos, PDF incompleto, totales que no cuadran, PDF de varias páginas, PDF dañado,
  archivo vacío/grande/tipo falso, errores y respuestas inválidas del LLM, edición y borrado.
- `tests/documents.test.ts`: confirmación — filas en cada tabla, embeddings de 1536
  dimensiones, texto de PDF vs. OCR (imagen y PDF escaneado), 422 con datos inválidos,
  reconfirmar sin duplicados, rollback si falla la escritura, errores del servicio de
  embeddings, lista de guardados, borrado en cascada y búsqueda por similitud.
- `tests/llm.e2e.test.ts`: los mismos documentos contra DeepSeek real (factura completa,
  factura incompleta, recibo PNG, contrato y `samples/golden-crumb-bakery-invoice.pdf`),
  más confirmación con embeddings reales, búsqueda semántica y preguntas al chat (semánticas, de
  seguimiento con historial y de cálculo por SQL).
- `tests/chat.test.ts`: router, recuperación por similitud y citas, SQL con reintentos (error,
  sin columnas para citar, 0 filas), catálogo de valores, SQL peligroso, y el rol de solo lectura
  (no puede escribir, ni leer binarios/embeddings, timeout y límite de filas).
- Los PDFs de prueba se generan en el momento con `pdf-lib` (`tests/helpers/fixtures.ts`).

## Comandos útiles

```bash
docker compose down        # detener la base de datos (los datos persisten en el volumen)
docker compose down -v     # detener y borrar los datos
docker exec -it luminosity-db psql -U luminosity   # consola SQL
```
