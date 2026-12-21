import { describe, expect, it, vi } from "vitest";
import { commitWasAnswered, type Query } from "../src/db";
import { AlreadySubmitted, FIND_SUBMISSION_SQL, SubmissionSuperseded, withDraftSubmission } from "../src/draft-submissions";
import type { CreatedOrder } from "../src/orders";

describe("COMMIT outcome classification", () => {
  it.each([undefined, "40003", "08006", "57P01", "58030", "XX000"])("cannot tell whether the order was saved after %s", (code) => {
    expect(commitWasAnswered(code)).toBe(false);
  });

  it.each(["23503", "40001"])("recognizes %s as a definite server rejection", (code) => {
    expect(commitWasAnswered(code)).toBe(true);
  });
});

describe("one submission attempt, after it gets the company's lock", () => {
  const draft = { id: crypto.randomUUID(), version: 2 };
  function attempt(claimed: () => Promise<boolean>, find: () => Promise<unknown[]>) {
    const query = vi.fn(async (sql: string) => (sql === FIND_SUBMISSION_SQL ? find() : []));
    const onNoReceipt = vi.fn();
    const writeOrder = vi.fn(async () => ({ orderNo: "SO-9" }) as CreatedOrder);
    return { onNoReceipt, writeOrder, run: () => withDraftSubmission(query as unknown as Query, "org", draft, claimed, onNoReceipt, writeOrder) };
  }

  it("stops without writing when a newer attempt took over", async () => {
    const a = attempt(async () => false, async () => []);
    await expect(a.run()).rejects.toBeInstanceOf(SubmissionSuperseded);
    expect(a.writeOrder).not.toHaveBeenCalled();
    expect(a.onNoReceipt).not.toHaveBeenCalled();
  });

  it("stops without writing when the draft already has a receipt, and says for which version", async () => {
    const a = attempt(async () => true, async () => [{ draft_version: 1, order_no: "SO-5" }]);
    await expect(a.run()).rejects.toMatchObject({ orderNo: "SO-5", version: 1 });
    await expect(a.run()).rejects.toBeInstanceOf(AlreadySubmitted);
    expect(a.writeOrder).not.toHaveBeenCalled();
    expect(a.onNoReceipt).not.toHaveBeenCalled();
  });

  it("never reports 'no receipt' when the claim or the receipt could not be read", async () => {
    const lost = async () => { throw new Error("connection lost"); };
    for (const a of [attempt(lost, async () => []), attempt(async () => true, lost)]) {
      await expect(a.run()).rejects.toThrow("connection lost");
      expect(a.onNoReceipt).not.toHaveBeenCalled();
      expect(a.writeOrder).not.toHaveBeenCalled();
    }
  });
});
