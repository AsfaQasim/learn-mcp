import { ProtocolError, ProtocolErrorCode, requireScopes, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { markArrived, type Outcome } from "./audit";
import { ConfirmationTokenSchema, type confirmer, type Question } from "./confirm";
import { callNotCovered, canBeLarge, LARGE_SHARE, unitsFor, type CompanyPlan } from "./plans";
import { SCOPES } from "./scopes";
import { inSpan } from "./spans";
import type { TenantContext } from "./tenant";
import type { Take, Usage } from "./usage";

/**
 * One door for every tool (step 16). Each rule here would otherwise be a line that somebody has
 * to remember in 32 tools:
 *
 *   scope         what the CONNECTION was allowed to do, checked by the SDK before the tool runs
 *                 (a missing one gets HTTP 403 and a challenge, so the app can ask the user)
 *   rate limit    for every call, also the reading ones
 *   plan          step 20: does the company's plan cover this, and are there units left for it?
 *   confirmation  for the tools in this table that overwrite, remove or publish, and for a call
 *                 that would use a large share of the month's units
 *   audit         one row for every call that reached the tool, whatever happened
 *
 * A scope is not a role. The scope says what this app may do for the user; the role says what
 * the user may do in the company. The role is read from the database on every request, and each
 * admin tool still checks it itself, so an admin scope in a member's hands opens nothing.
 *
 * A tool without an entry in POLICY stops the server from starting: nobody can add one and
 * forget to decide.
 */

type Access = keyof typeof SCOPES;
type Args = Record<string, unknown>;

interface Policy {
  access: Access;
  /**
   * Set for a tool that must not run before the person said yes. "preview": the question needs
   * data (an order's prices), so the server gives it through guardTools' previews.
   */
  ask?: ((args: Args) => Question) | "preview";
}

const list = (parts: (string | false)[]) => parts.filter(Boolean).join(", ");

export const POLICY: Record<string, Policy> = {
  // Reading the company's data.
  describe_schema: { access: "read" },
  answer_business_question: { access: "read" },
  compare_designs: { access: "read" },
  list_orders: { access: "read" },
  get_sales_summary: { access: "read" },
  show_dashboard: { access: "read" },
  get_my_plan: { access: "read" },
  search_sales_policy: { access: "read" },
  find_products: { access: "read" },
  get_company_settings: { access: "read" },
  list_my_companies: { access: "read" },
  list_recent_events: { access: "read" },
  get_import_status: { access: "read" },
  get_report_status: { access: "read" },
  open_order_form: { access: "read" },
  view_draft: { access: "read" },

  // Adding to it. An order can't be taken back by any tool, so the two that record one ask,
  // with the customer, the lines at today's prices and the total (src/server.ts, previews).
  // A draft line or a report changes nothing that exists, so they don't.
  create_order: { access: "write", ask: "preview" },
  add_to_draft: { access: "write" },
  submit_draft: { access: "write", ask: "preview" },
  generate_sales_report: { access: "write" },
  start_sales_report: { access: "write" },
  clear_draft: {
    access: "write",
    ask: () => ({ summary: "This throws away your whole draft order. It cannot be recovered. Saved orders are not touched.", word: "clear" }),
  },

  // Running the company. The tools check the admin role as well.
  list_company_members: { access: "admin" },
  list_audit_log: { access: "admin" },
  invite_member: { access: "admin" },
  // Nothing to confirm: it only opens Stripe's page, and the person decides there.
  upgrade_plan: { access: "admin" },
  bulk_import_orders: {
    access: "admin",
    ask: ({ csv }) => ({
      summary: `This records up to ${Math.max(0, String(csv).trim().split(/\r?\n/).length - 1)} orders in your company's sales history. There is no tool to remove them again.`,
      word: "import",
    }),
  },
  approve_report: {
    access: "admin",
    ask: () => ({ summary: "This publishes the sales report to everyone in your company. It cannot be taken back.", word: "publish" }),
  },
  remove_member: {
    access: "admin",
    ask: ({ email }) => ({
      summary: `This removes ${String(email)} from your company. They lose access on their very next request, and only a new invitation brings them back.`,
      word: String(email),
    }),
  },
  add_policy_document: {
    access: "admin",
    ask: ({ document_id }) => ({
      summary: `This stores the policy document "${String(document_id)}". If your company already has one with that ID, its current version is replaced.`,
      word: String(document_id),
    }),
  },
  update_company_settings: {
    access: "admin",
    ask: (args) => ({
      summary: `This changes settings for everyone in your company: ${Object.entries(args)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${String(v)}`)
        .join(", ")}. The current values are overwritten.`,
      word: "update",
    }),
  },
  update_company_playbook: {
    access: "admin",
    ask: ({ sales_targets, product_terms, signoff_steps }) => ({
      summary: `This replaces these whole sections of your company's playbook, for everyone in it: ${list([
        sales_targets !== undefined && "sales targets",
        product_terms !== undefined && "product terms",
        signoff_steps !== undefined && "sign-off steps",
      ])}.`,
      word: "replace",
    }),
  },
};

/** What every entrance shares, for tools and for methods. */
export interface Door {
  /** True while the user is under the limit for all calls (cloudflare.config.ts, CALL_LIMIT). */
  underLimit: () => Promise<boolean>;
  audit: (tool: string, outcome: Outcome, durationMs: number, errorType?: string) => void;
}

/** Step 20: the company's plan and its units (src/plans.ts, src/usage.ts). */
export interface PlanDoor {
  /** Read from Neon on every call, so a cancelled plan ends with the next call. */
  plan: () => Promise<CompanyPlan>;
  usage: {
    read: () => Promise<Usage>;
    take: (units: number, limit: number) => Promise<Take>;
    giveBack: (units: number) => Promise<void>;
  };
  /** What the user can do about a limit, in one sentence. */
  howToUpgrade: (plan: CompanyPlan) => string;
}

/** Does this tool's input carry a confirmation_token? */
export const mayAsk = (name: string): boolean => POLICY[name]?.ask !== undefined || canBeLarge(name);

export interface GuardOptions extends Door {
  billing: PlanDoor;
  server: McpServer;
  tenant: TenantContext;
  confirm: ReturnType<typeof confirmer>;
  /** The question for each tool whose POLICY says ask: "preview", or a reply when there is nothing to ask about. */
  previews?: Partial<Record<string, Preview>>;
}

/** The error code for "too many", from the Events extension. */
const RESOURCE_EXHAUSTED = -32025;

/**
 * The door for the methods that are not tools: tasks/* (step 14) and events/* (step 15). The SDK
 * checks scopes for tools only, so without this a connection that may only read could cancel a
 * report, or have every new order sent to an address of its choice.
 *
 * Methods that change something are audited, under the method's name with an underscore
 * (tasks_cancel). The reading ones are not: an app polls a task every few seconds, and those
 * rows would bury the ones an admin looks for.
 */
export function methodDoor({ scopes, underLimit, audit }: Door & { scopes: readonly string[] }) {
  return async <T>(method: string, access: "read" | "write", work: () => Promise<T>): Promise<T> => {
    const started = performance.now();
    let outcome: Outcome = "error";
    try {
      if (!scopes.includes(SCOPES[access])) {
        throw new ProtocolError(ProtocolErrorCode.InvalidRequest, `This connection may not call ${method}. It needs the scope ${SCOPES[access]}: reconnect and allow it.`, {
          requiredScopes: [SCOPES[access]],
        });
      }
      if (!(await underLimit())) throw new ProtocolError(RESOURCE_EXHAUSTED, "Too many calls in the last minute. Wait a minute, then try again.", { limit: "requests" });
      const result = await work();
      outcome = "ok";
      return result;
    } catch (error) {
      if (error instanceof ProtocolError && error.code !== ProtocolErrorCode.InternalError) outcome = "refused";
      throw error;
    } finally {
      if (access === "write") audit(method.replace("/", "_"), outcome, performance.now() - started);
    }
  };
}
export type MethodDoor = ReturnType<typeof methodDoor>;

/** Why a tool's reply is an outage. Kept beside the reply and not in it: it is for the logs. */
const outages = new WeakMap<object, string>();

/**
 * Step 17: the reply of a tool that could not work, because something it needs is down. To the
 * user it looks like any other tool error. The log tells it apart from a rule that said no,
 * because only one of the two should wake somebody up.
 */
export function outage(errorType: string, text: string) {
  const reply = { isError: true, content: [{ type: "text" as const, text }] };
  outages.set(reply, errorType);
  return reply;
}

/** Builds the question from data, or returns a refusal (an unknown customer, an empty draft). */
export type Preview = (args: Args) => Promise<Question | Reply>;

export interface Reply {
  isError?: boolean;
  resultType?: string;
}
const refusal = (text: string): Reply => ({ isError: true, content: [{ type: "text", text }] }) as Reply;

/** "This uses 60 of your company's 300 units for this month (20%), and 240 are left." */
const costOf = (units: number, plan: CompanyPlan, used: number) =>
  `This uses ${units} of your company's ${plan.monthlyUnits} units for this month (${Math.round((units / plan.monthlyUnits) * 100)}%), and ${Math.max(0, plan.monthlyUnits - used)} are left.`;

