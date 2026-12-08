import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type AppOptions,
  compilePath,
  compileRoute,
  createApp,
  fillDestination,
  type NodeBridge,
} from "../../src/codegen/server-runtime.ts";

function match(source: string, pathname: string): string[] | null {
  const matcher = compilePath(source);
  if (!matcher) throw new Error(`${source} didn't compile`);
  return matcher.regexp.exec(pathname)?.slice(1) ?? null;
}

describe("compilePath", () => {
  it("matches literal paths, with or without a trailing slash", () => {
    expect(match("/about", "/about")).toEqual([]);
    expect(match("/about", "/about/")).toEqual([]);
    expect(match("/about", "/about/us")).toBeNull();
    expect(match("/a.b", "/axb")).toBeNull();
  });

  it("captures named parameters one segment at a time", () => {
    expect(match("/blog/:slug", "/blog/hello")).toEqual(["hello"]);
    expect(match("/blog/:slug", "/blog/a/b")).toBeNull();
    expect(match("/blog/:slug", "/blog")).toBeNull();
    expect(match("/:a/x/:b", "/1/x/2")).toEqual(["1", "2"]);
  });

  it("supports the *, + and ? modifiers, which take the slash before them", () => {
    expect(match("/api/:path*", "/api")).toEqual([undefined]);
    expect(match("/api/:path*", "/api/a/b")).toEqual(["a/b"]);
    expect(match("/api/:path+", "/api")).toBeNull();
    expect(match("/api/:path+", "/api/a/b")).toEqual(["a/b"]);
    expect(match("/docs/:page?", "/docs")).toEqual([undefined]);
    expect(match("/docs/:page?", "/docs/intro")).toEqual(["intro"]);
  });

  it("supports unnamed groups and a parameter's own pattern", () => {
    expect(match("/api/(.*)", "/api/a/b")).toEqual(["a/b"]);
    expect(match("/(.*)", "/")).toEqual([""]);
    expect(match("/post/:id(\\d+)", "/post/42")).toEqual(["42"]);
    expect(match("/post/:id(\\d+)", "/post/abc")).toBeNull();
    expect(match("/((?!api/).*)", "/home")).toEqual(["home"]);
    expect(match("/((?!api/).*)", "/api/users")).toBeNull();
    expect(compilePath("/api/(.*)")?.keys).toEqual([0]);
    expect(compilePath("/:a/(.*)")?.keys).toEqual(["a", 0]);
  });

  it("returns null for syntax it can't run", () => {
    expect(compilePath("about")).toBeNull();
    expect(compilePath("/files/*")).toBeNull();
    expect(compilePath("/a{/b}?")).toBeNull();
    expect(compilePath("/a/(b(c))")).toBeNull();
    expect(compilePath("/a/(unclosed")).toBeNull();
    expect(compilePath("/a/:")).toBeNull();
  });
});

describe("fillDestination", () => {
  const fill = (source: string, destination: string, path: string, search = "") => {
    const matcher = compilePath(source)!;
    return fillDestination(destination, matcher, matcher.regexp.exec(path)!, search);
  };

  it("fills named and positional captures", () => {
    expect(fill("/blog/:slug", "/posts/:slug", "/blog/hi")).toBe("/posts/hi");
    expect(fill("/api/:path*", "https://api.example.com/v1/:path*", "/api/a/b")).toBe("https://api.example.com/v1/a/b");
    expect(fill("/api/(.*)", "/api/index?path=$1", "/api/a/b")).toBe("/api/index?path=a%2Fb");
  });

  it("passes unused named captures in the query of an internal destination only", () => {
    expect(fill("/users/:id", "/api/user", "/users/7")).toBe("/api/user?id=7");
    expect(fill("/users/:id", "https://example.com/user", "/users/7")).toBe("https://example.com/user");
    expect(fill("/(.*)", "/api/index", "/anything")).toBe("/api/index");
  });

  it("keeps the request's query unless the destination sets the same key", () => {
    expect(fill("/users/:id", "/api/user?id=:id", "/users/7", "?id=9&x=1")).toBe("/api/user?id=7&x=1");
  });

  it("leaves a port in the destination alone", () => {
    expect(fill("/api/:path*", "http://localhost:8080/:path*", "/api/x")).toBe("http://localhost:8080/x");
  });
});

