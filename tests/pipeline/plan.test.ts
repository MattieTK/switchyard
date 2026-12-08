import { describe, expect, it } from "vitest";
import type { CloudflareClient } from "../../src/clients/cloudflare.ts";
import type { GitHubClient } from "../../src/clients/github.ts";
import type { VercelClient, VercelProject } from "../../src/clients/vercel.ts";
import { ApiError } from "../../src/http.ts";
import { buildPlan, planDomains, sanitizeWorkerName } from "../../src/pipeline/plan.ts";

const project: VercelProject = {
  id: "prj_1",
  name: "My Shop!",
  framework: "nextjs",
  rootDirectory: "apps/web/",
  link: { type: "github", org: "acme", repo: "shop", repoId: 2, productionBranch: "main" },
};

function deps(
  over: { project?: VercelProject; github?: Partial<GitHubClient>; existingWorkers?: string[]; canDeploy?: boolean } = {},
) {
  const files: Record<string, string> = {
    "apps/web/package.json": JSON.stringify({ dependencies: { next: "16", "@vercel/blob": "1" } }),
    "apps/web/vercel.json": JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 * * * *" }] }),
  };
  const vercel = {
    getProject: async () => over.project ?? project,
    listEnv: async () => [
      { id: "e1", key: "API_KEY", value: "secret-1", type: "encrypted", decrypted: true, target: ["production"] },
      { id: "e2", key: "TOKEN", type: "sensitive", target: ["production"] },
      { id: "e3", key: "BLOB_READ_WRITE_TOKEN", value: "b", type: "encrypted", decrypted: true, target: ["production"] },
    ],
    listDomains: async () => [{ name: "shop.example.com" }, { name: "my-shop.vercel.app" }, { name: "other.io" }],
  } as unknown as VercelClient;
  const github = {
    getRepo: async () => ({ id: 2, name: "shop", ownerId: 1, ownerLogin: "acme", defaultBranch: "main", private: true }),
    getFile: async (_o: string, _r: string, path: string) => files[path] ?? null,
    listDir: async (_o: string, _r: string, path: string) => (path === "" ? ["pnpm-lock.yaml", "apps"] : ["package.json"]),
    listFiles: async () => null,
    ...over.github,
  } as unknown as GitHubClient;
  const cloudflare = {
    listZones: async () => [{ id: "z", name: "example.com" }],
    listAccounts: async () => [{ id: "acc", name: "Shared", canDeployWorkers: over.canDeploy ?? true }],
    getWorkerTag: async (_account: string, name: string) => (over.existingWorkers?.includes(name) ? "tag-1" : null),
  } as unknown as CloudflareClient;
  return { vercel, github, cloudflare, accountId: "acc" };
}

