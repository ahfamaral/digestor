import { z } from "zod";
import { normaliseEmail } from "@digestor/core";
import { createUser } from "@digestor/core/server";
import { checkPost } from "@/lib/sameOrigin";
import { errorResponse } from "@/lib/http";
import { clientIp, isThrottled, recordWrong } from "@/lib/loginThrottle";
import { getServer } from "@/lib/server";

const RegisterSchema = z.object({ email: z.string().max(300), password: z.string().max(1000) });
const MIN_PASSWORD_CHARS = 10;

/**
 * Creates a pending account. Answers `{ ok: true }` whether or not the email already had one (no account enumeration:
 * `createUser` hashes before it inserts, so both cost the same), and never signs in.
 */
export async function POST(req: Request): Promise<Response> {
  const refused = checkPost(req, true);
  if (refused) return refused;
  const parsed = RegisterSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return errorResponse(400, "Enter your email and a password.");
  const key = `register:${clientIp(req)}`;
  if (isThrottled(key)) return errorResponse(429, "Too many attempts. Try again in a few minutes.");
  recordWrong(key); // every attempt counts: this limits account creation per address
  const email = normaliseEmail(parsed.data.email);
  if (!email) return errorResponse(400, "Enter a valid email address.");
  if (parsed.data.password.length < MIN_PASSWORD_CHARS) return errorResponse(400, "Use at least 10 characters.");
  await createUser(getServer().db, { email, password: parsed.data.password });
  return Response.json({ ok: true });
}
