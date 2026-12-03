# Public accounts, approval and credit (design)

Date: 2026-12-01 · Target: done on dev by **Fri 4 Dec 2026** (about 2.5 working days: Tue afternoon, Thu, Fri; Wed is off) · Deploy: the week after, only on the owner's explicit yes.

## Why

The owner wants to open Digestor to the public: anyone can register and look around, but nobody can spend the owner's money until the owner approves them and gives them credit. The owner must see who the users are and what each has spent. It also makes Digestor a stronger portfolio and demo piece (a real multi-user product, not a single-owner tool behind one password).

## Goals

- **Register and sign in** with email and password. No email is sent (no verification, no reset by email).
- **Three account states:** `pending` (just registered), `approved`, `suspended`. Only the owner (role `admin`) changes them.
- **Before approval nothing costs money.** A pending or suspended user can:
  - look at the **public demo sessions** the admin marked (Briefing, Prepare, Export read only, every paid or editing control hidden or disabled with "Available once your account is approved");
  - see their own empty space (Sessions, `/new` with a "Waiting for approval" notice and the forms disabled);
  - use the **Câmara monitor** (open to everyone, signed in or not; its only paid call, the query translation, costs a fraction of a cent). `POST /api/monitor/clip` is a paid action like any other.
- **Credit in dollars per user.** The admin grants credit (for example US$ 2). Every paid action debits its estimate (the rates already in `packages/core/src/cost.ts`) before it starts; without enough credit the action is refused with a plain sentence and the price shown. The admin sees, per user: credit granted, charged so far (estimated), remaining, and the recorded analysis cost of their sessions (`sessionSpending`, the only real dollars recorded today).
- **Per-user limits, editable by the admin**, with defaults for new users: at most **120 min** of video per session, **2 GB** per uploaded file, **1** session processing at a time.
- **Data separation.** Each user sees and changes only their own sessions, analyses' personal layers (selections, clips, subtitle tracks), Ask threads, Ask across videos, problem reports and custom persons. Public demo sessions are readable by everyone and changeable only by their owner.
- **Admin page `/admin`** (admin only): users list (email, state, registered, credit, charged, remaining, limits), Approve / Suspend / Reactivate, add credit (with a note), edit limits, reset a password (the admin types a temporary one), mark sessions public or private, free disk space on the server.
- **Disk guard.** New uploads and YouTube links are refused when the data disk has less than 5 GB free (`MIN_FREE_DISK_GB`, default 5): "The server is full right now. Please try again later." The admin page shows the free space.
- **Retention:** public demo sessions are never cleaned up (files, run row, Ask threads, Chroma index stay), so they keep playing. At launch, production goes back to `VIDEO_RETENTION_DAYS=14` (an `.env` line at deploy, the owner's call).
- **Legal pages:** `/impressum` and `/privacy`, linked from the footer and the register page, with placeholder text the owner replaces (Germany: Impressum and a GDPR privacy notice are normally needed for a public sign-up; not legal advice).

## Non-goals (this round)

- Object storage (Hetzner Object Storage): next round, after accounts. Files stay on the server's disk.
- Google sign-in, email verification, "forgot password" by email, magic links.
- Payments, self-service top-ups, invoices.
- Teams or sharing between users (other than public demo sessions).
- Metering real dollars for transcription, Ask, subtitles and the rest (credit uses estimates; analysis keeps its recorded cost).
- Deploying. Done for Friday is on dev.

## Anti-goals (a failure even if it works)

- Any path where a pending, suspended or out-of-credit user starts a paid job (including through the worker, a retry or Ask).
- Any route or page where user B can read or change user A's data by guessing an id (sessions, clips, tracks, files, events stream, Ask actions, reports).
- The owner's existing sessions, clips and Ask threads lost or orphaned by the migration.
- A public demo session losing its video to retention before the journalist demo (week of 7 or 14 Dec).
- Passwords stored or logged in clear text; error messages that say whether an email is registered.

## Constraints

- Next.js 16 (App Router, Cache Components, middleware), Drizzle, pg-boss, one web instance and one worker on a 2 vCPU / 3.7 GB VPS. Read `nextjs16-gotchas` and `pgboss-gotchas` before building.
- `@digestor/core` stays client-safe; DB code comes from `@digestor/core/server`.
- The streamed upload route bypasses middleware (`api/sessions/upload$`); it must check the user itself and enforce the size limit while streaming.
- Never install or run ffmpeg / yt-dlp on the host; the web app cannot read a YouTube duration itself.
- Migrations continue from 0039 (next: 0040).
- Copy follows `digestor-ui` (plain sentences, no arrow glyph, confirm dialogs on one-click actions that change data).

## Approaches considered

1. **Own small auth (chosen).** `node:crypto` `scrypt` password hashes; an opaque session token in an `httpOnly`, `SameSite=Lax`, `Secure` (in production) cookie, stored hashed in an `auth_sessions` table; login attempts rate-limited in memory per IP and per email (one web instance). Fits the existing cookie gate, has no OAuth or email to support, and has the fewest unknowns under Next 16.
2. **Better Auth** (Drizzle adapter, admin plugin with roles and bans). Less code to write, but its own tables and conventions, and integration risk with Next 16 middleware and Cache Components in a 2.5-day window.
3. **Auth.js (NextAuth v5) Credentials provider.** Credentials are second-class there (JWT sessions only, no built-in register), so we would still write most of it.

The owner picked the scope ("Option 1": everything in one round, demo sessions included) and handed the how to the builder; approach 1 is the builder's recommendation.

## Design (decided)

### Accounts

- Table `users` (migration 0040): `id` text primary key (uuid), `email` unique (lower-cased), `password_hash`, `role` (`admin` | `user`), `status` (`pending` | `approved` | `suspended`), `max_video_minutes` (default 120), `max_upload_mb` (default 2048), `max_concurrent` (default 1), `created_at`, `approved_at`, `approved_by`.
- Table `auth_sessions`: `token_hash` primary key, `user_id`, `created_at`, `expires_at` (30 days), `last_seen_at`. Sign out deletes the row; suspending a user does not sign them out (they simply can't spend), resetting a password deletes their sessions.
- Pages: `/register` (email, password ≥ 10 characters, link to privacy), `/login` (replaces the password gate), sign out in the app bar menu. A pending user lands on Sessions with a banner: "Your account is waiting for approval. You can look at the demo videos and the Câmara monitor meanwhile."
- `APP_PASSWORD` gate is removed. Middleware lets through without a user: `/login`, `/register`, `/impressum`, `/privacy`, `/monitor/**` and `/api/monitor/**` except `/api/monitor/clip`; everything else needs a signed-in user (pages redirect to `/login`, API answers 401). Middleware only checks that a cookie is present and well formed; routes and pages load the user from the DB (`requireUser`, `requireApproved`, `requireAdmin` in `lib/`).
- First admin: `scripts/create-admin.ts <email>` (password from an env var or a prompt), run once per environment. It creates the admin and, in the same transaction, reassigns every row owned by `"owner"` (every `owner_id` column, `persons.created_by`, ask and library messages, reports) to the admin's id.

### Ownership

- `OWNER_ID` goes away as a constant used for access: each request uses the signed-in user's id; the worker uses `sessions.owner_id` of the session it works on (for example `pipeline/run.ts` creating custom persons and human attributions).
- Every route that takes an id resolves it to its session and checks `session.owner_id === user.id` (or, for reads only, `session.is_public`). Not found and not yours answer the same 404. This covers `clips/[id]`, `tracks/[id]`, `moments/[id]`, `analyses/[id]`, `ask-actions/[id]`, `files/[id]/[...file]`, `sessions/[id]/*` including the `events` stream, and the server pages under `/s/[id]`, `/`, `/reports`.
- `persons`: add `owner_id` (null for official persons, shared; set for custom persons, visible only to that owner). Suggestions and name searches show official persons plus the user's own.
- `sessions.is_public` boolean (default false), set only by the admin. Non-owners see a public session read only; every mutating route still requires the owner.
- `/reports`: each user sees their own reports; the admin sees all.

### Credit

- Table `credit_entries` (append-only ledger): `id`, `user_id`, `amount_usd` (numeric; positive = credit or refund, negative = charge), `kind` (`grant` | `charge` | `refund` | `adjust`), `action` (for example `upload`, `youtube`, `reanalyze`, `ask`, `library_ask`, `subtitle_translation`, `briefing_translation`, `find_more`, `clip_speech`), `session_id` nullable, `ref` nullable (message, track or request id), `note`, `created_by`, `created_at`. Balance = sum.
- `chargeOrRefuse(tx, userId, action, usd, refs)` in core: under `pg_advisory_xact_lock(hashtext('credit:' || userId))` it checks `status = approved` and balance ≥ usd, then inserts the charge, in the same transaction as the row the action creates or claims (session, Ask message, track, request), before the job is sent. If the send fails, the existing rollback or release path also gives the charge back (rollback, or a `refund` entry where the row stays).
- **All charges happen in web routes**, never in the worker, with one exception (settling, below). Paid entry points: `sessions/upload`, `sessions/youtube`, `sessions/[id]/reanalyze`, `sessions/[id]/ask`, `library-ask`, `clips/[id]/tracks` (translated languages only), `analyses/[id]/translations`, `sessions/[id]/find-more`, `monitor/clip`, and `ask-actions/[id]` on Approve or Edit when the card's changes queue subtitle translations (`make_clip_package` drafts, `update_clip` languages). Moment checks, official-record matching, renders and burns cost no dollars of their own and are covered by the action that caused them.
- **Videos are reserved, then settled.** The server can't trust a duration the browser reports, and a YouTube link's length is unknown before the worker reads it. So upload and YouTube reserve the user's maximum: `max_video_minutes` × `PROCESSING_USD_PER_HOUR` + `CAPTIONS_USD` + `ASK_USD_PER_QUESTION` when a goal was typed (the goal Ask is paid here, so the worker's `startGoalAsk` never charges). Once the worker knows the duration (YouTube: from metadata before downloading; file: from ffprobe in `preparing`), it either fails the session over the user's limit ("This video is longer than your limit of 120 minutes.") and refunds the whole reservation, or refunds the difference to the real estimate. The settle runs once per session (idempotent on `ref`). A session that fails before transcription starts refunds its reservation.
- The confirm dialogs keep showing the estimate; when the reservation is higher than the estimate they add "We hold up to $X and give back what isn't used."
- Refusals: pending or suspended, "Your account is waiting for approval." / "Your account is paused."; no credit, "Not enough credit: this costs about $0.45 and you have $0.12 left." (409, friendly copy in the UI next to the button). The Ask drawer and other paid buttons show the remaining credit in their muted price line.

### Limits and disk

- Upload: refuse early from `Content-Length` and stop while streaming past `max_upload_mb` (413, friendly). The global `MAX_UPLOAD_GB` stays as an upper bound.
- `max_concurrent`: count the user's sessions in a stage before `ready` that is not `failed` and not `awaiting_context` (waiting for the user does not block a new upload); at the limit: "You already have a video processing. Start the next one when it's done."
- Disk guard: `fs.statfs` on `DATA_DIR` in the upload and YouTube routes (and in `monitor/clip`); the admin page shows free and total.

### Retention

- `maintenance.cleanup` skips sessions with `is_public = true` (files, run row, Ask threads, Chroma index). Marking a session public after its video was removed changes nothing about its files (the admin page says the video is gone).

### Testing (the Friday done-line)

- Core unit tests: ledger balance, `chargeOrRefuse` (concurrent charges under the lock never overdraw), reserve/settle/refund idempotency, password hashing and token checks.
- Web route tests: an **isolation matrix**: for every route with an id, user B gets 404 (read) and 404 or 403 (write) on user A's resources, and a public session is readable but not writable by B. A **spending matrix**: every paid route refuses pending, suspended and out-of-credit users and writes no job.
- Worker tests: settle on duration (over limit fails and refunds; under refunds the difference), `cleanup` skips public sessions, the pipeline uses the session's owner.
- Manual run on dev (`digestor-run`): register a new account, see the demo sessions and the monitor, fail to spend; approve with $2 as admin; upload a short file, watch credit drop and settle; reach zero and see the refusal; a second account sees none of it.
- `docs/deploy.md`: a "Once, when updating to accounts (migration 0040)" section (create the admin, reassign `owner` rows, mark demo sessions public, set retention 14, remove `APP_PASSWORD`).

### Cut line

If Thursday evening is behind, the public demo sessions (read-only views for non-owners and the retention exemption) move to Monday; everything else lands Friday. The retention exemption must land before production goes back to 14 days.

## Left to the builder

- Exact table and column names beyond those above, indexes, and where each helper lives.
- How read-only rendering is done on Briefing, Prepare and Export (a `readOnly` prop threaded down, or a context), as long as no editing or paid control is usable and the API refuses anyway.
- Login rate-limit numbers (suggested: 10 failures per 15 min per email and per IP).
- Admin page layout (follow `digestor-ui`).
- Whether the YouTube duration read happens in the existing download step or a step just before it.

## Builder's calls (made while writing, the owner may change them)

- Monitor open to everyone, signed in or not.
- Waiting at the context check doesn't count towards "1 processing at a time".
- Suspended users keep signing in and can look, like pending ones; running jobs finish.
- A failed session refunds its reservation only if it failed before transcription started; later failures are handled by the admin with an `adjust` entry.
- Password minimum 10 characters, no other rules.
- The admin is never refused for credit, but their charges are still recorded, so the admin page shows the owner's own spending too.
- On a public session, other users see the owner's clips and subtitle drafts read only, but cannot download anything (no clip files, no "Download all", no SRT/VTT): the demo shows the product, not someone else's footage to take away.
- Approving opens a small dialog with a credit field prefilled with $2; the admin can change it or leave 0.
- No email reaches the admin on a new registration: the app bar shows the admin a count of pending users ("2 waiting") linking to `/admin`.
