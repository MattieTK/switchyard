import { builders, generateCode, parseModule, type ProxifiedModule } from "magicast";
import type { CronJob, HtmlHandling } from "../translate/vercel-json.ts";

export interface ConfigEdits {
  workerName: string;
  secretKeys: readonly string[];
  crons: readonly CronJob[];
  entrypoint?: string;
  // Compatibility flags the Worker needs, added to any it already has.
  compatibilityFlags?: readonly string[];
  // Assets HTML handling translated from vercel.json (trailingSlash / cleanUrls).
  htmlHandling?: HtmlHandling;
  // Paths that reach the Worker before static assets, or true for every path, which Routing
  // Middleware needs.
  runWorkerFirst?: readonly string[] | true;
  // How the assets answer a path with no file. "none" hands the path to the Worker, which
  // applies rewrites before deciding.
  notFoundHandling?: NotFoundHandling;
  // Ensures an ASSETS binding exists on worker.env, which Switchyard's Worker entry serves files through.
  assetsBinding?: boolean;
}

export type NotFoundHandling = "single-page-application" | "404-page" | "none";

export class ConfigEditError extends Error {
  constructor(message: string) {
    super(`Couldn't update cloudflare.config.ts: ${message}`);
    this.name = "ConfigEditError";
  }
}

function ensureImport(mod: ProxifiedModule, name: string): void {
  if (!(name in mod.imports)) mod.imports.$prepend({ from: "cf/config", imported: name });
}

// Edits the config the converter generated, through the syntax tree rather
// than with string replacement, so formatting and unrelated settings survive.
export function editCloudflareConfig(source: string, edits: ConfigEdits): string {
  const mod = parseModule(source);
  const exported = mod.exports.default;
  if (!exported || exported.$type !== "function-call") {
    throw new ConfigEditError("expected `export default defineConfig({ ... })`");
  }
  const workerNode = exported.$args[0]?.worker;
  if (!workerNode) throw new ConfigEditError("no `worker` entry was found");
  const worker = workerNode.$type === "function-call" ? workerNode.$args[0] : workerNode;

  worker.name = edits.workerName;
  if (edits.entrypoint) worker.entrypoint = edits.entrypoint;
  if (edits.compatibilityFlags?.length) {
    if (!worker.compatibilityFlags) worker.compatibilityFlags = [];
    for (const flag of edits.compatibilityFlags) {
      if (![...worker.compatibilityFlags].includes(flag)) worker.compatibilityFlags.push(flag);
    }
  }

  const workerFirst = edits.runWorkerFirst === true || Boolean(edits.runWorkerFirst?.length);
  if (edits.htmlHandling || edits.notFoundHandling || workerFirst) {
    if (!worker.assets) worker.assets = {};
    if (edits.htmlHandling) worker.assets.htmlHandling = edits.htmlHandling;
    if (edits.notFoundHandling) worker.assets.notFoundHandling = edits.notFoundHandling;
    if (workerFirst) worker.assets.runWorkerFirst = edits.runWorkerFirst === true ? true : [...(edits.runWorkerFirst ?? [])];
  }

  if (edits.assetsBinding) {
    if (!worker.env) worker.env = {};
    if (!("ASSETS" in worker.env)) worker.env.ASSETS = builders.raw("bindings.assets()");
    ensureImport(mod, "bindings");
  }

  if (edits.secretKeys.length) {
    if (!worker.env) worker.env = {};
    for (const key of edits.secretKeys) {
      if (!(key in worker.env)) worker.env[key] = builders.raw("bindings.secret()");
    }
    ensureImport(mod, "bindings");
  }

  const schedules = [...new Set(edits.crons.map((c) => c.schedule))];
  if (schedules.length) {
    const items = schedules.map((s) => builders.raw(`triggers.scheduled({ schedule: ${JSON.stringify(s)} })`));
    if (worker.triggers) for (const item of items) worker.triggers.push(item);
    else worker.triggers = items;
    ensureImport(mod, "triggers");
  }

  return generateCode(mod).code;
}

// How the config's assets answer a path with no file, or null when it doesn't say.
export function readNotFoundHandling(source: string): NotFoundHandling | null {
  try {
    const exported = parseModule(source).exports.default;
    const workerNode = exported?.$type === "function-call" ? exported.$args[0]?.worker : undefined;
    const worker = workerNode?.$type === "function-call" ? workerNode.$args[0] : workerNode;
    const value: unknown = worker?.assets?.notFoundHandling;
    return value === "single-page-application" || value === "404-page" || value === "none" ? value : null;
  } catch {
    return null;
  }
}

const SHIM_COMMENT = [
  " Imports of names a module doesn't export, such as TypeScript types imported in .js files,",
  " become undefined with a build warning, as they did with webpack, instead of failing the build.",
];

// Sets build.rolldownOptions.shimMissingExports in the vite.config vinext init generated.
// Returns null when the project already sets it or the config isn't
// `export default defineConfig({ ... })`, which Switchyard leaves alone.
export function shimMissingExports(source: string): string | null {
  const mod = parseModule(source);
  const exported = mod.exports.default;
  const config = exported?.$type === "function-call" ? exported.$args[0] : undefined;
  if (config?.$type !== "object") return null;
  const parents = [config.build, config.build?.rolldownOptions];
  if (parents.some((p) => p !== undefined && p.$type !== "object")) return null;
  if (config.build?.rolldownOptions?.shimMissingExports !== undefined) return null;

  // The comment goes on the outermost key Switchyard adds.
  const added = !config.build ? "build" : !config.build.rolldownOptions ? "rolldownOptions" : "shimMissingExports";
  config.build ??= {};
  config.build.rolldownOptions ??= {};
  config.build.rolldownOptions.shimMissingExports = true;
  const owner = added === "build" ? config : added === "rolldownOptions" ? config.build : config.build.rolldownOptions;
  const property = owner.$ast.properties.find(
    (p: { key?: { name?: string; value?: string } }) => (p.key?.name ?? p.key?.value) === added,
  );
  if (property) property.comments = SHIM_COMMENT.map((value) => ({ type: "CommentLine", value, leading: true }));
  return generateCode(mod).code;
}
