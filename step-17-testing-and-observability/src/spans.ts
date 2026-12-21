import { tracing } from "cloudflare:workers";

type Attributes = Record<string, string | number | boolean | undefined>;

/**
 * Runs `work` in a named span of the request's trace (step 17), with the same rules as the
 * logs: names, IDs and counts, never arguments, results, names of people or addresses.
 *
 * A failure adds only the error's class. span.recordException() would copy the message and the
 * stack trace into the trace, and a database message can repeat a value from a row.
 *
 * Background work runs in a trace of its own. Every span therefore carries the request_id that
 * the tenant envelope brings along: search for it to see a tool call and everything it caused.
 */
export function inSpan<T>(name: string, attributes: Attributes, work: (set: (more: Attributes) => void) => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(attributes);
    try {
      return await work((more) => void span.setAttributes(more));
    } catch (error) {
      span.setAttribute("error.type", error instanceof Error ? error.name : "unknown");
      throw error;
    }
  });
}
