# Vectors in Postgres (pgvector), Chroma removed: design

Date: 2026-12-07 · Estimate: 2 to 3 working days, then a week of watching before Chroma is removed · Research and the "before" numbers: `.superpowers/sdd/2026-12-06-cleanup/pgvector-research.md` (local, git-ignored; the numbers that matter are repeated here).

## Why

The owner wants the Câmara monitor to hold more years (2023–2025 next) and later more countries, as an interview piece and the start of a product of their own. The production server has 3.7 GB of memory. Chroma took 1.1 GB on dev and grows with every year added; on dev the worker was killed for lack of memory while an evaluation ran beside it. Chroma is also left out of the database backups, so losing it means hours of re-embedding.

## Goals

- All vectors live in Postgres: the monitor's speeches, roll calls and bills, and the transcript chunks Ask searches.
- Nothing is embedded again: existing vectors are copied.
- Search is as good and about as fast as today, shown by the same evaluations run on both stores.
- Switching over, and back, is a setting. Nobody loses search on the way.
- At the end the Chroma service, client, volume, warm-up timer and retry logic are gone.

## Non-goals

- Loading 2023–2025, another country, another embedding model, or any change on screen.
- An approximate index (HNSW) or `halfvec` (see Measured).
- Ranking speeches inside the filters. Today the 100 closest speeches of the whole chamber are found first and the filters applied after, and that also works as a relevance cut. Filtering first would fill a narrow search (one party, one month) with its 100 "closest" speeches however unrelated. It needs its own evaluation.

## Anti-goals

- Text indexes broken by an image with another sort order.
- Vectors lost by the nightly refresh, which deletes and re-inserts the last 60 days of speeches.
- A cut-over that can't be undone in a minute.

## Measured (2026-12-07, throwaway container, random vectors, 384 dimensions, Postgres defaults)

| Exact search, no index | Time |
|---|---|
| 25,000 chunks (about 2026 so far), embedding column `PLAIN` | 12 ms |
| the same, pgvector's default storage | 45 ms |
| 100,000 chunks (about four years) | 42 to 95 ms |
| 100,000 chunks, one deputy's rows | 1 ms or less |

So no HNSW: exact search finds everything and is fast enough at four years. The server has slower processors than the Mac, so the gate below measures it there. The container used 208 MB in all.

## Approaches

1. **Both stores side by side, a setting picks the reader, Chroma removed last (chosen).** Costs a few days of writing twice. Every step can be undone and the two stores can be compared on the same day's data.
2. **Switch in one go:** copy, change the code, remove Chroma in one release. About half a day shorter, but a problem found later means restoring a service and re-embedding.
3. **Monitor only, Ask stays on Chroma.** About a day shorter, but Chroma keeps running, so there is no service less and the backup stays incomplete.

The owner chose to move both the monitor and Ask (2026-12-07).

## Design

### Image

`pgvector/pgvector:0.8.7-pg17-trixie` replaces `postgres:17` in `docker-compose.yml` (production inherits it). **The Debian release is part of the choice:** dev and production run Debian trixie with collation version 2.41, and this image has the same (checked). Another Debian release can sort text differently and make existing indexes return wrong rows. `unaccent` and `pg_trgm` are in the image (checked). The data directory is reused.

### Tables (migration 0042, starting with `CREATE EXTENSION IF NOT EXISTS vector`)

- `parl_speech_chunks`: `speech_key`, `chunk` (primary key both), `text`, `model`, `embedding vector(384)`.
- `parl_record_vectors`: `kind` (`roll_call` | `bill`, as in `parl_record_embeddings`), `id` (primary key both), `model`, `embedding vector(384)`.
- `transcript_chunks`: `session_id` (foreign key to `sessions`, deleted with it), `chunk` (primary key both), `start_ms`, `end_ms`, `speakers`, `text`, `model`, `embedding vector(384)`.

Every `embedding` column is set to `STORAGE PLAIN`. `model` holds the embedding model's name, so a later change can't mix vectors unnoticed. **The monitor tables have no foreign key to speeches or bills:** the refresh deletes and re-inserts rows, and a cascade would throw their vectors away every night. They hang instead on the bookkeeping tables that exist today, `parl_speech_embeddings` and `parl_record_embeddings` (deleted with their row), which only the daily embed job changes. Those tables stay for good: a speech with no sentence is recorded there with 0 chunks, which is what stops it from being picked again.

