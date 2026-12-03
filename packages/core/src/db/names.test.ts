import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { personAt } from "../attribution.ts";
import { createDb, type Db } from "./client.ts";
import { startAnalysisVersion } from "./analysis.ts";
import { createSession, saveContextCard, type Session } from "./repo.ts";
import { analysisVersions, attributions, findMoreRequests, moments, persons, selections, users } from "./schema.ts";
import { readFileSync } from "node:fs";
import { eq, sql } from "drizzle-orm";
import { createUser } from "./accounts.ts";
import {
  createCustomPerson, findPersonByName, getPersons, getVisiblePersons, listAttributionHistory, listAttributions, mergePersonInto, mergeSameNamePersons,
  replaceAiAttributions, searchPersons,
  sessionsWithoutNames, setHumanAttribution, upsertOfficialPerson,
} from "./names.ts";

let db: Db;
let close: () => Promise<void>;
let s: Session;

beforeAll(() => {
  ({ db, close } = createDb(process.env.TEST_DATABASE_URL!));
});
afterAll(() => close());
beforeEach(async () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  await pool.query("TRUNCATE sessions, persons RESTART IDENTITY CASCADE");
  await pool.end();
  s = await createSession(db, { ownerId: "owner", title: "T", source: "upload" });
});

const ai = (personId: string, over = {}) => ({
  speakerId: "B", startMs: null, endMs: null, personId, status: "proposed" as const, confidence: 0.6,
  evidence: { kind: "quote" as const, quote: "q" }, ...over,
});
const human = (personId: string | null, over = {}) => ({
  sessionId: s.id, speakerId: "B", startMs: null, endMs: null, personId, ownerId: "owner", ...over,
});

