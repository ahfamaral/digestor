# Deploying Digestor to a single VPS

Production runs everything on one server with Docker Compose: `postgres` (the pgvector image), `chroma` (on its way out, see migration 0042 below), a one-shot `migrate`, the `worker`, the Next.js `web` app and `caddy` (HTTPS with automatic certificates). The production override `docker-compose.prod.yml` builds production images, keeps Postgres and Chroma off the public network and stores files in a shared Docker volume mounted at `/data` in `web` and `worker`.

Many commands below are written with `$C`. Set it once in every new shell on the server (bash), in the folder of the repo:

```bash
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
```

## 1. Create the server

- A VPS with **4 vCPU, 8 GB RAM, 80+ GB disk**, running **Ubuntu LTS** (24.04 or newer). Rendering and transcoding are CPU-bound; uploads and renders need disk (keep at least 3x your largest upload free).
- Add your SSH key when you create it and log in as a sudo user.

## 2. Point a domain at it

Create a DNS **A record** for your hostname (for example `digestor.example.com`) pointing to the server's public IPv4 address (and an AAAA record if it has IPv6). Wait until `dig +short digestor.example.com` returns the server IP: Caddy needs this to obtain the certificate.

## 3. Firewall

Allow SSH and web traffic only:

```
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

If your provider has a cloud firewall, open the same ports there. Postgres (5432) and Chroma (8000) are not published by the production compose file, so they do not need rules.

## 4. Install Docker Engine and the Compose plugin

Follow the official guide for Ubuntu (https://docs.docker.com/engine/install/ubuntu/), which installs `docker-ce` and `docker-compose-plugin`. Then:

```
sudo usermod -aG docker $USER   # log out and back in
docker compose version          # needs 2.24 or newer
```

## 5. Clone the repo

```
git clone <repo-url> digestor
cd digestor
```

## 6. Write `.env`

```
cp .env.example .env
nano .env
```

Fill in every variable:

| Key | Production value |
| --- | --- |
| `DATABASE_URL`, `TEST_DATABASE_URL`, `DATA_DIR` | Leave as in `.env.example`; compose overrides them inside the containers (host `postgres`, `/data`). |
| `ANTHROPIC_API_KEY` | Your Anthropic API key (context agent, clip finder). |
| `ASSEMBLYAI_API_KEY` | Your AssemblyAI API key (transcription). |
| `MIN_FREE_DISK_GB` | New uploads, YouTube links and "Clip this speech" are refused with "The server is full right now. Please try again later." when the data disk has less free space than this (default 5). `0` turns the guard off. A disk the web app can't measure (`statfs` fails) lets the upload through and logs `disk guard: measuring the data disk failed`. The admin page shows free and total space. |
| `MAX_UPLOAD_GB` | Upload limit (default 5). |
| `VIDEO_RETENTION_DAYS` | Source videos (and the pipeline run rows) older than this are removed daily at 03:00 UTC (default 14). Sessions, briefings, thumbnails and rendered clips stay. Sessions still processing are never touched. The app's copy ("The video was removed after N days.", "search works for N days after upload") reads the same setting (core `retentionDaysFrom`), so nothing else needs editing; the web reads it too (compose passes `.env` to it), and both need a restart to pick up a change (`$C up -d web worker`). |
| `VECTOR_STORE` | Where search by meaning reads its vectors: `chroma` (default, also for any other value) or `postgres`. Writes go to both while Chroma exists. On a new server set `postgres` from the start (see "Search by meaning on a new server" under step 7). On a server that ran before migration 0042 change it only as the last step of that section below. Needs `$C up -d web worker`. |
| `POSTGRES_PASSWORD` | **Required.** The database password, letters and digits only (it goes inside `DATABASE_URL`), for example `openssl rand -hex 24`. Compose refuses to start without it. It only takes effect when the `pgdata` volume is first created: on a server that already has data, also run `docker compose -f docker-compose.yml -f docker-compose.prod.yml exec postgres psql -U digestor -d digestor -c "ALTER USER digestor PASSWORD '<the new password>'"` before restarting. |
| `PUBLIC_HOSTNAME` | The DNS name from step 2, for example `digestor.example.com` (no `https://`). |

Optional: `HTTP_PORT` and `HTTPS_PORT` (default 80 and 443) change the host ports Caddy listens on. Keep the defaults on a VPS: Let's Encrypt needs ports 80/443 to issue the certificate. Other values are only for local rehearsals (see below).

`.env` holds secrets: never commit it (it is git-ignored) and keep it readable only by you (`chmod 600 .env`).

