/**
 * Gives the first admin (the `owner` row migration 0040 created, which owns every session made before accounts) an email
 * and a password, so the owner can sign in. Run once per environment, and again to change the email or password: it
 * signs the owner out everywhere. Nothing else changes (role, status, limits, sessions).
 *
 *   read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD   # at least 10 characters; never on the command line
 *   docker compose exec -e ADMIN_PASSWORD worker pnpm --filter @digestor/worker exec tsx scripts/create-admin.ts you@example.com
 *
 * The password is read from `ADMIN_PASSWORD` only and never printed.
 */
import { MIN_PASSWORD_CHARS, normaliseEmail } from "@digestor/core";
import { createDb, setUserLogin, type SetLoginResult } from "@digestor/core/server";

const ADMIN_ID = "owner";

const email = process.argv[2] ?? "";
const password = process.env.ADMIN_PASSWORD ?? "";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!normaliseEmail(email)) fail("Usage: create-admin.ts <email> (with ADMIN_PASSWORD set). Enter a valid email address.");
if (password.length < MIN_PASSWORD_CHARS) fail(`Set ADMIN_PASSWORD to at least ${MIN_PASSWORD_CHARS} characters.`);

const MESSAGES: Record<Exclude<SetLoginResult, "ok">, string> = {
  invalid_email: "Enter a valid email address.",
  short_password: `Set ADMIN_PASSWORD to at least ${MIN_PASSWORD_CHARS} characters.`,
  email_taken: "Another account already uses this email.",
  no_user: "The owner account doesn't exist yet. Run the migrations first (0040).",
};

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail("Set DATABASE_URL to the database to change (the worker container has it; run this script there).");
const { db, close } = createDb(databaseUrl);
let result: SetLoginResult;
try {
  result = await setUserLogin(db, ADMIN_ID, { email, password });
} finally {
  await close();
}
if (result !== "ok") fail(MESSAGES[result]);
console.log(`The admin signs in as ${normaliseEmail(email)}. Other sign-ins of this account were ended.`);
