import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { widgetHtml, type WidgetName } from "./generated/widgets";

/**
 * The six MCP Apps widgets (three from step 09, the report status from step 14, the dashboard
 * from step 19, the plan from step 20), served as ui:// resources. All are built from the components in widgets/ui.tsx.
 *
 * The widgets are React apps that `npm run build:widgets` bundles into one shared script
 * (scripts/build-widgets.ts); each resource is a self-contained HTML page around it that
 * names its widget: no CDN, no external script, no network call. The
 * host's iframe sandbox blocks outside origins by default, and that is what we want: a
 * widget gets its data only from the tool result the host hands it, or by calling one of
 * this server's tools back through the host (which re-authenticates the user and
 * re-resolves their company on every call).
 *
 * The HTML is the same for every company and user. Only tool results carry company data.
 */

interface Widget {
  uri: `ui://stockroom/${string}.html`;
  file: WidgetName;
  title: string;
  description: string;
}

export const WIDGETS = {
  ordersTable: {
    uri: "ui://stockroom/orders-table.html",
    file: "orders-table",
    title: "Orders table",
    description: "An interactive table of the company's orders, newest first, with a button that loads the next page.",
  },
  salesChart: {
    uri: "ui://stockroom/sales-chart.html",
    file: "sales-chart",
    title: "Sales chart",
    description: "A bar chart of revenue per month, product or customer, with buttons to switch the grouping.",
  },
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    file: "dashboard",
    title: "Sales dashboard",
    description: "One screen made of the parts the model chose: key figures, bar charts, tables and the latest report.",
  },
  planCard: {
    uri: "ui://stockroom/plan-card.html",
    file: "plan-card",
    title: "Plan and usage",
    description: "The company's plan and how much of this month's units it has used. It holds no checkout.",
  },
  orderForm: {
    uri: "ui://stockroom/order-form.html",
    file: "order-form",
    title: "Order form",
    description: "A form to enter a new sales order: pick a customer and products, set quantities, then submit.",
  },
  taskStatus: {
    uri: "ui://stockroom/task-status.html",
    file: "task-status",
    title: "Report status",
    description: "The progress of a sales report that is being built, then the finished report.",
  },
} as const satisfies Record<string, Widget>;

export function registerWidgets(server: McpServer): void {
  for (const widget of Object.values(WIDGETS)) {
    registerAppResource(server, widget.title, widget.uri, { description: widget.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [
        {
          uri: widget.uri,
          // text/html;profile=mcp-app is what tells the host to render this as an app
          // in a sandboxed iframe instead of showing the source.
          mimeType: RESOURCE_MIME_TYPE,
          text: widgetHtml(widget.file),
          // No csp block: the default (no outside origins at all) is what this widget needs.
          _meta: { ui: { prefersBorder: true } },
        },
      ],
    }));
  }
}