describe("attributions", () => {
  it("setHumanAttribution supersedes same-scope rows and keeps history", async () => {
    const p = await createCustomPerson(db, { displayName: "Ana", createdBy: "owner" });
    await setHumanAttribution(db, human(p.id));
    const second = await setHumanAttribution(db, human(p.id));
    expect(second).toMatchObject({ source: "human", status: "confirmed", confidence: 1, evidence: { kind: "none" } });
    expect((await listAttributions(db, s.id)).filter((a) => a.speakerId === "B")).toHaveLength(1);
    const raw = await db.select().from(attributions).where(eq(attributions.sessionId, s.id));
    expect(raw).toHaveLength(2);
    expect(raw.filter((r) => r.supersededAt !== null)).toHaveLength(1);
    await setHumanAttribution(db, human(p.id, { startMs: 1000, endMs: 5000 }));
    const cur = await listAttributions(db, s.id);
    expect(cur).toHaveLength(2);
    expect(cur.some((a) => a.startMs === null)).toBe(true);
  });

  it("a null person is anonymous", async () => {
    const a = await setHumanAttribution(db, human(null));
    expect(a).toMatchObject({ personId: null, status: "anonymous" });
  });

  it("replaceAiAttributions never supersedes human rows", async () => {
    const [p1, p3] = [
      await createCustomPerson(db, { displayName: "P1", createdBy: "owner" }),
      await createCustomPerson(db, { displayName: "P3", createdBy: "owner" }),
    ];
    await setHumanAttribution(db, human(p3.id));
    await replaceAiAttributions(db, s.id, "transcript", [ai(p1.id)]);
    const r = personAt(await listAttributions(db, s.id), "B", 0);
    expect(r).toMatchObject({ kind: "named", personId: p3.id });
    await replaceAiAttributions(db, s.id, "transcript", []);
    const cur = await listAttributions(db, s.id);
    expect(cur).toHaveLength(1);
    expect(cur[0]!.source).toBe("human");
  });

  it("replaceAiAttributions is idempotent", async () => {
    const p = await createCustomPerson(db, { displayName: "P1", createdBy: "owner" });
    const rows = [ai(p.id), ai(p.id, { speakerId: "C" })];
    await replaceAiAttributions(db, s.id, "transcript", rows);
    await replaceAiAttributions(db, s.id, "transcript", rows);
    expect(await listAttributions(db, s.id)).toHaveLength(2);
  });

  it("listAttributionHistory returns superseded rows too", async () => {
    const p1 = await createCustomPerson(db, { displayName: "P1", createdBy: "owner" });
    const p2 = await createCustomPerson(db, { displayName: "P2", createdBy: "owner" });
    await replaceAiAttributions(db, s.id, "transcript", [ai(p1.id)]);
    await setHumanAttribution(db, human(p2.id));
    await setHumanAttribution(db, human(p1.id));
    const history = await listAttributionHistory(db, s.id);
    expect(history.map((a) => [a.source, a.personId, a.supersededAt === null])).toEqual([
      ["transcript", p1.id, true],
      ["human", p2.id, false],
      ["human", p1.id, true],
    ]);
    expect(await listAttributions(db, s.id)).toHaveLength(2);
  });

  it("sessionsWithoutNames: sessions with a context card and no attribution row at all", async () => {
    const card = (await import("../schemas.ts")).ContextCardSchema.parse({
      language: { value: null, source: null, evidence: null }, profile: { value: "interview", confidence: 1, evidence: null },
      title: { value: null, source: null, evidence: null }, summary: "", setting: { value: null, source: null, evidence: null },
      dateOrYear: { value: null, source: null, evidence: null }, participants: [], sufficient: true, openQuestions: [],
    });
    const named = await createSession(db, { ownerId: "owner", title: "named", source: "upload" });
    const noCard = await createSession(db, { ownerId: "owner", title: "no card", source: "upload" });
    await saveContextCard(db, s.id, card, 1);
    await saveContextCard(db, named.id, card, 1);
    await setHumanAttribution(db, { ...human(null), sessionId: named.id });
    expect(await sessionsWithoutNames(db, [s.id, named.id, noCard.id])).toEqual([s.id]);
    const all = await sessionsWithoutNames(db);
    expect(all).toContain(s.id);
    expect(all).not.toContain(named.id);
    expect(await sessionsWithoutNames(db, [named.id, noCard.id])).toEqual([]);
    expect(await sessionsWithoutNames(db, [])).toEqual([]);
  });
});