### The setting

`VECTOR_STORE=chroma|postgres`, read by web and worker, default `chroma` in the first release. It chooses where searches **read**. While both stores exist, every write goes to both: each text is embedded once, saved to Chroma, then saved and marked as done in Postgres in one transaction. So whatever is marked is in both, and a failure anywhere leaves the item for the next run. A change needs `up -d web worker`.

### Reading from Postgres

- **Monitor search:** the worker gets `POST /monitor/embed { q }`, which returns the question's vector. The web runs the search itself through core functions: the best chunk per speech (the closest 100 speeches, then the filters), and a deputy's votes or bills, filtered by the queries that exist today and then ranked. The id list no longer travels to the worker, so the limits of 3,000 and 5,000 disappear. With the setting on `postgres` and nothing copied yet, search by meaning says it isn't available, as it does today when its index is missing. One deputy already has 3,039 bills for 2026 alone, so four years would pass that limit.
- **Ask the record:** `POST /monitor/passages` stays in the worker, which must embed speeches that aren't indexed yet. It reads stored chunks from Postgres.
- **Ask and Ask across videos:** `searchTranscript` reads `transcript_chunks` for one session. "Which videos can be searched" becomes one query.
- Scores stay cosine similarity. The word and meaning fusion, the 0.03 cut, the limits, the 3 s timeout and the messages when the worker is down don't change.

### Retention

Transcript chunks go when the video goes, as the Chroma index does now; public demo sessions keep theirs. Transcripts themselves are already kept in the database, so no text is stored for longer than today.

### Copying

`scripts/copy-vectors.ts` reads each Chroma collection in pages of 500 and upserts into Postgres. It can be stopped and run again. It ends with a check: counts per collection, and 200 random vectors per monitor collection compared with their source (cosine at least 0.9999). It loads no model, so it is light enough for the server.

### The gate before switching

Both stores, same day, same data:

1. Counts match and the vector comparison passes.
2. `eval-monitor-search.ts` and `eval-monitor-records.ts` take the store as an option. For meaning and hybrid, recall@10 on Postgres is at most 0.01 below Chroma's. Numbers on dev on 6 Dec: speeches 0.47 and 0.57, votes and bills 0.75 and 0.69.
3. For Ask, a fixed set of questions on every indexed video returns at least 5 of the same 6 passages. This uses the local model only and costs nothing.
4. On the server, the speech query takes under 150 ms once warm.
5. Memory before and after is written down, for the case study.

### Order and undoing

| Step | Undo |
|---|---|
| 1. Back up. Swap the image alone and check the collation version. | Back to `postgres:17` (before step 2) |
| 2. Release: tables, writing to both, the setting at `chroma`. | Set the previous release; the image must stay, since the tables need the extension |
| 3. Copy and run the gate. | Nothing to undo |
| 4. `VECTOR_STORE=postgres`. | Set it back to `chroma` |
| 5. A week later: release without Chroma (service, client, `CHROMA_URL`, warm-up, the setting). The volume is deleted only on the owner's word. | Previous release plus the kept volume |

All of it happens on dev first. Each production step needs the owner's yes.

## Testing

- Core, on the host: ranking (best chunk per speech, filters, ties), a deputy's records, changed and removed records, a refresh that re-inserts a speech keeps its chunks, deleting a session deletes its chunks.
- Worker, in the container: writing to both, a Chroma failure leaves the item to be retried, passages with a speech not indexed yet, retention with a public session.
- Web: both values of the setting, and the worker being down.

## What changes for the owner

- Nothing on screen. A few "close in meaning" rows may change places, since exact search replaces an approximate one.
- **Backups grow** from 20 MB to about 150–200 MB (estimate from a 25,000-row dump of 62 MB), because they now contain the vectors.
- The embedding model stays in the worker, so that part of its memory doesn't shrink.

## Left to the builder

Function names and files, batch sizes, the shape of the search interface Ask uses, and how the evaluation scripts pick the store.
