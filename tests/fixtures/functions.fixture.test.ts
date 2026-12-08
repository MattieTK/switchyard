import { type ChildProcess, spawn } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { viteAdapter } from "../../src/adapters/cf-init.ts";
import { staticAdapter } from "../../src/adapters/static.ts";
import type { Adapter } from "../../src/adapters/types.ts";
import { createCommandRunner, runOrThrow } from "../../src/exec.ts";
import { convertStep } from "../../src/pipeline/steps/repo.ts";
import { buildEnvPlan } from "../../src/translate/env-plan.ts";
import { planServerCode } from "../../src/translate/vercel-functions.ts";
import { translateVercelJson, vercelJsonBuildSettings } from "../../src/translate/vercel-json.ts";
import { makeContext } from "../helpers/step-context.ts";
import { makeTempDir } from "../helpers/tmp.ts";

const APPS = join(import.meta.dirname, "apps");
const run = createCommandRunner();

// A working copy as the clone step leaves it: the fixture committed, with origin/main to reset to.
async function checkout(app: string | null, extraFiles: Record<string, string> = {}): Promise<string> {
  const dir = await makeTempDir();
  if (app) await cp(join(APPS, app), dir, { recursive: true });
  for (const [file, text] of Object.entries(extraFiles)) {
    await mkdir(join(dir, file, ".."), { recursive: true });
    await writeFile(join(dir, file), text);
  }
  const git = (args: string[]) => runOrThrow(run, "git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd: dir });
  await git(["init", "-q", "-b", "main"]);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "fixture"]);
  await git(["update-ref", "refs/remotes/origin/main", "HEAD"]);
  return dir;
}

// Plans the project's server code and vercel.json from its files, as buildPlan does from
// GitHub, then runs the real convert step and the build Workers Builds will run.
async function convertAndBuild(dir: string, adapter: Adapter, framework: string | null) {
  const projectFiles = await readdir(dir);
  const apiFiles = (await readdir(join(dir, "api"), { recursive: true, withFileTypes: true }))
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));
  const vercelJsonRaw = await readFile(join(dir, "vercel.json"), "utf8").catch(() => null);
  const overrides = vercelJsonBuildSettings(vercelJsonRaw);
  const { plan: env, values } = buildEnvPlan(
    [
      { id: "g", key: "GREETING", value: "hi", type: "plain", target: ["production"] },
      { id: "c", key: "CRON_SECRET", value: "s3cret", type: "encrypted", decrypted: true, target: ["production"] },
    ],
    ["ASSETS"],
  );
  const lines: string[] = [];
  const { ctx } = makeContext({
    plan: {
      adapterId: adapter.id,
      packageManager: "npm",
      workerName: "fixture-app",
      settings: { framework, buildCommand: null, outputDirectory: overrides.outputDirectory ?? null },
      serverCode: planServerCode(projectFiles, apiFiles),
      vercelJson: translateVercelJson(vercelJsonRaw, { nextjs: false, buildSettings: true, workerEntry: true }),
      env,
    },
    values,
    deps: { run, adapter: () => adapter },
    outputs: { clone: { dir } },
  });
  ctx.log = (line) => lines.push(line);
  await convertStep.run(ctx);
  const script = ctx.outputs.buildScript;
  const build = script
    ? await run("npm", ["run", script], { cwd: dir, env: { CI: "1" } })
    : await run("npx", ["--no-install", "cf", "build"], { cwd: dir, env: { CI: "1" } });
  expect(build.code, `${lines.join("\n")}\n${build.output}`).toBe(0);
  // The Worker's secrets, as the deploy step uploads them.
  await writeFile(join(dir, ".dev.vars"), "GREETING=hi\nCRON_SECRET=s3cret\n");
  return { ctx, config: await readFile(join(dir, "cloudflare.config.ts"), "utf8") };
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const running: ChildProcess[] = [];
afterEach(() => {
  // Each server leads its own process group, so the workerd it starts goes with it.
  for (const child of running.splice(0)) if (child.pid) process.kill(-child.pid, "SIGTERM");
});

