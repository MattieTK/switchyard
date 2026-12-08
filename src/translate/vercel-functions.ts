export interface VercelFunction {
  // The file, from the project's folder, such as api/users/[id].ts.
  file: string;
  // Its path on Vercel, in file-system routing syntax, such as /api/users/[id].
  route: string;
}

// The server code a project runs on Vercel beside its static files, which Switchyard moves
// into a Worker entry of its own.
export interface ServerCodePlan {
  functions: VercelFunction[];
  // Files in api/ that can't move, each with the reason.
  skipped: { file: string; reason: string }[];
  // The Routing Middleware file, or null.
  middleware: string | null;
}

const CODE_FILE = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx)$/;
const DECLARATION_FILE = /\.d\.[mc]?ts$/;
const TEST_FILE = /\.(?:test|spec)\.[a-z]+$/;
const MIDDLEWARE_FILE = /^middleware\.(?:ts|js|mjs|mts)$/;

// Runtimes Vercel offers that Workers have no equivalent of, by file extension.
const OTHER_RUNTIMES: Readonly<Record<string, string>> = { py: "Python", go: "Go", rb: "Ruby", rs: "Rust", php: "PHP" };

// How specific a route segment is: a name, then [id], then [...rest], then [[...rest]].
function segmentRank(segment: string | undefined): number {
  if (segment === undefined) return -1;
  if (segment.startsWith("[[...")) return 3;
  if (segment.startsWith("[...")) return 2;
  return segment.startsWith("[") ? 1 : 0;
}

// Orders routes so the most specific comes first, since the first match answers the request.
function compareRoutes(a: string, b: string): number {
  const [left, right] = [a.split("/"), b.split("/")];
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const difference = segmentRank(left[i]) - segmentRank(right[i]);
    if (difference) return difference;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

// The functions among the files under api/, as Vercel's file-system routing finds them: every
// JavaScript or TypeScript file, except those in or under a name starting with _ or a dot.
// Paths are from the project's folder and start with api/.
export function vercelFunctions(apiFiles: readonly string[]): Pick<ServerCodePlan, "functions" | "skipped"> {
  const functions: VercelFunction[] = [];
  const skipped: ServerCodePlan["skipped"] = [];
  for (const file of [...apiFiles].sort()) {
    const segments = file.split("/");
    if (segments[0] !== "api" || segments.length < 2) continue;
    if (segments.slice(1).some((s) => s.startsWith("_") || s.startsWith("."))) continue;
    const extension = file.slice(file.lastIndexOf(".") + 1);
    const runtime = Object.hasOwn(OTHER_RUNTIMES, extension) ? OTHER_RUNTIMES[extension] : undefined;
    if (runtime) {
      skipped.push({ file, reason: `it runs on Vercel's ${runtime} runtime, and Workers run JavaScript` });
      continue;
    }
    if (!CODE_FILE.test(file) || DECLARATION_FILE.test(file) || TEST_FILE.test(file)) continue;
    const route = `/${file.replace(CODE_FILE, "")}`.replace(/\/index$/, "");
    const taken = functions.find((f) => f.route === route);
    if (taken) skipped.push({ file, reason: `${taken.file} already answers ${route}` });
    else functions.push({ file, route });
  }
  return { functions: functions.sort((a, b) => compareRoutes(a.route, b.route)), skipped };
}

// The project's Routing Middleware, which Vercel runs from a middleware file in its folder.
export function middlewareFile(projectFiles: readonly string[]): string | null {
  return projectFiles.find((f) => MIDDLEWARE_FILE.test(f)) ?? null;
}

export function planServerCode(projectFiles: readonly string[], apiFiles: readonly string[]): ServerCodePlan | null {
  const plan = { ...vercelFunctions(apiFiles), middleware: middlewareFile(projectFiles) };
  return plan.functions.length || plan.skipped.length || plan.middleware ? plan : null;
}

export const movesServerCode = (plan: ServerCodePlan | null | undefined): boolean =>
  Boolean(plan && (plan.functions.length || plan.middleware));
