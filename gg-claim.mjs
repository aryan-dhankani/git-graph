/**
 * gg claim — give an agent (or a person) a worktree without adding one every time.
 *
 *   gg claim <branch | PR number | dev | uat | main>   reuse an idle worktree, switch it, install if needed
 *   gg release [path]                                   drop this tree's claim (default: the current folder)
 *   gg trees                                            list worktrees and whether each is idle
 *
 * Flags: --repo <path> (default: current folder), --no-install, --json, --by <label>.
 *
 * "Idle" means all of: no uncommitted or untracked changes, no dev server or other node process
 * running in it, no Claude session that worked in it during the last hour, and no live claim
 * (a claim lasts 8 hours or until `gg release`). The main checkout and the desktop app's own
 * .claude/worktrees/* are never handed out. A tree is switched, never cleaned: git refuses to
 * switch if that would lose work, and that refusal is passed on.
 *
 * A new worktree is added only when nothing is idle, under C:\wt\<name> on Windows (one Defender
 * folder exclusion covers them all) or <repo parent>/wt/<name> elsewhere; "wtRoot" in
 * ~/.claude/git-graph.json overrides that.
 *
 * Install runs only when the checked-out pnpm-lock.yaml differs from node_modules/.pnpm/lock.yaml,
 * the copy pnpm writes on every install. node_modules is never junctioned between trees.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
const CONFIG_PATH = path.join(HOME, ".claude", "git-graph.json");
const PROJECTS_DIR = path.join(HOME, ".claude", "projects");
const CLAIM_HOURS = 8;
const SESSION_MINUTES = 60;
const DEFAULT_COPY = [".env", ".env.local"]; // plus "setup.<repo>.copy" in ~/.claude/git-graph.json

const norm = (p) => path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const inside = (child, parent) => child === parent || child.startsWith(parent + "/");

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

/** where new worktrees go: config wtRoot, else C:\wt on Windows, else <repo parent>/wt */
export function defaultWtRoot(mainPath) {
  const configured = readConfig().wtRoot;
  if (typeof configured === "string" && configured.trim()) return path.resolve(configured);
  const abs = path.resolve(mainPath);
  return process.platform === "win32" ? path.join(path.parse(abs).root, "wt") : path.join(path.dirname(abs), "wt");
}

/** true when node_modules was installed from exactly the pnpm-lock.yaml checked out now */
export function lockfileCurrent(at) {
  try {
    const want = fs.readFileSync(path.join(at, "pnpm-lock.yaml"));
    const have = fs.readFileSync(path.join(at, "node_modules", ".pnpm", "lock.yaml"));
    return want.equals(have) && fs.existsSync(path.join(at, "node_modules", ".bin"));
  } catch {
    return false;
  }
}

async function git(args, cwd) {
  return (await run("git", args, { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true })).stdout;
}

async function refExists(cwd, ref) {
  try {
    await git(["show-ref", "--verify", "--quiet", ref], cwd);
    return true;
  } catch {
    return false;
  }
}

function gitError(e) {
  const lines = String(e.stderr || e.message || e)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const head = lines.find((l) => l.startsWith("fatal:") || l.startsWith("error:"));
  return (head || lines[0] || "git failed").replace(/^(fatal|error):\s*/, "");
}

async function listWorktrees(cwd) {
  const out = await git(["worktree", "list", "--porcelain"], cwd);
  const trees = [];
  let cur = null;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      cur = { path: path.resolve(line.slice(9)), head: null, branch: null, detached: false, locked: false, prunable: false };
      trees.push(cur);
    } else if (!cur) continue;
    else if (line.startsWith("HEAD ")) cur.head = line.slice(5);
    else if (line.startsWith("branch ")) cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
    else if (line === "detached") cur.detached = true;
    else if (line.startsWith("locked")) cur.locked = true;
    else if (line.startsWith("prunable")) cur.prunable = true;
  }
  return trees;
}

function gitDirOf(tree) {
  const dotGit = path.join(tree, ".git");
  try {
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) return dotGit;
    const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, "utf8"));
    return m ? path.resolve(tree, m[1].trim()) : null;
  } catch {
    return null;
  }
}

function claimPath(tree) {
  const dir = gitDirOf(tree);
  return dir ? path.join(dir, "gg-claim.json") : null;
}

function readClaim(tree) {
  const file = claimPath(tree);
  if (!file) return null;
  try {
    const c = JSON.parse(fs.readFileSync(file, "utf8"));
    if (Date.now() - Date.parse(c.at) > CLAIM_HOURS * 3600 * 1000) return null;
    return c;
  } catch {
    return null;
  }
}

