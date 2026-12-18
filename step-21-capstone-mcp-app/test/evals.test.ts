import { beforeAll, describe, expect, it } from "vitest";
import { checkSet, type EvalSet, type ListedTool } from "../evals/score";
import screenSet from "../evals/dashboard.json";
import promptSet from "../evals/prompts.json";
import { signUpAndConnect } from "./auth";
import { rpc, SLOW, useToken } from "./mcp";

// The eval sets with no model (step 17): every expected tool exists, every
// expected argument is in its input schema, the expected screen is the one
// that tool really shows, and the connector prompts only use read-only tools.
// `npm run evals` then asks a real model which tool and screen it picks.

let tools: ListedTool[] = [];

beforeAll(async () => {
  const user = await signUpAndConnect("Eve Evals");
  useToken(user.token);
  tools = (await rpc<{ tools: ListedTool[] }>("tools/list")).result.tools;
}, SLOW);

describe("the eval sets match the server's tools", () => {
  it("evals/prompts.json (tools and arguments)", () => {
    expect(checkSet(promptSet as EvalSet, tools)).toEqual([]);
  });

  it("evals/dashboard.json (which screen for which intent)", () => {
    expect(checkSet(screenSet as EvalSet, tools)).toEqual([]);
  });

  it("covers every screen, so each one has a prompt that should open it", () => {
    const screens = new Set(tools.map((t) => t._meta?.ui?.resourceUri).filter(Boolean));
    const asked = new Set((screenSet as EvalSet).prompts.flatMap((p) => p.screens ?? []));
    // The plan screen has its own prompt in prompts.json (E22).
    expect([...screens].filter((s) => !asked.has(s!) && s !== "ui://stockroom/plan.html")).toEqual([]);
  });

  it("names the screen in each tool's description, the way the resource describes it", () => {
    for (const tool of tools.filter((t) => t._meta?.ui?.resourceUri)) {
      expect(tool.description, tool.name).toMatch(/Shows the .+ screen: /);
    }
  });
});