describe("compileRoute", () => {
  const route = (pattern: string, pathname: string) => compileRoute(pattern).regexp.exec(pathname)?.slice(1) ?? null;

  it("matches static, dynamic and catch-all segments", () => {
    expect(route("/api/hello", "/api/hello")).toEqual([]);
    expect(route("/api/hello", "/api/hello/")).toEqual([]);
    expect(route("/api/hello", "/api/Hello")).toBeNull();
    expect(route("/api/users/[id]", "/api/users/7")).toEqual(["7"]);
    expect(route("/api/users/[id]", "/api/users/7/posts")).toBeNull();
    expect(route("/api/files/[...path]", "/api/files/a/b")).toEqual(["a/b"]);
    expect(route("/api/files/[...path]", "/api/files")).toBeNull();
    expect(route("/api/docs/[[...path]]", "/api/docs")).toEqual([undefined]);
    expect(route("/api/docs/[[...path]]", "/api/docs/a/b")).toEqual(["a/b"]);
    expect(compileRoute("/api/[org]/[...rest]").keys).toEqual(["org", "rest"]);
  });
});

// Static assets as the ASSETS binding serves them: files by path, 404 otherwise, and a
// redirect from /index.html to /.
function fakeAssets(files: Record<string, string>) {
  const seen: string[] = [];
  return {
    seen,
    async fetch(request: Request): Promise<Response> {
      const { pathname } = new URL(request.url);
      seen.push(`${request.method} ${pathname}`);
      if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
      if (pathname === "/index.html" && "/" in files) return new Response(null, { status: 307, headers: { location: "/" } });
      const body = files[pathname];
      return body === undefined
        ? new Response(null, { status: 404 })
        : new Response(body, { headers: { "content-type": "text/html", "x-from": "assets" } });
    },
  };
}

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  vi.restoreAllMocks();
});

