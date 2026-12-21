import { registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { widgetHtml, type WidgetName } from "./generated/widgets";

/**
 * The four MCP Apps widgets, served as ui:// resources. All use the components in widgets/ui.tsx.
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
  stockTable: {
    uri: "ui://stockroom/stock-table.html",
    file: "stock-table",
    title: "Stock table",
    description: "The company's products with their stock, low ones first, a search box and a button for the next page.",
  },
  reorderForm: {
    uri: "ui://stockroom/reorder-form.html",
    file: "reorder-form",
    title: "Reorder form",
    description: "A form to order from one supplier, filled in with what is low. It creates an order that waits for a manager.",
  },
  orderCard: {
    uri: "ui://stockroom/order-card.html",
    file: "order-card",
    title: "Purchase order",
    description: "One purchase order: its supplier, lines, total, and how far it has come.",
  },
  dashboard: {
    uri: "ui://stockroom/dashboard.html",
    file: "dashboard",
    title: "Inventory dashboard",
    description: "One screen made of the parts the model chose: key figures, a chart and tables.",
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
