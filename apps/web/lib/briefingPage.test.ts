import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getSession } from "@digestor/core/server";
import { createHarness, type Harness } from "@/test/harness";
import { seedReadySession } from "@/test/personalFixture";
import { loadBriefingPage } from "./briefingPage";

let h: Harness;
beforeAll(() => {
  h = createHarness();
});
afterAll(() => h.cleanup());

describe("loadBriefingPage", () => {
  it("gives the owner the session's spending; a demo viewer gets none (it is the owner's money)", async () => {
    const { sessionId } = await seedReadySession(h.db);
    const session = (await getSession(h.db, sessionId))!;
    expect((await loadBriefingPage(h.db, session, "owner"))?.spending).not.toBeNull();
    expect((await loadBriefingPage(h.db, session, "viewer"))?.spending).toBeNull();
  });
});
