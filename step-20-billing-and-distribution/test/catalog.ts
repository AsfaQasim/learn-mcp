import type { Query } from "../src/db";
import { COMPARISONS, compareDesigns } from "../src/compare";
import { FIND_CUSTOMER_SQL, FIND_PRODUCTS_SQL, GROUPINGS, listOrders, NEXT_ORDER_SQL, salesSummary } from "../src/orders";
import { FIND_SUBMISSION_SQL } from "../src/draft-submissions";
import { answerQuestion, QUESTIONS } from "../src/questions";
import { describeSchema } from "../src/schema-info";
import { testVector } from "../src/embed";
import { productsByCode, searchPolicies, searchProducts } from "../src/policies";
import { SETTINGS_SELECT_SQL } from "../src/settings";
import { orderFormOptions } from "../src/order-form";
import { PLAYBOOK_SELECT_SQL } from "../src/playbook";
import { FIND_CUSTOMERS_SQL, importStatus } from "../src/imports";
import { countOrders, readPage, reportView } from "../src/reports";
import { readAudit } from "../src/audit";
import { readCompanyPlan } from "../src/plans";
import { neonSections, SECTIONS } from "../src/dashboard";
import { eventsAfter, headOf, MONTH_TOTAL_SQL, recentEvents, unpublishedEvents } from "../src/events";

/**
 * Every query a tool can run, as one list, so the data matrix and the query check try ALL
 * of them. A tool added later must add its queries here (test/rls.spec.ts fails a catalog
 * that misses a registered tool).
 */
export interface CatalogEntry {
  /** tool name, then which of its queries */
  name: string;
  tool: string;
  run: (query: Query, orgId: string) => Promise<unknown>;
}

/** The user who started the matrix's imports, in company A AND in company B (test/rls.spec.ts). */
export const MATRIX_USER = "matrix-user";

const noWindow = { from: null, to: null };

/** The draft ID of the receipt each company has in the matrix. */
export const MATRIX_DRAFT = "00000000-0000-4000-8000-000000000002";

