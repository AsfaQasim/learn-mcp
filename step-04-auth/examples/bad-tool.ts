/**
 * A DELIBERATELY BAD tool design, kept only for the comparison in TOOL-DESIGN.md.
 *
 * Nothing imports this file: it is not part of src/, the build never bundles it,
 * and it is never registered on the deployed server. It type-checks (see the
 * tsconfig "include"), so the comparison shows real, compiling code.
 *
 * Everything below is wrong on purpose. Compare it with create_note in
 * src/server.ts.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// In-memory storage: lost whenever a different copy of the Worker answers.
// (Book lesson 17.4. Also wrong on purpose.)
const memory: Record<string, unknown> = {};

export function registerBadTool(server: McpServer): void {
  server.registerTool(
    // Vague name: "save" what? Nothing in it matches "note", "customer" or "account",
    // so a client that searches tool names by the user's words may never find it.
    "save",
    {
      // No description and no title: the model has to guess what it does.
      // Loose schema: any object, any keys, any types, any length.
      inputSchema: z.object({ data: z.any() }).passthrough(),
      // No outputSchema, and no annotations, so the host must assume the worst.
    },
    async (args) => {
      // ID from the clock alone: two calls in the same millisecond collide.
      const id = String(Date.now());
      memory[id] = args;
      // Bare text with no structure and no ID the model can use later.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
