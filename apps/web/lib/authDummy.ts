import { hashPassword } from "@digestor/core/server";

/** A valid scrypt hash nobody has the password of: checked when the account is missing, so the cost matches a wrong password. */
const dummy = hashPassword("not-a-real-password-" + Math.random()); // started at module load: every login finds it ready
dummy.catch(() => {});

export function dummyHash(): Promise<string> {
  return dummy;
}
