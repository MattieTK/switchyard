// The runtime Switchyard copies into a migrated project as switchyard-runtime.ts. It has to
// stand alone there, so it imports nothing from Switchyard and uses only syntax Node.js can
// strip. Everything above the first import is left out of the copy.

import { AsyncLocalStorage } from "node:async_hooks";
import { Buffer } from "node:buffer";

// A Vercel path pattern, such as /blog/:slug, /api/(.*) or /docs/:path*, compiled for matching.
export interface PathMatcher {
  regexp: RegExp;
  // The name of each capture, in order. Unnamed groups are numbered from 0.
  keys: (string | number)[];
}

const NAME = /^[A-Za-z0-9_]+/;
const escapeLiteral = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The index of the parenthesis closing the one at start, or -1.
function closingParen(source: string, start: number): number {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    if (source[i] === "\\") i++;
    else if (source[i] === "(") depth++;
    else if (source[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

// Captures are counted by position, so a group inside a parameter's own pattern would shift them.
function hasCapturingGroup(pattern: string): boolean {
  for (let i = 0; i < pattern.length; i++) {
    if (pattern[i] === "\\") i++;
    else if (pattern[i] === "(" && pattern[i + 1] !== "?") return true;
  }
  return false;
}

// Compiles the path syntax vercel.json uses for sources and matchers: named parameters
// (:id, :id(\\d+)), unnamed groups ((.*)), and the *, + and ? modifiers. Returns null for
// anything else, so callers can tell a rule they can't run from one that doesn't match.
export function compilePath(source: string): PathMatcher | null {
  if (!source.startsWith("/")) return null;
  const keys: (string | number)[] = [];
  let out = "";
  let unnamed = 0;
  let i = 0;
  while (i < source.length) {
    const ch = source[i] as string;
    if (ch === "\\") {
      const next = source[i + 1];
      if (next === undefined) return null;
      out += escapeLiteral(next);
      i += 2;
      continue;
    }
    if (ch === ":" || ch === "(") {
      let key: string | number;
      if (ch === ":") {
        const name = NAME.exec(source.slice(i + 1))?.[0];
        if (!name) return null;
        key = name;
        i += 1 + name.length;
      } else {
        key = unnamed++;
      }
      let pattern = "[^/]+?";
      if (source[i] === "(") {
        const end = closingParen(source, i);
        if (end === -1) return null;
        pattern = source.slice(i + 1, end);
        if (!pattern || hasCapturingGroup(pattern)) return null;
        i = end + 1;
      }
      const modifier = source[i] === "*" || source[i] === "+" || source[i] === "?" ? (source[i++] as string) : "";
      // The slash before a parameter belongs to it, so an optional parameter takes its slash along.
      const slash = out.endsWith("/") ? "/" : "";
      if (slash) out = out.slice(0, -1);
      keys.push(key);
      if (modifier === "*" || modifier === "+") {
        out += `(?:${slash}((?:${pattern})(?:/(?:${pattern}))*))${modifier === "*" ? "?" : ""}`;
      } else if (modifier === "?") {
        out += `(?:${slash}(${pattern}))?`;
      } else {
        out += `${slash}(${pattern})`;
      }
      continue;
    }
    if ("{}*+?".includes(ch)) return null;
    out += escapeLiteral(ch);
    i++;
  }
  try {
    return { regexp: new RegExp(`^${out}/?$`, "i"), keys };
  } catch {
    return null;
  }
}

// Fills a rewrite's destination with what its source captured: :name by name and $1 by
// position. Named captures the destination doesn't use are added to an internal destination's
// query, and the request's own query is kept unless the destination sets the same key.
export function fillDestination(destination: string, matcher: PathMatcher, found: RegExpExecArray, search: string): string {
  let used = false;
  const named = new Map<string, string>();
  matcher.keys.forEach((key, index) => {
    if (typeof key === "string") named.set(key, found[index + 1] ?? "");
  });
  let filled = destination.replace(/\$(\d+)/g, (_all, n: string) => {
    used = true;
    return found[Number(n)] ?? "";
  });
  filled = filled.replace(/:([A-Za-z0-9_]+)[*+?]?/g, (all, name: string) => {
    if (!named.has(name)) return all;
    used = true;
    return named.get(name) as string;
  });
  const external = /^https?:\/\//i.test(filled);
  const [path = "", query = ""] = splitOnce(filled, "?");
  const params = new URLSearchParams(query);
  if (!used && !external) {
    for (const [name, value] of named) if (value && !params.has(name)) params.set(name, value);
  }
  for (const [name, value] of new URLSearchParams(search)) if (!params.has(name)) params.append(name, value);
  const joined = params.toString();
  return joined ? `${path}?${joined}` : path;
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return at === -1 ? [text, ""] : [text.slice(0, at), text.slice(at + 1)];
}

// Compiles a function's route as Vercel's file-system routing writes it: /api/users/[id],
// /api/files/[...path] and /api/docs/[[...path]].
export function compileRoute(route: string): PathMatcher {
  const keys: string[] = [];
  let out = "";
  for (const segment of route.split("/").filter(Boolean)) {
    const optional = /^\[\[\.\.\.(.+)\]\]$/.exec(segment)?.[1];
    const rest = /^\[\.\.\.(.+)\]$/.exec(segment)?.[1];
    const one = /^\[(.+)\]$/.exec(segment)?.[1];
    if (optional) {
      keys.push(optional);
      out += "(?:/(.+?))?";
    } else if (rest) {
      keys.push(rest);
      out += "/(.+?)";
    } else if (one) {
      keys.push(one);
      out += "/([^/]+)";
    } else {
      out += `/${escapeLiteral(segment)}`;
    }
  }
  return { regexp: new RegExp(`^${out || "/"}/?$`), keys };
}

export interface ProxyRule {
  prefix: string;
  target: string;
  wildcard: boolean;
}

export interface RewriteRule {
  source: string;
  destination: string;
}

export interface HeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

interface WorkerContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface Assets {
  fetch(request: Request): Promise<Response>;
}

// Starts a Node.js HTTP server with the listener and returns a way to send it a request. On
// Workers that's node:http with handleAsNodeRequest from cloudflare:node.
export type NodeBridge = (listener: (req: any, res: any) => void) => (request: Request) => Promise<Response>;

export interface AppOptions {
  // The project's Vercel Functions, most specific route first.
  functions?: { route: string; module: any }[];
  // The module of the project's Routing Middleware.
  middleware?: any;
  // Rewrites to other sites, matched by path prefix before static files.
  proxies?: ProxyRule[];
  // Rewrites within the site, applied when no file or function has the path, as on Vercel.
  rewrites?: RewriteRule[];
  // vercel.json headers, for the responses this Worker makes. Static files get theirs from _headers.
  headers?: HeaderRule[];
  // Paths to call for each cron schedule.
  crons?: Record<string, string[]>;
  // What answers a path with no file: the static assets' own setting, or this Worker, which
  // has to decide when rewrites come first.
  notFound?: "assets" | "spa" | "404-page";
  node?: NodeBridge;
}

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const REQUEST_ID = "x-switchyard-request";
const REDIRECTS = [301, 302, 303, 307, 308];

type Handler =
  | { kind: "node"; run: (req: any, res: any) => unknown }
  | { kind: "web"; run: (request: Request, env: unknown, ctx: WorkerContext, params: Record<string, string>) => unknown }
  | { kind: "methods"; methods: Record<string, (request: Request, context: unknown) => unknown> };

const isResponse = (value: any): value is Response =>
  Boolean(value) && typeof value.status === "number" && typeof value.headers?.get === "function";

const usesEdgeRuntime = (mod: any) => {
  const runtime = mod?.config?.runtime ?? mod?.runtime;
  return runtime === "edge" || runtime === "experimental-edge";
};

// How Vercel would call a function's module: named HTTP methods and objects with fetch take a
// Request and return a Response, a default function does too on the Edge runtime, and any
// other default function is a Node.js (req, res) handler.
function resolveHandler(mod: any): Handler | null {
  // A CommonJS module arrives as the default export, and one compiled from TypeScript nests again.
  const inner = mod?.default && typeof mod.default === "object" && !mod.default.fetch && mod.default.default ? mod.default : mod;
  const methods = Object.fromEntries(METHODS.filter((m) => typeof inner?.[m] === "function").map((m) => [m, inner[m]]));
  if (Object.keys(methods).length) return { kind: "methods", methods };
  const main = inner?.default;
  if (typeof main === "function") {
    if (!usesEdgeRuntime(inner) && !usesEdgeRuntime(main)) return { kind: "node", run: main };
    return { kind: "web", run: (request, _env, ctx, params) => main(request, { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), params }) };
  }
  const app = main && typeof main.fetch === "function" ? main : typeof inner?.fetch === "function" ? inner : null;
  return app ? { kind: "web", run: (request, env, ctx) => app.fetch(request, env, ctx) } : null;
}

function parseQuery(params: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const key of new Set(params.keys())) {
    const all = params.getAll(key);
    out[key] = all.length === 1 ? (all[0] as string) : all;
  }
  return out;
}

function parseCookies(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of header.split(";")) {
    const [name, value] = splitOnce(part, "=");
    const key = name.trim();
    if (!key || key in out) continue;
    const raw = value.trim().replace(/^"(.*)"$/, "$1");
    try {
      out[key] = decodeURIComponent(raw);
    } catch {
      out[key] = raw;
    }
  }
  return out;
}