// Runs the Worker on this machine and returns a fetch for it, with the server's output.
async function serve(dir: string, command: (port: number) => string[]) {
  const port = await freePort();
  const [cmd = "", ...args] = command(port);
  const child = spawn(cmd, args, { cwd: dir, detached: true, env: { ...process.env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  running.push(child);
  const output: string[] = [];
  child.stdout?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => output.push(chunk.toString()));
  const origin = `http://127.0.0.1:${port}`;
  for (let attempt = 0; ; attempt++) {
    const up = await fetch(origin).then(
      () => true,
      () => false,
    );
    if (up) break;
    if (attempt > 240 || child.exitCode !== null) throw new Error(`The local server didn't start:\n${output.join("")}`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const get = (path: string, init?: RequestInit) => fetch(`${origin}${path}`, { redirect: "manual", ...init });
  return { get, output: () => output.join("") };
}

describe("static site with Vercel Functions, middleware and rewrites", () => {
  it("runs them all in the Worker Switchyard generates", async () => {
    const dir = await checkout("static-functions");
    const { ctx, config } = await convertAndBuild(dir, staticAdapter, null);

    expect(config).toContain('entrypoint: "./switchyard-entry.ts"');
    expect(config).toContain("runWorkerFirst: true");
    expect(config).toContain('notFoundHandling: "none"');
    expect(config).toContain("GREETING: bindings.secret()");
    expect(config).toContain('triggers.scheduled({ schedule: "0 5 * * *" })');
    expect(JSON.parse(ctx.outputs.movedFunctions ?? "[]")).toEqual([
      "/api/cron",
      "/api/edge",
      "/api/express",
      "/api/hello",
      "/api/items",
      "/api/users/[id]",
    ]);
    expect(ctx.outputs.movedMiddleware).toBe("middleware.ts");

    const { get, output } = await serve(dir, (port) => ["npx", "--no-install", "cf", "dev", "--", "--port", String(port), "--ip", "127.0.0.1", "--test-scheduled"]);

    // A CommonJS Node.js function, with Vercel's helpers and the Worker's secrets in process.env.
    const hello = await get("/api/hello?name=Ada");
    expect(await hello.json()).toEqual({ hello: "Ada", greeting: "hi" });
    // vercel.json headers reach the responses functions make.
    expect(hello.headers.get("access-control-allow-origin")).toBe("*");

    // A dynamic route, a helper import, a parsed JSON body and cookies.
    const user = await get("/api/users/7", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "session=abc" },
      body: JSON.stringify({ plan: "pro" }),
    });
    expect(user.status).toBe(201);
    expect(await user.json()).toEqual({ message: "Hello, user 7", body: { plan: "pro" }, session: "abc" });

    // An Edge function and named method exports, which take a Request.
    expect(await (await get("/api/edge")).text()).toBe("edge /api/edge");
    expect(await (await get("/api/items")).json()).toEqual({ items: ["a", "b"] });
    const created = await get("/api/items", { method: "POST", body: JSON.stringify({ id: 1 }) });
    expect([created.status, await created.json()]).toEqual([201, { created: { id: 1 } }]);
    expect((await get("/api/items", { method: "DELETE" })).status).toBe(405);
    // The helper under api/_lib isn't a route.
    expect((await get("/api/_lib/greeting")).status).toBe(404);

    // Static files, and the 404 page for paths nothing answers.
    expect(await (await get("/")).text()).toContain("Hello from a static site");
    const missing = await get("/nothing-here");
    expect([missing.status, await missing.text()]).toEqual([404, "<h1>Not found</h1>"]);

    // Rewrites from vercel.json, to a function and to a file.
    expect(await (await get("/u/9")).json()).toMatchObject({ message: "Hello, user 9" });
    expect(await (await get("/company")).text()).toBe("<h1>About</h1>");

    // An Express app behind a rewrite sees the path the visitor asked for, and parses bodies itself.
    expect(await (await get("/shop/orders/5?full=1")).json()).toEqual({ order: "5", full: "1" });
    const order = await get("/shop/orders", { method: "POST", headers: { "content-type": "application/json" }, body: '{"sku":"a1"}' });
    expect([order.status, await order.json()]).toEqual([201, { received: { sku: "a1" } }]);

    // Routing Middleware, using next() and rewrite() from @vercel/functions.
    const secret = await get("/secret/plans");
    expect([secret.status, await secret.text()]).toEqual([401, "Sign in first"]);
    const about = await get("/about");
    expect([await about.text(), about.headers.get("x-from-middleware")]).toEqual(["<h1>About</h1>", "yes"]);
    expect(await (await get("/old-about")).text()).toBe("<h1>About</h1>");
    expect((await get("/")).headers.get("x-from-middleware")).toBeNull();

    // The cron job calls its function with Vercel's headers.
    await get(`/__scheduled?cron=${encodeURIComponent("0 5 * * *")}`);
    await expect.poll(output, { timeout: 10_000 }).toContain("cron by vercel-cron/1.0 with Bearer s3cret");
  });
});

describe("site served from its repository folder, with a Vercel Function", () => {
  it("runs the function and never serves its source as a file", async () => {
    const dir = await checkout(null, {
      "index.html": "<h1>Served from the root</h1>",
      "api/hello.js": 'module.exports = (req, res) => res.send("hello from a function");\n',
      "api/data.json": '{"static":true}',
    });
    const { config } = await convertAndBuild(dir, staticAdapter, null);
    expect(config).toContain('entrypoint: "./switchyard-entry.ts"');
    expect(await readFile(join(dir, "wrangler.config.ts"), "utf8")).toContain('assetsDirectory: ".switchyard-assets"');

    const { get } = await serve(dir, (port) => ["npx", "--no-install", "cf", "dev", "--", "--port", String(port), "--ip", "127.0.0.1"]);
    expect(await (await get("/")).text()).toContain("Served from the root");
    expect(await (await get("/api/hello")).text()).toBe("hello from a function");
    expect(await (await get("/api/data.json")).json()).toEqual({ static: true });
    for (const source of ["/api/hello.js", "/switchyard-entry.ts", "/switchyard-runtime.ts", "/wrangler.config.ts", "/cloudflare.config.ts", "/package.json"]) {
      const response = await get(source);
      expect([source, response.status]).toEqual([source, 404]);
      expect(await response.text()).not.toContain("module.exports");
    }
  });
});

describe("Vite app with a Vercel Function", () => {
  it("keeps the single-page app and runs the function beside it", async () => {
    const dir = await checkout("vite-basic", {
      "api/hello.ts": 'export default function handler(req, res) {\n  res.status(200).json({ hello: req.query.name ?? "world", greeting: process.env.GREETING ?? null });\n}\n',
      "vercel.json": JSON.stringify({
        rewrites: [
          { source: "/hi/:name", destination: "/api/hello" },
          { source: "/(.*)", destination: "/index.html" },
        ],
      }),
    });
    const { config } = await convertAndBuild(dir, viteAdapter, "vite");
    expect(config).toContain('entrypoint: "./switchyard-entry.ts"');
    expect(config).toContain('runWorkerFirst: ["/api", "/api/*"]');
    // With a rewrite to apply first, the Worker answers unknown paths with the app itself.
    expect(config).toMatch(/"?notFoundHandling"?: "none"/);
    expect(await readFile(join(dir, "switchyard-entry.ts"), "utf8")).toContain('notFound: "spa"');

    const { get } = await serve(dir, (port) => ["npx", "--no-install", "vite", "preview", "--port", String(port), "--host", "127.0.0.1", "--strictPort"]);
    expect(await (await get("/api/hello?name=Ada")).json()).toEqual({ hello: "Ada", greeting: "hi" });
    expect(await (await get("/hi/Grace")).json()).toEqual({ hello: "Grace", greeting: "hi" });
    expect(await (await get("/")).text()).toContain("/assets/");
    // A client-side route still gets the app.
    const route = await get("/dashboard", { headers: { "sec-fetch-mode": "navigate", accept: "text/html" } });
    expect([route.status, await route.text()]).toEqual([200, expect.stringContaining("/assets/")]);
  });
});
