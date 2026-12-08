import { rm } from "node:fs/promises";
import { join } from "node:path";
import { gitAuthEnv } from "../../auth/github.ts";
import { prBody } from "../../codegen/pr-body.ts";
import { MIGRATION_BRANCH } from "../../config.ts";
import { CommandError, runOrThrow } from "../../exec.ts";
import { writeFileSecure } from "../../fs-secure.ts";
import { runtimeSecrets, secretKeys } from "../../translate/env-plan.ts";
import { execCommand, runScriptCommand } from "../../translate/package-manager.ts";
import { repairWithAI, repairWarning } from "../ai-repair.ts";
import type { Step, StepContext } from "../types.ts";
import { git, productionBuildEnv, requireOutput, requireRepo } from "./shared.ts";

const WORKERS_DEV = /https:\/\/[a-z0-9.-]+\.workers\.dev/i;

export const deployStep: Step = {
  id: "deploy",
  title: "Create the Worker with a first deploy",
  async run(ctx) {
    const { plan, accountId } = ctx.job;
    const dir = requireOutput(ctx, "convert", "projectDir");
    const token = await ctx.deps.cloudflareToken();
    ctx.addSecret(token);

    const secrets = runtimeSecrets(plan.env, ctx.values);
    const hasSecrets = Object.keys(secrets).length > 0;
    const prebuilt = Boolean(ctx.output("convert").deployDirectory);
    const buildScript = ctx.output("convert").buildScript;
    // Outside the repository, so it can never be committed.
    const secretsFile = join(ctx.deps.workDir, `${ctx.job.id}.secrets.json`);
    const args = ["deploy", ...(prebuilt ? ["--prebuilt"] : []), "--message", "First deploy by Switchyard"];
    if (hasSecrets) {
      await writeFileSecure(secretsFile, JSON.stringify(secrets));
      args.push("--secrets-file", secretsFile);
    }

    try {
      const { cmd, args: full } = execCommand(plan.packageManager, "cf", args);
      const runEnv = { ...productionBuildEnv(ctx), CI: "1", CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId };
      const deploy = () => ctx.deps.run(cmd, full, { cwd: dir, onLine: ctx.log, env: runEnv });
      const verifyDeploy = async () => {
        if (prebuilt && buildScript) {
          const build = runScriptCommand(plan.packageManager, buildScript);
          const built = await ctx.deps.run(build.cmd, build.args, { cwd: dir, onLine: ctx.log, env: runEnv });
          if (built.code !== 0) return built;
          const uploaded = await deploy();
          return { ...uploaded, output: `${built.output}\n${uploaded.output}` };
        }
        return deploy();
      };
      let result = await deploy();
      if (result.code !== 0) {
        const what = "the first deploy";
        const repair = await repairWithAI(ctx, {
          what,
          output: result.output,
          projectDir: dir,
          verify: verifyDeploy,
          notes: [
            prebuilt
              ? "The deploy runs the build script and uploads the prebuilt static assets with cf deploy --prebuilt. Check cloudflare.config.ts, the output directory and any staging script."
              : "The deploy runs cf deploy, which builds the project and uploads it as a Worker. The local build passed just before, so look first at what happens after the build: the Worker's configuration in cloudflare.config.ts, its size, and code that runs when the Worker starts.",
          ],
        });
        if (!repair?.fixed || !repair.passed) throw new CommandError(cmd, full, result);
        result = repair.passed;
        ctx.outputs.warnings = JSON.stringify([repairWarning(repair, what)]);
      }
      const url = result.output.match(WORKERS_DEV)?.[0];
      if (url) ctx.outputs.workersDevUrl = url;
    } finally {
      if (hasSecrets) await rm(secretsFile, { force: true });
    }

    const tag = await ctx.deps.cloudflare.getWorkerTag(accountId, plan.workerName);
    if (!tag) throw new Error(`The Worker ${plan.workerName} wasn't found on the account after deploying.`);
    ctx.outputs.workerTag = tag;
    if (ctx.outputs.workersDevUrl) await saveScreenshot(ctx, ctx.outputs.workersDevUrl);
  },
};

