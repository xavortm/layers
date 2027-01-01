#!/usr/bin/env node
/**
 * Prepare isolated git worktrees for the real-OSS multi-file benchmark suite.
 * Usage:
 *   node benchmarks/setup-oss-multifile.mjs [taskId ...]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const TASKS_PATH = path.join(ROOT, "benchmarks", "tasks-oss-multifile.json");
const OSS_DIR = path.join(ROOT, "benchmarks", "oss");
const WT_ROOT = path.join(ROOT, "benchmarks", "worktrees-oss-multifile");
const ARMS = ["no-mcp", "layers-mcp", "layers-wedge"];

const allTasks = JSON.parse(fs.readFileSync(TASKS_PATH, "utf8"));
const filterIds = process.argv.slice(2);
const tasks = filterIds.length > 0 ? allTasks.filter((t) => filterIds.includes(t.id)) : allTasks;

if (tasks.length === 0) {
  console.error("No matching tasks found.");
  process.exit(1);
}

fs.mkdirSync(WT_ROOT, { recursive: true });

for (const task of tasks) {
  const repoDir = path.join(OSS_DIR, task.ossDir);
  if (!fs.existsSync(repoDir)) {
    console.error(`Missing OSS repo: ${repoDir}`);
    process.exit(1);
  }

  for (const arm of ARMS) {
    const wtDir = path.join(WT_ROOT, task.id, arm);
    if (fs.existsSync(wtDir)) {
      try {
        execFileSync("git", ["worktree", "remove", "--force", wtDir], {
          cwd: repoDir,
          stdio: "ignore",
        });
      } catch {
        fs.rmSync(wtDir, { recursive: true, force: true });
      }
    }
    fs.mkdirSync(path.dirname(wtDir), { recursive: true });
    execFileSync("git", ["worktree", "add", "--detach", "--force", wtDir, "HEAD"], {
      cwd: repoDir,
      stdio: "ignore",
    });

    if (Array.isArray(task.symlinkDirs)) {
      for (const rel of task.symlinkDirs) {
        const src = path.join(repoDir, rel);
        const dst = path.join(wtDir, rel);
        if (fs.existsSync(src) && !fs.existsSync(dst)) {
          fs.symlinkSync(src, dst, "dir");
        }
      }
    }

    if (task.bugPatch) {
      const patchPath = path.join(ROOT, "benchmarks", task.bugPatch);
      execFileSync("git", ["apply", patchPath], { cwd: wtDir, stdio: "inherit" });
    }

    console.log(`[ready] ${task.id} (${arm}) -> ${wtDir}`);
  }
}
