import { skillEntry, SkillsExtension, type Skill, type SkillReadResult, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { SHARED_SKILLS } from "./generated/skills";
import { PLAYBOOK_SKILL_NAME, renderPlaybookSkill, type Playbook } from "./playbook";

/**
 * Skills over MCP (step 10), through the SDK's Skills extension (SEP-2640). The extension
 * implements skills/list, skills/get and resources/read for skill:// URIs, checks every URI
 * and declares the capability. We decide two things:
 *
 *   1. WHICH skills a caller sees. Every caller gets the shared monthly-sales-review skill
 *      (skills/<name>/ in this repo, the same for everyone, no company data in it) plus ONE
 *      company-playbook skill built from THEIR company's playbook in Neon. The company comes
 *      from the request's verified tenant context (a closure: this extension is built per
 *      request, like the server), never from a URI or any other client input.
 *   2. The cache scope: "private" for everything, because the list and the playbook depend
 *      on who is asking, so no shared cache may hand one company's answer to another.
 *
 * The extension has no version field. A client knows a skill changed because a file's
 * SHA-256 digest changed (skillEntry computes them from the content), and then asks the user
 * to approve the skill again. The playbook's digest changes exactly when its content does.
 *
 * Every company's playbook has the same URI (skill://stockroom/company-playbook/SKILL.md):
 * the URI names the skill, and who is asking decides whose content it serves.
 */

const AUTHORITY = "stockroom";

interface Served {
  entry: Skill;
  /** File URI -> text, for resources/read. */
  files: Map<string, string>;
}

async function serve(name: string, files: Record<string, string>): Promise<Served> {
  const entry = await skillEntry(`${AUTHORITY}/${name}`, files);
  if (entry.resources === "dynamic") throw new Error("static skills list their files");
  // skillEntry lists the files in URI order; pair each URI with its text by path suffix.
  const byUri = new Map<string, string>();
  for (const [path, text] of Object.entries(files)) {
    const uri = entry.resources.find((r) => r.uri.endsWith(`/${AUTHORITY}/${name}/${path}`))?.uri;
    if (!uri) throw new Error(`skill ${name}: no URI for ${path}`);
    byUri.set(uri, text);
  }
  return { entry, files: byUri };
}

/** Thrown when the company's playbook cannot be read (Neon down); the message is safe to show. */
export class SkillsUnavailable extends Error {}

/**
 * The Skills extension for ONE request. `loadPlaybook` reads the caller's own company's
 * playbook (forTenant, row-level security); it runs at most once per request, and only when
 * a skills method is called, so tool calls never pay for it.
 */
export function skillsFor(loadPlaybook: () => Promise<Playbook>): SkillsExtension {
  let catalog: Promise<Served[]> | undefined;
  const all = () =>
    (catalog ??= (async () => {
      const shared = await Promise.all(Object.entries(SHARED_SKILLS).map(([name, files]) => serve(name, files)));
      let playbook: Playbook;
      try {
        playbook = await loadPlaybook();
      } catch (error) {
        console.error(JSON.stringify({ event: "skills_error", message: error instanceof Error ? error.message : "unexpected error" }));
        throw new SkillsUnavailable("Your company's playbook is not available right now (the sales database may be waking up). Try again in a few seconds.");
      }
      return [...shared, await serve(PLAYBOOK_SKILL_NAME, { "SKILL.md": renderPlaybookSkill(playbook) })];
    })());

  const source: SkillSource = {
    async list() {
      return { skills: (await all()).map((s) => s.entry) };
    },
    async get(uri) {
      return (await all()).find((s) => s.entry.uri === uri)?.entry;
    },
    async read(uri): Promise<SkillReadResult | undefined> {
      for (const s of await all()) {
        const text = s.files.get(uri);
        if (text !== undefined) return { text, mimeType: "text/markdown" };
      }
      return undefined;
    },
  };

  return new SkillsExtension({
    source,
    // ttlMs 0: a client re-checks on every use, so a playbook change shows up at once.
    cacheHint: { ttlMs: 0, cacheScope: "private" },
    // A skill problem is a bug in this repo: fail loudly instead of serving a broken skill.
    strict: true,
  });
}
