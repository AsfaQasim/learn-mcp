import { requireScopes, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { Outcome } from "./audit";
import { ConfirmationTokenSchema, type confirmer, type Question } from "./confirm";
import { SCOPES } from "./scopes";
import { inSpan } from "./spans";
import type { TenantContext } from "./tenant";

/**
 * One door for every tool. Each rule here would otherwise be a line that somebody has to remember
 * in every one of them:
 *
 *   scope         what the CONNECTION may do, checked by the SDK before the tool runs
 *   rate limits   120 calls a minute, and 20 changes a minute, per user and company
 *   role          managers only, for the tools that say so
 *   confirmation  for the tools that cannot be taken back
 *   audit         one row for every call, whatever happened
 *
 * A scope is not a role: the scope limits the app, the role limits the person, and both must allow
 * a call. A tool without an entry in POLICY stops the server from starting.
 */

type Args = Record<string, unknown>;
interface Policy {
  access: keyof typeof SCOPES;
  /** Set for a tool that must not run before the person said yes. */
  ask?: (args: Args) => Question;
}

export const POLICY: Record<string, Policy> = {
  show_stock: { access: "read" },
  get_product: { access: "read" },
  list_suppliers: { access: "read" },
  list_purchase_orders: { access: "read" },
  show_purchase_order: { access: "read" },
  open_reorder_form: { access: "read" },
  show_inventory_dashboard: { access: "read" },
  view_order_draft: { access: "read" },
  get_company_settings: { access: "read" },
  list_my_companies: { access: "read" },

  // What staff do. An order waits for a manager, and a wrong movement is put right with a count.
  record_stock_movement: { access: "write" },
  add_to_order_draft: { access: "write" },
  submit_order_draft: { access: "write" },
  create_purchase_order: { access: "write" },
  clear_order_draft: { access: "write", ask: () => ({ summary: "This throws away your whole order draft. Saved orders are not touched.", word: "clear" }) },
  receive_delivery: {
    access: "write",
    ask: ({ order_no }) => ({ summary: `This books everything in ${String(order_no)} into the stock, as delivered in full. It cannot be taken back.`, word: String(order_no) }),
  },

  // What managers do.
  add_supplier: { access: "admin" },
  add_product: { access: "admin" },
  approve_purchase_order: {
    access: "admin",
    ask: ({ order_no }) => ({ summary: `This approves ${String(order_no)}: your company commits to buying it.`, word: String(order_no) }),
  },
  cancel_purchase_order: {
    access: "admin",
    ask: ({ order_no }) => ({ summary: `This cancels ${String(order_no)} for good. Tell the supplier yourself if they already have it.`, word: String(order_no) }),
  },
  update_company_settings: {
    access: "admin",
    ask: (args) => ({
      summary: `This changes settings for everyone in your company: ${Object.entries(args)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k} = ${String(v)}`)
        .join(", ")}.`,
      word: "update",
    }),
  },
  update_company_playbook: {
    access: "admin",
    ask: (args) => ({
      summary: `This replaces these whole lists in your company's playbook: ${Object.entries(args)
        .filter(([, v]) => v !== undefined)
        .map(([k]) => k.replace("_", " "))
        .join(", ")}.`,
      word: "replace",
    }),
  },
  list_company_members: { access: "admin" },
  invite_member: { access: "admin" },
  remove_member: {
    access: "admin",
    ask: ({ email }) => ({ summary: `This removes ${String(email)} from your company. They lose access with their next request.`, word: String(email) }),
  },
  list_audit_log: { access: "admin" },
};

/** Why a tool's reply is an outage. Kept beside the reply and not in it: it is for the logs. */
const outages = new WeakMap<object, string>();

/** The reply of a tool that could not work because something it needs is down. The log keeps it apart from a rule that said no. */
export function outage(errorType: string, text: string) {
  const reply = { isError: true, content: [{ type: "text" as const, text }] };
  outages.set(reply, errorType);
  return reply;
}

interface Reply {
  isError?: boolean;
  resultType?: string;
}
const refusal = (text: string) => ({ isError: true, content: [{ type: "text", text }] }) as Reply;

export interface GuardOptions {
  server: McpServer;
  tenant: TenantContext;
  confirm: ReturnType<typeof confirmer>;
  /** True while the user is under the limit for all calls (cloudflare.config.ts, CALL_LIMIT). */
  underLimit: () => Promise<boolean>;
  /** Counts one change. The seconds to wait when there were too many, or null to go on. */
  waitForWrite: () => Promise<number | null>;
  audit: (tool: string, outcome: Outcome, durationMs: number, errorType?: string) => void;
}

/** Puts the door in place. Call it before the first registerTool. */
export function guardTools({ server, tenant, confirm, underLimit, waitForWrite, audit }: GuardOptions): void {
  // Cast: registerTool is generic over each tool's schemas, and the door treats all of them alike.
  const target = server as unknown as { registerTool: (name: string, config: Record<string, unknown>, run: (args: Args, ctx: ServerContext) => Promise<Reply>) => unknown };
  const register = target.registerTool.bind(server);

  target.registerTool = (name, config, run) => {
    const policy = POLICY[name];
    if (!policy) throw new Error(`${name} has no entry in POLICY (src/guard.ts)`);
    const { access, ask } = policy;
    const changes = (config.annotations as { readOnlyHint?: boolean } | undefined)?.readOnlyHint !== true;

    const guarded = (args: Args, ctx: ServerContext): Promise<Reply> =>
      inSpan(`tool ${name}`, { request_id: tenant.requestId }, async (set) => {
        const started = performance.now();
        let outcome: Outcome = "error";
        let errorType: string | undefined;
        const refuse = (type: string, text: string) => {
          outcome = "refused";
          errorType = type;
          return refusal(text);
        };
        try {
          if (!(await underLimit())) return refuse("rate_limit", "Too many calls in the last minute. Nothing was changed. Wait a minute, then try again.");
          // The role was read from the database for THIS request. Nobody is asked to confirm what they may not do.
          if (access === "admin" && tenant.role !== "admin") return refuse("role", `Forbidden (403): only a manager of your company can use ${name}. You are signed in as staff. Ask a manager. Nothing was changed.`);
          const { confirmation_token: _token, ...own } = args;
          if (ask) {
            const decision = await confirm(name, ctx, args, ask(own));
            if (!decision.go) {
              outcome = decision.asking ? "needs_confirmation" : "refused";
              return decision.reply as Reply;
            }
          }
          if (changes) {
            // Closed when the counter cannot be reached: an outage must not be a way around the limit.
            const wait = await waitForWrite().catch(() => undefined);
            if (wait === undefined) {
              errorType = "dependency";
              return refusal("Your changes cannot be counted right now, so nothing was changed. Try again in a few seconds.");
            }
            if (wait !== null) return refuse("rate_limit", `Rate limit reached: at most 20 changes a minute. Nothing was changed. Try ${name} again in ${wait} seconds. Reading still works.`);
          }
          const reply = await run(own, ctx);
          errorType = outages.get(reply);
          outcome = errorType ? "error" : reply.isError ? "refused" : "ok";
          return reply;
        } catch (error) {
          errorType = error instanceof Error ? error.name : "unknown";
          throw error;
        } finally {
          set({ outcome, "error.type": errorType });
          audit(name, outcome, performance.now() - started, errorType);
        }
      });

    const inputSchema = ask ? (config.inputSchema as z.ZodObject).safeExtend({ confirmation_token: ConfirmationTokenSchema }) : config.inputSchema;
    return register(name, { ...config, inputSchema, scopeChallenge: requireScopes(SCOPES[access]) }, guarded);
  };
}
