import type { FeatureFinding } from "../translate/features.ts";
import type { StorageFinding } from "../translate/storage.ts";

export interface PrBodyInput {
  projectName: string;
  productionBranch: string;
  // What the converter did, from the adapter.
  summary: string;
  hasSecrets: boolean;
  workersDevUrl?: string;
  hasCrons: boolean;
  hasRouting?: boolean;
  // Routes of the Vercel Functions moved into the Worker, and the Routing Middleware file.
  functions?: readonly string[];
  middleware?: string;
  skippedEnv: { key: string; reason: string }[];
  manual: string[];
  features: FeatureFinding[];
  storage: StorageFinding[];
  warnings: string[];
}

const section = (title: string, lines: string[]) => (lines.length ? [`## ${title}`, "", ...lines, ""] : []);

export function prBody(i: PrBodyInput): string {
  const changed = [
    `- ${i.summary}`,
    ...(i.hasSecrets
      ? [
          "- Declared the production environment variables as Worker secrets in `cloudflare.config.ts`. Their values were uploaded to Cloudflare and are not in this PR.",
        ]
      : []),
    ...(i.functions?.length
      ? [
          `- Moved ${i.functions.length === 1 ? "the Vercel Function" : `${i.functions.length} Vercel Functions`} in \`api/\` into the Worker (${i.functions.map((r) => `\`${r}\``).join(", ")}). \`switchyard-entry.ts\` routes requests to ${i.functions.length === 1 ? "it" : "them"}, with \`switchyard-runtime.ts\`.`,
        ]
      : []),
    ...(i.middleware ? [`- Moved the Routing Middleware in \`${i.middleware}\` into the Worker, where it runs before each request.`] : []),
    ...(i.hasCrons ? ["- Moved Vercel Cron Jobs to Cron Triggers, run by `switchyard-entry.ts`."] : []),
    ...(i.hasRouting
      ? ["- Translated `vercel.json` routing rules (redirects, headers, trailing slashes, and/or rewrites) for Cloudflare Workers."]
      : []),
  ];
  const checks = [
    i.workersDevUrl
      ? `- [ ] Check the Cloudflare deploy at ${i.workersDevUrl}`
      : "- [ ] Check the Cloudflare deploy (its workers.dev URL is in the Cloudflare dashboard)",
    ...i.manual.map((m) => `- [ ] ${m}`),
    ...i.skippedEnv.map((e) => `- [ ] \`${e.key}\` was not copied: ${e.reason}`),
    ...i.features.map((f) => `- [ ] \`${f.package}\`: ${f.note}`),
    ...i.warnings.map((w) => `- [ ] ${w}`),
  ];
  return [
    `This PR moves **${i.projectName}** from Vercel to Cloudflare Workers. It was prepared by Switchyard.`,
    "",
    ...section("What changed", changed),
    ...section("Before merging", checks),
    ...section(
      "Storage",
      i.storage.map((s) => `- ${s.label}: ${s.suggestion}`),
    ),
    ...section("After merging", [
      `Workers Builds deploys \`${i.productionBranch}\` to Cloudflare on every push. Vercel keeps serving your domains until you run the cut-over in Switchyard.`,
      "",
      "Other branches are built on Cloudflare to check they compile, but are not deployed at this point.",
    ]),
  ].join("\n");
}
