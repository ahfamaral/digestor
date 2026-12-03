# Public accounts: schedule for Tasks 4–11 (Thu 3 – Fri 4 Dec 2026)

Companion to `2026-12-01-public-accounts.md` (the task details) and the SDD ledger `.superpowers/sdd/2026-12-01-public-accounts/progress.md` (rulings, carried minors). Tasks 1–3 are done (Tue 1 Dec, 20:40–22:03, about 1 h 20 min of work including reviews). Nothing is committed. Execution: subagent-driven, from tree `82fcf9f`.

Pace so far: 6–15 min per task plus review and fixes. The estimates below allow for the bigger tasks (4 and 6 touch almost every API route) and for review rounds.

## Thursday 3 Dec

| Block | Task | Estimate | Done when |
|---|---|---|---|
| Morning | **4** Ownership in API routes + isolation matrix | 60 min | User B gets 404 on every route of user A; a public session is readable, never writable or downloadable |
| Morning | **5** Pages, home list, worker follow the owner | 45 min | Home shows only own sessions plus "Demo videos"; pending banner; worker persons use the session's owner |
| Afternoon | **6** Charging, limits, disk guard | 75 min | Spending matrix green: pending / suspended / no credit refused with no job and no entry; upload refunds on failure |
| Afternoon | **Checkpoint A (owner, 10 min)** | | Owner reads the short report: the "do not deploy" risk from Task 3 is closed |
| End of day | **7** Settle reservations, retention exemption (worker) | 45 min | Over-limit video fails and refunds; settle runs once; public sessions skip retention; worker suite green in the container |

Carried minors folded in: percent-encoded `/api/monitor/clip` checked in the route (Task 6); purge expired `auth_sessions` in `maintenance.cleanup` and the `clip_speech` early-failure refund question (Task 7).

## Friday 4 Dec

| Block | Task | Estimate | Done when |
|---|---|---|---|
| Morning | **8** Admin page and API | 60 min | Approve with $2, suspend, reset password, limits, Public switch, disk line; non-admin gets 404; screen check at 1280 and 375 px |
| Morning | **10** Impressum and privacy (draft text) | 15 min | Both reachable signed out; footer links; a "Sign in" link for signed-out monitor visitors |
| Midday | **9** Read-only demo views (cut line) | 60 min | A viewer sees the demo banner and no usable editing, paid, Ask or download control; the phone Account menu closes on Escape and outside click |
| Afternoon | **11** create-admin, docs, end-to-end run | 60 min | Owner can sign in locally again; manual run B/C as in the plan; XFF and Origin checked behind Caddy (prod compose, locally); full suites, lint, build green |
| Afternoon | **Final whole-branch review** | 30 min | One fresh reviewer over the whole branch; fixes applied |
| End of day | **Checkpoint B (owner, 20 min)** | | Owner signs in, registers a test account, approves it, watches the credit drop; decides on commits |

If Friday runs late, Task 9 moves to Monday (the cut line). Task 7's retention exemption is on Thursday, so it lands either way.

## What the owner does

- Say "banana" (or "continua") in the build session on Thursday morning; read Checkpoint A; do Checkpoint B on Friday.
- Decide when to commit (one commit per task from the ledger's snapshots, or one squashed commit).
- Write the Impressum and privacy text (the pages ship with a marked draft).
- Choose the demo sessions to make public (suggested: the Globo debate and the Merkel × Osang interview).
- Decide about the stray `~/uploads/merkel-osang.mp4` (1.5 GB) on the server.

## Next week (only with the owner's yes)

Deploy, following the `docs/deploy.md` section that Task 11 writes: back up the database, migrate (0040), run `create-admin.ts` on production, mark the demo sessions public, set `VIDEO_RETENTION_DAYS=14` and `MIN_FREE_DISK_GB=5`, remove `APP_PASSWORD`, then check sign-up, approval and one paid action live. Then the next round: object storage (about 2 days).
