-- One membership per user per company. ensurePersonalCompany checks before it
-- inserts, but D1 has no interactive transactions, so two concurrent first
-- sign-ins could both pass the check; this index makes the second insert fail
-- instead of creating a duplicate membership with a possibly different role.
create unique index "member_organizationId_userId_uidx" on "member" ("organizationId", "userId");