// Stands in for node:http on Workers: a real Node.js server, reached with fetch.
const nodeBridge: NodeBridge = (listener) => {
  const server = createServer(listener);
  servers.push(server);
  const port = new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
  return async (request) => {
    const url = new URL(request.url);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    return fetch(`http://127.0.0.1:${await port}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      redirect: "manual",
      ...(body?.byteLength ? { body } : {}),
    });
  };
};

function app(options: AppOptions, files: Record<string, string> = {}, env: Record<string, unknown> = {}) {
  const assets = fakeAssets(files);
  const waited: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => void waited.push(p) };
  const worker = createApp({ node: nodeBridge, ...options });
  const fullEnv = { ASSETS: assets, ...env };
  return {
    assets,
    waited,
    get: (path: string, init?: RequestInit) => worker.fetch(new Request(`https://site.example${path}`, init), fullEnv, ctx),
    scheduled: (cron: string) => worker.scheduled({ cron }, fullEnv, ctx),
  };
}

type Req = IncomingMessage & { query: Record<string, string | string[]>; cookies: Record<string, string>; body: unknown };
type Res = ServerResponse & {
  status(code: number): Res;
  json(value: unknown): Res;
  send(value: unknown): Res;
  redirect(statusOrUrl: number | string, url?: string): Res;
};

describe("createApp with Node.js functions", () => {
  const echo = { default: (req: Req, res: Res) => res.status(201).json({ query: req.query, cookies: req.cookies, body: req.body, url: req.url }) };

  it("gives the handler Vercel's request helpers and route parameters", async () => {
    const { get } = app({ functions: [{ route: "/api/users/[id]", module: echo }] });
    const response = await get("/api/users/7?tag=a&tag=b", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: "session=abc; theme=dark%20mode" },
      body: JSON.stringify({ name: "Ada" }),
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(await response.json()).toEqual({
      query: { tag: ["a", "b"], id: "7" },
      cookies: { session: "abc", theme: "dark mode" },
      body: { name: "Ada" },
      url: "/api/users/7?tag=a&tag=b&id=7",
    });
  });

  it("parses form and text bodies, and leaves other types unparsed", async () => {
    const { get } = app({ functions: [{ route: "/api/echo", module: echo }] });
    const post = async (type: string, body: string) =>
      ((await (await get("/api/echo", { method: "POST", headers: { "content-type": type }, body })).json()) as { body: unknown }).body;
    expect(await post("application/x-www-form-urlencoded", "a=1&b=2&b=3")).toEqual({ a: "1", b: ["2", "3"] });
    expect(await post("text/plain", "hello")).toBe("hello");
    expect(await post("application/xml", "<a/>")).toBeUndefined();
  });

  it("answers 400 when the handler reads a JSON body that doesn't parse", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { get } = app({ functions: [{ route: "/api/echo", module: echo }] });
    const response = await get("/api/echo", { method: "POST", headers: { "content-type": "application/json" }, body: "{oops" });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("Invalid JSON");
  });

  it("still lets the handler read the request as a stream", async () => {
    const raw = {
      default: async (req: Req, res: Res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        res.send(Buffer.concat(chunks).toString().toUpperCase());
      },
    };
    const { get } = app({ functions: [{ route: "/api/raw", module: raw }] });
    const response = await get("/api/raw", { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
    expect(await response.text()).toBe('{"A":1}');
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  it("supports res.send with objects and res.redirect", async () => {
    const { get } = app({
      functions: [
        { route: "/api/object", module: { default: (_req: Req, res: Res) => res.send({ ok: true }) } },
        { route: "/api/go", module: { default: (_req: Req, res: Res) => res.redirect("/elsewhere") } },
        { route: "/api/gone", module: { default: (_req: Req, res: Res) => res.redirect(301, "/new") } },
      ],
    });
    expect(await (await get("/api/object")).json()).toEqual({ ok: true });
    const go = await get("/api/go");
    expect([go.status, go.headers.get("location")]).toEqual([307, "/elsewhere"]);
    const gone = await get("/api/gone");
    expect([gone.status, gone.headers.get("location")]).toEqual([301, "/new"]);
  });

  it("answers 500 when the handler throws, without leaking the error", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const { get } = app({
      functions: [
        {
          route: "/api/boom",
          module: {
            default: async () => {
              throw new Error("database password is hunter2");
            },
          },
        },
      ],
    });
    const response = await get("/api/boom");
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("A server error has occurred");
    expect(logged).toHaveBeenCalled();
  });

  it("calls a CommonJS handler, which arrives as the default export", async () => {
    const handler = Object.assign((_req: Req, res: Res) => res.send("cjs"), { config: { maxDuration: 10 } });
    const { get } = app({ functions: [{ route: "/api/cjs", module: { default: handler } }] });
    expect(await (await get("/api/cjs")).text()).toBe("cjs");
  });

  it("doesn't trust a request id the client sends", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { get } = app({ functions: [{ route: "/api/echo", module: echo }] });
    const response = await get("/api/echo", { headers: { "x-switchyard-request": "made-up" } });
    expect(response.status).toBe(201);
  });
});

describe("createApp with web functions", () => {
  it("calls named method exports, answers HEAD from GET and refuses other methods", async () => {
    const module = {
      GET: (request: Request) => Response.json({ id: new URL(request.url).searchParams.get("id") }),
      POST: async (request: Request) => new Response(await request.text(), { status: 201 }),
    };
    const { get } = app({ functions: [{ route: "/api/items/[id]", module }] });
    expect(await (await get("/api/items/9")).json()).toEqual({ id: "9" });
    const created = await get("/api/items/9", { method: "POST", body: "new" });
    expect([created.status, await created.text()]).toEqual([201, "new"]);
    const head = await get("/api/items/9", { method: "HEAD" });
    expect([head.status, await head.text()]).toEqual([200, ""]);
    const refused = await get("/api/items/9", { method: "DELETE" });
    expect([refused.status, refused.headers.get("allow")]).toEqual([405, "GET, POST"]);
  });

  it("calls an Edge function's default export with a Request", async () => {
    const edge = { config: { runtime: "edge" }, default: (request: Request) => new Response(`edge ${new URL(request.url).pathname}`) };
    const { get } = app({ functions: [{ route: "/api/edge", module: edge }] });
    expect(await (await get("/api/edge")).text()).toBe("edge /api/edge");
  });

  it("calls an object with fetch, such as a Hono app, with the Worker's env", async () => {
    const hono = { default: { fetch: (_request: Request, env: { GREETING: string }) => new Response(env.GREETING) } };
    const { get } = app({ functions: [{ route: "/api/[[...route]]", module: hono }] }, {}, { GREETING: "hi" });
    expect(await (await get("/api")).text()).toBe("hi");
    expect(await (await get("/api/any/path")).text()).toBe("hi");
  });

  it("answers 500 when a module exports no handler or returns no Response", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { get } = app({
      functions: [
        { route: "/api/empty", module: { helper: 1 } },
        { route: "/api/void", module: { GET: () => undefined } },
      ],
    });
    expect((await get("/api/empty")).status).toBe(500);
    expect((await get("/api/void")).status).toBe(500);
  });

  it("makes waitUntil from @vercel/functions reach the Worker's context", async () => {
    const context = () => (globalThis as Record<symbol, { get(): { waitUntil?(p: Promise<unknown>): void } }>)[Symbol.for("@vercel/request-context")]!.get();
    const module = {
      GET: () => {
        context().waitUntil?.(Promise.resolve("later"));
        return new Response("ok");
      },
    };
    const { get, waited } = app({ functions: [{ route: "/api/later", module }] });
    await get("/api/later");
    expect(await Promise.all(waited)).toEqual(["later"]);
  });
});

describe("createApp routing", () => {
  const hello = { GET: () => new Response("hello") };

  it("picks the first function whose route matches, and leaves other paths to the assets", async () => {
    const { get, assets } = app(
      { functions: [{ route: "/api/hello", module: hello }, { route: "/api/[name]", module: { GET: () => new Response("dynamic") } }] },
      { "/about": "<h1>About</h1>" },
    );
    expect(await (await get("/api/hello")).text()).toBe("hello");
    expect(await (await get("/api/other")).text()).toBe("dynamic");
    expect(await (await get("/about")).text()).toBe("<h1>About</h1>");
    expect((await get("/missing")).status).toBe(404);
    // With no rewrites, a path is asked of the assets once and their answer stands.
    expect(assets.seen).toEqual(["GET /about", "GET /missing"]);
  });

  it("sets the headers Vercel sets, replacing what the client sent", async () => {
    const module = { GET: (request: Request) => Response.json(Object.fromEntries(request.headers)) };
    const { get } = app({ functions: [{ route: "/api/headers", module }] });
    const headers = (await (
      await get("/api/headers", { headers: { "cf-connecting-ip": "203.0.113.9", "x-vercel-ip-country": "ZZ", "x-real-ip": "1.1.1.1" } })
    ).json()) as Record<string, string>;
    expect(headers["x-real-ip"]).toBe("203.0.113.9");
    expect(headers["x-forwarded-for"]).toBe("203.0.113.9");
    expect(headers["x-forwarded-host"]).toBe("site.example");
    expect(headers["x-forwarded-proto"]).toBe("https");
    expect(headers["x-vercel-ip-country"]).toBeUndefined();
  });

  it("proxies prefix rewrites to another site before looking for a file", async () => {
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => new Response(`from ${(input as Request).url}`));
    const { get, assets } = app({ proxies: [{ prefix: "/backend", target: "https://api.example.com/v1", wildcard: true }] });
    expect(await (await get("/backend/users?page=2")).text()).toBe("from https://api.example.com/v1/users?page=2");
    expect(upstream).toHaveBeenCalledOnce();
    expect(assets.seen).toEqual([]);
  });

  it("applies rewrites only when no file has the path", async () => {
    const user = { GET: (request: Request) => new Response(`user ${new URL(request.url).searchParams.get("id")}`) };
    const { get } = app(
      {
        functions: [{ route: "/api/user", module: user }],
        rewrites: [
          { source: "/users/:id", destination: "/api/user" },
          { source: "/old/:page", destination: "/new/:page" },
        ],
        notFound: "404-page",
      },
      { "/users/static": "a real file", "/new/pricing": "pricing", "/404.html": "custom 404" },
    );
    expect(await (await get("/users/7")).text()).toBe("user 7");
    expect(await (await get("/users/static")).text()).toBe("a real file");
    expect(await (await get("/old/pricing")).text()).toBe("pricing");
    const missing = await get("/old/nothing");
    expect([missing.status, await missing.text()]).toEqual([404, "custom 404"]);
  });

  it("sends every path to one function, which sees the path asked for, as an Express app on Vercel does", async () => {
    const express = { default: (req: Req, res: Res) => res.send(`${req.method} ${req.url}`) };
    const { get } = app(
      { functions: [{ route: "/api", module: express }], rewrites: [{ source: "/(.*)", destination: "/api" }], notFound: "404-page" },
      { "/logo.png": "png" },
    );
    expect(await (await get("/orders/5?full=1")).text()).toBe("GET /orders/5?full=1");
    expect(await (await get("/orders", { method: "POST", body: "x" })).text()).toBe("POST /orders");
    expect(await (await get("/logo.png")).text()).toBe("png");
  });

  it("gives a rewritten function the destination's query and its route's parameters", async () => {
    const show = { GET: (request: Request) => new Response(new URL(request.url).pathname + new URL(request.url).search) };
    const { get } = app({
      functions: [
        { route: "/api/search", module: show },
        { route: "/api/users/[id]", module: show },
      ],
      rewrites: [
        { source: "/find/:term", destination: "/api/search?q=:term&limit=10" },
        { source: "/u/:id", destination: "/api/users/:id" },
      ],
      notFound: "404-page",
    });
    expect(await (await get("/find/shoes?limit=5&page=2")).text()).toBe("/find/shoes?q=shoes&limit=10&page=2");
    expect(await (await get("/u/7")).text()).toBe("/u/7?id=7");
  });

  it("serves index.html for unknown paths of a single-page app", async () => {
    const { get } = app(
      { rewrites: [{ source: "/go/:path*", destination: "https://example.com/:path*" }], notFound: "spa" },
      { "/": "<div id=app>" },
    );
    const page = await get("/dashboard/settings");
    expect([page.status, await page.text()]).toEqual([200, "<div id=app>"]);
  });

  it("adds vercel.json headers to the responses it makes, not to files", async () => {
    const { get } = app(
      {
        functions: [{ route: "/api/hello", module: hello }],
        headers: [{ source: "/(.*)", headers: [{ key: "Access-Control-Allow-Origin", value: "*" }] }],
      },
      { "/about": "about" },
    );
    expect((await get("/api/hello")).headers.get("access-control-allow-origin")).toBe("*");
    expect((await get("/about")).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("runs cron paths with Vercel's cron headers", async () => {
    const seen: (string | null)[] = [];
    const cron = {
      GET: (request: Request) => {
        seen.push(request.headers.get("user-agent"), request.headers.get("authorization"));
        return new Response("done");
      },
    };
    const { scheduled, waited } = app(
      { functions: [{ route: "/api/cron", module: cron }], crons: { "0 * * * *": ["/api/cron"] } },
      {},
      { CRON_SECRET: "s3cret" },
    );
    await scheduled("0 * * * *");
    await scheduled("5 5 * * *");
    await Promise.all(waited);
    expect(seen).toEqual(["vercel-cron/1.0", "Bearer s3cret"]);
  });
});

describe("createApp with middleware", () => {
  const page = { "/": "home", "/admin": "admin area", "/login": "login" };

  it("answers with the middleware's own response, and only on paths its matcher names", async () => {
    const middleware = {
      config: { matcher: "/admin/:path*" },
      default: () => new Response("Sign in first", { status: 401 }),
    };
    const { get } = app({ middleware }, page);
    expect((await get("/admin")).status).toBe(401);
    expect((await get("/admin/users")).status).toBe(401);
    expect(await (await get("/")).text()).toBe("home");
  });

  it("carries on when the middleware returns nothing or next(), adding its headers", async () => {
    const middleware = {
      default: (request: Request) =>
        new URL(request.url).pathname === "/"
          ? undefined
          : new Response(null, { headers: { "x-middleware-next": "1", "x-frame-options": "DENY", "set-cookie": "seen=1" } }),
    };
    const { get } = app({ middleware }, page);
    const home = await get("/");
    expect([await home.text(), home.headers.get("x-frame-options")]).toEqual(["home", null]);
    const admin = await get("/admin");
    expect(await admin.text()).toBe("admin area");
    expect(admin.headers.get("x-frame-options")).toBe("DENY");
    expect(admin.headers.getSetCookie()).toEqual(["seen=1"]);
    expect(admin.headers.get("x-middleware-next")).toBeNull();
  });

  it("follows a rewrite to another path, to a function, and changes request headers", async () => {
    const whoami = { GET: (request: Request) => new Response(request.headers.get("x-user") ?? "nobody") };
    const middleware = {
      default: (request: Request) => {
        const { pathname } = new URL(request.url);
        if (pathname === "/admin") return new Response(null, { headers: { "x-middleware-rewrite": new URL("/login", request.url).href } });
        if (pathname === "/me") {
          return new Response(null, {
            headers: { "x-middleware-rewrite": "/api/whoami", "x-middleware-override-headers": "x-user", "x-middleware-request-x-user": "ada" },
          });
        }
        return undefined;
      },
    };
    const { get } = app({ middleware, functions: [{ route: "/api/whoami", module: whoami }] }, page);
    expect(await (await get("/admin")).text()).toBe("login");
    expect(await (await get("/me")).text()).toBe("ada");
  });

  it("runs on every path when its matcher can't be compiled, rather than on none", async () => {
    const middleware = { config: { matcher: ["/files/*"] }, default: () => new Response("blocked", { status: 403 }) };
    const { get } = app({ middleware }, page);
    expect((await get("/")).status).toBe(403);
  });

  it("answers 500 when the middleware throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const middleware = {
      default: () => {
        throw new Error("nope");
      },
    };
    const { get } = app({ middleware }, page);
    expect((await get("/")).status).toBe(500);
  });
});
