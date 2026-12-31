import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const REPOS_DIR = path.join(ROOT, "benchmarks", "repos");
const WORKTREES_DIR = path.join(ROOT, "benchmarks", "worktrees");
const LAYERS_NM = path.join(ROOT, "node_modules");

const TASKS = [
  { id: "1A-idempotency", repo: "ledger-api" },
  { id: "1B-reason-refactor", repo: "ledger-api" },
  { id: "2A-task-timeout", repo: "task-engine" },
  { id: "2B-rename-persist", repo: "task-engine" },
];
const ARMS = ["armA-raw", "armB-lsp", "armC-layers"];

fs.rmSync(WORKTREES_DIR, { recursive: true, force: true });

for (const t of TASKS) {
  const srcRepo = path.join(REPOS_DIR, t.repo);
  for (const arm of ARMS) {
    const dest = path.join(WORKTREES_DIR, t.id, arm);
    fs.cpSync(srcRepo, dest, { recursive: true });
    fs.symlinkSync(LAYERS_NM, path.join(dest, "node_modules"));
    execFileSync("git", ["init", "-q"], { cwd: dest });
    execFileSync("git", ["config", "user.email", "bench@layers.local"], { cwd: dest });
    execFileSync("git", ["config", "user.name", "Layers Bench"], { cwd: dest });
    execFileSync("git", ["add", "src", "test", "package.json", "tsconfig.json"], { cwd: dest });
    if (fs.existsSync(path.join(dest, "config.json"))) {
      execFileSync("git", ["add", "config.json"], { cwd: dest });
    }
    execFileSync("git", ["commit", "-qm", "base"], { cwd: dest });
  }
}

console.log(`Prepared ${TASKS.length * ARMS.length} clean benchmark worktrees in ${WORKTREES_DIR}`);
