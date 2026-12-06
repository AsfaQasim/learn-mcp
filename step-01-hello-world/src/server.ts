import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Builds a brand-new MCP server with this step's two tools.
 *
 * The handler in index.ts calls this factory once for every request, so each
 * request gets its own server and nothing from one call can leak into another.
 */
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Say hello to one person by name. Use this when the user asks you to greet, welcome or say hello to someone.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe('The name of the person to greet, for example "Ayesha".'),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Greetings from Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        'Get the current date and time, in UTC or in an IANA timezone such as "Asia/Karachi" or "America/New_York". Use this when the user asks what time or date it is, anywhere in the world.',
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe('IANA timezone name, for example "Asia/Karachi". Leave it out for UTC.'),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The canonical IANA timezone used."),
        iso: z.string().describe("The current instant in ISO 8601, in UTC."),
        local: z.string().describe("The current date and time in that timezone, human-readable."),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        // The answer changes every second, so a repeated call is not the same call.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ timezone = "UTC" }) => {
      let formatter: Intl.DateTimeFormat;
      try {
        // Intl throws a RangeError for a name that is not a known IANA timezone.
        formatter = new Intl.DateTimeFormat("en-US", {
          timeZone: timezone,
          dateStyle: "full",
          timeStyle: "long",
        });
      } catch {
        // A recoverable error the model can read and fix, instead of a thrown exception.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Unknown timezone "${timezone}". Use an IANA timezone name such as "Asia/Karachi", "Europe/London" or "UTC", or leave timezone out for UTC.`,
            },
          ],
        };
      }

      const now = new Date();
      const result = {
        timezone: formatter.resolvedOptions().timeZone,
        iso: now.toISOString(),
        local: formatter.format(now),
      };
      return {
        content: [{ type: "text", text: `It is ${result.local} (${result.timezone}).` }],
        structuredContent: result,
      };
    },
  );

  return server;
}
