# Moving the vectors from Chroma to Postgres

Case study with numbers measured on the development machine on 6 and 7 December 2026 and on the server on 14 December 2026, the day it switched to Postgres. Design: `docs/superpowers/specs/2026-12-07-pgvector-design.md`. Rollout: `docs/deploy.md`, "Once, when moving the vectors to Postgres".

## The problem

Digestor searches by meaning in two places. The Câmara monitor finds speeches, votes and bills that say the same thing in other words. Ask finds the passages of a video that answer a question. Both compare vectors: lists of 384 numbers that a small local model makes from each text. These vectors lived in Chroma, a separate vector database, next to the Postgres database that holds everything else.

Three things were wrong with that:

- **Memory.** The server has 3.7 GB. On dev Chroma took 1.1 GB on 6 December, also when nobody was searching, and it grows with use: on 7 December it was killed for lack of memory at 2.1 GB, when the worker restarted beside it. The day before, the same shortage had killed the worker during an evaluation. The plan is to add three more years of Câmara records, so about four times the data.
- **Backups.** The database backup didn't contain the vectors. Losing Chroma's volume meant making them again: over an hour on dev, an estimated two hours or more on the server.
- **Two systems to keep in step.** A text had to be saved in Chroma and marked as done in Postgres, in the right order, with retries when one of the two failed. A deputy's bills went from the web app to the worker as a list of ids, with limits of 3,000 votes and 5,000 bills. One deputy already has 3,039 bills for 2026 alone.

## What was chosen, and why

**Vectors in Postgres, with the pgvector extension, searched exactly.** Postgres was already there, already backed up, and already holds the filters (deputy, party, date) that a search is combined with.

- **No approximate index.** Vector databases usually answer from an index that is fast but may miss a close match. A test with random vectors showed that Postgres compares 25,000 of them in 12 ms and 100,000 (about four years of speeches) in 42 to 95 ms. That is fast enough, and an exact search misses nothing.
- **A detail that mattered:** Postgres moves long values out of the row by default. Keeping the vectors inside it (`STORAGE PLAIN`) made the same search 12 ms instead of 45.
- **Not a switch in one go.** Both stores are written for a while, and one setting (`VECTOR_STORE`) decides which one is read. So the two could be compared on the same data, and going back takes a minute. Chroma is removed later, once the new store has run for a week.
- **The vectors were copied, not made again.** The copy ends with its own check: every expected vector is there, and 200 random ones per monitor collection are compared with their source.
- **The Postgres image was pinned to the same Debian release as before.** Another release can sort text differently, which would silently break existing text indexes.

The alternative of moving only the monitor and leaving Ask on Chroma was about a day shorter, but would have kept the extra service running.

## The gate

The limits were fixed before anything was measured, and neither they nor the test questions were changed afterwards.

| Check | Limit | Dev, 7 December | Server, 14 December |
|---|---|---|---|
| Vectors copied | all | 69,289 of 69,289 (25,843 speech chunks, 147 votes, 43,151 bills, 148 transcript chunks) | 73,692 of 73,692 (27,230 speech chunks, 161 votes, 46,181 bills, 120 transcript chunks) |
| Copied vectors equal their source | cosine ≥ 0.9999 | 1.000000 at worst (200 speech chunks, 147 votes, 200 bills) | 1.000000 at worst |
| Recall@10 on Postgres, against Chroma on the same day | at most 0.01 lower | the same to two decimals (next table) | the same to two decimals (below) |
| Ask: passages both stores find, 8 questions per video | at least 5 of 6 | all of them, for 4 videos (one is so short that it has only 3 chunks) | 6 of 6 for all 8 questions, but for 1 video only: the other 4 have no search index any more |
| Speech search in Postgres, median of 20 | under 150 ms | 23.4 ms | 58.6 ms |

### Does it find the same things?

Recall@10 is the share of the relevant records found among the first ten results. "Meaning" is the vector search alone, "hybrid" is what the site shows (meaning combined with word search).

| Recall@10 | Chroma, 6 Dec | Chroma, 7 Dec | Postgres, 7 Dec |
|---|---|---|---|
| Speeches (20 questions), meaning | 0.47 | 0.47 | 0.47 |
| Speeches, hybrid | 0.57 | 0.57 | 0.57 |
| Votes and bills (8 questions), meaning | 0.75 | 0.75 | 0.75 |
| Votes and bills, hybrid | 0.69 | 0.69 | 0.69 |

On the server (14 December, with a week more of data) both stores gave the same averages: speeches 0.44 meaning and 0.54 hybrid, votes and bills 0.74 and 0.67.

Votes and bills gave the same scores for every question. That was to be expected: in Chroma mode the worker reads the stored vectors of the deputy's records by their ids and compares them itself, so they were compared exactly there too. For speeches on dev, two of the 20 questions differ by one speech in the top ten, and the average recall is the same to two decimals. Why those two differ wasn't examined:

