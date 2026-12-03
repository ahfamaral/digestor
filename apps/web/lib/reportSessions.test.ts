import { describe, expect, it } from "vitest";
import { TEST_OWNER, type CurrentUser } from "./currentUser";
import { reportSessions } from "./reportSessions";

describe("reportSessions", () => {
  it("links the admin's own and public sessions, and shows another user's private session by title only", () => {
    const admin: CurrentUser = TEST_OWNER;
    const map = reportSessions(
      [
        { id: "a", title: "Mine", ownerId: admin.id, isPublic: false },
        { id: "b", title: "Theirs", ownerId: "someone", isPublic: false },
        { id: "c", title: "Demo", ownerId: "someone", isPublic: true },
        null,
      ],
      admin,
    );
    expect(Object.fromEntries(map)).toEqual({
      a: { title: "Mine", linked: true },
      b: { title: "Theirs", linked: false },
      c: { title: "Demo", linked: true },
    });
  });
});