function writeClaim(tree, by, branch) {
  const file = claimPath(tree);
  if (file) fs.writeFileSync(file, JSON.stringify({ by, branch, at: new Date().toISOString() }, null, 2));
}

/** folders a Claude session worked in during the last hour, read from transcript tails */
function activeSessionDirs() {
  const dirs = new Set();
  const since = Date.now() - SESSION_MINUTES * 60 * 1000;
  let projects = [];
  try {
    projects = fs.readdirSync(PROJECTS_DIR);
  } catch {
    return dirs;
  }
  const cwdField = /"cwd":"((?:[^"\\]|\\.)*)"/g;
  for (const p of projects) {
    const dir = path.join(PROJECTS_DIR, p);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(dir, f);
      try {
        if (fs.statSync(file).mtimeMs < since) continue;
        const fd = fs.openSync(file, "r");
        const size = fs.fstatSync(fd).size;
        const len = Math.min(size, 256 * 1024);
        const buf = Buffer.alloc(len);
        fs.readSync(fd, buf, 0, len, size - len);
        fs.closeSync(fd);
        const text = buf.toString("utf8");
        let m;
        while ((m = cwdField.exec(text))) {
          try {
            dirs.add(norm(JSON.parse('"' + m[1] + '"')));
          } catch {
            // a cut-off field at the start of the tail
          }
        }
      } catch {
        // a transcript being rotated or locked
      }
    }
  }
  return dirs;
}

/** command lines of running node / vite processes, lowercased, slashes forward */
async function processCommandLines() {
  try {
    if (process.platform === "win32") {
      const ps =
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe' or Name='esbuild.exe'\" | ForEach-Object { $_.CommandLine }";
      const { stdout } = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
        timeout: 20000,
      });
      return stdout.split("\n").map((l) => l.trim().replace(/\\/g, "/").toLowerCase()).filter(Boolean);
    }
    const { stdout } = await run("ps", ["-eo", "args"], { maxBuffer: 32 * 1024 * 1024 });
    return stdout.split("\n").map((l) => l.trim().toLowerCase()).filter(Boolean);
  } catch {
    return [];
  }
}

async function isDirty(tree) {
  try {
    return (await git(["--no-optional-locks", "status", "--porcelain"], tree)).trim().length > 0;
  } catch {
    return true; // unreadable counts as busy
  }
}

async function isMergedInto(tree, sha) {
  for (const base of ["origin/dev", "origin/main"]) {
    try {
      await git(["merge-base", "--is-ancestor", sha, base], tree);
      return true;
    } catch {
      // not in this one
    }
  }
  return false;
}

function lastTouched(tree) {
  const dir = gitDirOf(tree);
  try {
    return fs.statSync(path.join(dir, "index")).mtimeMs;
  } catch {
    return 0;
  }
}

/** every tree with the reason it is busy (or null when idle), cheapest checks first */
async function survey(mainPath, { full = false, by = null } = {}) {
  const trees = await listWorktrees(mainPath);
  const main = trees[0];
  const sessions = activeSessionDirs();
  const procs = await processCommandLines();
  const self = norm(process.cwd());
  const rows = [];
  for (const t of trees) {
    const key = norm(t.path);
    const row = { ...t, busy: null, merged: false, touched: lastTouched(t.path) };
    rows.push(row);
    if (t === main) row.busy = "main checkout";
    else if (t.prunable || !fs.existsSync(t.path)) row.busy = "missing folder";
    else if (t.locked) row.busy = "locked";
    else if (key.includes("/.claude/worktrees/")) row.busy = "owned by the desktop app";
    else {
      const claim = readClaim(t.path);
      if (claim && claim.by !== by) row.busy = "claimed by " + claim.by + " at " + claim.at;
      else if (inside(self, key)) row.busy = "this shell is in it";
      else if ([...sessions].some((d) => inside(d, key))) row.busy = "a Claude session worked here in the last hour";
      else if (procs.some((c) => c.includes(key + "/") || c.includes(key + '"') || c.endsWith(key))) row.busy = "a node process (dev server?) runs here";
    }
    if (!row.busy && t.head) row.merged = t.detached || (await isMergedInto(t.path, t.head));
  }
  // dirtiness is the slow check: run it for everything only when listing
  if (full) for (const r of rows) if (!r.busy && (await isDirty(r.path))) r.busy = "uncommitted or untracked changes";
  return rows;
}