/** Puts the door in place. Call it before the first registerTool. */
export function guardTools({ server, tenant, confirm, previews = {}, underLimit, audit, billing }: GuardOptions): void {
  // Cast: registerTool is generic over each tool's schemas, and the door treats all of them alike.
  const target = server as unknown as { registerTool: (name: string, config: Record<string, unknown>, run: (args: Args, ctx: ServerContext, confirmed?: Question) => Promise<Reply>) => unknown };
  const register = target.registerTool.bind(server);

  target.registerTool = (name, config, run) => {
    const policy = POLICY[name];
    if (!policy) throw new Error(`${name} has no entry in POLICY (src/guard.ts)`);
    const { access, ask } = policy;
    if (ask === "preview" && !previews[name]) throw new Error(`${name} asks with a preview, and guardTools got none`);

    const guarded = (args: Args, ctx: ServerContext): Promise<Reply> => inSpan(`tool ${name}`, { request_id: tenant.requestId }, async (set) => {
      markArrived(tenant);
      const started = performance.now();
      let outcome: Outcome = "error";
      let errorType: string | undefined;
      let taken = 0;
      try {
        if (!(await underLimit())) {
          outcome = "refused";
          errorType = "rate_limit";
          return { isError: true, content: [{ type: "text", text: "Too many calls in the last minute. Nothing was changed. Wait a minute, then try again." }] } as Reply;
        }
        // A member who calls an admin tool is refused by the tool, without being asked anything.
        const allowed = access !== "admin" || tenant.role === "admin";
        const { confirmation_token: _token, ...own } = args;
        let question: Question | null = null;
        if (ask && allowed) {
          const asked = ask === "preview" ? await previews[name]!(own) : ask(args);
          // Nothing to ask about: the call could not work anyway, and that answer is the reply.
          if (!("summary" in asked)) {
            errorType = outages.get(asked);
            outcome = errorType ? "error" : "refused";
            return asked;
          }
          question = asked;
        }

        // Step 20. Closed when it cannot look: an outage must not make the server free to use.
        const units = unitsFor(name, own);
        let plan: CompanyPlan | null = null;
        const full = (at: CompanyPlan, { used, resetsOn }: Usage): Reply => {
          outcome = "refused";
          errorType = "plan_limit";
          return refusal(
            `Your company has used ${used} of the ${at.monthlyUnits} units of its ${at.name} plan this month, and this needs ${units}. Nothing was changed. ` +
              `The count starts again on ${resetsOn}. ${billing.howToUpgrade(at)}`.trim(),
          );
        };
        const unreachable = (): Reply => {
          errorType = "plan";
          return refusal("Your company's plan cannot be checked right now, so nothing was changed. Try again in a few seconds.");
        };
        if (units > 0) {
          plan = await billing.plan().catch(() => null);
          if (!plan) return unreachable();
          const notCovered = callNotCovered(plan, name, own);
          if (notCovered) {
            outcome = "refused";
            errorType = "plan_limit";
            return refusal(`${notCovered} Nothing was started. ${billing.howToUpgrade(plan)}`.trim());
          }
          const large = allowed && canBeLarge(name) && units >= plan.monthlyUnits * LARGE_SHARE;
          if (question || large) {
            const now = await billing.usage.read().catch(() => null);
            if (!now) return unreachable();
            // No question about something that could not happen anyway.
            if (now.used + units > plan.monthlyUnits) return full(plan, now);
            if (large) question = { ...question, summary: `${question?.summary ?? "This builds a large sales report."} ${costOf(units, plan, now.used)}`, word: question?.word ?? "start" };
          }
        }

        if (question) {
          const decision = await confirm(name, ctx, args, question);
          if (!decision.go) {
            outcome = decision.asking ? "needs_confirmation" : "refused";
            return decision.reply as Reply;
          }
        }
        if (plan) {
          const take = await billing.usage.take(units, plan.monthlyUnits).catch(() => null);
          if (!take) return unreachable();
          if (!take.allowed) return full(plan, take);
          taken = units;
        }
        const reply = await run(own, ctx, question ?? undefined);
        errorType = outages.get(reply);
        outcome = errorType ? "error" : reply.isError ? "refused" : "ok";
        return reply;
      } catch (error) {
        errorType = error instanceof Error ? error.name : "unknown";
        throw error;
      } finally {
        // Our failure costs nothing. A refusal costs one unit, whatever the work would have cost.
        const back = outcome === "error" ? taken : outcome === "refused" ? Math.max(0, taken - 1) : 0;
        if (back > 0) await billing.usage.giveBack(back).catch(() => {});
        set({ outcome, "error.type": errorType });
        audit(name, outcome, performance.now() - started, errorType);
      }
    });

    const inputSchema = mayAsk(name) ? (config.inputSchema as z.ZodObject).safeExtend({ confirmation_token: ConfirmationTokenSchema }) : config.inputSchema;
    return register(name, { ...config, inputSchema, scopeChallenge: requireScopes(SCOPES[access]) }, guarded);
  };
}
