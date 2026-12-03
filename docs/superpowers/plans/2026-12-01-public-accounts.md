# Public accounts, approval and credit — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Anyone can register and look around; only users the admin approved, with credit left, can start anything that costs money; every user sees only their own data; the admin manages users, credit, limits, demo sessions and sees disk space.

**Architecture:** Own small auth (scrypt hashes, opaque DB-backed session tokens in an `httpOnly` cookie). An append-only credit ledger in core; every paid web route charges through one wrapper (`withCharge`) that refunds when the route fails. Videos reserve the user's maximum at upload and the worker settles to the real estimate once the duration is known. Ownership is checked through one access helper that every id-taking route and page uses.

**Tech Stack:** TypeScript (strict, ESM), pnpm monorepo, Next.js 16 (App Router, Cache Components), Drizzle + Postgres, pg-boss 12, vitest, `node:crypto`.

**Spec:** `docs/superpowers/specs/2026-12-01-public-accounts-design.md` (read it first; this plan argues from it).

## Global Constraints

- Branch `public-accounts` from `origin/main` (5516986; fast-forward local `main` first). Commit steps run only if the owner has said commits are fine for this run (CLAUDE.md: commit only when asked; stage explicit paths, never a directory).
- Migration **0040** (`packages/core/drizzle/0040_accounts.sql`, generated with drizzle-kit like 0039).
- `@digestor/core` stays client-safe: password hashing and repo code go under `@digestor/core/server`. Core relative imports use `.ts`; the worker uses `.js`.
- Read `nextjs16-gotchas` before Tasks 3, 5, 8, 9, 10; `pgboss-gotchas` before Tasks 6 and 7; `vendor-contract-check` before touching the yt-dlp args in Task 7; `digestor-ui` before any screen.
- UI copy goes through the existing `t()` messages (English); monitor copy stays in `messages/monitor.ts`. No "→" glyph. One-click actions that change data ask first (`ConfirmDialog`).
- Cookie: `digestor_session`, `httpOnly`, `SameSite=Lax`, `Secure` in production, 30 days. Token: 32 random bytes, base64url (43 chars); only its sha256 hex is stored.
- New-user defaults: `max_video_minutes` **120**, `max_upload_mb` **2048**, `max_concurrent` **1**. The existing `owner` row (the first admin) gets 600 / 5120 / 3 so the owner's long sessions keep working.
- `MIN_FREE_DISK_GB` env, default **5**. `MAX_UPLOAD_GB` stays as an upper bound over every user's limit.
- Exact copy (user-facing):
  - pending: "Your account is waiting for approval."
  - suspended: "Your account is paused."
  - credit: "Not enough credit: this costs about $0.45 and you have $0.12 left." (two decimals, both figures)
  - disk: "The server is full right now. Please try again later."
  - concurrency: "You already have a video processing. Start the next one when it's done."
  - over length (worker): "This video is longer than your limit of 120 minutes."
  - size: "This file is larger than your 2 GB limit."
  - login failure: "Wrong email or password." · throttled: "Too many attempts. Try again in a few minutes."
  - register: "Enter a valid email address." · "Use at least 10 characters." · after register: "Account created. Sign in to continue."
  - pending banner: "Your account is waiting for approval. You can look at the demo videos and the Câmara monitor meanwhile."
  - disabled paid control for pending users: "Available once your account is approved."
  - demo session banner (non-owner): "This is a demo video. You can look around but not change it."
  - reservation note in confirm dialogs: "We hold up to $X and give back what isn't used."
