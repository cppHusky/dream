import { execFile, spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { lock } from "proper-lockfile";
import { build } from "./build.ts";

const root = join(import.meta.dirname, "..");
const cache = join(root, ".build-cache");
const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
const project = "dream";

async function productionBranch(): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [
    wrangler, "pages", "deployment", "list", "--project-name", project, "--environment", "production", "--json",
  ], { cwd: root });
  const deployments: { Environment?: string; Branch?: string }[] = JSON.parse(stdout);
  const branch = deployments.find((deployment) => deployment.Environment === "Production")?.Branch;
  if (typeof branch !== "string" || !branch) throw new Error(`找不到 Pages 项目 ${project} 的生产分支`);
  // This project's branch starts with U+0015; pass the exact value as one argument.
  return branch;
}

function runWrangler(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [wrangler, ...args], { cwd: root, stdio: "inherit" });
    child.once("error", reject);
    child.once("exit", (code) => {
      process.exitCode = code ?? 1;
      resolve();
    });
  });
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "build" && command !== "dev" && command !== "deploy") {
    throw new Error("用法：node scripts/site.ts build|dev|deploy");
  }

  await mkdir(cache, { recursive: true });
  const release = await lock(cache, {
    lockfilePath: join(cache, "publish.lock.d"),
    stale: 60_000,
    retries: { retries: 120, factor: 1, minTimeout: 500 },
  });
  try {
    await build(root, cache);
    if (command === "deploy") {
      const branch = await productionBranch();
      // Hold the build lock until Wrangler finishes reading dist/ for the upload.
      await runWrangler(["pages", "deploy", "dist", "--project-name", project, "--branch", branch, "--commit-dirty=true"]);
    }
  } finally {
    await release();
  }

  if (command === "dev") await runWrangler(["pages", "dev", "dist", ...args]);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
