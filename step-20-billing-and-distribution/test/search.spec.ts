import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { checkVectors, DIMENSIONS, embedderFor, EmbeddingError, testEmbedder, testVector, THRESHOLDS } from "../src/embed";
import { DOCUMENT_MAX_CHARS, PolicyFormatError, splitPolicy } from "../src/policy-text";
import { newCaller, type Caller } from "./callers";
import { asCaller, callTool, textOf, type RpcReply } from "./mcp";
import { orgOf, seedCompany, withTestDb } from "./pg";
import { loadPolicies } from "./policy-fixture";

/**
 * Search by meaning (step 08): the splitter, the embedders, and the two search tools end to
 * end through the Worker, with the deterministic test embedder (EMBEDDINGS_MODE=test).
 * Isolation between companies is proved in test/tenancy/cross-tenant.spec.ts and in the
 * data matrix (test/rls.spec.ts).
 */

describe("splitPolicy: one passage per numbered rule", () => {
  it("splits every policy file into its numbered rules, with the title from the first line", () => {
    for (const set of ["standard", "strict"] as const) {
      for (const [id, text] of Object.entries(env.TEST_POLICIES[set])) {
        const doc = splitPolicy(text);
        expect(doc.title, `${set}/${id}`).toMatch(/^[A-Z]/);
        expect(doc.passages.map((p) => p.line), `${set}/${id}`).toEqual([1, 2, 3, 4, 5]);
      }
    }
  });

  it("joins a rule's continuation lines and keeps the rule's number as its line", () => {
    expect(splitPolicy("# Returns\n3. Opened products\n   cannot be returned.\n7) Faulty ones can.")).toEqual({
      title: "Returns",
      passages: [
        { line: 3, content: "Opened products cannot be returned." },
        { line: 7, content: "Faulty ones can." },
      ],
    });
  });

  it("refuses documents it cannot cite: no rules, text before rule 1, a repeated number, no title, too large", () => {
    const refused = (text: string, title?: string) => {
      try {
        splitPolicy(text, title);
        return "accepted";
      } catch (error) {
        expect(error).toBeInstanceOf(PolicyFormatError);
        return (error as Error).message;
      }
    };
    expect(refused("# Empty")).toMatch(/no numbered rules/);
    expect(refused("Some intro text.\n1. A rule.", "T")).toMatch(/must start with its number/);
    expect(refused("# T\n1. One.\n1. Again.")).toMatch(/appears twice/);
    expect(refused("1. A rule without a title.")).toMatch(/title/);
    expect(refused("# T\n" + "1. x".padEnd(DOCUMENT_MAX_CHARS + 10, "x"))).toMatch(/too large/);
    expect(refused("1. A rule.", "Given title")).toBe("accepted");
  });
});

describe("the embedders", () => {
  it("the test embedder is deterministic, has 1,024 dimensions and unit length, and never returns a zero vector", async () => {
    const [a, b] = await testEmbedder.embed(["Discounts above 10 percent need approval", "Discounts above 10 percent need approval"]);
    expect(a).toEqual(b);
    expect(a).toHaveLength(DIMENSIONS);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 6);
    expect(Math.hypot(...testVector("the and of"))).toBeCloseTo(1, 6);
  });

  it("checkVectors fails loudly on a wrong size or a wrong count, instead of storing a bad vector", () => {
    const good = Array.from({ length: DIMENSIONS }, () => 0.01);
    expect(checkVectors({ data: [good] }, 1)).toHaveLength(1);
    expect(() => checkVectors({ data: [good.slice(1)] }, 1)).toThrow(EmbeddingError);
    expect(() => checkVectors({ data: [good, good] }, 1)).toThrow(/2 vectors for 1 texts/);
    expect(() => checkVectors({ shape: [1, 1024] }, 1)).toThrow(EmbeddingError);
  });

  it("selects the embedder from EMBEDDINGS_MODE, and refuses an unknown value", () => {
    expect(embedderFor({ AI: env.AI, EMBEDDINGS_MODE: "test" })).toBe(testEmbedder);
    expect(embedderFor({ AI: env.AI, EMBEDDINGS_MODE: "real" }).threshold).toBe(THRESHOLDS.real);
    expect(() => embedderFor({ AI: env.AI, EMBEDDINGS_MODE: "fast" })).toThrow(EmbeddingError);
  });
});