export const CATALOG: CatalogEntry[] = [
  { name: "describe_schema", tool: "describe_schema", run: (query) => describeSchema(query) },
  ...QUESTIONS.map((q) => ({
    name: `answer_business_question:${q}`,
    tool: "answer_business_question",
    run: (query: Query, orgId: string) => answerQuestion(query, orgId, q, { ...noWindow, limit: 25 }),
  })),
  ...COMPARISONS.map((c) => ({
    name: `compare_designs:${c}`,
    tool: "compare_designs",
    run: (query: Query, orgId: string) => compareDesigns(query, orgId, c),
  })),
  {
    name: "list_orders",
    tool: "list_orders",
    run: (query, orgId) => listOrders(query, orgId, { ...noWindow, customerId: null, sku: null }, { cursor: null, limit: 50 }),
  },
  ...GROUPINGS.map((g) => ({
    name: `get_sales_summary:${g}`,
    tool: "get_sales_summary",
    run: (query: Query, orgId: string) => salesSummary(query, orgId, g, { ...noWindow, limit: 36 }),
  })),
  // create_order's reads (its writes are attacked separately, in the write probes).
  { name: "create_order:customer", tool: "create_order", run: (query, orgId) => query(FIND_CUSTOMER_SQL, [orgId, 1]) },
  {
    name: "create_order:products",
    tool: "create_order",
    run: (query, orgId) => query(FIND_PRODUCTS_SQL, [orgId, ["SKU-001", "SKU-002", "SKU-003", "SKU-010", "SKU-020"]]),
  },
  { name: "create_order:next_number", tool: "create_order", run: (query, orgId) => query(NEXT_ORDER_SQL, [orgId]) },
  // Step 11: add_to_draft checks the customer and products with the same reads, and
  // submit_draft records the order with the same createOrder (its writes: the write probes).
  { name: "add_to_draft:customer", tool: "add_to_draft", run: (query, orgId) => query(FIND_CUSTOMER_SQL, [orgId, 1]) },
  { name: "add_to_draft:products", tool: "add_to_draft", run: (query, orgId) => query(FIND_PRODUCTS_SQL, [orgId, ["SKU-001", "SKU-002", "SKU-003"]]) },
  { name: "submit_draft:customer", tool: "submit_draft", run: (query, orgId) => query(FIND_CUSTOMER_SQL, [orgId, 1]) },
  { name: "submit_draft:products", tool: "submit_draft", run: (query, orgId) => query(FIND_PRODUCTS_SQL, [orgId, ["SKU-001", "SKU-002", "SKU-003"]]) },
  { name: "submit_draft:next_number", tool: "submit_draft", run: (query, orgId) => query(NEXT_ORDER_SQL, [orgId]) },
  { name: "submit_draft:receipt", tool: "submit_draft", run: (query, orgId) => query(FIND_SUBMISSION_SQL, [orgId, MATRIX_DRAFT]) },
  // Step 12: the queue consumer looks up each batch's customers and products (its writes: the
  // write probes), and get_import_status reads the user's own imports.
  { name: "bulk_import_orders:customers", tool: "bulk_import_orders", run: (query, orgId) => query(FIND_CUSTOMERS_SQL, [orgId, [1, 2, 3]]) },
  { name: "bulk_import_orders:products", tool: "bulk_import_orders", run: (query, orgId) => query(FIND_PRODUCTS_SQL, [orgId, ["SKU-001", "SKU-002", "SKU-003"]]) },
  { name: "get_import_status", tool: "get_import_status", run: (query, orgId) => importStatus(query, orgId, MATRIX_USER, null) },
  // Step 13: the Workflow's page step (its writes: the write probes), and the status and
  // approval tools, which read the report first. As an admin, so the query may return the most.
  { name: "start_sales_report:page", tool: "start_sales_report", run: (query, orgId) => readPage(query, orgId, { from: "2000-01-01", to: "2100-12-31" }, 0) },
  // Step 14: the size of a large report. The task methods read with reportView, like get_report_status.
  { name: "generate_sales_report:size", tool: "generate_sales_report", run: (query, orgId) => countOrders(query, orgId, { from: "2000-01-01", to: "2100-12-31" }) },
  { name: "get_report_status", tool: "get_report_status", run: (query, orgId) => reportView(query, { orgId, userId: MATRIX_USER, role: "admin" }, null) },
  { name: "approve_report", tool: "approve_report", run: (query, orgId) => reportView(query, { orgId, userId: MATRIX_USER, role: "admin" }, null) },
  // Step 20: the plan is read before every tool. upgrade_plan reads it too (its write: the write probes).
  { name: "get_my_plan", tool: "get_my_plan", run: (query, orgId) => readCompanyPlan(query, orgId) },
  { name: "upgrade_plan", tool: "upgrade_plan", run: (query, orgId) => readCompanyPlan(query, orgId) },
  { name: "show_dashboard", tool: "show_dashboard", run: (query, orgId) => neonSections(query, { orgId, userId: MATRIX_USER, role: "admin", tier: "shared", requestId: "matrix" }, SECTIONS, noWindow) },
  { name: "list_audit_log", tool: "list_audit_log", run: (query, orgId) => readAudit(query, orgId, { tool: null, outcome: null, limit: 100 }) },
  // Step 15: the events tool, the Events extension's reads (poll and replay), the publisher, and
  // what create_order and submit_draft read to write their events (their writes: the write probes).
  { name: "list_recent_events", tool: "list_recent_events", run: (query, orgId) => recentEvents(query, orgId, null, 50) },
  { name: "events:after", tool: "events", run: (query, orgId) => eventsAfter(query, orgId, "order.created", 0, { limit: 50, maxAgeMs: 60_000 }) },
  { name: "events:unpublished", tool: "events", run: (query, orgId) => unpublishedEvents(query, orgId, 50) },
  { name: "create_order:event_number", tool: "create_order", run: (query, orgId) => headOf(query, orgId) },
  { name: "create_order:month_total", tool: "create_order", run: (query, orgId) => query(MONTH_TOTAL_SQL, [orgId, "2026-06-15"]) },
  { name: "get_company_settings", tool: "get_company_settings", run: (query, orgId) => query(SETTINGS_SELECT_SQL, [orgId]) },
  // Its write is attacked by the write probes; its read is the same query as get_company_settings.
  { name: "update_company_settings:read", tool: "update_company_settings", run: (query, orgId) => query(SETTINGS_SELECT_SQL, [orgId]) },
  // Search by meaning: threshold 0, so the matrix sees every passage the query can return.
  {
    name: "search_sales_policy",
    tool: "search_sales_policy",
    run: (query, orgId) => searchPolicies(query, orgId, testVector("How much discount can a salesperson give without approval?"), 0),
  },
  { name: "find_products", tool: "find_products", run: (query, orgId) => searchProducts(query, orgId, testVector("tea rice cleaning soap"), 0, 10) },
  { name: "find_products:by_code", tool: "find_products", run: (query, orgId) => productsByCode(query, orgId, "SKU-001 SKU-002 SKU-003", 0, 10) },
  // Step 10: not a tool but the Skills extension: the company-playbook skill reads this on skills/list, skills/get and resources/read.
  { name: "skills:company_playbook", tool: "skills", run: (query, orgId) => query(PLAYBOOK_SELECT_SQL, [orgId]) },
  // Step 09: the order form's pick lists (customers and products).
  { name: "open_order_form", tool: "open_order_form", run: (query, orgId) => orderFormOptions(query, orgId) },
  { name: "tenant_router:placement", tool: "tenant_router", run: (query, orgId) => query("SELECT tier, database_binding FROM tenants WHERE org_id = $1", [orgId]) },
];

/** Tools that read no business data from Neon, so they need no catalog entry. */
export const TOOLS_WITHOUT_NEON = [
  "list_company_members",
  "list_my_companies",
  "invite_member",
  "remove_member",
  // Step 11: these two touch only the user's own Durable Object.
  "view_draft",
  "clear_draft",
];

/**
 * Tools whose Neon statements are all writes, so they have nothing to read in the matrix's
 * read-only transactions. add_policy_document's writes are attacked by the write probes
 * (policy_documents and policy_passages rows for company B) in test/rls.spec.ts, and
 * update_company_playbook's upsert by the company_playbooks write probe.
 */
export const WRITE_ONLY_TOOLS = ["add_policy_document", "update_company_playbook"];
