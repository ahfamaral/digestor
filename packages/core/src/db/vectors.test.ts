import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createDb, type Db } from "./client.ts";

let db: Db;
let close: () => Promise<void>;
beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());

describe("vector tables", () => {
  it("stores the three embedding columns as 384-dimension PLAIN vectors", async () => {
    const r = await db.execute<{ t: string; type: string; storage: string }>(sql`
      select c.relname as t, format_type(a.atttypid, a.atttypmod) as type, a.attstorage as storage
      from pg_attribute a join pg_class c on c.oid = a.attrelid
      where a.attname = 'embedding' and c.relname in ('parl_speech_chunks', 'parl_record_vectors', 'transcript_chunks') order by 1`);
    expect(r.rows).toEqual(["parl_record_vectors", "parl_speech_chunks", "transcript_chunks"].map((t) => ({ t, type: "vector(384)", storage: "p" })));
  });
});
