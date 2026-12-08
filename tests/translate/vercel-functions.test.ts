import { describe, expect, it } from "vitest";
import { middlewareFile, movesServerCode, planServerCode, vercelFunctions } from "../../src/translate/vercel-functions.ts";

describe("vercelFunctions", () => {
  it("gives each JavaScript or TypeScript file under api/ the route Vercel gives it", () => {
    const { functions, skipped } = vercelFunctions([
      "api/hello.js",
      "api/index.ts",
      "api/users/index.mjs",
      "api/users/[id].ts",
      "api/files/[...path].tsx",
      "api/legacy.cjs",
    ]);
    expect(skipped).toEqual([]);
    expect(Object.fromEntries(functions.map((f) => [f.file, f.route]))).toEqual({
      "api/index.ts": "/api",
      "api/hello.js": "/api/hello",
      "api/legacy.cjs": "/api/legacy",
      "api/users/index.mjs": "/api/users",
      "api/users/[id].ts": "/api/users/[id]",
      "api/files/[...path].tsx": "/api/files/[...path]",
    });
  });

  it("leaves out helpers, type declarations, tests and files that aren't code", () => {
    const { functions, skipped } = vercelFunctions([
      "api/_lib/db.ts",
      "api/_utils.js",
      "api/.eslintrc.js",
      "api/types.d.ts",
      "api/hello.test.ts",
      "api/data.json",
      "api/README.md",
      "src/api/not-a-function.ts",
      "api/hello.ts",
    ]);
    expect(functions).toEqual([{ file: "api/hello.ts", route: "/api/hello" }]);
    expect(skipped).toEqual([]);
  });

  it("reports functions in other languages, and a second file for the same route", () => {
    const { functions, skipped } = vercelFunctions(["api/report.py", "api/fast.go", "api/hello.js", "api/hello.ts"]);
    expect(functions).toEqual([{ file: "api/hello.js", route: "/api/hello" }]);
    expect(skipped).toEqual([
      { file: "api/fast.go", reason: "it runs on Vercel's Go runtime, and Workers run JavaScript" },
      { file: "api/hello.ts", reason: "api/hello.js already answers /api/hello" },
      { file: "api/report.py", reason: "it runs on Vercel's Python runtime, and Workers run JavaScript" },
    ]);
  });

  it("orders routes from the most specific to the least", () => {
    const routes = vercelFunctions([
      "api/[[...all]].ts",
      "api/[...rest].ts",
      "api/[name].ts",
      "api/users/[id].ts",
      "api/users/me.ts",
      "api/index.ts",
      "api/users/[id]/posts.ts",
    ]).functions.map((f) => f.route);
    expect(routes).toEqual([
      "/api",
      "/api/users/me",
      "/api/users/[id]",
      "/api/users/[id]/posts",
      "/api/[name]",
      "/api/[...rest]",
      "/api/[[...all]]",
    ]);
  });
});

describe("planServerCode", () => {
  it("finds the Routing Middleware file in the project's folder", () => {
    expect(middlewareFile(["package.json", "middleware.ts"])).toBe("middleware.ts");
    expect(middlewareFile(["middleware.mjs"])).toBe("middleware.mjs");
    expect(middlewareFile(["src", "middleware.md", "middlewares.ts"])).toBeNull();
  });

  it("is null for a project with no server code", () => {
    expect(planServerCode(["package.json", "src"], [])).toBeNull();
    expect(planServerCode(["api"], ["api/_helper.ts", "api/data.json"])).toBeNull();
  });

  it("says whether anything moves", () => {
    expect(movesServerCode(planServerCode(["middleware.js"], []))).toBe(true);
    expect(movesServerCode(planServerCode(["api"], ["api/a.ts"]))).toBe(true);
    // Only a file that can't move: there's a plan to show, and nothing to run.
    const pythonOnly = planServerCode(["api"], ["api/a.py"]);
    expect(pythonOnly?.skipped).toHaveLength(1);
    expect(movesServerCode(pythonOnly)).toBe(false);
    expect(movesServerCode(null)).toBe(false);
  });
});