- Status codes: not signed in 401 "Please sign in."; not yours = not found (404, the route's existing "… not found." copy); pending/suspended 403; no credit 409; disk 503; size 413; concurrency 409.
- Worker never charges; only web routes do. The worker only settles or refunds reservations (Task 7).

## Review Focus

1. **Double click / two tabs on a paid action** with credit for one: exactly one charge lands, the other is refused, balance never goes below 0. Test in Task 2 (`concurrent charges never overdraw`).
2. **Upload aborted mid-stream or rejected after the charge** (too large, empty file, enqueue fails): the reservation comes back and the file is removed. Test in Task 6 (`refunds when the stream is too large or the send fails`).
3. **Session deleted after charging** (`deleteSession` cascades): its credit entries stay and the balance doesn't change. Test in Task 2 (`entries outlive their session`).
4. **Email case and spaces**: " Ana@X.com " registers as `ana@x.com`, logs in with any case, and a second register with other case creates no second user and says nothing different. Test in Task 3.
5. **Retried settle and expired/forged cookies**: a worker retry of `ingest` settles once (idempotent key); an expired or malformed token is "signed out", never a 500. Tests in Task 1 (`expired token`) and Task 7 (`settles once on retry`).

---

### Task 1: Accounts schema, password hashing and user repo (core)

**Files:**
- Modify: `packages/core/src/db/schema.ts` (tables `users`, `authSessions`, `creditEntries`; `sessions.isPublic`)
- Create: `packages/core/drizzle/0040_accounts.sql` (generated) — also inserts the `owner` row: `id 'owner'`, `email 'owner@localhost'`, `password_hash ''`, `role 'admin'`, `status 'approved'`, limits 600/5120/3
- Create: `packages/core/src/password.ts`, `packages/core/src/db/accounts.ts`; export both from `packages/core/src/server.ts`
- Test: `packages/core/src/password.test.ts`, `packages/core/src/db/accounts.test.ts`

**Interfaces:**
- Produces:
  - `users`: `id text pk` (uuid for new users), `email text unique` (lower-cased, trimmed), `passwordHash`, `role: "admin" | "user"`, `status: "pending" | "approved" | "suspended"`, `maxVideoMinutes int default 120`, `maxUploadMb int default 2048`, `maxConcurrent int default 1`, `createdAt`, `approvedAt`, `approvedBy`.
  - `authSessions`: `tokenHash text pk`, `userId` (fk users, cascade), `createdAt`, `expiresAt`, `lastSeenAt`.
  - `creditEntries` (used in Task 2): `id uuid pk`, `userId` (fk users), `amountUsd numeric(12,6)`, `kind: "grant" | "charge" | "refund" | "adjust"`, `action text null`, `sessionId uuid null` (**no** foreign key), `ref text null`, `key text unique null` (idempotency), `note text null`, `createdBy text null`, `createdAt`.
  - `sessions.isPublic boolean not null default false`.
  - `type User`, `type UserStatus`, `type UserRole`, `type UserLimits = { maxVideoMinutes: number; maxUploadMb: number; maxConcurrent: number }`.
  - `hashPassword(pw: string): Promise<string>` → `scrypt$16384$8$1$<salt b64>$<hash b64>`; `verifyPassword(pw: string, stored: string): Promise<boolean>` (false for `""` or a malformed string; `timingSafeEqual`).
  - `normaliseEmail(raw: string): string | null` (trim, lower-case, one `@`, a dot in the domain, ≤ 254 chars; else null) — client-safe, in `packages/core/src/accountsText.ts`.
  - `createUser(db, a: { email: string; password: string }): Promise<User | null>` (null when the email exists; `on conflict do nothing`).
  - `findUserByEmail(db, email): Promise<User | null>`, `getUser(db, id): Promise<User | null>`.
  - `createAuthSession(db, userId): Promise<{ token: string; expiresAt: Date }>`; `userForToken(db, token): Promise<User | null>` (null when unknown, expired or the token isn't 43 base64url chars; touches `lastSeenAt` at most once an hour); `deleteAuthSession(db, token)`; `deleteUserSessions(db, userId)`.
  - `setUserStatus(db, id, status, byId): Promise<void>` (sets `approvedAt/By` on approve); `setUserLimits(db, id, limits: UserLimits)`; `setPassword(db, id, password)` (also deletes that user's auth sessions).

- [ ] **Step 1: Write failing tests**: `hashPassword` round-trips; `verifyPassword("x", "")` and `verifyPassword("x", "garbage")` are false; `normaliseEmail(" Ana@X.com ") === "ana@x.com"`, `normaliseEmail("nope") === null`; `createUser` twice with `"ana@x.com"` and `"ANA@x.com"` returns a user then `null`; `userForToken` returns the user for a fresh token, `null` after `expiresAt` is set in the past (**expired token**), `null` for `"short"`; `setPassword` deletes existing tokens; the migration's `owner` row exists with role `admin` and status `approved`.
- [ ] **Step 2: Run** `pnpm --filter @digestor/core test accounts password` — expect FAIL (modules missing).
- [ ] **Step 3: Implement** schema, migration (`pnpm --filter @digestor/core exec drizzle-kit generate --name accounts`, then add the `owner` insert by hand), `password.ts` (`scrypt` from `node:crypto`, 16-byte salt, 64-byte key), `accountsText.ts`, `accounts.ts`.
- [ ] **Step 4: Run** `pnpm db:migrate && pnpm --filter @digestor/core test accounts password` — PASS; `pnpm typecheck` clean.
- [ ] **Step 5: Commit** `feat(core): users, auth sessions and credit tables (migration 0040)`.

### Task 2: Credit ledger and reservation maths (core)

**Files:**
- Create: `packages/core/src/db/creditLedger.ts` (export from `server.ts`)
- Modify: `packages/core/src/cost.ts` (`reservationUsd`, `sessionEstimateUsd`)
- Test: `packages/core/src/db/creditLedger.test.ts`, `packages/core/src/cost.test.ts`

**Interfaces:**
- Consumes: `creditEntries`, `users` (Task 1).
- Produces:
  - `type CreditAction = "upload" | "youtube" | "clip_speech" | "reanalyze" | "ask" | "library_ask" | "subtitle_translation" | "briefing_translation" | "find_more"`.
  - `type ChargeResult = { ok: true; entryId: string } | { ok: false; reason: "pending" | "suspended" | "credit"; balanceUsd: number }`.
  - `charge(db, a: { userId: string; action: CreditAction; usd: number; sessionId?: string | null; ref?: string | null }): Promise<ChargeResult>` — one transaction under `pg_advisory_xact_lock(hashtext('credit:' || userId))`: reads status and balance; admins are never refused but still get the entry; `usd <= 0` inserts nothing and returns `ok` with `entryId ""`.
  - `refundCharge(db, entryId: string, note: string): Promise<void>` — idempotent (key `refund:<entryId>`); no-op for `""`.
  - `grantCredit(db, a: { userId; usd; note?; by }): Promise<void>`; `adjustCredit(db, a: { userId; usd /* signed */; note; by })`.
  - `creditBalance(db, userId): Promise<number>`; `creditSummary(db): Promise<Map<string, { grantedUsd: number; chargedUsd: number; balanceUsd: number }>>` (charged = −(charges + refunds), i.e. net spend).
  - `settleReservation(db, sessionId: string, actualUsd: number): Promise<void>` — finds the session's `upload`/`youtube` charge and refunds `max(0, reserved − actualUsd)` under key `settle:<sessionId>`; no reservation → no-op.
  - `refundReservation(db, sessionId: string, note: string): Promise<void>` — refunds the whole reservation under the **same** key `settle:<sessionId>` (so settle and full refund can never both happen).
  - `EARLY_FAIL_STAGES: Stage[] = ["uploaded", "downloading", "preparing"]`.
  - In `cost.ts` (client-safe): `reservationUsd(maxVideoMinutes: number, o: { captions: boolean; goal: boolean }): number` = minutes/60 × `PROCESSING_USD_PER_HOUR` + (captions ? `CAPTIONS_USD` : 0) + (goal ? `ASK_USD_PER_QUESTION` : 0), rounded **up** to the cent; `sessionEstimateUsd(durationMs: number, o: { captions: boolean; goal: boolean }): number` = `estimateCostUsd(durationMs, { captions })` + (goal ? `ASK_USD_PER_QUESTION` : 0).

- [ ] **Step 1: Write failing tests**:
  - `reservationUsd(120, { captions: true, goal: true })` → `0.71`; `reservationUsd(120, { captions: false, goal: false })` → `0.6`.
  - pending user → `{ ok: false, reason: "pending" }`; suspended → `"suspended"`; approved with 0.10 charging 0.45 → `{ ok: false, reason: "credit", balanceUsd: 0.1 }`; admin with 0 balance → ok and balance −0.45.
  - **concurrent charges never overdraw**: approved user with 0.50, `Promise.all` of five `charge(0.45)` → exactly one ok, balance 0.05.
  - `refundCharge` twice → balance restored once.
  - settle: reserve 0.71, `settleReservation(s, 0.20)` twice → balance net −0.20; then `refundReservation(s)` → no change (same key).
  - **entries outlive their session**: charge with `sessionId`, `deleteSession` → entry still there, balance unchanged.
- [ ] **Step 2: Run** `pnpm --filter @digestor/core test creditLedger cost` — FAIL.
- [ ] **Step 3: Implement** `creditLedger.ts` and the two cost functions. Amounts: numeric in DB, `Number()` on read, rounded to 6 places.
- [ ] **Step 4: Run** the same — PASS.
- [ ] **Step 5: Commit** `feat(core): credit ledger with reservations`.

### Task 3: Sign in, register, sign out and the new gate (web)

**Files:**
- Create: `apps/web/lib/currentUser.ts`, `apps/web/app/api/register/route.ts`, `apps/web/app/api/logout/route.ts`, `apps/web/app/register/page.tsx`, `apps/web/components/RegisterForm.tsx`
- Modify: `apps/web/middleware.ts`, `apps/web/lib/auth.ts` (cookie name + token-shape check only; HMAC gate removed), `apps/web/app/api/login/route.ts`, `apps/web/components/LoginForm.tsx`, `apps/web/app/login/page.tsx`, `apps/web/lib/loginThrottle.ts` (generic keys), `apps/web/components/AppBar.tsx` (account menu: email, Sign out; credit "Credit $1.23" for non-admins), `apps/web/test/harness.ts` (default test user)
- Test: `apps/web/app/api/auth.test.ts`, `apps/web/middleware.test.ts`

**Interfaces:**
- Consumes: Task 1 repo functions.
- Produces:
  - `SESSION_COOKIE = "digestor_session"` (in `lib/auth.ts`, edge-safe), `looksLikeToken(v: string | undefined): boolean`.
  - `type CurrentUser = Pick<User, "id" | "email" | "role" | "status" | "maxVideoMinutes" | "maxUploadMb" | "maxConcurrent">`.
  - `getCurrentUser(req?: Request): Promise<CurrentUser | null>` — from the request's Cookie header when given, else `cookies()` from `next/headers` (pages); honours `setUserForTests`.
  - `requireUser(req?: Request): Promise<{ user: CurrentUser } | { error: Response }>` (401 "Please sign in."); `requireAdmin(req?)` (non-admin → 404 "Not found.").
  - `setUserForTests(user: CurrentUser | null | undefined): void` (`undefined` = read cookies as in production).
  - `TEST_OWNER: CurrentUser` = `{ id: "owner", email: "owner@localhost", role: "admin", status: "approved", maxVideoMinutes: 600, maxUploadMb: 5120, maxConcurrent: 3 }`; `createHarness()` sets it by default, so existing tests keep passing.
  - Throttle: `isThrottled(key)`, `recordWrong(key)`, `clearWrong(key)` with keys `ip:<ip>`, `email:<email>`, `register:<ip>` (existing 5 per 10 min).
- Middleware rule: pass without a cookie: `/login`, `/register`, `/impressum`, `/privacy`, `/api/login`, `/api/register`, `/monitor` and below, `/api/monitor/**` except `/api/monitor/clip`; everything else needs `looksLikeToken(cookie)` (pages → redirect `/login`, API → 401). The upload route stays excluded from the matcher and calls `requireUser` itself (Task 6).
- Register answers `{ ok: true }` whether or not the email already existed (no account enumeration); it never signs in. Login: throttled by both keys; success sets the cookie; `POST /api/logout` deletes the auth session and clears the cookie.

- [ ] **Step 1: Write failing tests** (`auth.test.ts`, with `setUserForTests(undefined)` so cookies are read): register `" Ana@X.com "` → 200, then login `"ana@x.com"` with the password → 200 + `Set-Cookie: digestor_session=…; HttpOnly`; register again with `"ANA@x.com"` → 200 and still one user row (**email case**); wrong password → 401 "Wrong email or password."; sixth wrong attempt → 429; a pending user can log in; register with `"nope"` → 400 "Enter a valid email address.", with a 9-char password → 400 "Use at least 10 characters."; logout → cookie cleared and `userForToken` null. `middleware.test.ts`: `/monitor` and `/api/monitor/deputies` pass without a cookie, `/api/monitor/clip` → 401, `/` → redirect `/login`, `/s/x` with a well-formed cookie → next.
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test auth middleware` — FAIL.
- [ ] **Step 3: Implement** the files above. Login and register pages follow `digestor-ui`; the register page links `/privacy`; the login page shows "Account created. Sign in to continue." on `?registered=1`.
- [ ] **Step 4: Run** `pnpm test` (all core + web) — PASS (existing suites green through `TEST_OWNER`); `pnpm typecheck`.
- [ ] **Step 5: Commit** `feat(web): accounts with sign in, register and sign out`.

### Task 4: Ownership in API routes and the isolation matrix (web + core)

**Files:**
- Create: `apps/web/lib/access.ts`
- Modify: `apps/web/lib/personal.ts` (`readySession`, `readyClip` take the user and a mode), every route under `apps/web/app/api/` that takes an id or uses `OWNER_ID` (list: `analyses/[id]/translations`, `ask-actions/[id]`, `clips/[id]` and `checks`, `tracks`, `undo`, `clips/merge`, `files/[id]/[...file]`, `library-ask`, `moments/[id]/selection`, `persons`, `reports`, `sessions/[id]/{ask, ask/archive, clips, context, download, events, export, find-more, names, reanalyze, record, selections}`, `tracks/[id]`), `packages/core/src/db/names.ts` (`searchPersons`, `findPersonByName` take `viewerId`: official persons or `createdBy = viewerId`)
- Test: `apps/web/app/api/isolation.test.ts`

**Interfaces:**
- Consumes: `CurrentUser`, `requireUser` (Task 3); `sessions.isPublic` (Task 1).
- Produces:
  - `type Access = "owner" | "viewer"`.
  - `sessionAccess(session: Pick<Session, "ownerId" | "isPublic">, user: CurrentUser | null): Access | null` (owner match → `"owner"`; else public → `"viewer"`; else null; admins get no extra access).
  - `loadSessionFor(db, user, sessionId, mode: "read" | "write"): Promise<{ session: Session; access: Access } | { error: Response }>` — `"write"` needs `"owner"`; misses and refusals both 404 "Session not found.".
  - `sessionIdOf(db, kind: "clip" | "track" | "moment" | "analysis" | "askAction" | "libraryMessage", id: string): Promise<string | null>`.
  - `viewerMayRead(fileKey: string): boolean` — false for anything under `clips/` (viewers never download clip files); downloads, SRT/VTT and `sessions/[id]/download` are owner-only.
  - Routes replace `OWNER_ID` with `user.id`; `persons` POST/attribution refuses a person that isn't visible to the user (404).
  - `/api/reports`: own reports; admin sees all.

- [ ] **Step 1: Write the failing isolation matrix**: seed user A (session, analysis, moment, clip, track, Ask message + action, library message, custom person, report) with `seedReadySession` under A's id; as user B (approved), every GET returns 404 and every POST/PUT/PATCH/DELETE returns 404 with no `h.send` call; after `isPublic = true`, B's GETs on the session, events and the proxy file return 200, B's writes still 404, B's `files/…/clips/<id>.mp4`, `download`, and track SRT GET still 404; B's `persons?q=` doesn't list A's custom person; A sees all of it.
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test isolation` — FAIL.
- [ ] **Step 3: Implement** `access.ts`, thread `user` through `readySession`/`readyClip`, add one access call at the top of every listed route.
- [ ] **Step 4: Run** `pnpm test` — PASS (matrix + existing suites).
- [ ] **Step 5: Commit** `feat(web): each user reaches only their own sessions`.

### Task 5: Ownership in pages, the home list and the worker

**Files:**
- Modify: `apps/web/app/page.tsx`, `apps/web/lib/home.ts`, `packages/core/src/db/repo.ts` (`listSessionSummaries` filters `sessions.owner_id`; new `listPublicSessionSummaries(db, excludeOwnerId)`), `apps/web/app/s/[id]/page.tsx`, `apps/web/app/s/[id]/prepare/page.tsx`, `apps/web/app/s/[id]/export/page.tsx`, `apps/web/lib/briefingPage.ts`, `apps/web/app/reports/page.tsx`, `apps/web/app/new/page.tsx` (pending notice), `apps/worker/src/pipeline/run.ts` (custom persons and human attributions use `session.ownerId`), `packages/core/src/profiles.ts` (`OWNER_ID` stays only as the first admin's id, documented as such)
- Test: `packages/core/src/db/repo.test.ts`, `apps/web/lib/home.test.ts`, `apps/worker/src/pipeline/run.test.ts`

**Interfaces:**
- Consumes: `getCurrentUser`, `loadSessionFor`, `sessionAccess` (Tasks 3–4).
- Produces: `listPublicSessionSummaries(db, excludeOwnerId: string): Promise<SessionSummary[]>`; pages call `notFound()` when `loadSessionFor(…, "read")` errors; the home page shows "Demo videos" (public sessions of others) above or below the user's own list, and the pending banner (spec copy) for `status !== "approved"`; `/new` shows the pending notice and disables the form for non-approved users.

- [ ] **Step 1: Write failing tests**: `listSessionSummaries(db, "a")` excludes B's sessions; `listPublicSessionSummaries(db, "a")` returns B's public session only; worker `run.test.ts`: a session owned by `"u1"` creates its custom person with `createdBy: "u1"` and attribution `ownerId: "u1"`.
- [ ] **Step 2: Run** core, web and focused worker tests (`docker compose run --rm worker pnpm --filter @digestor/worker test run`) — FAIL.
- [ ] **Step 3: Implement** the changes.
- [ ] **Step 4: Run** `pnpm test && pnpm test:worker && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat: pages and worker follow the session's owner`.

### Task 6: Charging every paid route, limits and the disk guard (web)

**Files:**
- Create: `apps/web/lib/spend.ts`, `apps/web/lib/disk.ts`
- Modify: `apps/web/app/api/sessions/upload/route.ts`, `sessions/youtube/route.ts`, `monitor/clip/route.ts`, `sessions/[id]/reanalyze/route.ts`, `sessions/[id]/ask/route.ts`, `library-ask/route.ts`, `clips/[id]/tracks/route.ts`, `analyses/[id]/translations/route.ts`, `sessions/[id]/find-more/route.ts`, `ask-actions/[id]/route.ts`; `packages/core/src/db/repo.ts` (`countProcessingSessions`); `apps/web/components/UploadForm.tsx` (reservation note); Ask drawer price line appends "· $1.23 left" for non-admins
- Test: `apps/web/app/api/spending.test.ts`, `apps/web/app/api/sessions/upload/route.test.ts`

**Interfaces:**
- Consumes: `charge`, `refundCharge`, `reservationUsd` (Task 2); `requireUser` (Task 3); `loadSessionFor` (Task 4).
- Produces:
  - `withCharge(db, user: CurrentUser, a: { action: CreditAction; usd: number; sessionId?: string | null; ref?: string | null }, run: () => Promise<Response>): Promise<Response>` — refusal → 403/409 with the spec copy (`spendRefusal(reason, usd, balanceUsd): Response`); `run` throwing or returning status ≥ 400 → `refundCharge` then rethrow / return.
  - `freeDisk(dir: string): Promise<{ freeBytes: number; totalBytes: number }>` (`fs.statfs`); `diskTooFull(dir): Promise<boolean>` (free < `MIN_FREE_DISK_GB`, default 5).
  - `countProcessingSessions(db, ownerId): Promise<number>` — stages before `ready`, excluding `failed` and `awaiting_context`.
  - `translationUsdForCard(db, action: AskAction): Promise<number>` — sum of `estimateTranslationUsd(clip length, language !== session language)` over the subtitle drafts a `make_clip_package` or `update_clip` card would queue; 0 for other tools.
- Charges per route: upload and YouTube `reservationUsd(user.maxVideoMinutes, { captions: !audioOnly /* YouTube: true */, goal: !!goal })` with `sessionId` (upload: the generated id, before streaming); monitor clip `sessionEstimateUsd(partMs, { captions: true, goal: false })`; reanalyze `estimateReanalysisUsd(durationMs)`; Ask `ASK_USD_PER_QUESTION`; library `LIBRARY_ASK_USD_PER_QUESTION`; tracks `estimateTranslationUsd(clipMs, translated)` (0 for the video's own language → no entry); translations `BRIEFING_TRANSLATION_USD`; find-more `FIND_MORE_USD`; ask-actions Approve/Edit `translationUsdForCard`.
- Upload order: `requireUser` → existing validation → size from `min(user.maxUploadMb MB, MAX_UPLOAD_GB)` (413, spec copy, "2 GB" formatted) → `countProcessingSessions` ≥ `maxConcurrent` (409) → `diskTooFull` (503) → `withCharge` around stream/save/create/send. YouTube and monitor clip: same concurrency and disk checks.

- [ ] **Step 1: Write the failing spending matrix**: for each paid route, a pending user → 403 "Your account is waiting for approval." and no `h.send` and no entry; suspended → 403 "Your account is paused."; approved with $0.00 → 409 with "Not enough credit: this costs about $0.71 and you have $0.00 left." (upload, 120 min default, goal set); approved with $2 → success and balance 2 − charge; admin with 0 → success. Upload: **refunds when the stream is too large or the send fails** (balance back to 2, folder removed); concurrency 409; disk full (stub `diskTooFull`) 503. Tracks in the session's own language → no entry.
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test spending upload` — FAIL.
- [ ] **Step 3: Implement** `spend.ts`, `disk.ts`, `countProcessingSessions`, and wrap each route's existing claim/send block in `withCharge`.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(web): paid actions charge credit, with limits and a disk guard`.

### Task 7: Settling reservations and the retention exemption (worker)

**Files:**
- Modify: `apps/worker/src/pipeline/run.ts` (`ingest` settles or fails over the limit; early failures refund), `apps/worker/src/jobs.ts` (final-attempt failure refunds when early), `apps/worker/src/sweep.ts` (stuck early sessions refund), `apps/worker/src/youtube/ytdlp.ts` (`ytDlpArgs` takes `maxDurationS` and rejects longer videos before downloading), `packages/core/src/db/repo.ts` (`listSessionsWithExpiredVideo` skips `isPublic`), `packages/core/src/db/creditLedger.ts` (`refundIfFailedEarly`), `packages/core/src/upload.ts` (`overLimitMessage`)
- Test: `apps/worker/src/pipeline/run.test.ts`, `apps/worker/src/youtube/ytdlp.test.ts`, `apps/worker/src/cleanup.test.ts`, `apps/worker/src/sweep.test.ts`

**Interfaces:**
- Consumes: `settleReservation`, `refundReservation`, `EARLY_FAIL_STAGES`, `sessionEstimateUsd` (Task 2); `getUser` (Task 1).
- Produces:
  - `overLimitMessage(minutes: number): string` → "This video is longer than your limit of 120 minutes." (core, client-safe).
  - `refundIfFailedEarly(db, sessionId, stageAtFailure: Stage): Promise<void>` (core `creditLedger.ts`; refunds only for `EARLY_FAIL_STAGES`).
  - `ingest`: after `probe`, loads the owner (`getUser(db, session.ownerId)`); `durationMs > maxVideoMinutes × 60_000` → stage `failed` with `overLimitMessage`, `refundReservation`, `STOP`; else `settleReservation(db, id, sessionEstimateUsd(durationMs, { captions: hasVideo, goal: !!session.goal }))`.
  - YouTube pre-check: `ytDlpArgs(…, { maxDurationS })` adds a duration match filter so yt-dlp refuses before downloading; the rejection maps to `overLimitMessage` (not the live-stream message). Record the real yt-dlp output in the worker container first (`vendor-contract-check`); the `ingest` check stays the authority.

- [ ] **Step 1: Write failing tests**: ingest with a 2 h 10 min probe for a 120-min user → `failed` with the spec copy and the full reservation back; a 30-min probe → balance = granted − `sessionEstimateUsd(30 min)`; **settles once on retry** (run `ingest` twice); a download failure with a YouTube verdict refunds; final-attempt failure in `transcribing` doesn't refund; sweep failing a stuck `downloading` session refunds; `ytDlpArgs` includes the duration filter and `mapYtDlpError` on the recorded output gives `overLimitMessage(120)`; cleanup skips a public session past retention and removes a private one.
- [ ] **Step 2: Run** `docker compose run --rm worker pnpm --filter @digestor/worker test run ytdlp cleanup sweep` — FAIL.
- [ ] **Step 3: Implement** the changes.
- [ ] **Step 4: Run** `pnpm test:worker && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(worker): settle video reservations; demo sessions skip retention`.

### Task 8: Admin page and API

**Files:**
- Create: `apps/web/app/admin/page.tsx`, `apps/web/components/Admin/UsersTable.tsx`, `apps/web/components/Admin/ApproveDialog.tsx`, `apps/web/components/Admin/DemoSessions.tsx`, `apps/web/app/api/admin/users/route.ts` (GET), `apps/web/app/api/admin/users/[id]/route.ts` (PATCH), `apps/web/app/api/admin/sessions/[id]/route.ts` (PATCH)
- Modify: `apps/web/components/AppBar.tsx` (admin: "Admin" link with "2 waiting" when pending > 0), `packages/core/src/db/accounts.ts` (`listUsers`, `countPendingUsers`)
- Test: `apps/web/app/api/admin.test.ts`

**Interfaces:**
- Consumes: `requireAdmin` (Task 3), Task 1 setters, `grantCredit`, `adjustCredit`, `creditSummary` (Task 2), `freeDisk` (Task 6), `sessionSpending` (existing).
- Produces:
  - `GET /api/admin/users` → `{ users: { id, email, role, status, createdAt, limits: UserLimits, grantedUsd, chargedUsd, balanceUsd, recordedAnalysisUsd }[], pending: number }`.
  - `PATCH /api/admin/users/[id]` body (strict zod): `{ status?: UserStatus; grantUsd?: number (0–100); adjustUsd?: number (−100–100); note?: string ≤ 200; limits?: Partial<UserLimits> (minutes 1–600, MB 1–10240, concurrent 1–5); password?: string ≥ 10 }` — one transaction; the admin can't suspend or demote themself (400).
  - `PATCH /api/admin/sessions/[id]` `{ isPublic: boolean }`.
  - Page sections: Waiting for approval (Approve opens `ApproveDialog` with credit prefilled **2**), Users (state, credit granted / spent / left, recorded analysis cost, limits editable, Suspend/Reactivate with confirm, "Reset password" typed by the admin, "Add credit"), Demo videos (own sessions with a Public switch; "Video removed" when `videoDeletedAt`), Server (disk free / total).
  - Every route and the page: non-admin → 404.

- [ ] **Step 1: Write failing tests**: non-admin GET/PATCH → 404; approve with `grantUsd: 2` → status approved, balance 2, `approvedBy` set; suspend self → 400; `password` resets and deletes the user's tokens; limits outside range → 400; `isPublic` toggles; `pending` count correct.
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test admin` — FAIL.
- [ ] **Step 3: Implement** routes, repo helpers and the page (`digestor-ui`; confirm dialogs on Suspend and Reset).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(web): admin page for users, credit, limits and demo videos`.

### Task 9: Read-only demo views and pending users' controls (web UI) — cut line: may move to Monday

**Files:**
- Modify: `apps/web/app/s/[id]/page.tsx`, `prepare/page.tsx`, `export/page.tsx`, `apps/web/components/Briefing/*`, `apps/web/components/Prepare/*`, `apps/web/components/Export/*`, `apps/web/components/Ask/AskDrawer.tsx` (hidden for viewers), a `ReadOnlyContext` in `apps/web/components/ReadOnly.tsx`
- Test: `apps/web/components/ReadOnly.test.tsx` plus the manual run in Task 11

**Interfaces:**
- Consumes: `loadSessionFor` → `access` (Task 4).
- Produces: `ReadOnlyProvider value={{ readOnly: boolean; reason: "demo" | "pending" | null }}` and `useReadOnly()`; every editing, paid or download control reads it and renders disabled with the spec copy (or is hidden: Ask button, Download all, Make the videos); a viewer sees the demo banner.

- [ ] **Step 1: Write failing tests**: rendering Briefing's topic card, a Prepare clip row and the Export bar inside `ReadOnlyProvider readOnly` shows no enabled Approve/Skip, trim, Make, Download or Ask controls, and shows the demo banner text.
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test ReadOnly` — FAIL.
- [ ] **Step 3: Implement** the provider and wire the controls.
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` — PASS.
- [ ] **Step 5: Commit** `feat(web): demo sessions read only for other users`.

### Task 10: Legal pages

**Files:**
- Create: `apps/web/app/impressum/page.tsx`, `apps/web/app/privacy/page.tsx` (placeholder sections the owner fills: who runs the service, contact, what is stored (email, password hash, sessions, usage), processors (AssemblyAI, Anthropic/OpenRouter, Hetzner), retention, rights, deletion on request), footer links in `apps/web/app/layout.tsx`
- Test: extend `apps/web/middleware.test.ts` (both pages reachable signed out)

- [ ] **Step 1: Write the failing test** (both paths pass middleware without a cookie).
- [ ] **Step 2: Run** `pnpm --filter @digestor/web test middleware` — FAIL.
- [ ] **Step 3: Implement** the pages (clearly marked "Draft: the owner replaces this text") and footer links.
- [ ] **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(web): Impressum and privacy pages (draft text)`.

### Task 11: Admin script, docs and the end-to-end run

**Files:**
- Create: `apps/worker/scripts/create-admin.ts` (`<email>`, password from `ADMIN_PASSWORD`; sets email and password on the `owner` row; refuses an invalid email or a password under 10 characters)
- Modify: `docs/deploy.md` (section "Once, when updating to accounts (migration 0040)": back up the DB, migrate, run `create-admin.ts`, remove `APP_PASSWORD`, set `VIDEO_RETENTION_DAYS=14` and `MIN_FREE_DISK_GB`, mark demo sessions public in `/admin`, decide about `~/uploads/merkel-osang.mp4`), `CLAUDE.md` (accounts, credit, access rules, new tables, `OWNER_ID` meaning), `README.md` (roadmap line), `.env.example` (`MIN_FREE_DISK_GB=5`, `APP_PASSWORD` removed)
- Test: manual run below

- [ ] **Step 1:** Run `create-admin.ts` on dev; sign in as the owner; the owner's sessions, clips and Ask threads are all there.
- [ ] **Step 2:** Manual run (`digestor-run`, Playwright, 1280 px and 375 px): register account B; B sees the pending banner, the demo session read only and the monitor, and every paid control is disabled; approve B with $2; B uploads a short file, the credit drops by the reservation then settles; B asks one Ask question; with credit set to 0, B's next Ask is refused with the spec copy; account C sees none of B's sessions. Screenshots in the session scratchpad; delete B's and C's seeded data afterwards (never the owner's sessions).
- [ ] **Step 3:** `pnpm test && pnpm test:worker && pnpm typecheck && pnpm --filter @digestor/web lint && pnpm --filter @digestor/web build` — all green.
- [ ] **Step 4: Commit** `docs: accounts rollout, CLAUDE.md and README`.

## Order and timing

Tue afternoon: Tasks 1–2. Thu: Tasks 3–6. Fri: Tasks 7, 8, 10, 11, then Task 9 if time allows, else Monday (the cut line). The retention exemption is in Task 7, so it lands Friday either way; production goes back to 14 days only in the deploy that carries it. No deploy without the owner's yes.

## Plan refinements (versus the spec)

- The first admin keeps the id `owner` (the migration creates that row), so no owner rows are reassigned; `create-admin.ts` only sets its email and password. Same outcome as the spec, less risk.
- Remaining credit shows in the app bar for every page and in the Ask drawer's price line; other paid buttons keep their price only.
- Pending/suspended refusals answer 403; lack of credit answers 409.