/** detached trees first, then merged branches, then the longest-untouched */
function rank(rows) {
  return rows
    .filter((r) => !r.busy)
    .sort((a, b) => b.detached - a.detached || b.merged - a.merged || a.touched - b.touched);
}

async function resolveTarget(mainPath, target) {
  const t = String(target || "").trim();
  if (!t) throw new Error("say what to check out: a branch name, a PR number, dev, uat or main");
  if (["dev", "uat", "main"].includes(t)) return { kind: "detach", ref: "origin/" + t, label: t, fetch: t };
  const pr = /^#?(\d+)$/.exec(t);
  if (pr) {
    const n = pr[1];
    let info;
    try {
      const { stdout } = await run("gh", ["pr", "view", n, "--json", "number,headRefName,isCrossRepository,state,title"], {
        cwd: mainPath,
        timeout: 30000,
        windowsHide: true,
      });
      info = JSON.parse(stdout);
    } catch {
      throw new Error("could not read PR #" + n + " with the GitHub CLI");
    }
    if (info.isCrossRepository) return { kind: "pr-fork", branch: "pr-" + n, n, label: "PR #" + n + " (fork)", title: info.title };
    return { kind: "branch", branch: info.headRefName, label: "PR #" + n, title: info.title };
  }
  if (!/^[\w.\-\/]+$/.test(t) || t.startsWith("-") || t.includes("..")) throw new Error("that is not a branch name git would accept here");
  return { kind: "branch", branch: t, label: t };
}

/** put `target` into `tree`; returns a one-line description of what happened */
async function switchTree(tree, target) {
  try {
    if (target.kind === "detach") {
      await git(["fetch", "--quiet", "origin", target.fetch], tree).catch(() => {});
      await git(["switch", "--detach", target.ref], tree);
      return "detached at " + target.ref;
    }
    if (target.kind === "pr-fork") {
      await git(["fetch", "--quiet", "origin", "pull/" + target.n + "/head:" + target.branch], tree);
      await git(["switch", target.branch], tree);
      return "switched to " + target.branch;
    }
    const b = target.branch;
    await git(["fetch", "--quiet", "origin", b], tree).catch(() => {});
    if (await refExists(tree, "refs/heads/" + b)) {
      await git(["switch", b], tree);
      return "switched to " + b;
    }
    if (await refExists(tree, "refs/remotes/origin/" + b)) {
      await git(["switch", "-c", b, "--track", "origin/" + b], tree);
      return "switched to " + b + " (tracking origin/" + b + ")";
    }
    await git(["fetch", "--quiet", "origin", "main"], tree).catch(() => {});
    await git(["switch", "-c", b, "--no-track", "origin/main"], tree);
    return "created " + b + " from origin/main";
  } catch (e) {
    throw new Error(gitError(e));
  }
}

function slugFor(target) {
  const base = target.kind === "detach" ? target.label : target.kind === "pr-fork" ? "pr-" + target.n : target.branch.split("/").pop();
  return base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "tree";
}

async function addTree(mainPath, target) {
  const root = defaultWtRoot(mainPath);
  fs.mkdirSync(root, { recursive: true });
  let name = slugFor(target);
  let dest = path.join(root, name);
  for (let i = 2; fs.existsSync(dest); i++) dest = path.join(root, name + "-" + i);
  await git(["fetch", "--quiet", "origin", "main"], mainPath).catch(() => {});
  try {
    await git(["worktree", "add", "--detach", dest, "origin/main"], mainPath);
  } catch (e) {
    throw new Error(gitError(e));
  }
  return dest;
}

function copyEnv(mainPath, tree) {
  const s = (readConfig().setup || {})[path.basename(mainPath)] || {};
  const list = [...new Set([...(Array.isArray(s.copy) ? s.copy : []), ...DEFAULT_COPY])];
  const copied = [];
  for (const f of list) {
    if (typeof f !== "string" || path.isAbsolute(f) || f.split(/[\\/]/).includes("..")) continue;
    const from = path.join(mainPath, f);
    const to = path.join(tree, f);
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.copyFileSync(from, to);
      copied.push(f);
    } catch {
      // locked or unreadable
    }
  }
  return copied;
}

function install(tree, quiet) {
  return new Promise((resolve) => {
    const proc = spawn("pnpm install --frozen-lockfile --prefer-offline", {
      shell: true,
      cwd: tree,
      windowsHide: true,
      stdio: quiet ? "ignore" : ["ignore", "inherit", "inherit"],
    });
    proc.on("exit", (code) => resolve(code === 0));
    proc.on("error", () => resolve(false));
  });
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i > -1 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : null;
}

