-- Custom persons are visible only to the user who created them (official or created_by = the viewer). The worker used to
-- create them as "transcript" or "caption" (and others as "owner"); every custom person whose creator is not a user
-- goes to the first admin's "owner" row, so the owner keeps finding the persons made from their sessions.
UPDATE "persons" SET "created_by" = 'owner' WHERE "kind" = 'custom' AND "created_by" NOT IN (SELECT "id" FROM "users");