describe("search_sales_policy and find_products, through the Worker", () => {
  let admin: Caller;
  let empty: Caller;
  const tool = (caller: Caller, name: string, args: Record<string, unknown>): Promise<RpcReply> =>
    callTool(1, name, args, asCaller(caller.accessToken));

  beforeAll(async () => {
    admin = await newCaller("search-admin");
    empty = await newCaller("search-empty");
    await seedCompany(orgOf(admin));
    await withTestDb((c) => loadPolicies(c, orgOf(admin), "standard"));
  });

  it("returns at most three rules, nearest first, each cited by document and line", async () => {
    const reply = await tool(admin, "search_sales_policy", { question: "Can I give a discount on Pink Salt?" });
    expect(reply.result?.isError).toBeFalsy();
    const r = reply.result?.structuredContent as { abstained: boolean; passages: { document: string; line: number; similarity: number }[] };
    expect(r.abstained).toBe(false);
    expect(r.passages.length).toBeGreaterThan(0);
    expect(r.passages.length).toBeLessThanOrEqual(3);
    expect(r.passages[0]).toMatchObject({ document: "discounts", line: 4 });
    const sims = r.passages.map((p) => p.similarity);
    expect([...sims].sort((x, y) => y - x)).toEqual(sims);
    expect(textOf(reply)).toContain("[discounts, line 4]");
    expect(textOf(reply)).toMatch(/cite the document and line/);
  });

  it("abstains, with no passages, when nothing is close enough or the company has no policies yet", async () => {
    const off = (await tool(admin, "search_sales_policy", { question: "What time does the warehouse open on Sundays?" })).result;
    expect(off?.structuredContent).toMatchObject({ abstained: true, passages: [] });
    const none = await tool(empty, "search_sales_policy", { question: "How much discount can I give?" });
    expect(none.result?.structuredContent).toMatchObject({ abstained: true, bestSimilarity: null, passages: [] });
    expect(textOf(none)).toMatch(/no policy documents yet/);
  });

  it("find_products matches a need to the company's product descriptions", async () => {
    const reply = await tool(admin, "find_products", { description: "dish soap to clean greasy pans and plates", limit: 3 });
    const r = reply.result?.structuredContent as { products: { sku: string; name: string }[] };
    expect(r.products.length).toBeGreaterThan(0);
    expect(r.products.length).toBeLessThanOrEqual(3);
    expect(r.products[0]!.name).toBe("Dish Soap Bar x6");
  });

  it("find_products finds a product by its exact code, and falls back to meaning when there is none", async () => {
    const found = async (description: string) => (await tool(admin, "find_products", { description })).result?.structuredContent as { abstained: boolean; matchedBy: string; products: { sku: string }[] };
    for (const text of ["What is SKU-007?", "how much is sku-007", "SKU-007"]) {
      expect(await found(text), text).toMatchObject({ abstained: false, matchedBy: "code", products: [{ sku: "SKU-007" }] });
    }
    // Two codes give two products, and nothing that only resembles them.
    expect((await found("compare SKU-001 and SKU-002")).products.map((p) => p.sku)).toEqual(["SKU-001", "SKU-002"]);
    // A code that the company does not have is never answered with another product's code.
    expect(await found("SKU-999")).toMatchObject({ matchedBy: "meaning" });
    // A size is not a code: the search goes on by meaning.
    expect((await found("dish soap to clean greasy pans, 500ml")).matchedBy).toBe("meaning");
  });

  it("add_policy_document refuses a badly formatted or oversized document, and stores nothing", async () => {
    const bad = await tool(admin, "add_policy_document", { document_id: "bad-doc", text: "Just a paragraph with no numbered rules." });
    expect(bad.result?.isError).toBe(true);
    expect(textOf(bad)).toMatch(/Nothing was stored/);
    const huge = await tool(admin, "add_policy_document", { document_id: "huge-doc", text: "# Huge\n1. " + "x".repeat(DOCUMENT_MAX_CHARS) });
    expect(huge.result?.isError ?? huge.error).toBeTruthy();
    const stored = await withTestDb(async (c) =>
      (await c.query("SELECT document_id FROM policy_documents WHERE org_id = $1 AND document_id IN ('bad-doc', 'huge-doc')", [orgOf(admin)])).rows,
    );
    expect(stored).toEqual([]);
  });

  it("logs a search without the question text", async () => {
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
      await tool(admin, "search_sales_policy", { question: "Customer Imran Khan wants a refund on order SO-10001" });
    } finally {
      console.log = original;
    }
    const event = lines.find((l) => l.includes('"policy_search"'));
    expect(event).toBeTruthy();
    expect(event).not.toMatch(/Imran|refund|SO-10001/);
  });
});
