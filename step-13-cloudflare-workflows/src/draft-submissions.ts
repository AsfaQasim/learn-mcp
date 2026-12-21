import type { Query } from "./db";
import { Rejection } from "./db";
import { LOCK_ORDERS_SQL, type CreatedOrder } from "./orders";
import type { Draft } from "./user-state";

export const FIND_SUBMISSION_SQL = "SELECT draft_version, order_no FROM draft_submissions WHERE org_id = $1 AND draft_id = $2";
const INSERT_SQL = "INSERT INTO draft_submissions (org_id, draft_id, draft_version, order_no) VALUES ($1, $2, $3, $4)";

/** The receipt and order are written in one tenant transaction under the company order lock. */
export class AlreadySubmitted extends Rejection {
  constructor(readonly orderNo: string, readonly version: number) {
    super(`This draft was already recorded as order ${orderNo}.`);
  }
}

export class SubmissionSuperseded extends Rejection {
  constructor() {
    super("Another submission of this draft took over, so this one saved nothing. Use list_orders to see whether that one saved the order.");
  }
}

export async function withDraftSubmission(
  query: Query,
  orgId: string,
  draft: Pick<Draft, "id" | "version">,
  verifyClaim: () => Promise<boolean>,
  onNoReceipt: () => void,
  writeOrder: () => Promise<CreatedOrder>,
): Promise<CreatedOrder> {
  // The lock serializes two submits even when they run in different Worker copies.
  await query(LOCK_ORDERS_SQL, [orgId]);
  if (!(await verifyClaim())) throw new SubmissionSuperseded();
  const [earlier] = await query<{ draft_version: number; order_no: string }>(FIND_SUBMISSION_SQL, [orgId, draft.id]);
  if (earlier) throw new AlreadySubmitted(earlier.order_no, earlier.draft_version);
  // Only here is it certain that no earlier attempt saved this draft.
  onNoReceipt();
  const order = await writeOrder();
  await query(INSERT_SQL, [orgId, draft.id, draft.version, order.orderNo]);
  return order;
}