function statusError(status: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode: status });
}

// req.body as Vercel's Node.js helpers parse it, by content type.
function parseBody(body: Uint8Array, contentType: string | undefined): unknown {
  if (!contentType) return undefined;
  const type = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  const text = () => new TextDecoder().decode(body);
  if (type === "application/json") {
    const json = text();
    if (!json) return {};
    try {
      return JSON.parse(json);
    } catch {
      throw statusError(400, "Invalid JSON");
    }
  }
  if (type === "application/octet-stream") return Buffer.from(body);
  if (type === "application/x-www-form-urlencoded") return parseQuery(new URLSearchParams(text()));
  if (type === "text/plain") return text();
  return undefined;
}

// A property worked out on first use, which the handler can still assign over.
function lazy(target: any, key: string, compute: () => unknown): void {
  let value: unknown;
  let done = false;
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() {
      if (!done) {
        value = compute();
        done = true;
      }
      return value;
    },
    set(next: unknown) {
      value = next;
      done = true;
    },
  });
}

// The helpers Vercel adds to Node.js functions: req.query, req.cookies and req.body, and
// res.status, res.json, res.send and res.redirect.
function addNodeHelpers(req: any, res: any, body: Uint8Array): void {
  const url = new URL(req.url ?? "/", "http://localhost");
  lazy(req, "query", () => parseQuery(url.searchParams));
  lazy(req, "cookies", () => parseCookies(String(req.headers.cookie ?? "")));
  lazy(req, "body", () => parseBody(body, req.headers["content-type"]));
  const setType = (type: string) => {
    if (!res.getHeader("content-type")) res.setHeader("content-type", type);
  };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (value: unknown) => {
    setType("application/json; charset=utf-8");
    res.end(JSON.stringify(value));
    return res;
  };
  res.send = (value: unknown) => {
    if (value === undefined || value === null) res.end();
    else if (typeof value === "string") {
      setType("text/html; charset=utf-8");
      res.end(value);
    } else if (value instanceof Uint8Array) {
      setType("application/octet-stream");
      res.end(value);
    } else return res.json(value);
    return res;
  };
  res.redirect = (statusOrUrl: number | string, maybeUrl?: string) => {
    const [status, location] = typeof statusOrUrl === "number" ? [statusOrUrl, String(maybeUrl)] : [307, statusOrUrl];
    res.writeHead(status, { Location: location });
    res.end(`Redirecting to ${location} (status: ${status}).`);
    return res;
  };
}