- "facções criminosas dominando territórios", hybrid: one relevant speech fewer on Postgres (8 of 26 instead of 9).
- "organized crime gangs", meaning: on Postgres another speech takes first place, and it isn't on the list of relevant ones. The average rank score of the meaning search (MRR) goes from 0.79 to 0.77 because of it; hybrid stays at 0.83.

The list of relevant speeches was drawn up from what the earlier searches had found, so a speech that was in none of those top tens can't be on it. Read this as "as good as before", not as better or worse.

### How fast is it?

The 100 nearest speeches of 25,843 chunks, for 20 different questions after one warm-up, the question's vector computed beforehand, so only the store is timed:

| | Chroma | Postgres |
|---|---|---|
| Median | 28.8 ms | 23.4 ms |
| Slowest | 65.6 ms | 45.1 ms |
| First search (the warm-up) | 218.0 ms | 130.6 ms |
| Server (27,230 chunks), median | 57.3 ms | 58.6 ms |
| Server, slowest | 84.4 ms | 69.0 ms |
| Server, first search | 141.7 ms | 104.9 ms |

One run of 20 searches: the two are about equally fast. Each Postgres search first checks that nothing recorded as embedded lacks its vectors, so that a half-filled index says "not available" instead of answering from a part. That check takes about 7 ms for the speeches, and about 12 ms for the deputy with 3,039 bills. A run earlier the same day, before the check existed, gave medians of 22.1 ms (Chroma) and 17.9 ms (Postgres); Chroma's own change shows how much two runs differ anyway. On 6 December a whole request to the worker (question to vector, search, answer) took 0.10 to 0.56 s the first time and 0.03 to 0.10 s when repeated. That includes the model, so it can't be compared with this table.

## Before and after

| | Before (dev) | After (dev) | Server, before and after |
|---|---|---|---|
| Memory, Chroma | 1.06–1.12 GB on 6 Dec; 1.56 GB on 7 Dec; killed at 2.1 GB the same day | none when it is stopped; search works without it (checked). While it still runs beside Postgres: 837 MB left from earlier searches, 10 MB after a restart | 215 MB before, 203 MB after: it still runs |
| Memory, Postgres (after searches) | 190–220 MB | 196 MB with Chroma running, 227 MB with it stopped | 386 MB before, after four weeks of running; 197 MB after, just restarted |
| Memory, worker (holds the model) | 1.36 GB on 6 Dec; 1.31 GB on 7 Dec, after 4 hours | 0.94 GB, but just restarted: not a saving of this change | 1.3 GB before, after a week of running; 0.86 GB after, just restarted |
| Memory still available in the 3.8 GB VM | 1.26 GB with Chroma running | 2.06 GB with Chroma stopped | 1.4 GB before, 1.8 GB after: from the restarts, not a saving of this change |
| Database size | 313 MB | 458 MB (speech chunks 74 MB, votes and bills 70 MB, transcripts 0.5 MB) | 316 MB, then 470 MB (speech chunks 78 MB, votes and bills 75 MB, transcripts 0.4 MB) |
| Chroma's own files | 656 MB on 6 Dec, 737 MB on 7 Dec (also holds leftovers of test runs) | gone once Chroma is removed | 386 MB, still there |
| Backup (`pg_dump -Fc`) | 21.3 MB, without the vectors | 156.5 MB, with them, made in 18 s | 21.0 MB, then 164.6 MB, made in 38 s |
| Restoring that backup into an empty database | 7 s | 12 s | not measured |
| Copying all vectors | – | 20 s (a second run writes nothing, 15 s) | 60 s |

With Chroma stopped, the monitor's topic search, the vote and bill boxes of the deputy with 3,039 bills, and "Ask the record" were checked in the running app with new questions: all still found results by meaning.

## What it costs

- **Backups are seven times bigger** (21 to 157 MB) and will grow with every year added. In return they now contain everything search needs.
- **The model stays in the worker.** A question still has to become a vector, so the worker keeps about 1 GB. Only Chroma's memory goes away, and on the server that is about 200 MB today, far less than on dev. There the case rests on the backups, on having one system less, and on the room to grow.
- **The saving comes last.** Until Chroma is removed both stores are written, and Chroma keeps running.
- **An exact search gets slower in step with the data.** Four years of speeches were only simulated, with random vectors. If real numbers get near the limit, pgvector has an approximate index that can be added then.
- **The server is slower.** It has two processors, and the same speech search takes about 2.5 times as long as on dev (58.6 against 23.4 ms). Four years of speeches would be slower in step.

## How to repeat it

The scripts use the local model only and cost nothing. They load a second copy of the model, so stop the worker first and run them one at a time:

```bash
docker compose stop worker
R="docker compose run --rm --no-deps -T worker pnpm --filter @digestor/worker exec tsx"
$R scripts/eval-monitor-search.ts --store chroma      # and --store postgres
$R scripts/eval-monitor-records.ts --store chroma     # and --store postgres
$R scripts/compare-stores.ts                          # exit code 1 when a limit is missed
docker compose up -d worker
```
