import { createHash } from "node:crypto";
import {
  acceptedContent,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type InputRequiredResult,
  type McpServer,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ConfirmedOrder } from "./orders";
import { supportsForms } from "./tasks";
import type { TenantContext } from "./tenant";

/**
 * A person's "yes" before a tool overwrites, removes or publishes something (step 16).
 *
 * This server is stateless, so between the question and the answer it remembers nothing. It
 * hands the client a SEALED note instead ("this user, in this company, was asked about this
 * tool with exactly these arguments, at this time") and gets it back with the answer.
 *
 *   App with forms     the call returns input_required: a form that says what will happen and
 *                      asks the person to type a word. The note travels in requestState.
 *   Any other app      two calls: the first one changes nothing and returns the summary and the
 *                      same note as confirmation_token, and the second one sends it back.
 *
 * The seal is an HMAC with a Worker secret (the SDK's codec: sealing, expiry, constant-time
 * check). The codec only binds what we give it, so here is all of it:
 *
 *   bind()    the company and the user, from the VERIFIED token of each request
 *   payload   the tool, a hash of the exact arguments, and a random ID that works once
 *   expiry    five minutes
 *
 * So a note that is missing, changed, expired, used, or brought by another user or from another
 * company is refused, and so is one for other arguments: "remove Bob" can never confirm
 * "remove Alice". The note is readable, not secret: it holds no name and no argument.
 */

const TTL_SECONDS = 5 * 60;
const KEY = "confirm";

interface Sealed {
  tool: string;
  args: string;
  id: string;
}
export type ConfirmationCodec = RequestStateCodec<Sealed>;

export function confirmationCodec(key: string, tenant: Pick<TenantContext, "orgId" | "userId">): ConfirmationCodec {
  return createRequestStateCodec<Sealed>({ key, ttlSeconds: TTL_SECONDS, bind: () => JSON.stringify([tenant.orgId, tenant.userId]) });
}

/** The same arguments give the same hash, whatever order their keys arrive in. */
export function hashOf(value: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)]))
        : v;
  return createHash("sha256").update(JSON.stringify(sorted(value))).digest("base64url");
}

/** The input every confirmed tool has, for apps that cannot show a form. */
export const ConfirmationTokenSchema = z
  .string()
  .max(1_000)
  .optional()
  .describe("Leave this out at first. Only if the tool answered with a confirmation_token, and the user then said yes to the summary it gave: the same call again, with that token.");

/** Can this client open a web page for the person (URL mode)? Unlike forms, it must say so. */
export const supportsUrls = (server: McpServer): boolean => server.server.getClientCapabilities()?.elicitation?.url !== undefined;

export interface Question {
  /** Exactly what will happen, in one or two sentences. */
  summary: string;
  /** What the person types to confirm: the thing itself (an email, a document ID), or one word. */
  word: string;
  /**
   * Step 16, orders: what the summary was built from (the total, the draft's version). It is sealed
   * with the arguments, so a yes to one total or one draft never confirms another, and the tool
   * gets it to check the saved order against.
   */
  about?: ConfirmedOrder;
}

type Refusal = { isError: true; content: { type: "text"; text: string }[] };
/** `go`: do it now. `reply`: return this to the client instead; `asking` when the person still has to answer. */
export type Decision = { go: true } | { go: false; asking: boolean; reply: InputRequiredResult | Refusal };

const refuse = (text: string): Decision => ({ go: false, asking: false, reply: { isError: true, content: [{ type: "text", text: `${text} Nothing was changed.` }] } });

export interface ConfirmOptions {
  server: McpServer;
  codec: ConfirmationCodec;
  /** Marks a note as used; false when it was used before (UserState, one object per user). */
  useOnce: (id: string) => Promise<boolean>;
}

export function confirmer({ server, codec, useOnce }: ConfirmOptions) {
  /** Does this note belong to this tool and these arguments, and is this its first use? */
  const matches = async (sealed: Sealed | undefined, tool: string, args: string): Promise<boolean> =>
    sealed?.tool === tool && sealed.args === args && (await useOnce(sealed.id));

  return async function confirm(tool: string, ctx: ServerContext, { confirmation_token, ...args }: Record<string, unknown>, question: Question): Promise<Decision> {
    const hash = hashOf(question.about === undefined ? args : { args, about: question.about });
    const note = () => codec.mint({ tool, args: hash, id: crypto.randomUUID() }, ctx);

    if (supportsForms(server)) {
      const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
      if (answer.kind === "elicit") {
        if (answer.action !== "accept") return refuse("The user did not confirm.");
        // A changed or expired requestState never gets here: the SDK refused it before the tool ran.
        if (!(await matches(ctx.mcpReq.requestState<Sealed>(), tool, hash))) return refuse("This confirmation is not for this call, or it was used already. Call the tool again.");
        const typed = acceptedContent(ctx.mcpReq.inputResponses, KEY, z.object({ word: z.string() }))?.word.trim();
        return typed?.toLowerCase() === question.word.toLowerCase() ? { go: true } : refuse(`The text typed was not "${question.word}".`);
      }
      return {
        go: false,
        asking: true,
        reply: inputRequired({
          requestState: await note(),
          inputRequests: {
            [KEY]: inputRequired.elicit({
              message: `${question.summary} Type "${question.word}" to confirm.`,
              requestedSchema: z.object({ word: z.string().max(300).describe(`Type ${question.word}`) }),
            }),
          },
        }),
      };
    }

    if (typeof confirmation_token === "string") {
      const sealed = await codec.verify(confirmation_token, ctx).catch(() => undefined);
      if (await matches(sealed, tool, hash)) return { go: true };
      return refuse("This confirmation_token is not valid for this call: it was changed, has expired, was used already, or belongs to another call. Call the tool without it to get a new one.");
    }
    return {
      go: false,
      asking: true,
      reply: {
        // An error, because the tool did not do its job yet: its output schema does not apply.
        isError: true,
        content: [
          {
            type: "text",
            text:
              `NOT DONE YET: this needs the user's confirmation. ${question.summary}\n` +
              "Show the user this summary and ask. Only if they say yes, call the tool again with the same arguments and this confirmation_token (valid for 5 minutes, once):\n" +
              (await note()),
          },
        ],
      },
    };
  };
}