The images run as the unprivileged `node` user (uid 1000). A fresh `appdata` volume is writable by it. If the volume already exists from an older root-run image, fix its ownership once: `docker run --rm -v digestor_appdata:/data busybox chown -R 1000:1000 /data` (use your volume's real name). The cookies file in `secrets/` (mode 600) must be owned by uid 1000, the first user on most VPSes; otherwise run `sudo chown 1000 secrets/youtube-cookies.txt`, since the worker reads it as `node`.

## 7. Start

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

The first build takes several minutes. `migrate` applies the database migrations and exits; `web` and `worker` start after it succeeds. Caddy then obtains a certificate for `PUBLIC_HOSTNAME`.

Open `https://<PUBLIC_HOSTNAME>`: you should see the sign-in page with a valid certificate. On a new server, give the first admin a sign-in (step 3 of the accounts section below) before anything else. Then run the manual checklist in [`scripts/smoke.md`](../scripts/smoke.md) against the deployed site.

**Search by meaning on a new server** takes two scripts, not three: `monitor-backfill.ts` (the Câmara's data, section 0022 below) and then `monitor-embed.ts` (the vectors, with the worker stopped: step 6 of the capstone-push rollout below). `monitor-embed.ts` writes to Chroma and Postgres, so with `VECTOR_STORE=postgres` there is nothing to copy; `copy-vectors.ts` is only for a server whose vectors were made before migration 0042.

To save typing, set `export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml` in your shell profile; then plain `docker compose ...` uses both files. The commands below spell them out.

## Setting or changing API keys

Edit `.env`, then recreate the containers so they pick up the new values:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
```

Without keys the app still runs, and sessions fail with a clear message such as "ASSEMBLYAI_API_KEY is not set on the server."

## Logs

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f worker web
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs --tail 100 caddy
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs migrate
```

The worker logs each daily clean-up as `cleanup: deleted N session(s) older than D day(s)`.

## Updating

```
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Migrations run automatically through the `migrate` service before `web` and `worker` restart. A job interrupted by the restart is retried automatically; one that was mid-run can take up to its 4-hour expiry before it is picked up again, so prefer updating when nothing is processing. Old images can be removed with `docker image prune`.

### Once, when moving the vectors to Postgres (migration 0042)

Search by meaning (the monitor) and Ask's transcript search read their vectors from Chroma until now. This update adds them to Postgres (pgvector) and makes the reader a setting, `VECTOR_STORE`. Nothing is embedded again and nothing changes on screen. Why, and what it measured on dev: `docs/capstone/pgvector.md`.

**When:** not on a demo day; not between 09:00 and 11:00 UTC (the monitor's refresh and embed jobs); not around 03:00 UTC (the daily clean-up: a video removed while the copy runs could leave its chunks behind until the next night's clean-up). Nothing may be processing, so this must return no rows:

```bash
$C exec -T postgres psql -U digestor -d digestor -c "select id, stage from sessions where stage not in ('ready','failed','awaiting_context')"
```

Do the steps in order and stop at the first one that doesn't show what it should: after each, the site works as before. Plan about an hour. Steps 5 and 6 interrupt something: step 5 stops the worker for about 5 minutes (word search only, no jobs, no Ask), step 6 restarts `web` and `worker`.

1. **Disk and backup.** `df -h /` shows at least 15 GB free. Back up, and copy the dump off the server:

   ```bash
   $C exec -T postgres pg_dump -U digestor -d digestor -Fc > digestor-$(date +%F)-before-pgvector.dump
   ls -l digestor-*-before-pgvector.dump
   ```

   Expect about 20 MB. Undo: nothing to undo.
2. **The image alone.** Note the commit the server runs now, then get the new files and recreate only `postgres` (same data volume, same Postgres 17; the site can't reach its database for a few seconds):

   ```bash
   git rev-parse HEAD        # write this down: <previous commit>
   git pull
   $C up -d postgres
   $C ps postgres            # image pgvector/pgvector:0.8.7-pg17-trixie, healthy
   $C exec -T postgres psql -U digestor -d digestor -c "select datname, datcollversion, datcollversion = pg_database_collation_actual_version(oid) as same from pg_database where datallowconn"
   ```

   Expect `t` in every row (version 2.41 on dev and on this server). An `f` means the image sorts text differently from the one that built the indexes, and they could return wrong rows: undo and stop. Then open the site, sign in and search a deputy by name.

   Undo, only as long as step 3 hasn't run: `git checkout <previous commit> -- docker-compose.yml`, then `$C up -d postgres`.
3. **The release, still reading Chroma.** Leave `VECTOR_STORE` out of `.env` (or set it to `chroma`):

   ```bash
   $C up -d --build
   $C logs migrate                          # ends without an error
   $C logs worker | grep "worker ready"
   $C exec worker printenv VECTOR_STORE     # chroma
   ```

   `migrate` applies 0042: the `vector` extension and three empty tables (`parl_speech_chunks`, `parl_record_vectors`, `transcript_chunks`). From now on the worker writes every new vector to both stores. The tables are incomplete until step 4: with `VECTOR_STORE=postgres` the monitor would say that search by meaning isn't available, never answer from a part of them. Check one topic search on `/monitor`: rows marked "Close in meaning", no "Search by meaning isn't available right now".

   **From here on the pgvector image must stay:** plain `postgres:17` can't read these tables, and a `pg_dump` from it would fail. Undo is the previous code with the new `docker-compose.yml`, which the old code runs on (0042 only adds tables). If `VECTOR_STORE` is already `postgres` (step 6), first set it to `chroma` in `.env` and run `$C up -d web worker`. Then:

   ```bash
   git checkout <previous commit>
   git checkout main -- docker-compose.yml
   $C up -d --build
   ```

   This leaves git on no branch ("detached HEAD"), where `git pull` doesn't work. To update again, go back to `main` first:

   ```bash
   git checkout main
   git pull
   $C up -d --build
   ```

   The previous release writes to Chroma only and its clean-up doesn't know `transcript_chunks`. So after updating again, start over at step 4: the copy adds what is missing in Postgres and deletes the chunks of videos removed meanwhile (the daily clean-up does that too). `VECTOR_STORE` goes back to `postgres` only after the copy ended with `exit 0`.
4. **Copy the vectors.** No model is loaded, so the worker keeps running; safe to stop and to run again (a second run writes nothing):

   ```bash
   $C exec worker node --import tsx scripts/copy-vectors.ts; echo "exit $?"
   ```

   Expect one line each for speeches, roll calls, bills and sessions ending in "N of N expected are in Postgres", "worst cosine 1.000000" for the first three, `copy vectors: ok in … s` and `exit 0` (dev: 20 s for 69,289 vectors; the database grew from 313 to 458 MB). "sessions left out: … without a collection" only lists videos Ask couldn't search before either.

   **Exit 1 ("NOT OK"):** don't go on. Run it again first: a job that wrote meanwhile is the usual reason. If it stays, the lines above "NOT OK" name the part and the reason; search keeps reading Chroma, so nothing is broken and there is time to look. **Only after `exit 0` may `VECTOR_STORE` change.**

   Undo: nothing to undo; nobody reads the copied rows yet.
5. **The gate.** The scripts load their own copy of the model, so the worker stops (about 5 minutes; start no upload). Run them one at a time, in one-off containers:

   ```bash
   $C stop worker
   E="$C run --rm --no-deps -T worker node --import tsx"
   $E scripts/eval-monitor-search.ts --store chroma    > gate-search-chroma.txt
   $E scripts/eval-monitor-search.ts --store postgres  > gate-search-postgres.txt
   $E scripts/eval-monitor-records.ts --store chroma   > gate-records-chroma.txt
   $E scripts/eval-monitor-records.ts --store postgres > gate-records-postgres.txt
   $E scripts/compare-stores.ts > gate-compare.txt; echo "exit $?"
   $C up -d worker
   grep -H "^| all" gate-*.txt; cat gate-compare.txt
   ```

   Pass means all of:
   - in the `| all |` lines, recall@10 of meaning and of hybrid on Postgres (the 2nd and 3rd number after the number of queries) at most 0.01 below Chroma's, for speeches and for votes and bills (dev: the same to two decimals, 0.47 / 0.57 and 0.75 / 0.69);
   - `compare-stores.ts` ends with "ok" and `exit 0`: at least one video compared, at least 5 of the same 6 passages for every video and question, and a Postgres median under 150 ms (dev: 23.4 ms; this server's processors are slower).

   If a number misses, leave `VECTOR_STORE` alone, start the worker and stop here. If a run is killed (`dmesg | tail` shows "Out of memory"), check that `$C ps` shows everything healthy again and repeat that run. Write the numbers and `docker stats --no-stream` into `docs/capstone/pgvector.md` (the server's column).

   Undo: `$C up -d worker`.
6. **Switch the reader.** In `.env` add `VECTOR_STORE=postgres`, then:

   ```bash
   $C up -d web worker
   $C exec worker printenv VECTOR_STORE     # must print exactly: postgres
   $C exec web printenv VECTOR_STORE        # must print exactly: postgres
   ```

   Any other value, also `Postgres` or nothing at all, means Chroma is read. Then wait about a minute before the first search: the worker loads its model, and a search that finds it not listening yet pauses the search by meaning for 30 s ("isn't available right now"), which looks like a failure and isn't one.

   Check on the live site: a topic search on `/monitor` (rows "Close in meaning", no note that it isn't available), the vote and bill boxes of a deputy, and "Ask the record" with quoted passages.

   Undo, in a minute: the same line back to `VECTOR_STORE=chroma`, then `$C up -d web worker`. Chroma is still written to, so it is up to date, except for a video analysed while Chroma was down (next paragraph).

**Until Chroma is removed** (its own update, about a week later, on the owner's word):

- Leave the `chroma` container running. Every new vector is written to Chroma first, then to Postgres, so with Chroma down the daily `monitor.embed` adds nothing (the next run catches up) and the clean-up of a video waits a night. A video analysed in that time is still indexed in Postgres with `VECTOR_STORE=postgres` (the log says `index: Chroma could not store the transcript of session …`), so Ask works for it, but after going back to `chroma` Ask finds nothing or only part of that video. If Chroma stopped halfway, the copy script also reports that session as "NOT OK" until its video is removed; when it is the only one and the log has that line for it, Postgres is complete and the report can be ignored. With `chroma` it gets no index at all: Ask says "Search isn't available for this video."
- Chroma keeps the memory it has already taken. With nothing processing, `$C restart chroma` gives it back (dev: from 837 MB to 10 MB right after the restart); it grows again when the daily job writes.
- The next morning check `$C logs worker | grep monitor.embed` and one search.
- If the monitor says that search by meaning isn't available for longer than a minute and `$C logs web` shows "The meaning index has no vectors yet, or not all of them.", something recorded as embedded has no vector in Postgres. Run the copy (step 4) again, or go back to `chroma` meanwhile.

### Once, when updating to accounts (migration 0040)

This update replaces the shared password (`APP_PASSWORD`) with accounts: anyone can register, nobody spends until the admin approves them and gives them credit. Migrations 0040 (`users`, `auth_sessions`, `credit_entries`, `sessions.is_public`, and the first admin's row `owner`, which already owns every existing session, clip, Ask thread and report) and 0041 (custom persons made by the pipeline go to `owner`). Nothing is reassigned: the owner keeps the id `owner`. Update when nothing is processing, never on demo day.

Run steps 2 to 5 in one sitting, before the next daily clean-up (03:00 UTC), so the clean-up never runs between the migration and the demo videos being marked public.

1. **Back up the database** (see Backups): `$C exec -T postgres pg_dump -U digestor -d digestor -Fc > digestor-$(date +%F)-before-accounts.dump`, and copy it off the server. Check `df -h /` (at least 15 GB free before the build).
2. **`.env`:** delete the `APP_PASSWORD` line (compose no longer reads it; nothing checks it any more). Set `MIN_FREE_DISK_GB=5`. Leave `VIDEO_RETENTION_DAYS` as it is for now (step 6). Then `git pull` and `$C up -d --build`; `migrate` applies 0040 and 0041. From now on every page except the sign-in, register, legal pages and the Câmara monitor asks for an account.
3. **Give the owner a sign-in** (the `owner` row has no password until then, so nobody can sign in as it). The password is read from `ADMIN_PASSWORD` only (at least 10 characters), never typed on the command line. Run this in the server's own terminal (an SSH session on the server, not a script or a tool that logs what it runs), one command per line, each command kept on one line:

   ```bash
   read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD
   echo ${#ADMIN_PASSWORD}
   $C exec -e ADMIN_PASSWORD="$ADMIN_PASSWORD" -e COREPACK_ENABLE_DOWNLOAD_PROMPT=0 worker pnpm --filter @digestor/worker exec tsx scripts/create-admin.ts you@example.com
   unset ADMIN_PASSWORD
   ```

   `read -rs` waits for the password without showing it: type it and press Enter. `echo ${#ADMIN_PASSWORD}` prints only its length (at least 10; 0 means it wasn't read, so run `read` again). Type the password only at that prompt, never inside a command: a command line lands in the shell history. If that happens, run `history -c` in that shell and choose another password.

   Why the extra parts: the production image has no pnpm, so Corepack would stop to ask "Do you want to continue? [Y/n]" before downloading it (`-e COREPACK_ENABLE_DOWNLOAD_PROMPT=0`, not a secret, answers that); and the server's Compose did not pass a bare `-e ADMIN_PASSWORD` through (the script answered "Set ADMIN_PASSWORD to at least 10 characters."), so the value is given as `-e ADMIN_PASSWORD="$ADMIN_PASSWORD"`, expanded by your shell from the variable, never typed. The expanded value is briefly visible in the host's process list while the command runs (fine on a single-user VPS).

   Use an admin email different from the contact email on the Impressum page (`legal.impressum.contactBody` in `apps/web/messages/en.ts`): that one is public, and the admin sign-in shouldn't be guessable from it.

   It prints `The admin signs in as you@example.com.` Running it again changes the email or password and signs the owner out everywhere. It refuses an invalid email, a short password, or an email another account already has.
4. **Sign in** at `https://<PUBLIC_HOSTNAME>/login` with that email: the Sessions page lists every existing video, with its clips and Ask threads. The app bar shows "Admin" and, once people register, "N waiting".
5. **Demo videos:** on `/admin`, under "Demo videos", tick "Public" for the videos other users may look at (read only: no editing, no paid action, no downloads). A public session keeps its video, run row, Ask threads and search index past `VIDEO_RETENTION_DAYS`. A session whose video was already removed can be made public, but it won't play (the admin page marks it "Video removed").
6. **Retention back to 14 days**, only after step 5: set `VIDEO_RETENTION_DAYS=14` in `.env` and `$C up -d web worker` (the web names the days in its copy). The next daily clean-up (03:00 UTC) removes the source video, audio, preview, run row, Ask threads and search index of every *non-public* session older than 14 days (their analyses, clips and Ask answers stay; their clips are frozen). Public sessions are skipped.
7. **Check it live** with a second account in a private window: register, see "Your account is waiting for approval…", the demo videos and the monitor, every paid button disabled; approve it on `/admin` with a little credit, start one cheap action (an Ask question on an own video costs $0.01), and see the credit drop. Then suspend that test account (accounts can't be deleted from the app).
8. **Stray file:** `~/uploads/merkel-osang.mp4` (1.5 GB, outside the app's volumes) is the owner's call: delete it (`rm ~/uploads/merkel-osang.mp4`) once the Merkel interview is on the server as a public demo session, or keep it as the upload source until then. It takes space on the same disk the guard measures.

**Behind Caddy.** Login throttling reads the client address from the first `X-Forwarded-For` value: Caddy's `reverse_proxy` replaces whatever a client sent with the real peer address (the client is not a trusted proxy), and `web` publishes no port, so only Caddy reaches it. A CDN or another proxy in front of Caddy would make every client look like that proxy's address. Sign-in, register and sign-out refuse a cross-site `Origin` (CSRF): the check compares the `Origin` host with `X-Forwarded-Host` / `Host` (Caddy passes the browser's), never with the server's own URL, which behind Caddy is the container's listen address (`https://0.0.0.0:3000`).

**Rollback.** 0040 and 0041 add tables and a column with a default, and 0041 only changes `persons.created_by` of custom persons to `owner`, so the previous code runs on the new schema; it needs `APP_PASSWORD` back in `.env` (its compose file requires it). Credit entries and accounts made meanwhile stay in the database unused.

### Rollout of the capstone-push branch (migrations 0026–0033), in this order

One update brings Ask on LangGraph with approval (0026), word counts (0027), Ask across videos (0028, 0029), the monitor's search by meaning for speeches (0030) and for votes and bills plus party blocs (0031), "Clip this speech" (0032) and the main bill of a deputy's opinions, substitutes and amendments (0033). Do it the evening before a demo, never on demo day, when nothing is processing, and away from the worker's 09:00 and 10:00 UTC jobs (`monitor.refresh`, `monitor.embed`).

1. **Pre-deploy checks.**
   - Disk: `df -h /` shows at least 15 GB free before the build.
   - Export gate: from this update a made video (plain or burned-in) is offered on Export and in "Download all" only while its clip passes the export checklist *now*, for every clip, not only Ask's clip packages. A clip rendered earlier whose checklist fails today (an outdated subtitle track, a new warning not acknowledged, a protected person) disappears from Export and the zip until it is fixed. List the rendered clips per session now, to compare after the update (step 7):

     ```bash
     $C exec -T postgres psql -U digestor -d digestor -c "select s.id, s.title, count(*) as rendered from clips c join sessions s on s.id = c.session_id where c.render_status = 'done' and c.deleted_at is null group by s.id, s.title order by s.title"
     ```

2. **Back up the database** (see Backups below): `$C exec -T postgres pg_dump -U digestor -d digestor -Fc > digestor-$(date +%F)-before-capstone-push.dump`, and copy it off the server.
3. **Update:** merge the branch into `main` on GitHub (or pull the branch), then on the server `git pull` and `$C up -d --build`. The `migrate` service applies 0026–0033.
4. **Check the start:** `$C logs migrate` ends without an error, and `$C logs worker | grep "worker ready"` shows `worker ready (… monitor.embed; http :8790)`. At start the worker runs the Ask checkpointer's `setup()`, which creates its tables in the `ask_graph` schema; if that fails the worker stops (and restarts in a loop), so read `$C logs worker` before going on.
5. **Word counts** ("Words used more than the chamber", 0027): rebuild them once from the stored speeches (no Câmara calls, about 15 s); without it the deputy page says "There isn't enough speech text yet to show which words stand out." until the next 09:00 UTC refresh:

   ```bash
   $C exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-backfill.ts --words
   ```

   **Main bills** (0033: a deputy's "PRL 1 · Parecer da Relatora…" rows become "PRL 1 on PL 1761/2025"): read this year's bills file again and fetch the missing main-bill labels from the Câmara API (about 4,900 calls the first time, 4 in flight; dev took 27 min, with 80 calls answered 504 and left for a rerun or the nightly refresh; no paid calls; safe to stop and rerun, it continues). Without it the nightly refresh fills them 1,000 a night; until then such a row shows "PRL 1" without its main bill:

   ```bash
   $C exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-backfill.ts --bill-mains
   ```

6. **Meaning index, one run for 0030 and 0031 together** (speeches, then roll calls and signed bills; local e5 model, no paid calls; safe to stop and rerun, it continues where it stopped). Memory is the constraint on the CX23 (2 vCPU, 4 GB + 4 GB swap): steady state is about 3 GB (the worker about 950 MB with the e5 model resident, Chroma about 1 GB, Postgres about 430 MB), and `exec`-ing the script inside the running worker would load a second model (the worker reached about 2.5 GB in dev). So stop the worker and run the script in a one-off container instead, then start the worker again:

   ```bash
   $C stop worker
   $C run --rm --no-deps worker pnpm --filter @digestor/worker exec tsx scripts/monitor-embed.ts
   $C up -d worker
   ```

   Expect about 2 hours or more of CPU on 2 vCPU (dev, 4 CPUs: 38 min for 7,899 speeches, 27 min for 39,646 bills). Watch `free -m` and `docker stats` in a second shell; if swap fills, stop it (Ctrl-C) and rerun later, it continues. While the worker is stopped the topic search shows word results with "Search by meaning isn't available right now", and nothing is processed (no analysis, render or Ask), so start no upload meanwhile. After `up -d worker`, check `docker stats` for Chroma's memory with the three collections loaded (with `VECTOR_STORE=chroma` the worker warms them at startup and every 10 minutes). Chroma grows with use: on dev it was 1.1 GB on 6 December 2026 and was killed at 2.1 GB on 7 December, which is one reason for migration 0042. With `VECTOR_STORE=postgres` nothing keeps the collections loaded.
7. **Export gate check:** for each session listed in step 1, open its Export page (or `curl` `/api/sessions/<id>/download?choice=files&check=1` with the sign-in cookie) and compare with the rendered count. A clip whose video no longer shows has a failing checklist on Prepare: fix it there (rebuild an outdated track, acknowledge or fix the warning) before the demo.
8. **Next morning:** `$C logs worker | grep monitor.refresh` (the first refresh after the update reads the party blocs) and `$C logs worker | grep monitor.embed` (the daily catch-up at 10:00 UTC, now small).
9. **Leave `MONITOR_CLIP_ENABLED` unset** on this server (YouTube blocks its IP; see migration 0032 below). 0028 and 0029 (Ask across videos) need nothing.
10. **User test:** `docs/capstone/user-test.md` needs this branch deployed *and* the Osang × Merkel interview run on production (upload it there and let it reach `ready` before the test).

**Rollback.** 0026–0033 only add schemas, tables and columns (each new column nullable or with a default), so the previous code runs on the new schema: `git checkout <previous commit>` and `$C up -d --build` (no restore needed). An Ask answer waiting for approval (`waiting`) stays unanswered under the old code. Restore the step-2 dump only if the data itself went wrong.

The sections for 0030, 0031 and 0032 below explain each change; on production follow the order above (step 6 replaces their `exec` commands).

### Once, when updating to the step runner (migration 0019)

The pipeline no longer uses LangGraph; its position is the `pipeline_runs` table and migration 0019 drops the `checkpoint*` tables.

- Update when nothing is processing. This must return no rows (sessions at `awaiting_context` are safe: a resume continues them):

  ```
  select id, stage from sessions where stage not in ('ready','failed','awaiting_context');
  ```

  Why: `up -d --build` runs `migrate` (it drops the checkpoint tables) while the old worker still runs for a few seconds.
- Dev/demo: sessions seeded by an older `seed-demo.ts` have no run row and would run the paid pipeline on Continue or Skip. Delete them, or give them a done row:

  ```
  insert into pipeline_runs(session_id,next_step) select id,'done' from sessions where title like '%(seeded)' on conflict do nothing;
  ```
- If an older worker ran after 0019, it recreated empty `checkpoint*` tables; drop them:

  ```
  DROP TABLE IF EXISTS "checkpoint_writes", "checkpoint_blobs", "checkpoints", "checkpoint_migrations";
  ```

### Once, when updating to the resume round (migration 0020)

Migration 0020 adds a CHECK on `pipeline_runs.next_step`. Before updating, this must return no rows (otherwise the one-shot `migrate` fails and `web` and `worker` don't start):

```
select next_step, count(*) from pipeline_runs where next_step not in ('download','ingest','transcribe','match_record','understand_context','ask_context','match_record_late','name_speakers','index','analyze','done') group by 1;
```

### Once, when updating to the Câmara monitor (migration 0022)

`up -d --build` runs migrations 0021 (LLM cost per analysis version) and 0022 (the monitor tables; it creates the `unaccent` and `pg_trgm` extensions, which ship with the `postgres:17` image and with the pgvector image used since 0042). Then load the 2026 data once (about 6 minutes; safe to run again):

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-backfill.ts
```

It prints the counts (dev on 2026-11-11: 568 deputies, 8,055 speeches, 126 roll calls, 51,450 votes; 74 MB). Open `/monitor` and search a deputy and a topic. The worker refreshes it daily at 09:00 UTC; the next morning check the log line:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs worker | grep monitor.refresh
```

Query translation uses `OPENROUTER_API_KEY` from `.env` in the `web` container (without it, searches run on the words as typed).

### Once, when updating to the monitor workspace (migration 0023)

`up -d --build` runs migration 0023 (history, profiles, guidance, sessions and presence, bills and authors; party on the day for speeches and at the vote for votes). Then rerun the backfill once so the new tables fill (about 16 minutes now: it also reads every deputy's history and profile; safe to run again):

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-backfill.ts
```

Dev on 2026-11-11 printed: 568 deputies, history and profiles 568 ok / 0 failed, 1,700 guidance rows, 82 plenary sessions, 38,497 presence rows, 52,205 bill authorships, in 927 s. Check `/monitor` (pick a deputy in the "Find a deputy" box, open a roll call from a topic search) and one deputy's page: the party timeline, "Present at N of M…" and the bills list show. The nightly refresh now also reads every deputy's history (568 calls) and, on Mondays, every profile.

### Once, when updating to the monitor fix round (migration 0024)

`up -d --build` runs migration 0024: speeches get `url_text` (the Câmara's page for the text) and `text_file` (published as an attached file), the Windows-1252 leftovers in speech texts become the characters they stand for (em dashes, curly quotes), and the speeches that carried a .docx keep only their heading. The backfill above (run once for 0023) also fills `url_text` for older speeches; when 0023 and 0024 deploy together, one backfill run covers both. Dev on 2026-11-11: 8,055 speeches reloaded, 4,353 with a text link (the API has none for the rest), 5 attached files, no C1 characters left, in 718 s. The nightly refresh recomputes the speech keys of the cleaned speeches inside its 60-day window once (nothing links to keys yet).

### Once, when updating to video evidence (migration 0025)

`up -d --build` runs migration 0025: `parl_session_videos` (each held plenary's official YouTube video and the state of matching it) and `parl_speech_videos` (each speech's start and end second in that video, keyed by the speech key). With `MONITOR_VIDEO_ENABLED=true` the worker matches one session every 5 minutes on its own (`monitor.video`; captions only, no video is downloaded). **Leave it unset on this server**: on 2026-11-12 YouTube blocked the server's IP for caption fetches even with the cookies (rotated twice, after about 25 requests each). Unset or anything but `true`, the worker removes the job's schedule at startup and logs `monitor.video: off`. The sessions are matched from a home connection instead, once a week (any day after Thursday's plenary; a run that finds nothing to do is harmless), from the Mac with Colima running:

```
pnpm monitor:videos:prod            # every session that needs it, 20 s apart; --max N to stop earlier
```

`scripts/monitor-videos-prod.sh` reads `PROD_SSH` (`deploy@<server>`) and `PROD_SSH_KEY` from the local `.env`, opens an SSH tunnel to the prod postgres container (its address and password are read over SSH at run time; the database is never exposed), runs `scripts/monitor-videos.ts` in a throwaway local worker container against it, with the local code and no YouTube cookies, and closes the tunnel. It queues new held plenaries, plenaries whose speech texts arrived since their last match, and plenaries whose speeches got new keys (the nightly refresh stored a revised text, so their stored moments point nowhere). Safe to stop and rerun. The local code must match what prod runs (deploy first if the monitor schema changed).

On the server itself the same script would run with `docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-videos.ts --pause 180`, but YouTube blocks it there.

The same update makes the nightly refresh remove speeches the Câmara files under two deputies with overlapping names (Mauricio Marcon's under Marcon too); the first refresh after the update cleans the stored ones (109 in dev on 2026-11-12).

### Once, when updating to the monitor's search by meaning (migration 0030)

`up -d --build` runs migration 0030 (`parl_speech_embeddings`: which speeches are in the meaning index) and starts the worker's internal HTTP endpoint on port 8790. Nothing publishes that port in production: the web container reaches it on the compose network as `http://worker:8790` (`WORKER_URL`, set in `docker-compose.prod.yml`; no `.env` change needed). Then build the index once (local e5 model, no paid calls; safe to stop and rerun, it continues where it stopped):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-embed.ts
```

Dev on 2026-11-13 (the Mac's Colima VM, 4 CPUs): 7,899 speeches in 23,460 chunks in 2,284 s (about 38 minutes; the worker test suite ran alongside for part of it); the worker container used about 2.5 GB of memory while the script ran inside it (`docker stats`). The worker also keeps the e5 model loaded from startup now (it serves every search): about 1 GB idle in dev (940 MB to 1 GB), where it was loaded only for Ask before. On the 4 GB CX23 that leaves little room, so run the script when nothing else is processing (no analysis, render or Ask running). Until it has run, the topic search shows word results with the note "Search by meaning isn't available right now" (the same happens whenever the worker is restarting). Afterwards the worker adds each day's new and revised speeches at 10:00 UTC (`monitor.embed`, an hour after the refresh), at most 2,000 speeches a run: skipping the script, the daily job would build the index in steps over about four days instead (the note shows until the first run). Check the next morning:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs worker | grep monitor.embed
```

Chunks of speeches sent in writing ("DISCURSO NA ÍNTEGRA ENCAMINHADO …") leave out that header since the review round of 2026-11-13; the dev index built before keeps it in their first chunk (it hardly moves a search). Production builds its index after the change, so nothing to do there.

### Once, when updating to vote and bill search by meaning and party blocs (migration 0031)

`up -d --build` runs migration 0031: `parl_record_embeddings` (which roll calls and bills are in the meaning index, with the md5 of the text embedded) and `parl_blocs` / `parl_bloc_parties` (the Câmara's party blocs with their member parties). Nothing to set in `.env`.

- **Blocs:** the next nightly refresh (09:00 UTC) reads `/blocos` and each bloc's parties; from then on the guidance of "Bl UniPpPsd..." also reaches MDB, Republicanos, Podemos, PSDB and Cidadania deputies (in dev: votes with a comparable guidance went from 31,892 to 41,387 of 51,450). Until that run nothing changes. A failing bloc fetch keeps the stored blocs and never fails the refresh.
- **Meaning index for votes and bills:** run the embed script once more; it skips the speeches already in the index and embeds the roll calls and the signed bills (one short text each; local e5 model, no paid calls; safe to stop and rerun):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/monitor-embed.ts
```

Dev on 2026-11-13 (Colima, 4 CPUs): 126 roll calls in 20 s and 39,646 signed bills in about 27 minutes (1,646 s in all; the worker test suite ran alongside for part of it). With `VECTOR_STORE=chroma` the worker loads both collections into Chroma at startup, so the first search after a restart is not slow. Until it has run, a deputy's vote and bill text boxes show word matches with "Search by meaning isn't available right now" (the speech search is not affected). Afterwards the daily `monitor.embed` job adds new or changed roll calls and bills after the day's speeches, within the same 2,000-item cap; skipping the script, the daily job would take about three weeks to embed the year's 41,000 bills.

### Once, when updating to "Clip this speech" (migration 0032)

`up -d --build` runs migration 0032: `sessions.source_start_ms` / `source_end_ms` (the part of the source video a session holds; null = the whole video). Nothing else changes on this server: the monitor's "Clip this speech" (a speech's video moment ± 20 s opened as a Digestor session, `POST /api/monitor/clip`) is on only with `MONITOR_CLIP_ENABLED=true` in `.env` (read by the web container), and **stays unset here** unless the owner decides otherwise: the download is yt-dlp's, and YouTube blocks this server's IP (see video evidence above). Off, opening a speech's video ("Watch the speech") shows under the player "Clipping downloads the video from YouTube, which this server can't do. Open the monitor on your own computer to clip this speech." On a Mac with Colima, start the web app with the flag (`MONITOR_CLIP_ENABLED=true pnpm --filter @digestor/web dev`, or put it in `.env`).

yt-dlp downloads only the part (`--download-sections "*<start>-<end>"`, keyframe-approximate, from the plain https formats only: on an 8-hour plenary stream the HLS format never started; a video without them fails at once). A part may take 4 × its length (at least 10 minutes); past that yt-dlp and its ffmpeg are stopped and the session fails with "YouTube is sending this part too slowly. Please try again later." Parts over 60 minutes are refused before a session is made. Dev on 2026-11-13: a 97 s speech (137 s part, 1080p AV1, 19 MB) downloaded in about 2 min 20 s (YouTube serves it at about playback speed) and reached the context check 7.5 min after the click, with the Câmara record matched.

### Once, when updating to the 2026-11-23 round (migrations 0037–0039)

`up -d --build` runs 0037 (`clips.subtitle_highlight`, default off), 0038 (`ask_messages.archived_at`, for "New conversation") and 0039 (`clips.audio_key`, the clip's audio-only `.m4a`). Then give older subtitle tracks their word times once (safe to run again; `--dry` only counts):

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/backfill-track-words.ts
```

Clips rendered before this update have no `.m4a`: Export says so, and "Make the videos" makes it (it re-runs that clip's plain render).

### Once, when updating to AI goes first (migration 0036)

Nothing to run by hand. `up -d --build` runs migration 0036: `sessions.goal` (nullable text) and `clips.edit_version` (integer, default 0, so existing clips start at version 0). No new environment variables and no new queue (the goal starts Ask through the existing `ask.run`). Sessions with no goal behave as before; an Ask card made before the update has no recorded clip versions and is not checked for staleness.

### Once, when updating to the 2026-11-19 round (migrations 0034, 0035)

`up -d --build` runs migration 0034: two plain indexes (`clip_events.clip_id`, `ask_actions.message_id`), and 0035: a nullable `library_ask_messages.not_searched` (older answers keep null and show no "Not searched" line). Nothing to backfill. The same update moves Next.js to 16.4.6 and zod to 4.6.7 (security fixes); the JSON schemas sent to the model are unchanged on the wire.

### Once, when updating to main bills (migration 0033)

`up -d --build` runs migration 0033: `parl_bills.main_bill_id` / `main_bill_label` (nullable). An opinion, substitute or amendment (PRL, SBR, EMC…) is numbered inside its main bill and has year 0 in the Câmara's data; the bulk `proposicoes` file names that bill (`uriPropPrincipal`; the API's `/proposicoes/{id}` of the item answers null), so the refresh stores its id and, when the same file holds the main bill, its label; older main bills are asked from the API (`fillMainBillLabels`, at most 1,000 a night, an unknown id stored as "" and not asked again). The deputy page lists such a row as "PRL 1 on PL 1761/2025" ("PRL 1 sobre o PL 1761/2025"), never "/0", and a row without a summary says "No summary published." Run `monitor-backfill.ts --bill-mains` once (step 5 of the rollout).

### Once, after updating to speaker names (Plan 3)

Sessions analysed before speaker names existed keep their names only in the context card, so Who's who shows "No name yet" and their clips fail the speaker check. Import the card's names as proposals (confirm them in Who's who afterwards). It skips every session that already has names, so running it again is safe, and it never calls an LLM:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/import-names.ts
```

If the same person shows twice in Who's who (a custom name next to the official record person), fold the duplicates together. It merges only same-name pairs where one row is official, and a second run changes nothing:

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec worker pnpm --filter @digestor/worker exec tsx scripts/merge-persons.ts
```

## Backups

The database lives in the `pgdata` volume and files in the `appdata` volume (volume names are prefixed with the compose project name, usually the folder name, for example `digestor_pgdata`).

Back up Postgres with a logical dump (safe while running; best with nothing processing, because a restore also brings back the jobs that were queued or running then, and the worker may run them again, paid steps included):

```
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T postgres \
  pg_dump -U digestor -d digestor -Fc > digestor-$(date +%F).dump
```

Since migration 0042 the dump holds the search vectors too, so it is bigger and slower to make: on dev 157 MB in 18 s (21 MB before). Count on that when keeping several, and when copying them off the server. In return a restore brings search by meaning and Ask's search back without hours of embedding (with `VECTOR_STORE=postgres`; Chroma's own volume, `chromadata`, is in no backup).

**Restore** into an empty database beside the live one, then swap the names. The site keeps running until the swap, and the old database stays until you drop it. Everything written after the dump is missing from the restored database. Check the disk first: for a while there are two databases.

1. Create the empty database and restore into it:

   ```bash
   $C exec -T postgres psql -U digestor -d postgres -c "select datname, datcollate, datctype from pg_database where datname = 'digestor'"   # en_US.utf8 twice; otherwise use what it shows below
   $C exec -T postgres createdb -U digestor -O digestor -T template0 -E UTF8 --lc-collate=en_US.utf8 --lc-ctype=en_US.utf8 digestor_restored
   $C exec -T postgres pg_restore -U digestor -d digestor_restored --exit-on-error < digestor-YYYY-MM-DD.dump; echo "exit $?"
   $C exec -T postgres psql -U digestor -d digestor_restored -c "vacuum analyze" -c "select (select count(*) from sessions) as sessions, (select count(*) from users) as users, (select count(*) from parl_speeches) as speeches"
   ```

   Expect no output from `pg_restore`, `exit 0`, and counts that fit the day of the dump. Anything else: `$C exec -T postgres dropdb -U digestor digestor_restored` and look at the message; the live database wasn't touched.
2. Swap the names, with `web` and `worker` stopped:

   ```bash
   $C stop web worker
   $C exec -T postgres psql -U digestor -d postgres -1 -v ON_ERROR_STOP=1 -c "alter database digestor rename to digestor_before" -c "alter database digestor_restored rename to digestor"
   $C run --rm migrate          # "migrations applied"; needed when the dump is older than the code
   $C up -d web worker
   ```

   "is being accessed by other users" means something is still connected (an open `psql`, the weekly video script's tunnel): both names are unchanged. Close it and repeat this step from `$C stop web worker` (if you pasted the whole block, they are running again on the old database).
3. Check the site. To go back, also when `migrate` fails and the site stays down:

   ```bash
   $C stop web worker
   $C exec -T postgres psql -U digestor -d postgres -1 -v ON_ERROR_STOP=1 -c "alter database digestor rename to digestor_restored" -c "alter database digestor_before rename to digestor"
   $C up -d web worker
   ```

   Once all is well: `$C exec -T postgres dropdb -U digestor digestor_before`.

Checked on dev on 7 December 2026 with scratch databases: a dump made that day (157 MB, 12 s) and one made before 0042 (21 MB, 7 s) both restored with exit 0; in the first, all 61 tables had the row counts of the original, the vectors kept their storage and a search gave the same result. The swap, the way back, the refusal while a client is connected, and 0042 on the old dump were tried too (the migration with dev's worker image, not with the `migrate` service). Don't restore over the live database with `pg_restore --clean --if-exists`: it ends with exit 1 and three errors about pg-boss's partitioned tables, among which a real error is easy to miss.

A dump made since 0042 restores only into the pgvector image. A dump made **before** 0042 has no vectors, and one made before the copy (step 4 of that section) has only some: set `VECTOR_STORE=chroma` in `.env` before step 2, then run the copy again and switch back after its `exit 0`. If it stays "NOT OK" for speeches, run it again after the next daily job (10:00 UTC): a speech whose text was revised since the dump gets its new vectors only then.

Copy dumps off the server (for example with `scp`). Uploaded and rendered files are short-lived by design (`VIDEO_RETENTION_DAYS` for the source video); to keep them too, archive the files volume:

```
docker run --rm -v digestor_appdata:/data -v "$PWD":/backup busybox tar czf /backup/appdata-$(date +%F).tgz -C /data .
```

## YouTube links on a server

YouTube often asks for a bot check when downloads come from a data-centre IP. Without cookies a YouTube link may then fail with "YouTube blocked this download from the server. Download the video yourself and upload the file instead." Uploads always work.

To get past the bot check, give the worker the cookies of a logged-in YouTube session:

1. Use a separate Google account, not your personal one: YouTube can flag or suspend accounts used for downloads.
2. In a private/incognito browser window, log in to YouTube, then open `https://www.youtube.com/robots.txt` in the same tab.
3. Export the `youtube.com` cookies in Netscape `cookies.txt` format (for example with the "Get cookies.txt LOCALLY" extension), then close the private window without logging out. Closing it this way keeps YouTube from rotating the cookies you just exported.
4. Save the file as `secrets/youtube-cookies.txt` in the repo folder on the server (`secrets/` is git-ignored and kept out of images; the worker mounts it read-only at `/secrets`), and `chmod 600` it.
5. Set `YTDLP_COOKIES_FILE=/secrets/youtube-cookies.txt` in `.env` and run `docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d worker`.

The mounted file is never changed. The worker keeps a live copy in the data volume (`/data/.youtube/cookies.txt`, owner-only) that yt-dlp updates after every request with the cookies YouTube refreshed, as a browser would; on 2026-11-12 a session used with a fresh copy every time was rotated after about 20 requests. Requests that use the cookies run one at a time. Replacing `secrets/youtube-cookies.txt` with a new export is enough: the worker notices the change on the next request and starts the live copy again from it (no restart needed). When YouTube blocks a download or a caption fetch despite cookies, the worker logs "blocked even with YTDLP_COOKIES_FILE: the cookies may have expired"; export fresh ones (and never open that account in a browser afterwards). A missing file is logged and the request goes ahead without cookies.

## US House and Senate records (key required)

Speaker names for US floor sittings come from the Congressional Record on GovInfo (`https://api.govinfo.gov`, one package `CREC-YYYY-MM-DD` per day). It needs a free api.data.gov key (sign up at `https://api.data.gov/signup/`, instant, about 1000 requests per hour) in `API_DATA_GOV_KEY`; apply it with `docker compose up -d worker`. Without it a linked US record fails with "API_DATA_GOV_KEY is not set on the server." and is not retried. The public `DEMO_KEY` works for a trial but allows only about 10 requests an hour. A sitting costs one request for the day's list plus one or two per House or Senate item, so a long day can take a few hundred requests. The daily edition appears the next morning (US time); a fresh sitting waits up to 3 days and is retried.

## Bundestag records (optional key)

Speaker names for German sittings come from the Bundestag's open-data Plenarprotokoll XML. Digestor finds the file by reading the list on `https://www.bundestag.de/services/opendata`; if Bundestag changes that page and the list can't be read, the record shows an error that names the list URL. `BUNDESTAG_DIP_API_KEY` is an optional fallback: with a key (personal keys come from `parlamentsdokumentation@bundestag.de`; see the DIP API help page), a failed list falls back to the DIP API. Leave it blank to run without the fallback. The Bundestag publishes the finished protocol some days after a sitting, so a fresh sitting waits (up to 21 days) and is retried.

## Local production rehearsal

You can run the production stack on your laptop next to the dev stack by using a separate compose project and other ports (so dev data is untouched):

```
PUBLIC_HOSTNAME=localhost HTTP_PORT=8080 HTTPS_PORT=8443 POSTGRES_PASSWORD=<letters-and-digits> \
  docker compose -p digestor-prod -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Open `https://localhost:8443` (Caddy uses its own local certificate; accept the browser warning). Tear it down with the same variables and `down -v` (removes only the `digestor-prod` volumes).

## Official parliament video links

Checked 2026-11-04 with yt-dlp 2026.10.26 inside the worker container (`docker compose exec worker yt-dlp --simulate --print title --print "%(upload_date)s %(duration)s %(extractor)s" <url>`). A host counts as accepted only if it returns a title and a duration. None did, so the link tab still accepts YouTube only and no code changed.

| URL tried | Outcome |
|---|---|
| `https://www.bundestag.de/mediathek/video?videoid=7666987` (current Mediathek page URL) | `Unsupported URL` (generic extractor; the Bundestag extractor does not match this path) |
| `https://www.bundestag.de/mediathek?videoid=7666987` (the only form the Bundestag extractor matches) | extractor runs, page 404s; generic title `Bundestag video #7666987`, duration and date `NA` |
| `https://live.house.gov`, `https://live.house.gov/?date=2026-11-03` | `Unsupported URL` (player is JS; no video URL in the HTML) |
| `https://clerk.house.gov/Videos` | 404 |
| `https://www.senate.gov/legislative/floor_activity_pages.htm`, `https://www.senate.gov/isvp/?type=live&comm=floor&filename=floor111126` | 403 (Akamai blocks the server, `senate.gov:isvp` extractor never gets the page) |

Mediathek sitting: the video page `<title>` reads "104. Sitzung vom 04.11.2026, TOP 1: ..." and the Mediathek list fragment (`/ajax/filterlist/de/mediathek/...`) carries the date and "N. Sitzung". It is plain HTML, but parsing it needs a fetch, which `parseRecordRef` (pure) does not do, so a Mediathek link in the record field still gets "Paste the date or sitting number instead." Recheck when yt-dlp's Bundestag extractor is fixed for `/mediathek/video?videoid=`.