function withHeaders(response: Response, apply: (headers: Headers) => void): Response {
  const copy = new Response(response.body, response);
  apply(copy.headers);
  return copy;
}

// Request headers Vercel sets, which functions read for the visitor's address and location.
// Whatever the client sent under these names is replaced, since code trusts them.
function withPlatformHeaders(request: Request): Request {
  const headers = new Headers(request.headers);
  const url = new URL(request.url);
  const cf = ((request as any).cf ?? {}) as Record<string, unknown>;
  const set = (name: string, value: unknown) => {
    headers.delete(name);
    if (value !== undefined && value !== null && value !== "") headers.set(name, String(value));
  };
  headers.delete(REQUEST_ID);
  const ip = headers.get("cf-connecting-ip");
  if (ip) headers.set("x-real-ip", ip);
  if (ip && !headers.has("x-forwarded-for")) headers.set("x-forwarded-for", ip);
  headers.set("x-forwarded-host", url.host);
  headers.set("x-forwarded-proto", url.protocol.replace(":", ""));
  set("x-vercel-ip-country", cf.country);
  set("x-vercel-ip-country-region", cf.regionCode);
  set("x-vercel-ip-city", typeof cf.city === "string" ? encodeURIComponent(cf.city) : undefined);
  set("x-vercel-ip-latitude", cf.latitude);
  set("x-vercel-ip-longitude", cf.longitude);
  set("x-vercel-ip-timezone", cf.timezone);
  set("x-vercel-ip-postal-code", cf.postalCode);
  return new Request(request, { headers });
}