// Saves a picture of the deployed site for the job page. It's a nice-to-have: without the
// browser-rendering.write scope, over Browser Run's free limits, or when the site doesn't load,
// the page simply shows no screenshot. A new workers.dev address can take a moment to answer,
// so it tries once more after a pause longer than the free plan's ten seconds between requests.
async function saveScreenshot(ctx: StepContext, url: string): Promise<void> {
  const { id, accountId } = ctx.job;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const image = await ctx.deps.cloudflare.screenshot(accountId, url);
      await ctx.deps.saveScreenshot(id, image);
      ctx.outputs.screenshot = String(ctx.deps.now());
      return;
    } catch (e) {
      if (attempt === 1) {
        await ctx.deps.sleep(15_000);
        continue;
      }
      ctx.log(`No screenshot of the site: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  await ctx.deps.saveScreenshot(id, null).catch(() => {});
}

export const pushStep: Step = {
  id: "push",
  title: "Push the migration branch",
  async run(ctx) {
    await commitAndPush(ctx, [
      "chore: move hosting from Vercel to Cloudflare Workers",
      "Converted by Switchyard. The pull request lists the remaining steps.",
    ]);
    ctx.outputs.branch = MIGRATION_BRANCH;
  },
};

// Commits every change in the working copy, when there is one, and pushes the migration branch.
// message holds the subject, then any paragraphs of the body.
export async function commitAndPush(ctx: StepContext, message: readonly string[]): Promise<void> {
  const repoDir = requireOutput(ctx, "clone", "dir");
  const token = await ctx.deps.githubToken();
  ctx.addSecret(token);
  const local = git(ctx, repoDir);

  await local(["add", "-A"]);
  const status = await runOrThrow(ctx.deps.run, "git", ["status", "--porcelain"], { cwd: repoDir });
  if (status.output.trim()) {
    // The repository's own hooks aren't Switchyard's to run, and a fresh clone may have no git identity.
    const identity = await ctx.deps.run("git", ["config", "user.email"], { cwd: repoDir });
    const asSwitchyard =
      identity.code === 0 && identity.stdout.trim() ? [] : ["-c", "user.name=Switchyard", "-c", "user.email=switchyard@localhost"];
    await local([...asSwitchyard, "commit", "--no-verify", ...message.flatMap((m) => ["-m", m])]);
  }
  // The refspec is fixed: this is the only branch Switchyard ever pushes to.
  await git(ctx, repoDir, gitAuthEnv(token))(["push", "--force", "origin", `HEAD:refs/heads/${MIGRATION_BRANCH}`]);
}

export const prStep: Step = {
  id: "pr",
  title: "Open the pull request",
  async run(ctx) {
    const { plan } = ctx.job;
    const repo = requireRepo(plan);
    const gh = await ctx.deps.github();
    const existing = await gh.findOpenPr(repo.owner, repo.name, MIGRATION_BRANCH);
    const warnings = (["convert", "build", "deploy"] as const).flatMap(
      (step) => JSON.parse(ctx.output(step).warnings ?? "[]") as string[],
    );
    const pr =
      existing ??
      (await gh.createPr(repo.owner, repo.name, {
        title: `Move ${plan.projectName} from Vercel to Cloudflare Workers`,
        head: MIGRATION_BRANCH,
        base: repo.productionBranch,
        body: prBody({
          projectName: plan.projectName,
          productionBranch: repo.productionBranch,
          summary: ctx.deps.adapter(plan.adapterId ?? "")?.prSummary ?? "Converted the app to run on Cloudflare Workers.",
          hasSecrets: secretKeys(plan.env).length > 0,
          workersDevUrl: ctx.output("deploy").workersDevUrl,
          hasCrons: plan.vercelJson.crons.length > 0,
          hasRouting: Boolean(
            plan.vercelJson.redirects?.length ||
              plan.vercelJson.headers?.length ||
              plan.vercelJson.proxyRewrites?.length ||
              plan.vercelJson.rewrites?.length ||
              plan.vercelJson.htmlHandling,
          ),
          functions: JSON.parse(ctx.output("convert").movedFunctions ?? "[]") as string[],
          ...(ctx.output("convert").movedMiddleware ? { middleware: ctx.output("convert").movedMiddleware } : {}),
          skippedEnv: plan.env.entries.flatMap((e) => (e.skipReason ? [{ key: e.key, reason: e.skipReason }] : [])),
          manual: plan.vercelJson.manual,
          features: plan.features,
          storage: plan.storage,
          warnings,
        }),
      }));
    ctx.outputs.prUrl = pr.url;
    ctx.log(existing ? `Using the open pull request ${pr.url}` : `Opened ${pr.url}`);
  },
};
