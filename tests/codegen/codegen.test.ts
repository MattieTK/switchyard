import { describe, expect, it } from "vitest";
import { cronEntrySource } from "../../src/codegen/cron-entry.ts";
import { addGitignoreEntries } from "../../src/codegen/gitignore.ts";
import { prBody } from "../../src/codegen/pr-body.ts";

describe("cronEntrySource", () => {
  const src = cronEntrySource("vinext/server/fetch-handler", [
    { path: "/api/a", schedule: "0 * * * *" },
    { path: "/api/b", schedule: "0 * * * *" },
    { path: "/api/c", schedule: "30 2 * * *" },
  ]);

  it("wraps the base entry and keeps its named exports", () => {
    expect(src).toContain('import app from "vinext/server/fetch-handler";');
    expect(src).toContain('export * from "vinext/server/fetch-handler";');
    expect(src).toContain("app.fetch(request, env, ctx)");
    // It type-checks without the Workers types in the app's tsconfig.
    expect(src).not.toMatch(/ExecutionContext|ScheduledController/);
  });

  it("groups paths by schedule", () => {
    expect(src).toContain('"0 * * * *": ["/api/a","/api/b"]');
    expect(src).toContain('"30 2 * * *": ["/api/c"]');
  });

  it("sends CRON_SECRET the way Vercel Cron does", () => {
    expect(src).toContain("Bearer ${env.CRON_SECRET}");
    expect(src).toContain('"user-agent": "vercel-cron/1.0"');
  });
});

describe("addGitignoreEntries", () => {
  it("appends only missing entries under a comment", () => {
    expect(addGitignoreEntries("node_modules\n.env\n", ["node_modules/", ".dev.vars"])).toBe(
      "node_modules\n.env\n\n# Added by Switchyard\n.dev.vars\n",
    );
  });

  it("returns the input unchanged when nothing is missing", () => {
    expect(addGitignoreEntries("/.dev.vars\n", [".dev.vars"])).toBe("/.dev.vars\n");
  });

  it("handles an empty file and a file without a trailing newline", () => {
    expect(addGitignoreEntries("", [".dev.vars"])).toBe("\n# Added by Switchyard\n.dev.vars\n");
    expect(addGitignoreEntries("dist", [".dev.vars"])).toBe("dist\n\n# Added by Switchyard\n.dev.vars\n");
  });
});

describe("prBody", () => {
  const body = prBody({
    projectName: "shop",
    productionBranch: "main",
    summary: "Converted the app with vinext.",
    hasSecrets: true,
    workersDevUrl: "https://shop.acme.workers.dev",
    hasCrons: true,
    skippedEnv: [{ key: "VERCEL_URL", reason: "Vercel system variable" }],
    manual: ["1 redirect in vercel.json – add it to `redirects()` in next.config.js."],
    features: [{ package: "@vercel/analytics", note: "Won't record visits." }],
    storage: [{ kind: "vercel-blob", label: "Vercel Blob", evidence: ["@vercel/blob"], suggestion: "Keeps working." }],
    warnings: ["pnpm blocked some build scripts."],
  });

  it("links the deploy and lists every manual item as a checkbox", () => {
    expect(body).toContain("**shop**");
    expect(body).toContain("https://shop.acme.workers.dev");
    expect(body).toContain("- [ ] 1 redirect in vercel.json");
    expect(body).toContain("- [ ] `VERCEL_URL` was not copied: Vercel system variable");
    expect(body).toContain("- [ ] `@vercel/analytics`: Won't record visits.");
    expect(body).toContain("- [ ] pnpm blocked some build scripts.");
    expect(body).toContain("Vercel Blob: Keeps working.");
    expect(body).toContain("Cron Triggers");
  });

  it("omits empty sections and never prints undefined", () => {
    const minimal = prBody({
      projectName: "x",
      productionBranch: "main",
      summary: "Set the site up as static assets.",
      hasSecrets: false,
      hasCrons: false,
      skippedEnv: [],
      manual: [],
      features: [],
      storage: [],
      warnings: [],
    });
    expect(minimal).not.toContain("undefined");
    expect(minimal).not.toContain("## Storage");
    expect(minimal).not.toContain("Cron Triggers");
    expect(minimal).not.toContain("Vercel Function");
    expect(minimal).not.toContain("Routing Middleware");
  });

  it("says which Vercel Functions and middleware moved into the Worker", () => {
    const base = {
      projectName: "x",
      productionBranch: "main",
      summary: "Set the site up as static assets.",
      hasSecrets: false,
      hasCrons: false,
      skippedEnv: [],
      manual: [],
      features: [],
      storage: [],
      warnings: [],
    };
    const several = prBody({ ...base, functions: ["/api/hello", "/api/users/[id]"], middleware: "middleware.ts" });
    expect(several).toContain(
      "- Moved 2 Vercel Functions in `api/` into the Worker (`/api/hello`, `/api/users/[id]`). `switchyard-entry.ts` routes requests to them, with `switchyard-runtime.ts`.",
    );
    expect(several).toContain("- Moved the Routing Middleware in `middleware.ts` into the Worker, where it runs before each request.");
    expect(prBody({ ...base, functions: ["/api/hello"] })).toContain(
      "- Moved the Vercel Function in `api/` into the Worker (`/api/hello`). `switchyard-entry.ts` routes requests to it,",
    );
  });
});
