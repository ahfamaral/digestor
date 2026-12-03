import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));

import { UsersTable, type AdminUser } from "./UsersTable";

const user = (over: Partial<AdminUser>): AdminUser => ({
  id: "u1", email: "a@example.com", role: "user", status: "approved", createdAt: "2026-11-30T10:00:00.000Z",
  limits: { maxVideoMinutes: 120, maxUploadMb: 2048, maxConcurrent: 1 }, grantedUsd: 5, chargedUsd: 1, balanceUsd: 4, recordedAnalysisUsd: 0.5,
  ...over,
});

describe("UsersTable", () => {
  it("shows the registered date on each user's card and on waiting rows", () => {
    const html = renderToStaticMarkup(
      <UsersTable meId="owner" users={[user({}), user({ id: "u2", email: "b@example.com", status: "pending", createdAt: "2026-12-01T08:00:00.000Z" })]} />,
    );
    expect(html).toContain("Registered 2026-11-30");
    expect(html).toContain("Registered 2026-12-01");
  });
});