const hasBody = (request: Request) => request.method !== "GET" && request.method !== "HEAD";

// The context of the request being handled. waitUntil from @vercel/functions finds it through
// this symbol.
const requests = new AsyncLocalStorage<WorkerContext>();
(globalThis as any)[Symbol.for("@vercel/request-context")] ??= { get: () => requests.getStore() ?? {} };

export function createApp(options: AppOptions) {
  const functions = (options.functions ?? []).map((f) => ({ ...f, matcher: compileRoute(f.route), handler: resolveHandler(f.module) }));
  const rewrites = (options.rewrites ?? []).flatMap((rule) => {
    const matcher = compilePath(rule.source);
    return matcher ? [{ matcher, destination: rule.destination }] : [];
  });
  const headerRules = (options.headers ?? []).flatMap((rule) => {
    const matcher = compilePath(rule.source);
    return matcher ? [{ matcher, headers: rule.headers }] : [];
  });
  const notFound = options.notFound ?? "assets";

  const middlewareModule = options.middleware;
  const middleware =
    typeof middlewareModule?.default === "function"
      ? middlewareModule.default
      : typeof middlewareModule?.middleware === "function"
        ? middlewareModule.middleware
        : null;
  // A matcher this runtime can't compile runs the middleware on every path: skipping it could
  // leave a path it protects open.
  const wanted = [middlewareModule?.config?.matcher ?? []].flat().map((m: any) => (typeof m === "string" ? m : m?.source));
  const matchers = wanted.map((source: unknown) => (typeof source === "string" ? compilePath(source) : null));
  const middlewareApplies = (pathname: string) =>
    !matchers.length || matchers.some((matcher: PathMatcher | null) => !matcher || matcher.regexp.test(pathname));

  function findFunction(pathname: string) {
    for (const fn of functions) {
      const found = fn.matcher.regexp.exec(pathname);
      if (!found) continue;
      const params: Record<string, string> = {};
      fn.matcher.keys.forEach((key, index) => {
        const value = found[index + 1];
        if (value === undefined) return;
        try {
          params[String(key)] = decodeURIComponent(value);
        } catch {
          params[String(key)] = value;
        }
      });
      return { fn, params };
    }
    return null;
  }

  // Requests waiting for the Node.js server, with the body already read: req.body needs it
  // whole, while the handler can still read the request as a stream.
  const waiting = new Map<string, { run: (req: any, res: any) => unknown; body: Uint8Array }>();
  let sendToNode: ((request: Request) => Promise<Response>) | null = null;

  function nodeListener(req: any, res: any): void {
    const id = String(req.headers[REQUEST_ID] ?? "");
    const job = waiting.get(id);
    delete req.headers[REQUEST_ID];
    const fail = (error: any) => {
      console.error(error);
      if (res.headersSent) return void res.end();
      const status = Number(error?.statusCode);
      const known = status >= 400 && status < 600;
      res.statusCode = known ? status : 500;
      res.setHeader("content-type", "text/plain; charset=utf-8");
      res.end(known ? String(error.message) : "A server error has occurred");
    };
    if (!job) return fail(new Error("Switchyard lost track of this request before its function ran."));
    try {
      addNodeHelpers(req, res, job.body);
      Promise.resolve(job.run(req, res)).catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  async function runNode(run: (req: any, res: any) => unknown, request: Request): Promise<Response> {
    if (!options.node) return new Response("This Worker can't run Node.js functions.", { status: 500 });
    sendToNode ??= options.node(nodeListener);
    const body = hasBody(request) ? new Uint8Array(await request.arrayBuffer()) : new Uint8Array();
    const id = crypto.randomUUID();
    const headers = new Headers(request.headers);
    headers.set(REQUEST_ID, id);
    waiting.set(id, { run, body });
    try {
      return await sendToNode(new Request(request.url, { method: request.method, headers, ...(body.byteLength ? { body } : {}) }));
    } finally {
      waiting.delete(id);
    }
  }

  async function runFunction(
    found: NonNullable<ReturnType<typeof findFunction>>,
    request: Request,
    env: unknown,
    ctx: WorkerContext,
  ): Promise<Response> {
    const { fn, params } = found;
    const { handler } = fn;
    if (!handler) {
      console.error(`${fn.route} doesn't export a handler Switchyard can call.`);
      return new Response("A server error has occurred", { status: 500 });
    }
    // Vercel passes the values of [id] segments in the query string.
    const url = new URL(request.url);
    for (const [name, value] of Object.entries(params)) if (!url.searchParams.has(name)) url.searchParams.set(name, value);
    const call = url.href === request.url ? request : new Request(url, request);
    try {
      if (handler.kind === "node") return await runNode(handler.run, call);
      let result: unknown;
      if (handler.kind === "web") {
        result = await handler.run(call, env, ctx, params);
      } else {
        const method = handler.methods[call.method] ?? (call.method === "HEAD" ? handler.methods.GET : undefined);
        if (!method) return new Response("Method Not Allowed", { status: 405, headers: { allow: Object.keys(handler.methods).join(", ") } });
        result = await method(call, { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), params });
        if (isResponse(result) && call.method === "HEAD" && !handler.methods.HEAD) result = new Response(null, result);
      }
      if (isResponse(result)) return result;
      console.error(`${fn.route} didn't return a Response.`);
    } catch (error) {
      console.error(error);
    }
    return new Response("A server error has occurred", { status: 500 });
  }

  function proxyTarget(url: URL): string | null {
    for (const rule of options.proxies ?? []) {
      if (!rule.wildcard) {
        if (url.pathname === rule.prefix) return `${rule.target}${url.search}`;
        continue;
      }
      const base = rule.prefix === "/" ? "/" : `${rule.prefix}/`;
      if (url.pathname !== rule.prefix && !url.pathname.startsWith(base)) continue;
      return `${rule.target}${rule.prefix === "/" ? url.pathname : url.pathname.slice(rule.prefix.length)}${url.search}`;
    }
    return null;
  }

  function proxy(target: string | URL, request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.delete("host");
    return fetch(new Request(target, { method: request.method, headers, redirect: "manual", ...(hasBody(request) ? { body: request.body, duplex: "half" } : {}) } as RequestInit));
  }

  // A file by its path, following the redirect the assets make from /index.html to /.
  async function assetAt(path: string, request: Request, assets: Assets): Promise<Response> {
    const first = await assets.fetch(new Request(new URL(path, request.url), { headers: request.headers }));
    const location = REDIRECTS.includes(first.status) ? first.headers.get("location") : null;
    return location ? assets.fetch(new Request(new URL(location, request.url), { headers: request.headers })) : first;
  }

  // made says whether this Worker produced the response, rather than the static assets.
  async function respond(request: Request, env: any, ctx: WorkerContext): Promise<{ response: Response; made: boolean }> {
    const url = new URL(request.url);
    const assets = env.ASSETS as Assets;
    const found = findFunction(url.pathname);
    if (found) return { response: await runFunction(found, request, env, ctx), made: true };
    const upstream = proxyTarget(url);
    if (upstream) return { response: await proxy(upstream, request), made: true };
    if (notFound === "assets") return { response: await assets.fetch(request), made: false };

    // Files come before rewrites, as on Vercel. Only GET and HEAD can be answered by a file.
    const readable = !hasBody(request);
    const file = readable ? await assets.fetch(request) : null;
    if (file && file.status !== 404) return { response: file, made: false };
    for (const rule of rewrites) {
      const match = rule.matcher.regexp.exec(url.pathname);
      if (!match) continue;
      const target = new URL(fillDestination(rule.destination, rule.matcher, match, url.search), url);
      if (target.origin !== url.origin) return { response: await proxy(target, request), made: true };
      const fn = findFunction(target.pathname);
      if (fn) {
        // The function sees the path the visitor asked for, as on Vercel, which is what lets
        // one Express app answer every path. Only the query comes from the destination.
        const asked = new URL(url);
        asked.search = target.search;
        return { response: await runFunction(fn, new Request(asked, request), env, ctx), made: true };
      }
      if (!readable) continue;
      const moved = await assets.fetch(new Request(target, request));
      if (moved.status !== 404) return { response: moved, made: false };
    }
    if (!readable) return { response: await assets.fetch(request), made: false };
    if (notFound === "spa") {
      const index = await assetAt("/index.html", request, assets);
      if (index.ok) return { response: index, made: false };
    } else {
      const page = await assetAt("/404.html", request, assets);
      if (page.ok) return { response: new Response(page.body, { status: 404, headers: page.headers }), made: false };
    }
    return { response: file ?? new Response("Not Found", { status: 404 }), made: false };
  }

  async function handle(incoming: Request, env: any, ctx: WorkerContext): Promise<Response> {
    let request = withPlatformHeaders(incoming);
    const origin = new URL(request.url);
    // Headers the middleware asked to add to whatever answers the request.
    let added: Headers | null = null;
    if (middleware && middlewareApplies(origin.pathname)) {
      const result = await middleware(request, { waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p) });
      if (isResponse(result)) {
        const rewrite = result.headers.get("x-middleware-rewrite");
        if (!rewrite && !result.headers.has("x-middleware-next")) return result;
        added = new Headers();
        for (const [name, value] of result.headers) {
          if (!name.startsWith("x-middleware-") && name !== "set-cookie") added.append(name, value);
        }
        for (const cookie of result.headers.getSetCookie?.() ?? []) added.append("set-cookie", cookie);
        // next({ request: { headers } }) names the request headers to change in this header.
        const overridden = result.headers.get("x-middleware-override-headers");
        if (overridden !== null) {
          const headers = new Headers(request.headers);
          for (const name of overridden.split(",").map((n) => n.trim()).filter(Boolean)) {
            const value = result.headers.get(`x-middleware-request-${name}`);
            if (value === null) headers.delete(name);
            else headers.set(name, value);
          }
          request = new Request(request, { headers });
        }
        if (rewrite) {
          const target = new URL(rewrite, request.url);
          if (target.origin !== origin.origin) {
            const outside = await proxy(target, request);
            return withHeaders(outside, (headers) => added?.forEach((value, name) => headers.append(name, value)));
          }
          request = new Request(target, request);
        }
      }
    }
    const { response, made } = await respond(request, env, ctx);
    const rules = made ? headerRules.filter((rule) => rule.matcher.regexp.test(origin.pathname)) : [];
    if (!rules.length && !added) return response;
    return withHeaders(response, (headers) => {
      for (const rule of rules) for (const { key, value } of rule.headers) headers.set(key, value);
      added?.forEach((value, name) => (name === "set-cookie" ? headers.append(name, value) : headers.set(name, value)));
    });
  }

  // Runs a request with its context in reach of waitUntil. An error outside a function, such as
  // one the middleware throws, is answered as Vercel answers it.
  const inContext = (request: Request, env: any, ctx: WorkerContext) =>
    requests.run(ctx, () =>
      handle(request, env, ctx).catch((error: unknown) => {
        console.error(error);
        return new Response("A server error has occurred", { status: 500 });
      }),
    );

  return {
    fetch: inContext,
    // Calls the paths Vercel Cron Jobs called, with the headers Vercel sent.
    async scheduled(controller: { cron: string }, env: any, ctx: WorkerContext) {
      const headers = new Headers({ "user-agent": "vercel-cron/1.0" });
      if (typeof env.CRON_SECRET === "string") headers.set("authorization", `Bearer ${env.CRON_SECRET}`);
      for (const path of options.crons?.[controller.cron] ?? []) {
        const request = new Request(new URL(path, "https://localhost"), { headers });
        ctx.waitUntil(
          inContext(request, env, ctx).then((response) => {
            if (!response.ok) console.error(`The cron job calling ${path} answered ${response.status}.`);
          }),
        );
      }
    },
  };
}
