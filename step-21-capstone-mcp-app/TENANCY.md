# How one company is kept apart from another

All companies share one server and one set of tables. The company is called `org_id` in the database.

| Where | How it is separated |
| --- | --- |
| Sign-in | The person chooses a company. It goes into the token, and the server takes it from nowhere else |
| Each request | `src/app.ts` checks that the person still belongs to it, and reads the role |
| Neon | Every transaction sets the company first. Row-level security is forced on all eight tables, for reading and writing |
| Queries | Each one names the company too, so two guards must fail at once |
| Keys | Every primary, unique and foreign key starts with the company. An order can't point at another company's product |
| Durable Object | Named `org:<company>:user:<user>`, so a person in two companies has two drafts |
| Skills | The playbook is read in the caller's company and sent as private, so no shared cache keeps it |
| Settings | Currency and order limit are a row per company |
| Audit log and logs | Carry the company. A manager reads only their own |

No tool has an input for a company or a user. `remove_member` takes an email address and looks only inside the caller's company.

## Proof

`test/tenancy/cross-tenant.spec.ts` runs with two companies, a grocer and a pharmacy, that share no name. Any word of one in an answer to the other is a leak. It also attacks the database directly with the Worker's own login, and it plants a careless policy once to show that the test can fail.

A live check of the same rules runs against staging before each release (`scripts/smoke-test.ts`).

## A company that wants its own database

Not built, because no customer asks for it. `src/tenant.ts` is the only file that opens a transaction, so that is where a second connection would be chosen.
