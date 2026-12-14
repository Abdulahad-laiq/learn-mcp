import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { skillEntry, SkillsExtension, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { readPlaybook } from "../company/playbook";
import { forTenant } from "../db";
import { getTenant } from "../tenant";
import { COMPANY_PLAYBOOK, renderCompanyPlaybook } from "./company-playbook";
// The shared skill's files, versioned in skills/ next to the tools they use.
// Vite puts each file's text into the Worker bundle (like the widgets), so
// nothing is read from disk at run time and the files can't drift from the
// deployed code.
import reviewSkillMd from "../../skills/monthly-sales-review/SKILL.md?raw";
import reviewTemplateMd from "../../skills/monthly-sales-review/references/report-template.md?raw";

// Skills over MCP (io.modelcontextprotocol/skills, book lesson 20.11).
//
// The SDK's SkillsExtension does the protocol for us: it answers skills/list
// and skills/get, serves every skill file through resources/read at
// skill://<skill>/<path>, checks each entry against the spec (the name
// matches its folder, the description's length, every file listed with its
// SHA-256 digest and size) and declares the extension in the server's
// capabilities. What it leaves to us is the SkillSource below: WHICH skills
// this caller may see, and what is in them. We decide that per request, from
// the tenant context, never from anything the client sends.
//
// Each caller sees:
//   monthly-sales-review   the shared playbook, the same for every company.
//                          It holds no company's data: it tells the model
//                          which company-scoped tools to call.
//   company-playbook       built from the caller's own company's row in Neon,
//                          and only if an admin has saved one. Another
//                          company's playbook is never listed, got or read:
//                          the row is read inside forTenant(), as this company.

/** The shared skills: folder name, then each file's path inside the folder and its text. */
const SHARED: Record<string, Record<string, string>> = {
  "monthly-sales-review": {
    "SKILL.md": reviewSkillMd,
    "references/report-template.md": reviewTemplateMd,
  },
};

/** A skill this caller may see, with the text of each of its files by URI. */
interface ServedSkill {
  skill: Skill;
  files: Map<string, string>;
}

async function serve(name: string, files: Record<string, string>): Promise<ServedSkill> {
  // skillEntry builds the entry clients receive: the SKILL.md frontmatter, and
  // every file's URI, size and SHA-256 digest. A client compares digests to
  // tell whether a skill changed since the user approved it.
  const skill = await skillEntry(name, files);
  const byUri = new Map(Object.entries(files).map(([path, text]) => [canonical(`skill://${name}/${path}`), text]));
  return { skill, files: byUri };
}

/**
 * Every skill the caller may see, built for this request. Nothing is kept
 * between requests (book lesson 17.4): the shared files are constants in the
 * bundle, and the playbook is read fresh, so a save shows on the next call.
 */
async function skillsFor(ctx: ServerContext): Promise<ServedSkill[]> {
  const caller = getTenant(ctx);
  const skills = await Promise.all(Object.entries(SHARED).map(([name, files]) => serve(name, files)));
  const stored = await forTenant(caller, (db) => readPlaybook(db, caller.orgId));
  if (stored.playbook) {
    skills.push(await serve(COMPANY_PLAYBOOK, { "SKILL.md": renderCompanyPlaybook({ ...stored, playbook: stored.playbook }) }));
  }
  return skills;
}

function canonical(uri: string): string {
  try {
    return new URL(uri).href;
  } catch {
    return uri;
  }
}

const source: SkillSource = {
  async list(_params, ctx) {
    // Two or three skills: one page, no cursor.
    return { skills: (await skillsFor(ctx)).map((s) => s.skill) };
  },
  async get(uri, ctx) {
    return (await skillsFor(ctx)).find((s) => canonical(s.skill.uri) === canonical(uri))?.skill;
  },
  async read(uri, ctx) {
    for (const served of await skillsFor(ctx)) {
      const text = served.files.get(canonical(uri));
      if (text !== undefined) return { text, mimeType: "text/markdown" };
    }
    // Not this caller's (or nobody's): the same "not found" either way, so a
    // guess can't tell another company's playbook exists.
    return undefined;
  },
};

/**
 * One extension for the whole Worker. It holds no request data, only the
 * source above, which reads the caller from each request's context.
 *
 * cacheScope "private": the list depends on who asks (one company has a
 * playbook, another doesn't, and theirs differ), so no shared cache may hand
 * one company's answer to another. ttlMs 0: a client asks again each time,
 * so an admin's change shows at once. The extension also puts these on each
 * skill file read through resources/read.
 */
const skills = new SkillsExtension({ source, cacheHint: { ttlMs: 0, cacheScope: "private" }, strict: true });

/** Serves the skills on a server. Call before the server answers anything. */
export function registerSkills(server: McpServer): void {
  skills.attach(server);
}