async function mainOf(repo) {
  const trees = await listWorktrees(repo);
  return trees[0].path;
}

async function claim(args) {
  const json = args.includes("--json");
  const noInstall = args.includes("--no-install");
  const by = flagValue(args, "--by") || "agent@" + os.hostname() + ":" + process.ppid;
  const repo = path.resolve(flagValue(args, "--repo") || process.cwd());
  const target = args.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--repo", "--by"].includes(args[i - 1])));
  const log = (s) => (json ? process.stderr : process.stdout).write(s + "\n");

  const mainPath = await mainOf(repo);
  const want = await resolveTarget(mainPath, target);
  const trees = await listWorktrees(mainPath);

  let tree = null;
  let how = null;
  if (want.kind !== "detach") {
    const holder = trees.find((t) => t.branch === want.branch);
    if (holder) {
      tree = holder.path;
      how = want.branch + " is already checked out here";
    }
  }
  if (!tree) {
    const rows = await survey(mainPath, { by });
    for (const r of rank(rows)) {
      if (await isDirty(r.path)) continue;
      tree = r.path;
      how = (r.detached ? "reused an idle detached tree; " : r.merged ? "reused a tree whose branch is merged; " : "reused an idle tree; ") +
        (await switchTree(tree, want));
      break;
    }
  }
  if (!tree) {
    tree = await addTree(mainPath, want);
    how = "no idle tree, added one; " + (await switchTree(tree, want));
  }
  writeClaim(tree, by, want.kind === "detach" ? want.label : want.branch);

  const copied = copyEnv(mainPath, tree);
  let installed = "skipped: lockfile unchanged";
  if (!fs.existsSync(path.join(tree, "pnpm-lock.yaml"))) installed = "skipped: no pnpm-lock.yaml";
  else if (!lockfileCurrent(tree)) {
    if (noInstall) installed = "needed, not run (--no-install)";
    else {
      log("installing in " + tree + " (pnpm-lock.yaml differs from node_modules)…");
      installed = (await install(tree, json)) ? "ran: lockfile had changed" : "FAILED: run pnpm install there";
    }
  }

  const result = { path: tree, target: want.label, how, install: installed, copied, claimedBy: by };
  if (json) process.stdout.write(JSON.stringify(result) + "\n");
  else {
    log("path     " + tree);
    log("target   " + want.label + (want.title ? " — " + want.title : ""));
    log("how      " + how);
    log("install  " + installed);
    if (copied.length) log("copied   " + copied.join(", "));
    log("release  gg release \"" + tree + "\"   (or it expires in " + CLAIM_HOURS + "h)");
  }
  return installed.startsWith("FAILED") ? 1 : 0;
}

async function release(args) {
  const tree = path.resolve(args.find((a) => !a.startsWith("--")) || process.cwd());
  const file = claimPath(tree);
  if (file && fs.existsSync(file)) {
    fs.unlinkSync(file);
    console.log("released " + tree);
  } else console.log("no claim on " + tree);
  return 0;
}

async function trees(args) {
  const repo = path.resolve(flagValue(args, "--repo") || process.cwd());
  const mainPath = await mainOf(repo);
  const rows = await survey(mainPath, { full: true });
  const json = args.includes("--json");
  if (json) {
    process.stdout.write(JSON.stringify(rows.map(({ path: p, branch, detached, busy, merged }) => ({ path: p, branch, detached, busy, merged }))) + "\n");
    return 0;
  }
  const idle = rows.filter((r) => !r.busy).length;
  for (const r of rows) {
    const what = r.detached ? "(detached)" : r.branch || "?";
    const tag = r.busy ? "busy  " + r.busy : "IDLE" + (r.merged ? "  merged" : "");
    console.log(r.path.padEnd(60) + " " + what.padEnd(44) + " " + tag);
  }
  console.log("\n" + idle + " idle of " + rows.length + "; new trees go under " + defaultWtRoot(mainPath));
  return 0;
}

export async function cli(sub, args) {
  try {
    if (sub === "claim") return await claim(args);
    if (sub === "release") return await release(args);
    if (sub === "trees") return await trees(args);
    console.error("unknown command " + sub);
    return 2;
  } catch (e) {
    console.error("gg " + sub + ": " + String(e.message || e));
    return 1;
  }
}

// run directly: node gg-claim.mjs claim <target>
if (process.argv[1] && norm(process.argv[1]) === norm(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"))) {
  process.exit(await cli(process.argv[2], process.argv.slice(3)));
}