describe("persons", () => {
  it("findPersonByName returns the official row when an older unfolded custom row has the same name", async () => {
    // Two officials of the name, then a custom row backdated to be older: the homonym guard leaves it unfolded.
    const a = await upsertOfficialPerson(db, { idSystem: "bundestag", officialId: "1", displayName: "Maria Silva" });
    const b = await upsertOfficialPerson(db, { idSystem: "bioguide", officialId: "S000001", displayName: "Maria Silva" });
    const custom = await createCustomPerson(db, { displayName: "Maria Silva", createdBy: "owner" });
    await db.update(persons).set({ createdAt: new Date("2020-01-01T00:00:00Z") }).where(eq(persons.id, custom.id));
    expect((await getPersons(db, [custom.id])).length).toBe(1);
    const found = await findPersonByName(db, "Maria Silva", "owner");
    expect(found?.kind).toBe("official");
    expect([a.id, b.id]).toContain(found!.id);
  });

  it("upsertOfficialPerson updates by official id", async () => {
    const base = { idSystem: "senado" as const, officialId: "5894", displayName: "Fulano" };
    const a = await upsertOfficialPerson(db, { ...base, party: "AA" });
    const b = await upsertOfficialPerson(db, { ...base, party: "BB" });
    expect(b.id).toBe(a.id);
    expect(b).toMatchObject({ party: "BB", kind: "official", officialIds: { senado: "5894" } });
    const c = await upsertOfficialPerson(db, { idSystem: "camara", officialId: "5894", displayName: "Outro" });
    expect(c.id).not.toBe(a.id);
  });

  it("upsertOfficialPerson by bioguide id: twice is one person; camara and senado digits stay apart", async () => {
    const base = { idSystem: "bioguide" as const, officialId: "N000002", displayName: "Jerrold Nadler" };
    const a = await upsertOfficialPerson(db, base);
    const b = await upsertOfficialPerson(db, { ...base, party: "D" });
    expect(b.id).toBe(a.id);
    expect(b.officialIds).toEqual({ bioguide: "N000002" });
    const c = await upsertOfficialPerson(db, { idSystem: "camara", officialId: "123", displayName: "X" });
    const d = await upsertOfficialPerson(db, { idSystem: "senado", officialId: "123", displayName: "X" });
    expect(c.id).not.toBe(d.id);
  });

  it("upsertOfficialPerson keeps fields a later call leaves out (undefined), and sets or clears the ones it gives", async () => {
    const base = { idSystem: "senado" as const, officialId: "77", displayName: "Fulano" };
    await upsertOfficialPerson(db, { ...base, fullName: "Fulano de Tal", party: "AA", state: "SP", role: "Senador", photoUrl: "https://x/1.jpg" });
    const kept = await upsertOfficialPerson(db, { ...base, party: "BB" });
    expect(kept).toMatchObject({ party: "BB", fullName: "Fulano de Tal", state: "SP", role: "Senador", photoUrl: "https://x/1.jpg" });
    expect((await searchPersons(db, "de tal", "owner")).map((x) => x.id)).toEqual([kept.id]); // the search name keeps the full name
    const cleared = await upsertOfficialPerson(db, { ...base, state: null });
    expect(cleared).toMatchObject({ party: "BB", state: null });
  });

  it("findPersonByName ignores accents and case; searchPersons finds by part of the name", async () => {
    const p = await upsertOfficialPerson(db, { idSystem: "camara", officialId: "1", displayName: "Tabata Amaral", fullName: "Tabata Claudia Amaral de Pontes" });
    expect((await findPersonByName(db, "TÁBATA amaral", "owner"))?.id).toBe(p.id);
    expect((await findPersonByName(db, "tabata claudia amaral de pontes", "owner"))?.id).toBe(p.id);
    expect(await findPersonByName(db, "tabata", "owner")).toBeNull();
    expect((await searchPersons(db, "Claudia", "owner")).map((x) => x.id)).toEqual([p.id]);
    expect(await searchPersons(db, "zzz", "owner")).toEqual([]);
    expect((await getPersons(db, [p.id])).length).toBe(1);
  });

  it("a custom person is found and listed only for the user who created it; official persons for everyone", async () => {
    const mine = await createCustomPerson(db, { displayName: "Clara Mendes", createdBy: "user-a" });
    const o = await upsertOfficialPerson(db, { idSystem: "camara", officialId: "77", displayName: "Clara Official" });
    expect((await findPersonByName(db, "clara mendes", "user-a"))?.id).toBe(mine.id);
    expect(await findPersonByName(db, "clara mendes", "user-b")).toBeNull();
    expect((await searchPersons(db, "clara", "user-a")).map((x) => x.id).sort()).toEqual([mine.id, o.id].sort());
    expect((await searchPersons(db, "clara", "user-b")).map((x) => x.id)).toEqual([o.id]);
    expect((await getVisiblePersons(db, [mine.id, o.id], "user-b")).map((x) => x.id)).toEqual([o.id]);
    expect((await getVisiblePersons(db, [mine.id], "user-a")).map((x) => x.id)).toEqual([mine.id]);
  });

  it("migration 0041 gives the pipeline's custom persons to the owner and leaves real users' and official ones alone", async () => {
    const user = await createUser(db, { email: `names-0041-${Date.now()}@example.com`, password: "correct horse battery" });
    try {
      const fromTranscript = await createCustomPerson(db, { displayName: "Paula Transcrita", createdBy: "transcript" });
      const fromCaption = await createCustomPerson(db, { displayName: "Paula Legendada", createdBy: "caption" });
      const theirs = await createCustomPerson(db, { displayName: "Paula Deles", createdBy: user!.id });
      const o = await upsertOfficialPerson(db, { idSystem: "camara", officialId: "4141", displayName: "Paula Oficial" });
      expect((await searchPersons(db, "paula", "owner")).map((x) => x.id)).toEqual([o.id]); // before: hidden from everyone

      const statement = readFileSync(new URL("../../drizzle/0041_custom_persons_owner.sql", import.meta.url), "utf8");
      await db.execute(sql.raw(statement));

      expect((await searchPersons(db, "paula", "owner")).map((x) => x.id).sort()).toEqual([fromTranscript.id, fromCaption.id, o.id].sort());
      expect((await findPersonByName(db, "paula transcrita", "owner"))?.id).toBe(fromTranscript.id);
      expect((await searchPersons(db, "paula", user!.id)).map((x) => x.id).sort()).toEqual([theirs.id, o.id].sort());
      const rows = await db.select().from(persons).where(eq(persons.id, o.id));
      expect(rows[0]!.createdBy).toBe("record");
    } finally {
      await db.delete(users).where(eq(users.id, user!.id));
    }
  });

  const official = (name: string, id = "11004433", idSystem: "bundestag" | "bioguide" = "bundestag") =>
    upsertOfficialPerson(db, { idSystem, officialId: id, displayName: name, fullName: name });

  it("findPersonByName prefers the official row over an older custom row of the same name", async () => {
    await createCustomPerson(db, { displayName: "Dirk Vöpel", createdBy: "owner" });
    await official("Dirk Vöpel");
    expect((await findPersonByName(db, "dirk vopel", "owner"))?.officialIds.bundestag).toBe("11004433");
  });

  it("upsertOfficialPerson folds a same-name custom row into the official one", async () => {
    const c = await createCustomPerson(db, { displayName: "Steffen Bilger", createdBy: "owner" });
    await replaceAiAttributions(db, s.id, "transcript", [ai(c.id)]);
    await setHumanAttribution(db, human(c.id, { speakerId: "C" }));
    const o = await official("Steffen Bilger", "42");
    const rows = await db.select().from(persons);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(o.id);
    const cur = await listAttributions(db, s.id);
    expect(cur.every((a) => a.personId === o.id)).toBe(true);
    expect(cur.find((a) => a.source === "human")).toMatchObject({ status: "confirmed" });
    expect(personAt(cur, "C", 0)).toMatchObject({ kind: "named", personId: o.id });
  });

  it("a short form is not merged", async () => {
    await createCustomPerson(db, { displayName: "Bilger", createdBy: "owner" });
    await official("Steffen Bilger", "42");
    expect(await db.select().from(persons)).toHaveLength(2);
  });

  it("no merge when two official persons share the name", async () => {
    await official("Max Muster", "1");
    await official("Max Muster", "N1", "bioguide");
    const c = await createCustomPerson(db, { displayName: "Max Muster", createdBy: "owner" });
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 0 });
    expect((await db.select().from(persons).where(eq(persons.id, c.id))).length).toBe(1);
  });

  it("two custom rows of the same name and no official row stay", async () => {
    await createCustomPerson(db, { displayName: "Eva Klein", createdBy: "owner" });
    await createCustomPerson(db, { displayName: "Eva Klein", createdBy: "owner" });
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 0 });
    expect(await db.select().from(persons)).toHaveLength(2);
  });

  it("a colliding find_more request is dropped, not duplicated", async () => {
    const c = await createCustomPerson(db, { displayName: "Anna Muster", createdBy: "owner" });
    // Insert the official row without the upsert so the merge has not run yet.
    const [o] = await db.insert(persons).values({
      displayName: "Anna Muster", kind: "official", officialIds: { bundestag: "9" }, nameNorm: "anna muster", createdBy: "record",
    }).returning();
    const v = await startAnalysisVersion(db, s.id, { profile: "interview", reason: "r", models: {}, promptVersions: {} });
    await db.insert(findMoreRequests).values([
      { ownerId: "owner", analysisId: v.id, personId: c.id },
      { ownerId: "owner", analysisId: v.id, personId: o!.id },
    ]);
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 1 });
    const reqs = await db.select().from(findMoreRequests);
    expect(reqs).toHaveLength(1);
    expect(reqs[0]!.personId).toBe(o!.id);
  });

  it("a dropped find_more request's moments and selections move to the kept request, not deleted", async () => {
    const c = await createCustomPerson(db, { displayName: "Anna Muster", createdBy: "owner" });
    const [o] = await db.insert(persons).values({
      displayName: "Anna Muster", kind: "official", officialIds: { bundestag: "9" }, nameNorm: "anna muster", createdBy: "record",
    }).returning();
    const v = await startAnalysisVersion(db, s.id, { profile: "interview", reason: "r", models: {}, promptVersions: {} });
    const [dropReq, keepReq] = await db.insert(findMoreRequests).values([
      { ownerId: "owner", analysisId: v.id, personId: c.id },
      { ownerId: "owner", analysisId: v.id, personId: o!.id },
    ]).returning();
    const [m] = await db.insert(moments).values({
      analysisId: v.id, granularity: "exchange", startMs: 0, endMs: 1000, title: "t", why: "w", relevance: 1,
      ownerId: "owner", origin: "find_more", findMoreRequestId: dropReq!.id,
    }).returning();
    await db.insert(selections).values({ ownerId: "owner", momentId: m!.id, status: "approved" });
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 1 });
    const ms = await db.select().from(moments).where(eq(moments.id, m!.id));
    expect(ms).toHaveLength(1);
    expect(ms[0]!.findMoreRequestId).toBe(keepReq!.id);
    expect(await db.select().from(selections).where(eq(selections.momentId, m!.id))).toHaveLength(1);
  });

  it("a custom row newer than the official row of the same name is a deliberate choice and stays", async () => {
    const o = await official("Dirk Vöpel", "77");
    const c = await createCustomPerson(db, { displayName: "Dirk Vöpel", createdBy: "owner" });
    await official("Dirk Vöpel", "77"); // upsert again: folds only older custom rows
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 0 });
    expect(await db.select().from(persons)).toHaveLength(2);
    // findPersonByName still prefers the official one, whatever the insertion order
    expect((await findPersonByName(db, "dirk vopel", "owner"))?.id).toBe(o.id);
    expect(c.id).not.toBe(o.id);
  });

  it("mergePersonInto refuses to merge a row into itself", async () => {
    const c = await createCustomPerson(db, { displayName: "Solo", createdBy: "owner" });
    await expect(mergePersonInto(db, c.id, c.id)).rejects.toThrow();
    expect(await db.select().from(persons)).toHaveLength(1);
  });

  it("mergeSameNamePersons is idempotent", async () => {
    await createCustomPerson(db, { displayName: "Anna Muster", createdBy: "owner" });
    await db.insert(persons).values({
      displayName: "Anna Muster", kind: "official", officialIds: { bundestag: "9" }, nameNorm: "anna muster", createdBy: "record",
    });
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 1 });
    expect(await mergeSameNamePersons(db)).toEqual({ merged: 0 });
  });

  it("mergePersonInto refuses to delete an official row", async () => {
    const a = await official("A One", "1");
    const b = await official("B Two", "2");
    await expect(mergePersonInto(db, a.id, b.id)).rejects.toThrow();
  });
});

describe("analysis versions", () => {
  it("new analysis versions record names_at", async () => {
    const v = await startAnalysisVersion(db, s.id, { profile: "interview", reason: "r", models: {}, promptVersions: {} });
    const [row] = await db.select().from(analysisVersions).where(eq(analysisVersions.id, v.id));
    expect(row!.namesAt).toBeInstanceOf(Date);
  });
});
