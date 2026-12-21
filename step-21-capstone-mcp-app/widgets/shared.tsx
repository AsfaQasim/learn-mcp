/**
 * What every Stockroom widget shares: connecting to the host, following its theme, and
 * receiving the tool's input and result.
 *
 * Only the standard MCP Apps API (@modelcontextprotocol/ext-apps) is used. Nothing here
 * is Claude-only or ChatGPT-only (no window.openai), so the same file runs in both.
 */
import { useApp, useHostStyles, type App } from "@modelcontextprotocol/ext-apps/react";
import { StrictMode, useCallback, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

export type { App };

/** A tool result as the host delivers it (the same shape callServerTool returns). */
export type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;

/** The text of a tool result, for showing a tool error to the user as the server wrote it. */
export function resultText(result: ToolResult): string {
  return result.content
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter(Boolean)
    .join("\n");
}

/**
 * Connects to the host and keeps the latest tool input and result.
 *
 * `parse` checks the structured result before the widget trusts it: the widget only ever
 * renders data in the shape it expects, and shows the server's own text otherwise (for
 * example a permission or "database waking up" error).
 */
export function useToolData<T>(name: string, parse: (value: unknown) => T | null) {
  const [data, setData] = useState<T | null>(null);
  const [input, setInput] = useState<Record<string, unknown> | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  // Applies a result, from the host's push or from our own callServerTool.
  const accept = useCallback(
    (result: ToolResult) => {
      if (result.isError) {
        setProblem(resultText(result) || "The tool returned an error.");
        return null;
      }
      const parsed = parse(result.structuredContent);
      if (!parsed) {
        setProblem(resultText(result) || "The result was not in the expected shape.");
        return null;
      }
      setProblem(null);
      setData(parsed);
      return parsed;
    },
    [parse],
  );

  const { app, isConnected, error } = useApp({
    appInfo: { name, version: "1.0.0" },
    capabilities: {},
    // The iframe grows and shrinks with its content, so there is no inner scrollbar to fight.
    autoResize: true,
    // Handlers go on before connect(), so the first result is never missed.
    onAppCreated: (created) => {
      created.addEventListener("toolinput", (params) => setInput(params.arguments ?? null));
      created.addEventListener("toolresult", (params) => accept(params));
    },
  });

  // Host colours, fonts and light or dark theme, kept in sync when the user changes them.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, connectError: error, data, input, problem, accept, setProblem };
}

/** Calls one of this server's tools from the widget, through the host. */
export async function callTool(app: App, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  // The host forwards this to /mcp with the user's own token, so the server resolves the
  // company again from that token: a widget can never ask for another company's data.
  return app.callServerTool({ name, arguments: args });
}

const plain = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });
export const formatNumber = (n: number) => plain.format(n);
/** The currency is the company's own setting. An empty one is a plain number. */
export const formatMoney = (n: number, currency: string) => (currency ? `${plain.format(n)} ${currency}` : plain.format(n));

export function Shell(props: { title: string; subtitle?: string; actions?: ReactNode; children: ReactNode }) {
  return (
    <main className="card" aria-label={props.title}>
      <div className="header">
        <div>
          <h1>{props.title}</h1>
          {props.subtitle ? <div className="muted">{props.subtitle}</div> : null}
        </div>
        {props.actions}
      </div>
      {props.children}
    </main>
  );
}

/** What to show before the first result arrives, or when the connection failed. */
export function Waiting(props: { connected: boolean; error: Error | null; problem: string | null }) {
  if (props.error) return <p className="error">Could not connect to the chat app: {props.error.message}</p>;
  if (props.problem) return <p className="error" role="alert">{props.problem}</p>;
  return <p className="muted">{props.connected ? "Waiting for data…" : "Connecting…"}</p>;
}

export function mount(node: ReactNode): void {
  createRoot(document.getElementById("root")!).render(<StrictMode>{node}</StrictMode>);
}

// Small runtime checks for structured results: a few lines here instead of shipping Zod schemas twice.
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
export const isString = (v: unknown): v is string => typeof v === "string";
