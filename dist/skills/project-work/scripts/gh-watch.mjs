#!/usr/bin/env node

/** Quiet GitHub CLI watcher: suppresses intermediate --watch ticks and prints only the final summary. */

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

function resolveGhInvocation(args) {
  if (process.platform !== "win32") return { command: "gh", args };
  const pathValue = Object.entries(process.env)
    .find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  for (const entry of pathValue.split(delimiter).filter(Boolean)) {
    const dir = entry.replace(/^"|"$/g, "");
    for (const ext of [".exe", ".com", ".cmd", ".bat"]) {
      const candidate = join(dir, `gh${ext}`);
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          if (ext === ".cmd" || ext === ".bat") {
            return {
              command: process.env.ComSpec || "cmd.exe",
              args: ["/d", "/c", candidate, ...args],
            };
          }
          return { command: candidate, args };
        }
      } catch {}
    }
  }
  return { command: "gh", args };
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseOptions(argv) {
  const [kind, target, ...rest] = argv;
  if (kind !== "pr" && kind !== "run") {
    fail("Usage: gh-watch.mjs <pr|run> <id> [--interval <seconds>] [--repo <owner/name>]");
  }
  const normalizedTarget = typeof target === "string" ? target.trim() : "";
  if (!normalizedTarget) {
    fail(`Missing ${kind === "pr" ? "PR number/ref" : "workflow run ID"}.`);
  }
  let interval = 30;
  let repo = "";
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (flag === "--interval") {
      const raw = rest[++i];
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 3600) {
        fail(`Invalid --interval value: ${raw ?? ""}`);
      }
      interval = parsed;
    } else if (flag === "--repo") {
      const raw = rest[++i];
      if (typeof raw !== "string" || !raw.trim()) {
        fail("Missing value for --repo.");
      }
      repo = raw.trim();
    } else {
      fail(`Unknown argument: ${flag}`);
    }
  }
  return { kind, target: normalizedTarget, interval, repo };
}

function runGh(args, { quietStdout }) {
  return new Promise((resolve) => {
    const invocation = resolveGhInvocation(args);
    const child = spawn(invocation.command, invocation.args, {
      stdio: ["ignore", quietStdout ? "ignore" : "pipe", "pipe"],
      shell: false,
    });
    let stdout = "";
    let stderr = "";
    if (!quietStdout && child.stdout) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => { stdout += chunk; });
    }
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { stderr += chunk; });
    }
    const forward = (signal) => {
      try { child.kill(signal); } catch {}
    };
    process.on("SIGTERM", forward);
    process.on("SIGINT", forward);
    const cleanup = () => {
      process.off("SIGTERM", forward);
      process.off("SIGINT", forward);
    };
    child.on("error", (error) => {
      cleanup();
      resolve({ status: 1, signal: null, stdout, stderr: error.message });
    });
    child.on("close", (code, signal) => {
      cleanup();
      resolve({ status: code ?? 1, signal, stdout, stderr });
    });
  });
}

const { kind, target, interval, repo } = parseOptions(process.argv.slice(2));
const repoArgs = repo ? ["--repo", repo] : [];
const watchArgs = kind === "pr"
  ? ["pr", "checks", target, "--watch", "--interval", String(interval), ...repoArgs]
  : ["run", "watch", target, "--interval", String(interval), "--exit-status", ...repoArgs];
const summaryArgs = kind === "pr"
  ? ["pr", "checks", target, ...repoArgs]
  : ["run", "view", target, ...repoArgs];

const watched = await runGh(watchArgs, { quietStdout: true });
if (watched.signal) {
  process.kill(process.pid, watched.signal);
}

const summary = await runGh(summaryArgs, { quietStdout: false });
if (summary.stdout.trim()) {
  process.stdout.write(summary.stdout.endsWith("\n") ? summary.stdout : `${summary.stdout}\n`);
}
if (watched.stderr.trim() && watched.status !== 0) {
  process.stderr.write(watched.stderr.endsWith("\n") ? watched.stderr : `${watched.stderr}\n`);
}
if (summary.stderr.trim() && summary.status !== 0 && !summary.stdout.trim()) {
  process.stderr.write(summary.stderr.endsWith("\n") ? summary.stderr : `${summary.stderr}\n`);
}

process.exit(watched.status !== 0 ? watched.status : summary.status);