describe("buildPlan", () => {
  it("builds a complete plan for a Next.js project in a monorepo folder", async () => {
    const { plan, values } = await buildPlan(deps(), "prj_1");
    expect(plan).toMatchObject({
      projectId: "prj_1",
      workerName: "my-shop",
      repo: { owner: "acme", name: "shop", productionBranch: "main", rootDirectory: "apps/web" },
      packageManager: "pnpm",
      adapterId: "nextjs",
      support: { level: "supported" },
      nextCache: "kv",
      blockers: [],
    });
    expect(plan.vercelJson.crons).toEqual([{ path: "/api/cron", schedule: "0 * * * *" }]);
    expect(plan.storage.map((s) => s.kind)).toEqual(["vercel-blob"]);
    expect(plan.env.entries.find((e) => e.key === "TOKEN")?.needsInput).toBe(true);
    expect(plan.domains).toEqual([
      { name: "shop.example.com", zone: "example.com" },
      { name: "other.io", zone: null },
    ]);
    expect(values.e1).toBe("secret-1");
    expect(JSON.stringify(plan)).not.toContain("secret-1");
    // Already on Next.js 16 and pnpm, so there's nothing to opt into.
    expect(plan).toMatchObject({ upgrade: null, pnpmSwitch: null, options: { switchToPnpm: false } });
  });

  it("offers upgrade options and a pnpm switch to an old npm app", async () => {
    const { plan } = await buildPlan(
      deps({
        github: {
          getFile: async (_o: string, _r: string, path: string) =>
            path.endsWith("package.json") ? '{"dependencies":{"next":"13.4.0"}}' : null,
          listDir: async (_o: string, _r: string, path: string) =>
            path === "" ? ["package-lock.json", "apps"] : ["package.json", "package-lock.json"],
        },
      }),
      "p",
    );
    expect(plan.upgrade).toEqual({ from: "13.4.0", to: "16.4.1" });
    expect(plan.pnpmSwitch).toEqual({ available: true, hint: null, reresolves: false });
  });

  it("adds no warning when no Worker has the planned name", async () => {
    const { plan } = await buildPlan(deps(), "prj_1");
    expect(plan.warnings).toEqual([]);
  });

  it("warns when a Worker with the planned name already exists on the account", async () => {
    const { plan } = await buildPlan(deps({ existingWorkers: ["my-shop"] }), "prj_1");
    expect(plan.blockers).toEqual([]);
    expect(plan.warnings).toHaveLength(1);
    expect(plan.warnings[0]).toContain("my-shop");
    expect(plan.warnings[0]).toContain("replace its code and secrets");
    expect(plan.warnings[0]).toContain("Choose another name");
  });

  it("reads the adapter's plan files from the project folder when they exist", async () => {
    const requested: string[] = [];
    const { plan } = await buildPlan(
      deps({
        github: {
          getFile: async (_o: string, _r: string, path: string) => {
            requested.push(path);
            if (path.endsWith("package.json")) return '{"dependencies":{"next":"16.2.0"}}';
            return path.endsWith("next.config.js") ? 'module.exports = { output: "standalone" }' : null;
          },
          listDir: async (_o: string, _r: string, path: string) =>
            path === "" ? ["pnpm-lock.yaml", "apps"] : ["package.json", "next.config.js"],
        },
      }),
      "p",
    );
    expect(requested.filter((p) => p.includes("next.config"))).toEqual(["apps/web/next.config.js"]);
    expect(plan.warnings).toEqual([expect.stringContaining('output: "standalone"')]);
  });

  it("passes on the adapter's warnings, such as a Next.js upgrade", async () => {
    const { plan } = await buildPlan(
      deps({ github: { getFile: async (_o: string, _r: string, path: string) => (path.endsWith("package.json") ? '{"dependencies":{"next":"13.4.0"}}' : null) } }),
      "prj_1",
    );
    expect(plan.blockers).toEqual([]);
    expect(plan.warnings).toEqual([expect.stringContaining("This app uses Next.js 13.")]);
  });

  it("blocks when the user can't deploy Workers on the chosen account", async () => {
    const { plan } = await buildPlan(deps({ canDeploy: false }), "prj_1");
    expect(plan.blockers).toEqual([
      "Your Cloudflare user can only read Workers on Shared, so Switchyard can't deploy there. Ask an administrator of that account for a role that can edit Workers, or choose another account on the Connect page.",
    ]);
  });

  it("blocks projects without a Git link or on another provider", async () => {
    const noLink = await buildPlan(deps({ project: { ...project, link: undefined } }), "p");
    expect(noLink.plan.blockers[0]).toContain("isn't linked to a Git repository");
    const gitlab = await buildPlan(
      deps({ project: { ...project, link: { type: "gitlab", org: "a", repo: "b" } } }),
      "p",
    );
    expect(gitlab.plan.blockers[0]).toContain("gitlab");
  });

  it("blocks when the repo can't be reached, naming it", async () => {
    const { plan } = await buildPlan(
      deps({
        github: {
          getRepo: async () => {
            throw new ApiError("github", 404, "Repository acme/shop was not found, or the GitHub token can't access it. … SSO …");
          },
        },
      }),
      "p",
    );
    expect(plan.blockers[0]).toContain("acme/shop");
    expect(plan.blockers[0]).toContain("SSO");
  });

  it("blocks when package.json is missing at the root directory", async () => {
    const { plan } = await buildPlan(deps({ github: { getFile: async () => null } }), "p");
    expect(plan.blockers).toContain("No readable package.json at apps/web on main.");
  });

  it("plans a Create React App site as static assets, giving variables to the build only", async () => {
    const { plan } = await buildPlan(
      deps({
        project: { ...project, framework: "create-react-app", rootDirectory: null, outputDirectory: null, buildCommand: null },
        github: {
          getFile: async (_o: string, _r: string, path: string) =>
            path === "package.json"
              ? JSON.stringify({ scripts: { build: "react-scripts build" }, dependencies: { "react-scripts": "5" } })
              : path === "vercel.json"
                ? JSON.stringify({ crons: [{ path: "/api/cron", schedule: "0 * * * *" }], rewrites: [{ source: "/(.*)", destination: "/index.html" }] })
                : null,
          listDir: async () => ["package.json", "package-lock.json", "public", "src"],
        },
      }),
      "p",
    );
    expect(plan).toMatchObject({
      adapterId: "static",
      adapterLabel: "Static site",
      blockers: [],
      serverCode: null,
      settings: { framework: "create-react-app", buildCommand: null, outputDirectory: null },
    });
    expect(plan.env.entries.find((e) => e.key === "API_KEY")?.destinations).toEqual(["production-build"]);
    expect(plan.vercelJson.crons).toEqual([]);
    expect(plan.vercelJson.manual).toEqual([expect.stringContaining("The cron job calling /api/cron")]);
    expect(plan.warnings).toEqual([
      expect.stringContaining("Switchyard will serve build/ as static assets, after building the site as Vercel did. Paths without a file serve index.html"),
    ]);
  });

  // A static site or Vite app with an api/ folder, as the plan reads it from GitHub.
  const withServerCode = (packageJson: object, framework: string, vercelJson: object = {}) =>
    deps({
      project: { ...project, framework, rootDirectory: "apps/web", outputDirectory: null, buildCommand: null },
      github: {
        getFile: async (_o: string, _r: string, path: string) =>
          path === "apps/web/package.json" ? JSON.stringify(packageJson) : path === "apps/web/vercel.json" ? JSON.stringify(vercelJson) : null,
        listDir: async (_o: string, _r: string, path: string) =>
          path === "" ? ["package-lock.json", "apps"] : ["package.json", "public", "api", "middleware.ts"],
        listFiles: async (_o: string, _r: string, path: string) =>
          path === "apps/web/api" ? ["cron.ts", "users/[id].ts", "_lib/db.ts", "report.py"] : null,
      },
    });

  it("plans to move a static site's Vercel Functions and middleware, with their variables and crons", async () => {
    const { plan } = await buildPlan(
      withServerCode({ scripts: { build: "react-scripts build" }, dependencies: { "react-scripts": "5" } }, "create-react-app", {
        crons: [{ path: "/api/cron", schedule: "0 * * * *" }],
        rewrites: [
          { source: "/u/:id", destination: "/api/users/:id" },
          { source: "/(.*)", destination: "/index.html" },
        ],
      }),
      "p",
    );
    expect(plan.blockers).toEqual([]);
    expect(plan.serverCode).toEqual({
      functions: [
        { file: "api/cron.ts", route: "/api/cron" },
        { file: "api/users/[id].ts", route: "/api/users/[id]" },
      ],
      skipped: [{ file: "api/report.py", reason: "it runs on Vercel's Python runtime, and Workers run JavaScript" }],
      middleware: "middleware.ts",
    });
    // The functions read their variables when they run, so they become Worker secrets too.
    expect(plan.env.entries.find((e) => e.key === "API_KEY")?.destinations).toEqual(["production-build", "runtime-secret"]);
    expect(plan.vercelJson.crons).toEqual([{ path: "/api/cron", schedule: "0 * * * *" }]);
    expect(plan.vercelJson.rewrites).toEqual([{ source: "/u/:id", destination: "/api/users/:id" }]);
    expect(plan.vercelJson.manual).toEqual([]);
    expect(plan.warnings).toEqual([
      expect.stringContaining("Switchyard will serve build/ as static assets"),
      "api/report.py won't move to Cloudflare, because it runs on Vercel's Python runtime, and Workers run JavaScript.",
    ]);
  });

  it("moves a Vite app's functions too", async () => {
    const { plan } = await buildPlan(withServerCode({ devDependencies: { vite: "^7.0.0" } }, "vite"), "p");
    expect(plan.adapterId).toBe("vite");
    expect(plan.serverCode?.functions.map((f) => f.route)).toEqual(["/api/cron", "/api/users/[id]"]);
    expect(plan.warnings.join(" ")).not.toContain("doesn't move yet");
  });

  it("leaves server code behind, and says so, where the converter has no room for a Worker entry", async () => {
    // React Router runs its own server, and cf builds a static site that lists Vite with Vite.
    for (const [packageJson, framework] of [
      [{ devDependencies: { "@react-router/dev": "^7.0.0", vite: "^7.0.0" } }, "react-router"],
      [{ devDependencies: { vite: "^5.4.0" } }, "vite"],
    ] as const) {
      const { plan } = await buildPlan(
        withServerCode(packageJson, framework, { rewrites: [{ source: "/u/:id", destination: "/api/users/:id" }] }),
        "p",
      );
      expect(plan.serverCode).toBeNull();
      expect(plan.vercelJson.rewrites).toBeUndefined();
      expect(plan.vercelJson.manual).toEqual([expect.stringContaining("1 rewrite in vercel.json – recreate it in the app")]);
      expect(plan.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining("api/ folder holds Vercel Functions"),
          expect.stringContaining("middleware.ts is Vercel Routing Middleware"),
        ]),
      );
    }
  });

  it("follows the build settings vercel.json overrides, as Vercel does", async () => {
    const { plan } = await buildPlan(
      deps({
        project: { ...project, framework: "create-react-app", rootDirectory: null, buildCommand: "npm run build", outputDirectory: "build" },
        github: {
          getFile: async (_o: string, _r: string, path: string) =>
            path === "package.json"
              ? JSON.stringify({ scripts: { build: "x" } })
              : path === "vercel.json"
                ? JSON.stringify({ framework: null, buildCommand: "npm run site", outputDirectory: "site" })
                : null,
          listDir: async () => ["package.json", "vercel.json"],
        },
      }),
      "p",
    );
    expect(plan.settings).toEqual({ framework: null, buildCommand: "npm run site", outputDirectory: "site" });
    expect(plan.vercelJson.manual).toEqual([]);
    expect(plan.warnings).toEqual([expect.stringContaining("serve site/ as static assets")]);
  });

  it("plans a site without a package.json, including one served from its repository folder", async () => {
    const plain = (listing: string[]) =>
      buildPlan(
        deps({
          project: { ...project, framework: null, rootDirectory: null },
          github: { getFile: async () => null, listDir: async () => listing },
        }),
        "p",
      );
    const withPublic = await plain(["public", "README.md"]);
    expect(withPublic.plan).toMatchObject({ adapterId: "static", blockers: [], support: { level: "partial" } });
    const atRoot = await plain(["index.html", "style.css"]);
    expect(atRoot.plan).toMatchObject({ adapterId: "static", blockers: [], support: { level: "partial" } });
    expect(atRoot.plan.warnings).toContainEqual(expect.stringContaining("switchyard-stage.mjs"));
  });

  it("blocks when the production branch is the migration branch", async () => {
    const { plan } = await buildPlan(
      deps({ project: { ...project, link: { ...project.link!, productionBranch: "cloudflare-migration" } } }),
      "p",
    );
    expect(plan.blockers.some((b) => b.includes("cloudflare-migration"))).toBe(true);
  });

  it("rethrows auth errors so the UI can ask to reconnect", async () => {
    const err = await buildPlan(
      deps({
        github: {
          getRepo: async () => {
            throw new ApiError("github", 401, "Bad credentials", true);
          },
        },
      }),
      "p",
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
  });
});

describe("helpers", () => {
  it("sanitises Worker names", () => {
    expect(sanitizeWorkerName("My Shop!")).toBe("my-shop");
    expect(sanitizeWorkerName("---")).toBe("app");
    expect(sanitizeWorkerName("a".repeat(80))).toHaveLength(63);
  });

  it("matches domains to the longest zone", () => {
    expect(
      planDomains([{ name: "a.b.example.com" }], [
        { id: "1", name: "example.com" },
        { id: "2", name: "b.example.com" },
      ]),
    ).toEqual([{ name: "a.b.example.com", zone: "b.example.com" }]);
  });
});
