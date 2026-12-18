#!/usr/bin/env node
/**
 * git-graph — serves a commit graph for the repo you run it in.
 *
 *   node git-graph.mjs            # current directory
 *   node git-graph.mjs ../other   # another repo
 *   node git-graph.mjs --port 8080
 *
 * Binds to 127.0.0.1 only. Runs a fixed set of read-only git commands
 * (rev-parse, remote get-url, log) plus `git fetch --prune` when you press
 * the button. Never writes to the repo, never takes shell input from the page.
 */

import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import { execFile, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import path from "node:path";
import { lockfileCurrent, defaultWtRoot, backendOf, iterateOn, claimTree } from "./gg-claim.mjs";

/*
 * Commands for agents, not the server: `gg claim <branch | PR | dev | uat | main>`, `gg release`,
 * `gg trees`. They reuse an idle worktree instead of adding one; see gg-claim.mjs.
 */
if (["claim", "release", "trees", "iterate"].includes(process.argv[2])) {
  const { cli } = await import("./gg-claim.mjs");
  process.exit(await cli(process.argv[2], process.argv.slice(3)));
}

/*
 * Live reload. `gg` starts a small supervisor that watches this file and keeps the real server
 * (this same file, run with --child) current, so nobody has to stop and restart it:
 *   - only the page changed: the running server re-reads it and open tabs reload themselves,
 *     and warm dev servers keep running;
 *   - server code changed: the server shuts down cleanly (its dev servers with it) and starts
 *     again on the new code.
 * A file that does not parse yet — another session halfway through writing it — is ignored
 * until it does. Set GG_NO_SUPERVISE=1 to run a single process without any of this.
 */
const SELF = fileURLToPath(import.meta.url);
const IS_CHILD = process.argv.includes("--child") || process.env.GG_NO_SUPERVISE === "1";

function splitSelf(text) {
  const at = text.indexOf("\nconst HTML = ");
  if (at < 0) return { code: text, html: "" };
  const end = text.indexOf("\n", at + 1);
  return { code: text.slice(0, at) + text.slice(end), html: text.slice(at + 1, end) };
}
const digest = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);

if (!IS_CHILD) {
  let child = null;
  let swapping = false;
  let quitting = false;
  const first = splitSelf(fs.readFileSync(SELF, "utf8"));
  let codeHash = digest(first.code);
  let htmlHash = digest(first.html);

  const start = () => {
    child = spawn(process.execPath, [SELF, ...process.argv.slice(2), "--child"], {
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
    child.on("exit", (code) => {
      if (swapping || quitting) return;
      child = null;
      console.error("gg: the server stopped (exit " + code + "). It restarts on the next change to git-graph.mjs.");
    });
  };

  const restart = () => {
    if (!child) return start();
    swapping = true;
    const old = child;
    old.once("exit", () => {
      swapping = false;
      start();
    });
    try {
      old.send("shutdown"); // lets it stop its dev servers rather than orphaning them
    } catch {
      old.kill();
    }
    setTimeout(() => {
      try {
        old.kill();
      } catch {
        // already gone
      }
    }, 4000);
  };

  let timer = null;
  const onChange = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      let text;
      try {
        text = fs.readFileSync(SELF, "utf8");
      } catch {
        return;
      }
      const check = spawnSync(process.execPath, ["--check", SELF], { encoding: "utf8" });
      if (check.status !== 0) {
        console.error("gg: git-graph.mjs does not parse yet; still serving the previous version");
        return;
      }
      const parts = splitSelf(text);
      const c = digest(parts.code);
      const h = digest(parts.html);
      if (c !== codeHash) {
        codeHash = c;
        htmlHash = h;
        console.log("gg: server code changed — restarting on the new version");
        restart();
      } else if (h !== htmlHash) {
        htmlHash = h;
        console.log("gg: page changed — reloading open tabs");
        if (child) {
          try {
            child.send("reload-pages");
          } catch {
            // it is restarting; the new one serves the new page anyway
          }
        }
      }
    }, 350);
  };

  // watch the folder rather than the file: atomic writes replace the file under the watcher
  // gg-claim.mjs is imported by the server, so a change there needs a restart too
  const RELOAD = new Set([SELF, path.join(path.dirname(SELF), "gg-claim.mjs")]);
  fs.watch(path.dirname(SELF), (event, name) => {
    if (name && RELOAD.has(path.resolve(path.dirname(SELF), String(name)))) onChange();
  });

  process.on("SIGINT", () => {
    quitting = true;
    if (child) {
      try {
        child.send("shutdown");
      } catch {
        // Ctrl-C reached it directly
      }
    }
    setTimeout(() => process.exit(0), 700);
  });

  start();
  await new Promise(() => {}); // the supervisor never runs the server code below
}

const run = promisify(execFile);

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(name);
  return i > -1 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(flag("--port", 7345));
const COUNT = Number(flag("--count", 300));
const DEFAULT_TARGET = flag("--target", "origin/uat");
// In practice PRs here merge without a second reviewer, so "ready" means green CI and a clean
// merge into the integration branch; approvals are shown, not required. --require-approval
// restores the release flow's formal gate (an approval from someone other than the author).
const REQUIRE_APPROVAL = argv.includes("--require-approval");

// the first bare argument is the repo path; flag values are not bare arguments
const taken = new Set();
argv.forEach((a, i) => {
  if (a.startsWith("--")) {
    taken.add(i);
    if (argv[i + 1] && !argv[i + 1].startsWith("--")) taken.add(i + 1);
  }
});
const bare = argv.filter((a, i) => !taken.has(i));
const cwd = path.resolve(bare[0] || ".");
const extraPaths = bare.slice(1);

const HTML = "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />\n<title>Commit graph</title>\n\n<style>\n  *,\n  *::before,\n  *::after {\n    box-sizing: border-box;\n  }\n\n  :root {\n    --mono: ui-monospace, \"JetBrains Mono\", \"SF Mono\", SFMono-Regular, Menlo, Consolas, monospace;\n    --sans: system-ui, \"Segoe UI\", Roboto, \"Helvetica Neue\", Arial, sans-serif;\n\n    --paper: #eef0ec;\n    --surface: #fbfcfa;\n    --sunk: #e4e7e1;\n    --ink: #171a16;\n    --ink-2: #4d534b;\n    --ink-3: #838b7f;\n    --rule: #d3d8ce;\n    --rule-soft: #e2e6df;\n    --focus: #2f6fd0;\n    --head: #1f6f4f;\n    --tag: #8a6420;\n    --remote: #4d534b;\n\n    --l0: #3b7dd8;\n    --l1: #e07b39;\n    --l2: #2f9e6f;\n    --l3: #a45cd8;\n    --l4: #d84f6a;\n    --l5: #12a0ad;\n    --l6: #9b8b2f;\n    --l7: #d1568f;\n\n    --pitch: 38px;\n    --gutter: 80px;\n  }\n\n  @media (prefers-color-scheme: dark) {\n    :root {\n      --paper: #121513;\n      --surface: #1a1e1b;\n      --sunk: #0d100e;\n      --ink: #e7ebe5;\n      --ink-2: #a7afa3;\n      --ink-3: #767e73;\n      --rule: #2b312c;\n      --rule-soft: #21261f;\n      --focus: #6ea3f0;\n      --head: #5fc79a;\n      --tag: #d0a54f;\n      --remote: #a7afa3;\n\n      --l0: #6ea3f0;\n      --l1: #f09a5c;\n      --l2: #56c393;\n      --l3: #bd85e8;\n      --l4: #f0798e;\n      --l5: #3ec2ce;\n      --l6: #c1b055;\n      --l7: #ea7fac;\n    }\n  }\n\n  :root[data-theme=\"light\"] {\n    --paper: #eef0ec;\n    --surface: #fbfcfa;\n    --sunk: #e4e7e1;\n    --ink: #171a16;\n    --ink-2: #4d534b;\n    --ink-3: #838b7f;\n    --rule: #d3d8ce;\n    --rule-soft: #e2e6df;\n    --focus: #2f6fd0;\n    --head: #1f6f4f;\n    --tag: #8a6420;\n    --remote: #4d534b;\n    --l0: #3b7dd8;\n    --l1: #e07b39;\n    --l2: #2f9e6f;\n    --l3: #a45cd8;\n    --l4: #d84f6a;\n    --l5: #12a0ad;\n    --l6: #9b8b2f;\n    --l7: #d1568f;\n  }\n\n  :root[data-theme=\"dark\"] {\n    --paper: #121513;\n    --surface: #1a1e1b;\n    --sunk: #0d100e;\n    --ink: #e7ebe5;\n    --ink-2: #a7afa3;\n    --ink-3: #767e73;\n    --rule: #2b312c;\n    --rule-soft: #21261f;\n    --focus: #6ea3f0;\n    --head: #5fc79a;\n    --tag: #d0a54f;\n    --remote: #a7afa3;\n    --l0: #6ea3f0;\n    --l1: #f09a5c;\n    --l2: #56c393;\n    --l3: #bd85e8;\n    --l4: #f0798e;\n    --l5: #3ec2ce;\n    --l6: #c1b055;\n    --l7: #ea7fac;\n  }\n\n  body {\n    background: var(--paper);\n    color: var(--ink);\n    font-family: var(--sans);\n    font-size: 14px;\n    line-height: 1.45;\n    -webkit-font-smoothing: antialiased;\n  }\n\n  .shell {\n    /* the subject column is the content; a 1080px cap spent most of a wide\n       window on empty margins while messages truncated to \"Merg…\" */\n    max-width: 2000px;\n    margin: 0 auto;\n    padding: 28px clamp(16px, 2vw, 36px) 64px;\n    display: flex;\n    flex-direction: column;\n    gap: 18px;\n  }\n\n  /* ---- masthead ---- */\n\n  .masthead {\n    display: flex;\n    flex-wrap: wrap;\n    align-items: baseline;\n    gap: 8px 18px;\n    border-bottom: 1px solid var(--rule);\n    padding-bottom: 14px;\n  }\n\n  #repoPick {\n    font-family: var(--mono);\n    font-size: 13px;\n    font-weight: 600;\n    letter-spacing: 0.02em;\n    color: var(--ink);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    padding: 4px 8px;\n    max-width: 260px;\n  }\n\n  #repoPick:hover {\n    border-color: var(--ink-3);\n  }\n\n  .masthead h1 {\n    font-family: var(--mono);\n    font-size: 15px;\n    font-weight: 600;\n    letter-spacing: 0.06em;\n    text-transform: uppercase;\n    margin-right: auto;\n  }\n\n  .stat {\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n    letter-spacing: 0.04em;\n    font-variant-numeric: tabular-nums;\n  }\n\n  .stat b {\n    color: var(--ink-2);\n    font-weight: 500;\n  }\n\n  /* ---- controls ---- */\n\n  .toolbar {\n    position: sticky;\n    top: 0;\n    z-index: 4;\n    background: var(--paper);\n    padding: 10px 0;\n    border-bottom: 1px solid var(--rule-soft);\n    display: flex;\n    flex-wrap: wrap;\n    align-items: center;\n    gap: 8px;\n  }\n\n  input[type=\"search\"],\n  input[type=\"text\"],\n  textarea {\n    font-family: var(--mono);\n    font-size: 12px;\n    color: var(--ink);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    padding: 6px 9px;\n  }\n\n  input[type=\"search\"] {\n    flex: 1 1 200px;\n    min-width: 0;\n  }\n\n  input::placeholder,\n  textarea::placeholder {\n    color: var(--ink-3);\n  }\n\n  button {\n    font-family: var(--mono);\n    font-size: 11px;\n    letter-spacing: 0.05em;\n    color: var(--ink-2);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    padding: 6px 10px;\n    cursor: pointer;\n    text-transform: uppercase;\n  }\n\n  button:hover {\n    color: var(--ink);\n    border-color: var(--ink-3);\n  }\n\n  button[aria-pressed=\"true\"] {\n    background: var(--sunk);\n    color: var(--ink);\n  }\n\n  .chip-author {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    text-transform: none;\n    letter-spacing: 0;\n    font-size: 12px;\n  }\n\n  .chip-author i {\n    width: 7px;\n    height: 7px;\n    border-radius: 50%;\n    background: currentColor;\n    opacity: 0.55;\n  }\n\n  .chip-author[aria-pressed=\"false\"] {\n    color: var(--ink-3);\n    text-decoration: line-through;\n  }\n\n  :focus-visible {\n    outline: 2px solid var(--focus);\n    outline-offset: 2px;\n  }\n\n  /* ---- loader panel ---- */\n\n  .loader {\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 4px;\n    padding: 14px;\n    display: none;\n    flex-direction: column;\n    gap: 10px;\n  }\n\n  .loader[data-open=\"true\"] {\n    display: flex;\n  }\n\n  .loader p {\n    font-size: 12.5px;\n    color: var(--ink-2);\n    max-width: 66ch;\n  }\n\n  .steps {\n    list-style: none;\n    display: flex;\n    flex-direction: column;\n    gap: 14px;\n  }\n\n  .steps li {\n    display: flex;\n    gap: 10px;\n    align-items: flex-start;\n  }\n\n  .steps li > div {\n    display: flex;\n    flex-direction: column;\n    gap: 7px;\n    flex: 1;\n    min-width: 0;\n  }\n\n  .step-n {\n    font-family: var(--mono);\n    font-size: 10px;\n    font-weight: 600;\n    line-height: 17px;\n    width: 17px;\n    height: 17px;\n    text-align: center;\n    border-radius: 50%;\n    border: 1px solid var(--rule);\n    color: var(--ink-3);\n    flex: none;\n    margin-top: 1px;\n  }\n\n  button.primary {\n    background: var(--ink);\n    color: var(--paper);\n    border-color: var(--ink);\n  }\n\n  button.primary:hover {\n    background: var(--ink-2);\n    border-color: var(--ink-2);\n    color: var(--paper);\n  }\n\n  .hint {\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n  }\n\n  .hint[data-tone=\"bad\"] {\n    color: var(--l4);\n  }\n\n  /* the one control that writes to the repo — it never wears a status colour */\n  button.sync {\n    border-color: var(--ink-3);\n    color: var(--ink);\n  }\n\n  button.sync:disabled {\n    color: var(--ink-3);\n    border-color: var(--rule);\n    cursor: default;\n  }\n\n  button.sync:disabled:hover {\n    color: var(--ink-3);\n    border-color: var(--rule);\n  }\n\n  button.sync b {\n    font-weight: 600;\n    font-variant-numeric: tabular-nums;\n  }\n\n  .loader[data-drop=\"true\"] {\n    border-color: var(--focus);\n    border-style: dashed;\n  }\n\n  .cmd {\n    display: flex;\n    align-items: stretch;\n    gap: 0;\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    overflow: hidden;\n  }\n\n  .cmd code {\n    font-family: var(--mono);\n    font-size: 11.5px;\n    padding: 8px 10px;\n    background: var(--sunk);\n    color: var(--ink);\n    overflow-x: auto;\n    white-space: nowrap;\n    flex: 1;\n  }\n\n  .cmd button {\n    border: 0;\n    border-left: 1px solid var(--rule);\n    border-radius: 0;\n  }\n\n  .loader textarea {\n    width: 100%;\n    min-height: 110px;\n    resize: vertical;\n  }\n\n  .loader-row {\n    display: flex;\n    flex-wrap: wrap;\n    gap: 8px;\n    align-items: center;\n  }\n\n  .saved {\n    display: flex;\n    flex-wrap: wrap;\n    gap: 6px;\n    align-items: center;\n  }\n\n  .saved .label {\n    font-family: var(--mono);\n    font-size: 10.5px;\n    letter-spacing: 0.08em;\n    text-transform: uppercase;\n    color: var(--ink-3);\n  }\n\n  .saved button span {\n    color: var(--ink-3);\n    margin-left: 6px;\n  }\n\n  /* ---- graph ---- */\n\n  .graphwrap {\n    position: relative;\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 4px;\n    overflow: hidden;\n  }\n\n  #rails {\n    position: absolute;\n    top: 0;\n    left: 0;\n    pointer-events: none;\n  }\n\n  #rows {\n    padding-left: var(--gutter);\n  }\n\n  .row {\n    height: var(--pitch);\n    display: grid;\n    grid-template-columns: minmax(0, 1fr) auto auto;\n    align-items: center;\n    gap: 16px;\n    padding-right: 16px;\n    border-top: 1px solid transparent; /* keeps the pitch; only checkpoints draw a line */\n    cursor: pointer;\n    transition: opacity 0.12s ease, background-color 0.12s ease;\n  }\n\n  .row:first-child {\n    border-top: 0;\n  }\n\n  .row:hover {\n    background: var(--sunk);\n  }\n\n  /* a checkpoint tip is ruled in its own colour, so the release line reads across the page */\n  .row[data-checkpoint] {\n    border-top: 1px solid var(--cp);\n  }\n\n  .stages {\n    display: flex;\n    align-items: center;\n    gap: 5px;\n  }\n\n  .stages i {\n    width: 7px;\n    height: 7px;\n    border-radius: 50%;\n    border: 1.5px solid var(--cp);\n    opacity: 0.45;\n  }\n\n  .stages i[data-on=\"true\"] {\n    background: var(--cp);\n    opacity: 1;\n  }\n\n  .cpChips {\n    display: inline-flex;\n    flex-wrap: wrap;\n    gap: 6px;\n  }\n\n  button.cpChip,\n  span.cpChip {\n    font-family: var(--mono);\n    font-size: 11px;\n    letter-spacing: 0.02em;\n    text-transform: none;\n    color: var(--ink);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-left: 3px solid var(--cp);\n    border-radius: 3px;\n    padding: 3px 8px;\n    font-variant-numeric: tabular-nums;\n  }\n\n  span.cpChip[data-off=\"true\"] {\n    color: var(--ink-3);\n    border-left-style: dashed;\n  }\n\n  .ref[data-kind=\"checkpoint\"] {\n    --pill: var(--cp);\n    font-weight: 600;\n    background: color-mix(in srgb, var(--cp) 20%, transparent);\n  }\n\n  .row[data-sel=\"true\"] {\n    background: var(--sunk);\n  }\n\n  .row[data-dim=\"true\"] {\n    opacity: 0.24;\n  }\n\n  .subject {\n    display: flex;\n    align-items: center;\n    gap: 7px;\n    min-width: 0;\n  }\n\n  #rows[data-focus=\"on\"] .row[data-mine=\"false\"] .msg {\n    color: var(--ink-2);\n  }\n\n  #rows[data-focus=\"on\"] .row[data-mine=\"true\"] .msg {\n    font-weight: 500;\n  }\n\n  .msg {\n    min-width: 0;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n  }\n\n  .msg em {\n    font-style: normal;\n    color: var(--ink-3);\n  }\n\n  .refs {\n    display: flex;\n    align-items: center;\n    gap: 5px;\n    margin-left: auto;\n    padding-left: 10px;\n    flex: none;\n  }\n\n  .ref {\n    --pill: var(--ink-3);\n    display: inline-flex;\n    align-items: center;\n    gap: 4px;\n    font-family: var(--mono);\n    font-size: 11px;\n    letter-spacing: 0.01em;\n    padding: 2px 7px;\n    border-radius: 5px;\n    border: 0;\n    white-space: nowrap;\n    color: color-mix(in srgb, var(--pill) 82%, var(--ink));\n    background: color-mix(in srgb, var(--pill) 13%, transparent);\n  }\n\n  .ref svg {\n    width: 9px;\n    height: 9px;\n    flex: none;\n  }\n\n  /* where you are is a state: same tint, heavier type, never a fill */\n  .ref[data-kind=\"head\"] {\n    font-weight: 600;\n    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--pill) 45%, transparent);\n  }\n\n  .ref[data-kind=\"tag\"] {\n    --pill: var(--tag);\n  }\n\n  /* who, when and which commit read as one byline, the way a sentence ends with its source */\n  .byline {\n    display: flex;\n    align-items: baseline;\n    justify-content: flex-end;\n    gap: 7px;\n    white-space: nowrap;\n    font-size: 12px;\n    color: var(--ink-3);\n    font-variant-numeric: tabular-nums;\n  }\n\n  .byline .sha {\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n    opacity: 0.85;\n  }\n\n  .byline .who {\n    color: var(--ink-2);\n  }\n\n  .byline .who[data-me=\"true\"] {\n    color: var(--ink);\n    font-weight: 600;\n  }\n\n  .legend {\n    display: flex;\n    flex-wrap: wrap;\n    gap: 6px 20px;\n    font-family: var(--mono);\n    font-size: 10.5px;\n    letter-spacing: 0.05em;\n    text-transform: uppercase;\n    color: var(--ink-3);\n  }\n\n  .legend span {\n    display: inline-flex;\n    align-items: center;\n    gap: 7px;\n  }\n\n  /* ---- worktrees ---- */\n\n  .twRail {\n    width: 9px;\n    height: 9px;\n    border-radius: 2px;\n    border: 2px solid var(--ink-3);\n    flex: none;\n    margin-left: 2px;\n  }\n\n  .twRow {\n    display: grid;\n    grid-template-columns: minmax(0, 1fr) auto auto;\n    align-items: center;\n    gap: 10px;\n    padding: 5px 12px;\n    font-size: 12.5px;\n  }\n\n  .twRow:hover {\n    background: var(--sunk);\n  }\n\n  .twWhere {\n    display: flex;\n    align-items: baseline;\n    gap: 8px;\n    min-width: 0;\n  }\n\n  .twName {\n    font-family: var(--mono);\n    font-size: 12px;\n    color: var(--ink);\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n  }\n\n  .twRow[data-current=\"true\"] .twName {\n    font-weight: 600;\n  }\n\n  .twBranch {\n    font-family: var(--mono);\n    font-size: 10.5px;\n    color: var(--ink-3);\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n  }\n\n  .twTag {\n    font-family: var(--mono);\n    font-size: 9.5px;\n    letter-spacing: 0.06em;\n    text-transform: uppercase;\n    color: var(--ink-3);\n    border: 1px solid var(--rule);\n    border-radius: 9px;\n    padding: 1px 6px;\n    white-space: nowrap;\n  }\n\n  .twRow[data-running=\"true\"] .twTag {\n    color: var(--l2);\n    border-color: currentColor;\n  }\n\n  .twTag[data-tone=\"warn\"] {\n    color: var(--l1);\n    border-color: currentColor;\n  }\n\n  .twTag[data-tone=\"live\"] {\n    color: var(--l2);\n    border-color: currentColor;\n  }\n\n  .twTag[data-tone=\"warm\"] {\n    color: var(--ink-2);\n    border-style: dashed;\n  }\n\n  .twMeta {\n    display: inline-flex;\n    align-items: baseline;\n    gap: 5px;\n    flex-shrink: 0;\n  }\n\n  .twChip {\n    font-family: var(--mono);\n    font-size: 10.5px;\n    color: var(--ink-3);\n    white-space: nowrap;\n    text-decoration: none;\n  }\n\n  a.twChip:hover {\n    color: var(--ink);\n    text-decoration: underline;\n  }\n\n  .twChip[data-tone=\"live\"] {\n    color: var(--l2);\n  }\n\n  .twChip[data-tone=\"warn\"] {\n    color: var(--l1);\n  }\n\n  .twChip[data-tone=\"turn\"] {\n    color: var(--l0);\n  }\n\n  .twChip[data-tone=\"done\"] {\n    color: var(--l3);\n  }\n\n  .twAgent[data-tone=\"live\"] {\n    animation: twPulse 1.6s ease-in-out infinite;\n  }\n\n  @keyframes twPulse {\n    50% {\n      opacity: 0.45;\n    }\n  }\n\n  @media (prefers-reduced-motion: reduce) {\n    .twAgent[data-tone=\"live\"] {\n      animation: none;\n    }\n  }\n\n  .twActions .twClean,\n  .twTools .twClean {\n    color: var(--l3);\n  }\n\n  .twTools .twClean {\n    font-family: var(--mono);\n    font-size: 11px;\n    padding: 4px 9px;\n  }\n\n  .twTools .twClean.twArmed {\n    color: var(--l4);\n    border-color: currentColor;\n  }\n\n  .twTools #twRecheck {\n    color: var(--ink-3);\n  }\n\n  .twTools {\n    display: flex;\n    flex-wrap: wrap;\n    align-items: center;\n    gap: 10px 20px;\n    padding: 10px 12px;\n    border-top: 1px solid var(--rule-soft);\n  }\n\n  .twForm {\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n  }\n\n  .twForm input[type=\"text\"] {\n    font-family: var(--mono);\n    font-size: 12px;\n    color: var(--ink);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    padding: 4px 7px;\n    width: 160px;\n  }\n\n  .twForm #twPrNumber {\n    width: 70px;\n  }\n\n  .twPrefix {\n    font-family: var(--mono);\n    font-size: 12px;\n    color: var(--ink-3);\n  }\n\n  .twCheck {\n    display: inline-flex;\n    align-items: center;\n    gap: 4px;\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-2);\n  }\n\n  .twForm button {\n    font-family: var(--mono);\n    font-size: 11px;\n    letter-spacing: 0.02em;\n    text-transform: none;\n    padding: 4px 9px;\n  }\n\n  .twActions .twRemove {\n    color: var(--ink-3);\n  }\n\n  /* the second click is the confirmation, so the armed state has to look unlike the first */\n  .twActions .twRemove.twArmed {\n    color: var(--l4);\n    border-color: currentColor;\n  }\n\n  .twActions {\n    display: flex;\n    align-items: center;\n    gap: 6px;\n  }\n\n  .twActions button,\n  .twActions a {\n    font-family: var(--mono);\n    font-size: 10.5px;\n    letter-spacing: 0.04em;\n    text-transform: none;\n    padding: 3px 8px;\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    background: var(--surface);\n    color: var(--ink-2);\n    text-decoration: none;\n    white-space: nowrap;\n  }\n\n  .twActions a:hover,\n  .twActions button:hover {\n    color: var(--ink);\n    border-color: var(--ink-3);\n  }\n\n  .twLog {\n    grid-column: 1 / -1;\n    font-family: var(--mono);\n    font-size: 10.5px;\n    line-height: 1.5;\n    color: var(--ink-3);\n    background: var(--sunk);\n    border-radius: 3px;\n    padding: 6px 8px;\n    margin-top: 2px;\n    white-space: pre-wrap;\n    max-height: 90px;\n    overflow-y: auto;\n  }\n\n  /* ---- working tree ---- */\n\n  .wt {\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 4px;\n    overflow: hidden;\n  }\n\n  .wtHead {\n    width: 100%;\n    display: flex;\n    align-items: center;\n    gap: 10px;\n    padding: 0 12px;\n    height: var(--pitch);\n    background: none;\n    border: 0;\n    border-radius: 0;\n    text-transform: none;\n    letter-spacing: 0;\n    cursor: pointer;\n  }\n\n  .wtHead:hover {\n    background: var(--sunk);\n    border-color: transparent;\n  }\n\n  /* the dashed stub says: this sits above HEAD, not yet on the line */\n  .wtRail {\n    width: 9px;\n    height: 9px;\n    border-radius: 50%;\n    border: 2px dashed var(--ink-3);\n    flex: none;\n    margin-left: 2px;\n  }\n\n  .wtTitle {\n    font-family: var(--sans);\n    font-size: 13px;\n    color: var(--ink);\n  }\n\n  .wtSummary {\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n    font-variant-numeric: tabular-nums;\n    display: flex;\n    gap: 9px;\n    margin-right: auto;\n  }\n\n  .wtSummary .add {\n    color: var(--l2);\n  }\n\n  .wtSummary .del {\n    color: var(--l4);\n  }\n\n  .wtChevron {\n    font-family: var(--mono);\n    font-size: 10px;\n    color: var(--ink-3);\n    transition: transform 0.14s ease;\n  }\n\n  .wtHead[aria-expanded=\"true\"] .wtChevron {\n    transform: rotate(180deg);\n  }\n\n  .wtBody {\n    border-top: 1px solid var(--rule-soft);\n    max-height: 340px;\n    overflow-y: auto;\n    padding-bottom: 4px;\n  }\n\n  .wtGroup {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    padding: 9px 12px 5px;\n    font-family: var(--mono);\n    font-size: 10px;\n    letter-spacing: 0.08em;\n    text-transform: uppercase;\n    color: var(--ink-3);\n  }\n\n  .wtGroup b {\n    color: var(--ink-2);\n    font-weight: 500;\n    font-variant-numeric: tabular-nums;\n  }\n\n  .wtFile {\n    display: grid;\n    grid-template-columns: 16px minmax(0, 1fr) auto;\n    align-items: center;\n    gap: 10px;\n    padding: 3px 12px;\n    font-size: 12.5px;\n  }\n\n  .wtFile:hover {\n    background: var(--sunk);\n  }\n\n  .wtCode {\n    font-family: var(--mono);\n    font-size: 11px;\n    font-weight: 600;\n    text-align: center;\n  }\n\n  /* the folder is what gets truncated; the filename always stays whole */\n  .wtName {\n    display: flex;\n    min-width: 0;\n    white-space: nowrap;\n  }\n\n  .wtName i {\n    font-style: normal;\n    color: var(--ink-3);\n    direction: rtl;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    flex: 0 1 auto;\n    min-width: 0;\n  }\n\n  .wtName span {\n    flex: none;\n  }\n\n  .wtLines {\n    font-family: var(--mono);\n    font-size: 10.5px;\n    font-variant-numeric: tabular-nums;\n    color: var(--ink-3);\n    display: flex;\n    gap: 7px;\n  }\n\n  .wtLines .add {\n    color: var(--l2);\n  }\n\n  .wtLines .del {\n    color: var(--l4);\n  }\n\n  [data-code=\"M\"] {\n    color: var(--l6);\n  }\n\n  [data-code=\"A\"],\n  [data-code=\"?\"] {\n    color: var(--l2);\n  }\n\n  [data-code=\"D\"] {\n    color: var(--l4);\n  }\n\n  [data-code=\"R\"],\n  [data-code=\"C\"] {\n    color: var(--l3);\n  }\n\n  [data-code=\"!\"] {\n    color: var(--l4);\n    font-weight: 700;\n  }\n\n  .themeBtn {\n    padding: 5px 7px;\n    line-height: 0;\n    color: var(--ink-3);\n  }\n\n  .themeBtn svg {\n    width: 14px;\n    height: 14px;\n  }\n\n  .themeBtn:hover {\n    color: var(--ink);\n  }\n\n  /* ---- branch switcher ---- */\n\n  button.branchChip {\n    font-family: var(--mono);\n    font-size: 13px;\n    font-weight: 600;\n    letter-spacing: 0.02em;\n    color: var(--ink);\n    background: none;\n    border: 1px solid transparent;\n    border-radius: 3px;\n    padding: 3px 7px;\n    text-transform: none;\n    display: inline-flex;\n    align-items: center;\n    gap: 6px;\n    max-width: 320px;\n  }\n\n  button.branchChip:hover {\n    border-color: var(--rule);\n    background: var(--surface);\n  }\n\n  button.branchChip svg {\n    width: 12px;\n    height: 12px;\n    color: var(--ink-3);\n    flex: none;\n  }\n\n  button.branchChip span {\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n  }\n\n  #brFilter {\n    width: 100%;\n    font-size: 13px;\n  }\n\n  .brRow {\n    width: 100%;\n    display: grid;\n    grid-template-columns: 14px minmax(0, 1fr) auto;\n    align-items: center;\n    gap: 9px;\n    padding: 7px 12px;\n    background: none;\n    border: 0;\n    border-radius: 0;\n    text-transform: none;\n    letter-spacing: 0;\n    font-family: var(--mono);\n    font-size: 12.5px;\n    color: var(--ink);\n    text-align: left;\n    cursor: pointer;\n  }\n\n  .brRow:hover,\n  .brRow[data-active=\"true\"] {\n    background: var(--sunk);\n    border-color: transparent;\n  }\n\n  .brRow:disabled {\n    cursor: default;\n    color: var(--ink-3);\n  }\n\n  .brRow svg {\n    width: 12px;\n    height: 12px;\n    color: var(--ink-3);\n    flex: none;\n  }\n\n  .brRow[data-current=\"true\"] svg {\n    color: var(--head);\n  }\n\n  .brRow b {\n    font-weight: 500;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n  }\n\n  .brNote {\n    font-family: var(--mono);\n    font-size: 10px;\n    letter-spacing: 0.04em;\n    text-transform: uppercase;\n    color: var(--ink-3);\n    white-space: nowrap;\n  }\n\n  .brNote[data-tone=\"held\"] {\n    color: var(--l1);\n  }\n\n  .brNote[data-tone=\"new\"] {\n    color: var(--l2);\n  }\n\n  /* ---- release view ---- */\n\n  :root {\n    --st-fail-fg: #b3261e; --st-fail-bg: #fbe9e7;\n    --st-warn-fg: #7a4f00; --st-warn-bg: #fbf0d9;\n    --st-ok-fg: #1d6b46; --st-ok-bg: #e3f2ea;\n    --st-info-fg: #3d4a5c; --st-info-bg: #e8edf3;\n    --act-fg: #1f55a8; --act-bg: #e6eefb;\n    --cp-dev-fg: #2f6fd0; --cp-uat-fg: #a8551a; --cp-main-fg: #1d6b46;\n  }\n  @media (prefers-color-scheme: dark) {\n    :root:not([data-theme=\"light\"]) {\n      --st-fail-fg: #ff9b8f; --st-fail-bg: #3a1d1a;\n      --st-warn-fg: #f2c46b; --st-warn-bg: #33280f;\n      --st-ok-fg: #7ad3a3; --st-ok-bg: #15301f;\n      --st-info-fg: #b6c2d1; --st-info-bg: #222a33;\n      --act-fg: #9cc0ff; --act-bg: #1d2b44;\n      --cp-dev-fg: #7fb0f5; --cp-uat-fg: #f0a463; --cp-main-fg: #7ad3a3;\n    }\n  }\n  :root[data-theme=\"dark\"] {\n    --st-fail-fg: #ff9b8f; --st-fail-bg: #3a1d1a;\n    --st-warn-fg: #f2c46b; --st-warn-bg: #33280f;\n    --st-ok-fg: #7ad3a3; --st-ok-bg: #15301f;\n    --st-info-fg: #b6c2d1; --st-info-bg: #222a33;\n    --act-fg: #9cc0ff; --act-bg: #1d2b44;\n    --cp-dev-fg: #7fb0f5; --cp-uat-fg: #f0a463; --cp-main-fg: #7ad3a3;\n  }\n\n  .viewTabs {\n    display: inline-flex;\n    gap: 3px;\n    background: var(--sunk);\n    padding: 3px;\n    border-radius: 8px;\n  }\n  .viewTabs[hidden] { display: none; }\n  .viewTabs button {\n    font: 500 12.5px var(--sans);\n    letter-spacing: 0;\n    text-transform: none;\n    color: var(--ink-2);\n    background: transparent;\n    border: 0;\n    padding: 5px 12px;\n    border-radius: 6px;\n    cursor: pointer;\n  }\n  .viewTabs button[aria-selected=\"true\"] {\n    color: var(--ink);\n    background: var(--surface);\n    font-weight: 600;\n    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);\n  }\n\n  /* the graph's own furniture steps aside while the release view is up */\n  body[data-view=\"release\"] .loader,\n  body[data-view=\"release\"] .toolbar,\n  body[data-view=\"release\"] #tw,\n  body[data-view=\"release\"] #wt,\n  body[data-view=\"release\"] .graphwrap,\n  body[data-view=\"release\"] .legend,\n  body[data-view=\"release\"] #toggleLoader,\n  body[data-view=\"release\"] #statCommits,\n  body[data-view=\"release\"] #statSpan { display: none !important; }\n\n\n  /* ---- Changes: the default view; the Claude Code panel reads the same /api/changes ---- */\n  body[data-view=\"changes\"] .loader,\n  body[data-view=\"changes\"] .toolbar,\n  body[data-view=\"changes\"] #tw,\n  body[data-view=\"changes\"] #wt,\n  body[data-view=\"changes\"] .graphwrap,\n  body[data-view=\"changes\"] .legend,\n  body[data-view=\"changes\"] #toggleLoader,\n  body[data-view=\"changes\"] #statCommits,\n  body[data-view=\"changes\"] #statSpan,\n  body[data-view=\"worktrees\"] .loader,\n  body[data-view=\"worktrees\"] .toolbar,\n  body[data-view=\"worktrees\"] #wt,\n  body[data-view=\"worktrees\"] .graphwrap,\n  body[data-view=\"worktrees\"] .legend,\n  body[data-view=\"worktrees\"] #toggleLoader,\n  body[data-view=\"worktrees\"] #statCommits,\n  body[data-view=\"worktrees\"] #statSpan,\n  body[data-view=\"graph\"] #tw { display: none !important; }\n  body[data-view=\"worktrees\"] #twHead { display: none; }\n  body[data-view=\"worktrees\"] #twBody { max-height: none; overflow: visible; }\n\n  .ch { display: flex; flex-direction: column; gap: 14px; }\n  .ch[hidden] { display: none; }\n  .chBar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 14px; }\n  .chPort {\n    display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px;\n    background: var(--surface); border: 1px solid var(--rule); border-radius: 6px; padding: 7px 12px;\n  }\n  .chPort .lbl, .chGroup, .chHead span {\n    font: 500 11px/1.2 var(--mono); letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink-2);\n  }\n  .chPort b { font: 600 13px/1.2 var(--mono); color: var(--ink); }\n  .chLoad { display: flex; gap: 6px; margin-left: auto; }\n  .chLoad input {\n    font: 13px/1.2 var(--mono); width: 190px; padding: 6px 9px; border: 1px solid var(--rule);\n    border-radius: 4px; background: var(--surface); color: var(--ink);\n  }\n  .chMsg { font-size: 13px; color: var(--ink-2); min-height: 18px; }\n  .chMsg[data-tone=\"bad\"] { color: var(--l4); }\n\n  .chTable { background: var(--surface); border: 1px solid var(--rule); border-radius: 8px; overflow: hidden; }\n  .chHead, .chRow {\n    display: grid;\n    grid-template-columns: 14px minmax(220px, 2.4fr) minmax(96px, 0.8fr) minmax(92px, 0.7fr) minmax(130px, 1fr) 112px minmax(120px, auto);\n    gap: 0 14px; align-items: center; padding: 0 14px;\n  }\n  .chHead { padding-top: 10px; padding-bottom: 10px; border-bottom: 1px solid var(--rule); }\n  .chGroup { padding: 16px 14px 6px 42px; display: flex; gap: 10px; align-items: center; }\n  .chGroup button { font: inherit; letter-spacing: inherit; text-transform: none; color: var(--focus); background: none; border: 0; cursor: pointer; padding: 0; }\n  .chRow { padding-top: 11px; padding-bottom: 11px; border-top: 1px solid var(--rule-soft); font-size: 13px; color: var(--ink); }\n  .chRow[data-live=\"true\"] { background: color-mix(in srgb, var(--l0) 7%, transparent); }\n  .chState { width: 9px; height: 9px; border-radius: 50%; border: 1.5px solid var(--ink-3); box-sizing: border-box; }\n  .chState[data-s=\"live\"] { background: var(--l0); border-color: var(--l0); }\n  .chState[data-s=\"work\"] { background: var(--l2); border-color: var(--l2); }\n  .chName { display: flex; flex-direction: column; gap: 3px; min-width: 0; }\n  .chName strong { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .chName small { font: 11px/1.3 var(--mono); color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .chChip {\n    font: 11px/1.4 var(--mono); padding: 1px 7px; border-radius: 3px; border: 1px solid var(--rule);\n    color: var(--ink-2); background: var(--sunk); white-space: nowrap; display: inline-block;\n  }\n  .chChip[data-tone=\"live\"] { color: var(--l0); border-color: color-mix(in srgb, var(--l0) 45%, transparent); background: color-mix(in srgb, var(--l0) 12%, transparent); }\n  .chChip[data-tone=\"prod\"] { color: var(--l4); border-color: color-mix(in srgb, var(--l4) 45%, transparent); background: color-mix(in srgb, var(--l4) 12%, transparent); }\n  .chSel {\n    font: 12px/1.2 var(--mono); padding: 3px 6px; border-radius: 4px; border: 1px solid var(--rule);\n    background: var(--surface); color: var(--ink); max-width: 100%;\n  }\n  .chSel[data-tone=\"prod\"] { color: var(--l4); border-color: color-mix(in srgb, var(--l4) 55%, transparent); background: color-mix(in srgb, var(--l4) 10%, var(--surface)); }\n  .chPr { font: 12px/1.35 var(--mono); color: var(--ink-2); display: flex; flex-direction: column; gap: 2px; min-width: 0; }\n  .chPr a { color: var(--ink); text-decoration: none; }\n  .chPr a:hover { text-decoration: underline; }\n  .chPr [data-c=\"pass\"] { color: var(--l2); }\n  .chPr [data-c=\"fail\"] { color: var(--l4); }\n  .chPr [data-c=\"pending\"] { color: var(--l1); }\n  .chDots { display: flex; gap: 5px; align-items: center; }\n  .chDots i { width: 8px; height: 8px; border-radius: 50%; border: 1.5px solid var(--ink-3); box-sizing: border-box; display: inline-block; }\n  .chDots i[data-on=\"true\"] { background: var(--l0); border-color: var(--l0); }\n  .chAct { display: flex; justify-content: flex-end; gap: 6px; }\n  .chAct button, .chAct a, .chLoad button, .chBar > button {\n    font: 12px/1.2 var(--mono); padding: 6px 10px; border-radius: 4px; border: 1px solid var(--rule);\n    background: var(--surface); color: var(--ink); cursor: pointer; white-space: nowrap; text-decoration: none;\n  }\n  .chAct button:hover, .chLoad button:hover, .chBar > button:hover { border-color: var(--ink-3); }\n  .chAct button[data-primary=\"true\"] { background: var(--ink); color: var(--surface); border-color: var(--ink); }\n  .chAct button[data-armed=\"true\"] { background: var(--l4); color: #fff; border-color: var(--l4); }\n  .chAct button:disabled { opacity: 0.55; cursor: default; }\n  .chEmpty { padding: 14px 42px 18px; font-size: 13px; color: var(--ink-2); }\n  .chError { color: var(--l4); display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }\n  .chError button, .chGroup + .chEmpty button {\n    font: 12px/1.2 var(--mono); padding: 5px 10px; border-radius: 4px; border: 1px solid var(--rule);\n    background: var(--surface); color: var(--ink); cursor: pointer;\n  }\n  .chPort:empty { display: none; }\n  .chSkelBar {\n    display: block; height: 10px; border-radius: 3px; background: var(--rule-soft);\n    animation: chPulse 1.3s ease-in-out infinite;\n  }\n  .chPort .chSkelBar { width: 140px; }\n  .chSkel { pointer-events: none; }\n  .chSkel .chSkelBar:first-child { height: 9px; border-radius: 50%; }\n  @keyframes chPulse { 50% { opacity: 0.45; } }\n  @media (prefers-reduced-motion: reduce) { .chSkelBar { animation: none; } }\n  #chRefresh:disabled { opacity: 0.6; cursor: default; }\n\n  @media (max-width: 860px) {\n    .chHead { display: none; }\n    .chRow {\n      grid-template-columns: 14px minmax(0, 1fr) auto;\n      grid-template-areas: \"s n a\" \". o o\" \". p d\";\n      gap: 6px 10px;\n    }\n    .chRow > :nth-child(1) { grid-area: s; }\n    .chRow > :nth-child(2) { grid-area: n; }\n    .chRow > :nth-child(3) { grid-area: o; display: flex; gap: 8px; align-items: center; }\n    .chRow > :nth-child(4) { grid-area: o; justify-self: end; }\n    .chRow > :nth-child(5) { grid-area: p; }\n    .chRow > :nth-child(6) { grid-area: d; }\n    .chRow > :nth-child(7) { grid-area: a; }\n    .chGroup { padding-left: 38px; }\n    .chLoad { margin-left: 0; }\n  }\n\n  .release { display: flex; flex-direction: column; gap: 18px; }\n  .release[hidden] { display: none; }\n\n  .rlVerdict { display: flex; flex-direction: column; gap: 4px; }\n  .rlVerdict h2 { margin: 0; font: 600 24px/1.25 var(--sans); color: var(--ink); text-wrap: balance; }\n  .rlVerdict p { margin: 0; font-size: 14px; color: var(--ink-2); max-width: 820px; }\n\n  .rlPipe { display: grid; grid-template-columns: repeat(6, minmax(130px, 1fr)); gap: 8px; overflow-x: auto; }\n  .rlStation {\n    display: flex; flex-direction: column; gap: 4px; text-align: left;\n    background: var(--surface); border: 1px solid var(--rule-soft); border-radius: 10px;\n    padding: 11px 14px; text-transform: none; letter-spacing: 0; cursor: default;\n  }\n  .rlStation b { font: 600 10.5px var(--mono); letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-2); }\n  .rlStation strong { font: 600 22px var(--sans); color: var(--ink); font-variant-numeric: tabular-nums; }\n  .rlStation span { font-size: 12px; color: var(--ink-2); }\n  .rlStation[data-tone=\"warn\"] { background: var(--st-warn-bg); border-color: transparent; }\n  .rlStation[data-tone=\"warn\"] b, .rlStation[data-tone=\"warn\"] strong, .rlStation[data-tone=\"warn\"] span { color: var(--st-warn-fg); }\n  .rlStation[data-cp=\"dev\"] b { color: var(--cp-dev-fg); }\n  .rlStation[data-cp=\"uat\"] b { color: var(--cp-uat-fg); }\n  .rlStation[data-cp=\"main\"] b { color: var(--cp-main-fg); }\n\n  .rlBar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }\n  .rlMeta { font: 400 11.5px var(--mono); color: var(--ink-2); }\n  .rlMeta[data-tone=\"bad\"] { color: var(--st-fail-fg); }\n\n  .rlGroup { background: var(--surface); border-radius: 12px; padding: 6px 6px 8px; display: flex; flex-direction: column; gap: 1px; }\n  .rlGroupHead { display: flex; align-items: baseline; gap: 10px; padding: 10px 12px 6px; flex-wrap: wrap; }\n  .rlGroupHead h3 { margin: 0; font: 600 14.5px var(--sans); color: var(--ink); }\n  .rlGroupHead .n { font: 600 12px var(--mono); color: var(--ink-2); }\n  .rlGroupHead p { margin: 0; font-size: 12.5px; color: var(--ink-2); }\n\n  .rlRow {\n    display: grid; grid-template-columns: minmax(0, 1fr) auto minmax(150px, auto) minmax(150px, auto);\n    align-items: center; gap: 14px; padding: 4px 8px 4px 4px; border-radius: 9px;\n  }\n  .rlRow:hover, .rlRow[data-open=\"true\"] { background: var(--sunk); }\n  .rlRow[data-faded=\"true\"] { opacity: 0.72; }\n  .rlMain {\n    display: flex; flex-direction: column; gap: 1px; min-width: 0; text-align: left;\n    background: none; border: 0; padding: 6px 8px; border-radius: 7px; cursor: pointer;\n    text-transform: none; letter-spacing: 0;\n  }\n  .rlMain:hover { background: none; }\n  .rlMain .id { font: 500 12.5px var(--mono); color: var(--ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .rlMain .ttl { font-size: 12.5px; color: var(--ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }\n  .rlTags { display: flex; gap: 5px; flex-wrap: wrap; justify-content: flex-end; }\n  .rlTag { font: 500 11px/1 var(--sans); padding: 5px 8px; border-radius: 999px; white-space: nowrap; }\n  .rlTag[data-kind=\"fail\"] { color: var(--st-fail-fg); background: var(--st-fail-bg); }\n  .rlTag[data-kind=\"warn\"] { color: var(--st-warn-fg); background: var(--st-warn-bg); }\n  .rlTag[data-kind=\"ok\"] { color: var(--st-ok-fg); background: var(--st-ok-bg); }\n  .rlTag[data-kind=\"info\"] { color: var(--st-info-fg); background: var(--st-info-bg); }\n  .rlAct { display: flex; justify-content: flex-end; }\n  .rlAct a, .rlAct button, .rlCard .acts a, .rlCard .acts button, .rlMore {\n    font: 500 12px var(--sans); letter-spacing: 0; text-transform: none; text-decoration: none;\n    color: var(--act-fg); background: var(--act-bg); border: 0; padding: 6px 11px; border-radius: 7px;\n    cursor: pointer; white-space: nowrap;\n  }\n  .rlAct .wait { font-size: 12px; color: var(--ink-2); }\n  .rlBy { font: 400 11.5px var(--mono); color: var(--ink-2); text-align: right; white-space: nowrap; }\n  .rlMore { align-self: flex-start; margin: 6px 12px 2px; background: transparent; padding: 4px 0; }\n\n  .rlCard {\n    margin: 4px 6px 10px; border: 1px solid var(--rule); border-radius: 12px; background: var(--surface);\n    padding: 16px 20px; display: flex; flex-direction: column; gap: 12px; box-shadow: 0 2px 10px rgba(0, 0, 0, 0.06);\n  }\n  .rlCard .top { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; flex-wrap: wrap; }\n  .rlCard h4 { margin: 0; font: 600 15px var(--sans); color: var(--ink); }\n  .rlCard h4 span { font-weight: 400; color: var(--ink-2); margin-left: 6px; }\n  .rlCard .open { font-size: 12.5px; color: var(--st-ok-fg); font-weight: 500; }\n  .rlCard .where { font: 400 11.5px var(--mono); color: var(--ink-2); }\n  .rlGates { display: grid; grid-template-columns: 150px 108px minmax(0, 1fr); gap: 10px 14px; align-items: start; }\n  .rlGates .g { font-size: 13px; font-weight: 500; color: var(--ink); }\n  .rlGates .s { font: 600 10.5px/1 var(--mono); letter-spacing: 0.04em; padding: 5px 7px; border-radius: 5px; justify-self: start; }\n  .rlGates .s[data-s=\"READY\"] { color: var(--st-ok-fg); background: var(--st-ok-bg); }\n  .rlGates .s[data-s=\"BLOCKED\"] { color: var(--st-fail-fg); background: var(--st-fail-bg); }\n  .rlGates .s[data-s=\"WAITING\"] { color: var(--st-warn-fg); background: var(--st-warn-bg); }\n  .rlGates .s[data-s=\"UNKNOWN\"] { color: var(--st-info-fg); background: var(--st-info-bg); }\n  .rlGates .s[data-s=\"NOT REACHED\"] { color: var(--ink-2); padding-left: 0; }\n  .rlGates .t { font-size: 13px; color: var(--ink-2); }\n  .rlGates .t a { margin-left: 8px; font-size: 12.5px; }\n  .rlConf { border-top: 1px solid var(--rule-soft); padding-top: 12px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; color: var(--ink-2); }\n  .rlConf b { color: var(--ink); font-weight: 600; }\n  .rlConf code { font: 400 12px var(--mono); color: var(--ink); }\n  .rlCard .acts { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; border-top: 1px solid var(--rule-soft); padding-top: 12px; }\n  .rlCard .acts .note { font-size: 12.5px; color: var(--st-warn-fg); }\n  .rlCard .acts .btns { display: flex; gap: 8px; flex-wrap: wrap; }\n\n  @media (max-width: 760px) {\n    .rlRow { grid-template-columns: minmax(0, 1fr); }\n    .rlTags, .rlAct, .rlBy { justify-content: flex-start; text-align: left; padding-left: 8px; }\n    .rlGates { grid-template-columns: minmax(0, 1fr); }\n  }\n\n  .rlGroups { display: flex; flex-direction: column; gap: 12px; }\n  .rlRight { display: flex; align-items: center; gap: 12px; }\n\n  /* ---- folder picker ---- */\n\n  .scrim {\n    position: fixed;\n    inset: 0;\n    z-index: 30;\n    background: rgba(10, 12, 10, 0.42);\n    display: none;\n    align-items: center;\n    justify-content: center;\n    padding: 24px;\n  }\n\n  .scrim[data-open=\"true\"] {\n    display: flex;\n  }\n\n  .picker {\n    width: min(560px, 100%);\n    max-height: min(560px, 80vh);\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 5px;\n    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.28);\n    display: flex;\n    flex-direction: column;\n    overflow: hidden;\n  }\n\n  .picker-head {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    padding: 10px 12px;\n    border-bottom: 1px solid var(--rule-soft);\n  }\n\n  .picker-head button {\n    padding: 3px 9px;\n    line-height: 1.2;\n  }\n\n  .picker-path {\n    font-family: var(--mono);\n    font-size: 11.5px;\n    color: var(--ink-2);\n    direction: rtl;\n    text-align: left;\n    overflow: hidden;\n    text-overflow: ellipsis;\n    white-space: nowrap;\n    flex: 1;\n  }\n\n  .picker-list {\n    overflow-y: auto;\n    flex: 1;\n    padding: 4px 0;\n  }\n\n  .picker-row {\n    width: 100%;\n    display: flex;\n    align-items: center;\n    gap: 9px;\n    padding: 7px 12px;\n    background: none;\n    border: 0;\n    border-radius: 0;\n    text-transform: none;\n    letter-spacing: 0;\n    font-family: var(--sans);\n    font-size: 13px;\n    color: var(--ink);\n    text-align: left;\n    cursor: pointer;\n  }\n\n  .picker-row:hover {\n    background: var(--sunk);\n    border-color: transparent;\n  }\n\n  .picker-row svg {\n    width: 13px;\n    height: 13px;\n    flex: none;\n    color: var(--ink-3);\n  }\n\n  .picker-row[data-repo=\"true\"] svg {\n    color: var(--l2);\n  }\n\n  .picker-row .badge {\n    margin-left: auto;\n    font-family: var(--mono);\n    font-size: 9.5px;\n    letter-spacing: 0.06em;\n    text-transform: uppercase;\n    color: var(--l2);\n    border: 1px solid currentColor;\n    border-radius: 9px;\n    padding: 1px 6px;\n  }\n\n  .picker-foot {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    padding: 10px 12px;\n    border-top: 1px solid var(--rule-soft);\n  }\n\n  .picker-foot .hint {\n    flex: 1;\n    min-width: 0;\n  }\n\n  .picker-empty {\n    padding: 22px 14px;\n    font-family: var(--mono);\n    font-size: 11.5px;\n    color: var(--ink-3);\n    text-align: center;\n  }\n\n  /* ---- hover card ---- */\n\n  .card {\n    position: fixed;\n    z-index: 20;\n    width: min(440px, calc(100vw - 32px));\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 5px;\n    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.16);\n    padding: 12px 14px;\n    display: none;\n    flex-direction: column;\n    gap: 9px;\n  }\n\n  .card[data-open=\"true\"] {\n    display: flex;\n  }\n\n  .card-who {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n  }\n\n  .avatar {\n    width: 20px;\n    height: 20px;\n    border-radius: 50%;\n    display: grid;\n    place-items: center;\n    font-size: 9.5px;\n    font-weight: 600;\n    letter-spacing: 0.02em;\n    color: var(--surface);\n    flex: none;\n  }\n\n  .card-who b {\n    color: var(--ink);\n    font-weight: 600;\n  }\n\n  .card-subject {\n    font-size: 13.5px;\n    line-height: 1.4;\n    text-wrap: balance;\n  }\n\n  .card-body {\n    font-size: 12.5px;\n    line-height: 1.55;\n    color: var(--ink-2);\n    white-space: pre-wrap;\n    max-height: 190px;\n    overflow-y: auto;\n    border-left: 2px solid var(--rule);\n    padding-left: 10px;\n  }\n\n  .card-stat {\n    font-family: var(--mono);\n    font-size: 11px;\n    color: var(--ink-3);\n    font-variant-numeric: tabular-nums;\n    display: flex;\n    gap: 10px;\n  }\n\n  .card-stat .add {\n    color: var(--l2);\n  }\n\n  .card-stat .del {\n    color: var(--l4);\n  }\n\n  .card-foot {\n    display: flex;\n    align-items: center;\n    gap: 8px;\n    border-top: 1px solid var(--rule-soft);\n    padding-top: 9px;\n  }\n\n  .card-foot button,\n  .card-foot a {\n    font-family: var(--mono);\n    font-size: 11px;\n    letter-spacing: 0.03em;\n    text-transform: none;\n    display: inline-flex;\n    align-items: center;\n    gap: 5px;\n    color: var(--ink-2);\n    text-decoration: none;\n    background: var(--surface);\n    border: 1px solid var(--rule);\n    border-radius: 3px;\n    padding: 4px 8px;\n  }\n\n  .card-foot a:hover,\n  .card-foot button:hover {\n    color: var(--ink);\n    border-color: var(--ink-3);\n  }\n\n  .card-foot svg {\n    width: 11px;\n    height: 11px;\n  }\n\n  .empty {\n    padding: 40px 20px;\n    text-align: center;\n    color: var(--ink-3);\n    font-family: var(--mono);\n    font-size: 12px;\n  }\n\n  @media (max-width: 720px) {\n    .row {\n      grid-template-columns: minmax(0, 1fr) 72px;\n    }\n    .who,\n    .when {\n      display: none;\n    }\n  }\n\n  @media (prefers-reduced-motion: reduce) {\n    * {\n      transition: none !important;\n    }\n  }\n</style>\n<script>\n  // stamp the saved choice before first paint, so the page never flashes the other theme\n  try {\n    var t = localStorage.getItem(\"commit-graph.theme\");\n    if (t === \"light\" || t === \"dark\") document.documentElement.setAttribute(\"data-theme\", t);\n  } catch (e) {}\n</script>\n\n\n<div class=\"shell\">\n  <header class=\"masthead\">\n    <select id=\"repoPick\" hidden aria-label=\"Repository\"></select>\n    <div class=\"viewTabs\" id=\"viewTabs\" role=\"tablist\" aria-label=\"View\" hidden>\n      <button role=\"tab\" data-view=\"changes\" aria-selected=\"true\">Changes</button>\n      <button role=\"tab\" data-view=\"graph\" aria-selected=\"false\">History</button>\n      <button role=\"tab\" data-view=\"release\" aria-selected=\"false\">Release</button>\n      <button role=\"tab\" data-view=\"worktrees\" aria-selected=\"false\">Worktrees</button>\n    </div>\n    <h1 id=\"title\">Commit graph</h1>\n    <button class=\"branchChip\" id=\"branchChip\" hidden></button>\n    <span class=\"stat\" id=\"statWorktree\" hidden></span>\n    <span class=\"cpChips\" id=\"cpChips\"></span>\n    <span class=\"stat\" id=\"statCommits\"></span>\n    <span class=\"stat\" id=\"statSpan\"></span>\n    <button class=\"themeBtn\" id=\"theme\" title=\"Theme\"></button>\n    <button id=\"toggleLoader\" aria-expanded=\"false\">Load history</button>\n  </header>\n\n  <section class=\"ch\" id=\"changes\" hidden aria-label=\"Changes\">\n    <div class=\"chBar\">\n      <div class=\"chPort\" id=\"chPort\"></div>\n      <form class=\"chLoad\" id=\"chLoad\">\n        <label for=\"chTarget\" style=\"position: absolute; left: -9999px\">PR number or branch</label>\n        <input id=\"chTarget\" type=\"text\" placeholder=\"PR # or branch\" spellcheck=\"false\" autocomplete=\"off\" />\n        <button type=\"submit\">Load + preview</button>\n      </form>\n      <button id=\"chRefresh\" title=\"Read PRs and checks again\">Refresh</button>\n    </div>\n    <div class=\"chMsg\" id=\"chMsg\" role=\"status\"></div>\n    <div class=\"chTable\">\n      <div class=\"chHead\"><span></span><span>Change</span><span id=\"chHeadOn\">On :5173</span><span>Backend</span><span>PR</span><span>dev · uat · main</span><span></span></div>\n      <div id=\"chBody\"></div>\n    </div>\n    <div class=\"chMsg\" id=\"chMeta\"></div>\n  </section>\n\n  <section class=\"release\" id=\"release\" hidden aria-label=\"Release status\">\n    <div class=\"rlVerdict\"><h2 id=\"rlHeadline\">Release</h2><p id=\"rlDetail\"></p></div>\n    <div class=\"rlPipe\" id=\"rlPipe\"></div>\n    <div class=\"rlBar\">\n      <div class=\"viewTabs\" id=\"rlSeg\" role=\"tablist\" aria-label=\"Whose work\">\n        <button role=\"tab\" data-mode=\"mine\" aria-selected=\"true\">Mine</button>\n        <button role=\"tab\" data-mode=\"team\" aria-selected=\"false\">Team</button>\n      </div>\n      <div class=\"rlRight\">\n        <span class=\"rlMeta\" id=\"rlMeta\"></span>\n        <button id=\"rlFetch\">Fetch</button>\n      </div>\n    </div>\n    <div class=\"rlGroups\" id=\"rlGroups\"></div>\n  </section>\n\n  <section class=\"loader\" id=\"loader\" data-open=\"false\">\n    <ol class=\"steps\">\n      <li>\n        <span class=\"step-n\">1</span>\n        <div>\n          <p>Run this in any repo &mdash; it copies the history straight to your clipboard.</p>\n          <div class=\"cmd\">\n            <code id=\"cmdText\"></code>\n            <button id=\"copyCmd\">Copy</button>\n          </div>\n        </div>\n      </li>\n      <li>\n        <span class=\"step-n\">2</span>\n        <div>\n          <p>Come back and hit the button. Nothing leaves this page &mdash; history is stored in your browser only.</p>\n          <div class=\"loader-row\">\n            <button id=\"fromClipboard\" class=\"primary\">Read clipboard &amp; draw</button>\n            <span class=\"hint\" id=\"loadHint\">or paste / drop the output below</span>\n          </div>\n        </div>\n      </li>\n    </ol>\n\n    <textarea id=\"paste\" spellcheck=\"false\" placeholder=\"Paste here and it draws itself\"></textarea>\n    <div class=\"loader-row\">\n      <input type=\"text\" id=\"projName\" placeholder=\"Name (defaults to the checked-out branch)\" style=\"flex: 1 1 220px\" />\n      <button id=\"render\">Draw graph</button>\n    </div>\n    <div class=\"saved\" id=\"saved\"></div>\n  </section>\n\n  <div class=\"toolbar\">\n    <input type=\"search\" id=\"search\" placeholder=\"Filter by message, author, hash or ref\" />\n    <button id=\"refresh\" hidden>Fetch &amp; refresh</button>\n    <button id=\"auto\" aria-pressed=\"false\" hidden>Auto</button>\n    <button id=\"sync\" class=\"sync\" hidden></button>\n    <button id=\"push\" class=\"sync\" hidden></button>\n    <span class=\"hint\" id=\"liveHint\" hidden></span>\n    <div class=\"saved\" id=\"authors\"></div>\n  </div>\n\n<section class=\"wt\" id=\"tw\" hidden>\n  <button class=\"wtHead\" id=\"twHead\" aria-expanded=\"false\" aria-controls=\"twBody\">\n    <span class=\"twRail\"></span>\n    <span class=\"wtTitle\">Worktrees</span>\n    <span class=\"wtSummary\" id=\"twSummary\"></span>\n    <span class=\"wtChevron\">&#9662;</span>\n  </button>\n  <div class=\"twTools\" id=\"twTools\" hidden></div>\n  <div class=\"wtBody\" id=\"twBody\" hidden></div>\n</section>\n\n<section class=\"wt\" id=\"wt\" hidden>\n  <button class=\"wtHead\" id=\"wtHead\" aria-expanded=\"false\" aria-controls=\"wtBody\">\n    <span class=\"wtRail\"></span>\n    <span class=\"wtTitle\">Working tree</span>\n    <span class=\"wtSummary\" id=\"wtSummary\"></span>\n    <span class=\"wtChevron\" id=\"wtChevron\">&#9662;</span>\n  </button>\n  <div class=\"wtBody\" id=\"wtBody\" hidden></div>\n</section>\n\n  <div class=\"graphwrap\">\n    <svg id=\"rails\" aria-hidden=\"true\"></svg>\n    <div id=\"rows\"></div>\n  </div>\n\n  <div class=\"legend\">\n    <span><svg width=\"14\" height=\"14\"><circle cx=\"7\" cy=\"7\" r=\"4\" fill=\"var(--l0)\"></circle></svg> commit</span>\n    <span\n      ><svg width=\"14\" height=\"14\">\n        <circle cx=\"7\" cy=\"7\" r=\"4\" fill=\"var(--surface)\" stroke=\"var(--l0)\" stroke-width=\"2\"></circle></svg\n      > merge</span\n    >\n    <span\n      ><svg width=\"14\" height=\"14\">\n        <rect x=\"3.5\" y=\"3.5\" width=\"7\" height=\"7\" fill=\"var(--l0)\"></rect></svg\n      > root</span\n    >\n    <span>Hover for detail &middot; click to trace ancestry &middot; Esc clears</span>\n  </div>\n</div>\n\n<div class=\"scrim\" id=\"scrim\" data-open=\"false\">\n  <div class=\"picker\" role=\"dialog\" aria-modal=\"true\" aria-label=\"Choose a repository\">\n    <div class=\"picker-head\">\n      <button id=\"pickUp\" title=\"Parent folder\">↑</button>\n      <span class=\"picker-path\" id=\"pickPath\"></span>\n    </div>\n    <div class=\"picker-list\" id=\"pickList\"></div>\n    <div class=\"picker-foot\">\n      <span class=\"hint\" id=\"pickHint\">Folders with a git repo are listed first — click one to add it.</span>\n      <button id=\"pickAdd\" disabled>Add this folder</button>\n      <button id=\"pickCancel\">Cancel</button>\n    </div>\n  </div>\n</div>\n\n<div class=\"scrim\" id=\"brScrim\" data-open=\"false\">\n  <div class=\"picker\" role=\"dialog\" aria-modal=\"true\" aria-label=\"Switch branch\">\n    <div class=\"picker-head\">\n      <input type=\"text\" id=\"brFilter\" placeholder=\"Switch to branch…\" spellcheck=\"false\" autocomplete=\"off\" />\n    </div>\n    <div class=\"picker-list\" id=\"brList\"></div>\n    <div class=\"picker-foot\">\n      <span class=\"hint\" id=\"brHint\"></span>\n    </div>\n  </div>\n</div>\n\n<div class=\"card\" id=\"card\" data-open=\"false\">\n  <div class=\"card-who\"><span class=\"avatar\" id=\"cardAvatar\"></span><b id=\"cardAuthor\"></b><span id=\"cardWhen\"></span></div>\n  <div class=\"card-subject\" id=\"cardSubject\"></div>\n  <div class=\"card-body\" id=\"cardBody\"></div>\n  <div class=\"card-stat\" id=\"cardStat\"></div>\n  <div class=\"card-foot\">\n    <button id=\"cardHash\"></button>\n    <button id=\"cardIterate\" title=\"Find the PR that brought this commit in and check its branch out in an idle worktree\">Iterate on this</button>\n    <a id=\"cardLink\" target=\"_blank\" rel=\"noreferrer noopener\"></a>\n  </div>\n</div>\n\n<script>\n  (function () {\n    const SEED = \"\";\n    const SEED_NAME = \"\";\n    const STORE = \"commit-graph.projects.v1\";\n    const LANES = 8;\n    const PITCH = 38;\n    const LANE_W = 16; // the widest a lane gets; it shrinks when there are many\n    const PAD_X = 16;\n    const RAIL_MAX = 300; // hard ceiling for the whole rail gutter\n    let laneW = LANE_W;\n    let maxLaneSeen = 0;\n\n    // Fit the rails into a budget instead of letting lane count set the width.\n    function fitLanes(maxLane) {\n      const budget = Math.max(150, Math.min(RAIL_MAX, Math.round(window.innerWidth * 0.2)));\n      laneW = maxLane > 0 ? Math.max(6, Math.min(LANE_W, Math.floor((budget - PAD_X * 2) / maxLane))) : LANE_W;\n      return laneW;\n    }\n\n    // dots and corner radii follow the pitch, or they collide once lanes are tight\n    const dotR = () => (laneW >= 14 ? 3.8 : laneW >= 11 ? 3.2 : laneW >= 8 ? 2.7 : 2.2);\n    const cornerR = () => Math.max(3, Math.min(8, laneW - 2));\n\n    const GLYPH = {\n      branch:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.4\" stroke-linecap=\"round\"><line x1=\"6\" y1=\"3\" x2=\"6\" y2=\"15\"/><circle cx=\"18\" cy=\"6\" r=\"3\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><path d=\"M18 9a9 9 0 0 1-9 9\"/></svg>',\n      tag: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2.4\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M12.6 2.7 21 11a2 2 0 0 1 0 2.8l-7.2 7.2a2 2 0 0 1-2.8 0L2.7 12.6A2 2 0 0 1 2 11V4a2 2 0 0 1 2-2h7a2 2 0 0 1 1.6.7Z\"/><circle cx=\"7\" cy=\"7\" r=\"1.2\" fill=\"currentColor\"/></svg>',\n      copy: '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"9\" y=\"9\" width=\"12\" height=\"12\" rx=\"2\"/><path d=\"M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1\"/></svg>',\n      external:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6\"/><path d=\"M15 3h6v6\"/><path d=\"M10 14 21 3\"/></svg>',\n    };\n\n    const $ = (id) => document.getElementById(id);\n    const rowsEl = $(\"rows\");\n    const rails = $(\"rails\");\n    const NS = \"http://www.w3.org/2000/svg\";\n\n    let commits = [];\n    let byHash = new Map();\n    let mutedAuthors = new Set();\n    let authorColor = new Map();\n    let selected = null;\n    let repoBase = \"\";\n    let remoteOverride = \"\";\n\n    /* ---------- parsing ---------- */\n\n    const MARK = \"@@@\";\n    const STAT =\n      /^\\s*(\\d+) files? changed(?:,\\s*(\\d+) insertions?\\(\\+\\))?(?:,\\s*(\\d+) deletions?\\(-\\))?\\s*$/;\n\n    function record(line) {\n      const p = line.split(\"|\");\n      if (p.length < 7) return null;\n      const [full, short, parents, author, iso, refs] = p;\n      if (!/^[0-9a-f]{7,40}$/i.test(full.trim())) return null;\n      return {\n        full: full.trim(),\n        short: short.trim(),\n        parents: parents.trim() ? parents.trim().split(/\\s+/) : [],\n        author: author.trim(),\n        date: new Date(iso.trim()),\n        refs: refs\n          .split(\",\")\n          .map((r) => r.trim())\n          .filter(Boolean),\n        subject: p.slice(6).join(\"|\"),\n        body: \"\",\n        stat: null,\n      };\n    }\n\n    // the trailing lines of a record are the body, optionally closed by a --shortstat line\n    function digest(lines) {\n      let stat = null;\n      const keep = [];\n      lines.forEach((l) => {\n        const m = l.match(STAT);\n        if (m) stat = { files: +m[1], add: +(m[2] || 0), del: +(m[3] || 0) };\n        else keep.push(l);\n      });\n      return { body: keep.join(\"\\n\").trim(), stat };\n    }\n\n    function parse(raw) {\n      const lines = raw.split(/\\r?\\n/);\n\n      // flat form: one commit per line, no body or stats\n      if (!lines.some((l) => l.startsWith(MARK))) {\n        return lines.map((l) => (l.trim() ? record(l) : null)).filter(Boolean);\n      }\n\n      const out = [];\n      let cur = null,\n        buf = [];\n      const flush = () => {\n        if (!cur) return;\n        Object.assign(cur, digest(buf));\n        out.push(cur);\n        buf = [];\n      };\n      lines.forEach((line) => {\n        if (line.startsWith(MARK)) {\n          flush();\n          cur = record(line.slice(MARK.length));\n        } else if (cur) buf.push(line);\n      });\n      flush();\n      return out;\n    }\n\n    /* ---------- lane assignment ---------- */\n\n    /* ---------- checkpoints: the release spine ----------\n       main, uat and dev are where work gets promoted. They own fixed lanes on the left in\n       fixed colours, so feature branches visibly hang off them and merge back in. */\n    const CHECKPOINTS = [\"main\", \"uat\", \"dev\"]; // priority: shared history belongs to the left-most\n    const CP_COLOR = { main: \"var(--l2)\", uat: \"var(--l1)\", dev: \"var(--l0)\" };\n    const CP_ORDER = [\"dev\", \"uat\", \"main\"]; // how a commit travels, for the promotion dots\n    let checkpoints = []; // { name, tip, lane, reach:Set<hash> }\n    let trunkLanes = 0;\n    let cpServer = null; // exact counts from the runner, when there is one\n    let meName = null; // git config user.name, from the runner\n    let focusSet = null; // the checked-out branch's own commits, if it has any\n\n    function checkpointName(ref) {\n      if (!ref.startsWith(\"origin/\")) return null;\n      const name = ref.slice(7);\n      return CHECKPOINTS.includes(name) ? name : null;\n    }\n\n    const cpLabel = (name) => \"origin/\" + name;\n\n    function findCheckpoints(list) {\n      const byRef = (want) => list.find((c) => c.refs.includes(want));\n      return CHECKPOINTS.map((name) => ({\n        name,\n        tip: byRef(\"origin/\" + name) || null,\n        lane: null,\n        reach: new Set(),\n      }));\n    }\n\n    /** every loaded commit a checkpoint contains, through all parents */\n    function reachOf(tip) {\n      const seen = new Set();\n      const stack = tip ? [tip] : [];\n      while (stack.length) {\n        const c = stack.pop();\n        if (seen.has(c.full)) continue;\n        seen.add(c.full);\n        c.parents.forEach((p) => {\n          const n = byHash.get(p);\n          if (n && !seen.has(p)) stack.push(n);\n        });\n      }\n      return seen;\n    }\n\n    function assignLanes(list) {\n      const loaded = new Set(list.map((c) => c.full));\n      checkpoints = findCheckpoints(list);\n\n      // walk each checkpoint's first-parent chain; the first claimant keeps a shared commit\n      const trunk = new Map();\n      checkpoints.forEach((cp, idx) => {\n        let c = cp.tip;\n        while (c && !trunk.has(c.full)) {\n          trunk.set(c.full, idx);\n          c = c.parents[0] ? byHash.get(c.parents[0]) : null;\n        }\n        cp.reach = reachOf(cp.tip);\n      });\n\n      // only a checkpoint that owns a commit gets a lane: uat frozen on main's tip shares main's\n      const owners = [...new Set(trunk.values())].sort((a, b) => a - b);\n      const laneOf = new Map(owners.map((idx, lane) => [idx, lane]));\n      checkpoints.forEach((cp, idx) => (cp.lane = laneOf.has(idx) ? laneOf.get(idx) : null));\n      trunkLanes = owners.length;\n\n      const lanes = new Array(trunkLanes).fill(null);\n      const laneRun = []; // which branch run currently owns each lane\n      const freedAt = []; // the row a lane last fell empty on\n      let runs = 0;\n\n      // A lane that just ended cannot be handed to the next tip straight away: with the old\n      // branch's dashed stub above it, an unrelated branch read as the same one carrying on.\n      const COOLDOWN = 2;\n      const free = (row) => {\n        for (let j = trunkLanes; j < lanes.length; j++) {\n          if (lanes[j] === null && (freedAt[j] === undefined || row - freedAt[j] > COOLDOWN)) return j;\n        }\n        lanes.push(null);\n        return lanes.length - 1;\n      };\n      const release = (j, row) => {\n        lanes[j] = null;\n        freedAt[j] = row;\n      };\n\n      list.forEach((c, row) => {\n        const t = trunk.get(c.full);\n        let i = t !== undefined ? laneOf.get(t) : lanes.indexOf(c.full);\n        if (i === undefined || i < 0) {\n          // nothing above was waiting for this commit: it is the tip of a branch run of its own\n          i = free(row);\n          laneRun[i] = ++runs;\n        }\n        c.lane = i;\n        c.trunk = t !== undefined ? checkpoints[t].name : null;\n        c.run = laneRun[i] || ++runs;\n        lanes.forEach((v, j) => {\n          if (v === c.full && j !== i) release(j, row);\n        });\n\n        // A parent outside the loaded window would hold its lane open to the bottom of the page\n        // forever; it gets a dashed stub instead (drawRails), and the lane rests, then frees.\n        const p0 = c.parents[0];\n        if (p0 && loaded.has(p0)) lanes[i] = p0;\n        else release(i, row);\n        for (let k = 1; k < c.parents.length; k++) {\n          const p = c.parents[k];\n          if (!loaded.has(p) || trunk.has(p) || lanes.includes(p)) continue;\n          // a merged-in branch is a different run than the one it merged into\n          const j = free(row);\n          lanes[j] = p;\n          laneRun[j] = ++runs;\n        }\n      });\n\n      return list.reduce((m, c) => Math.max(m, c.lane), Math.max(0, trunkLanes - 1));\n    }\n\n    function hue(c) {\n      if (c.trunk) return CP_COLOR[c.trunk];\n      const rest = trunkLanes ? [3, 4, 5, 6, 7] : [0, 1, 2, 3, 4, 5, 6, 7];\n      return `var(--l${rest[(c.run || 0) % rest.length]})`;\n    }\n\n    /** rails use the spine colours; author chips keep the plain palette */\n    function railColor(lane) {\n      const cp = checkpoints.find((c) => c.lane === lane);\n      if (cp) return CP_COLOR[cp.name];\n      if (!trunkLanes) return `var(--l${lane % LANES})`;\n      // skip the three spine hues so a feature never reads as a checkpoint\n      const rest = [3, 4, 5, 6, 7];\n      return `var(--l${rest[(lane - trunkLanes) % rest.length]})`;\n    }\n\n    /** one chip per checkpoint; click jumps to its row. Frozen twins share a chip. */\n    function drawCheckpointChips() {\n      const box = $(\"cpChips\");\n      box.textContent = \"\";\n      const next = { dev: \"uat\", uat: \"main\" };\n\n      // group stages that point at the same commit, e.g. a frozen uat sitting on main\n      const groups = [];\n      CP_ORDER.forEach((name) => {\n        const cp = checkpoints.find((x) => x.name === name);\n        const sha = (cpServer && cpServer[name] && cpServer[name].sha) || (cp && cp.tip && cp.tip.full);\n        if (!sha) return;\n        const g = groups.find((x) => x.sha === sha);\n        if (g) g.names.push(name);\n        else groups.push({ sha, names: [name], cp });\n      });\n\n      groups.forEach(({ sha, names, cp }) => {\n        const loaded = cp && cp.tip;\n        const el = document.createElement(loaded ? \"button\" : \"span\");\n        el.className = \"cpChip\";\n        el.style.setProperty(\"--cp\", CP_COLOR[names[0]]);\n        if (!loaded) el.dataset.off = \"true\";\n\n        let label = names.map(cpLabel).join(\" = \") + \" \" + sha.slice(0, 9);\n        // how much is waiting to move to the next stage — the number a release turns on\n        const head = names[0];\n        const to = next[names[names.length - 1]];\n        if (to) {\n          const exact = cpServer && cpServer[head] && cpServer[head][\"ahead_\" + to];\n          if (typeof exact === \"number\") {\n            label += \" · \" + exact + \" not in \" + cpLabel(to);\n          } else {\n            const toCp = checkpoints.find((x) => x.name === to);\n            if (cp && cp.tip && toCp && toCp.tip) {\n              const n = [...cp.reach].filter((h) => !toCp.reach.has(h)).length;\n              if (n) label += \" · \" + n + \" not in \" + cpLabel(to);\n            }\n          }\n        }\n        if (!loaded) label += \" · below the loaded commits\";\n        el.textContent = label;\n\n        if (loaded) {\n          el.title = \"Jump to \" + names.map(cpLabel).join(\" / \");\n          el.addEventListener(\"click\", () => {\n            const row = rowsEl.children[cp.tip.i];\n            if (!row) return;\n            row.scrollIntoView({ block: \"center\", behavior: \"smooth\" });\n            select(cp.tip.i);\n          });\n        }\n        box.appendChild(el);\n      });\n    }\n\n    function computeFocus(list) {\n      const head = list.find((c) => c.refs.some((r) => r === \"HEAD\" || r.startsWith(\"HEAD -> \")));\n      if (!head) return null;\n      const dev = checkpoints.find((x) => x.name === \"dev\");\n      if (dev && dev.tip === head) return null; // standing on dev itself: nothing to set apart\n      const mine = reachOf(head);\n      if (dev && dev.tip) dev.reach.forEach((h) => mine.delete(h));\n      return mine.size ? mine : null;\n    }\n\n    /** the checkpoints whose tip is this commit */\n    const tipsAt = (c) => checkpoints.filter((cp) => cp.tip === c).map((cp) => cp.name);\n\n    const laneColor = (n) => `var(--l${n % LANES})`;\n    const x = (lane) => PAD_X + lane * laneW;\n    const y = (i) => i * PITCH + PITCH / 2;\n\n    /* ---------- drawing ---------- */\n\n    function drawRails(maxLane) {\n      rails.textContent = \"\";\n      maxLaneSeen = maxLane;\n      fitLanes(maxLane);\n      const w = PAD_X * 2 + maxLane * laneW;\n      const h = commits.length * PITCH;\n      document.documentElement.style.setProperty(\"--gutter\", w + \"px\");\n      rails.setAttribute(\"width\", w);\n      rails.setAttribute(\"height\", h);\n      rails.setAttribute(\"viewBox\", `0 0 ${w} ${h}`);\n\n      const edges = document.createElementNS(NS, \"g\");\n      const nodes = document.createElementNS(NS, \"g\");\n      rails.append(edges, nodes);\n\n      commits.forEach((c, i) => {\n        const x1 = x(c.lane);\n        const y1 = y(i);\n\n        c.parents.forEach((ph, k) => {\n          const p = byHash.get(ph);\n          const path = document.createElementNS(NS, \"path\");\n          let d;\n          if (!p) {\n            d = `M${x1} ${y1} V${y1 + PITCH * 0.55}`;\n            path.setAttribute(\"stroke-dasharray\", \"2 4\");\n            path.setAttribute(\"opacity\", \"0.5\");\n          } else {\n            const x2 = x(p.lane);\n            const y2 = y(p.i);\n            const dir = x2 > x1 ? 1 : -1;\n            const R = Math.max(0, Math.min(cornerR(), Math.abs(x2 - x1), (y2 - y1) / 2));\n            if (x1 === x2) {\n              // straight run down the lane\n              d = `M${x1} ${y1} V${y2}`;\n            } else if (R === 0) {\n              d = `M${x1} ${y1} L${x2} ${y2}`;\n            } else if (k === 0) {\n              // first parent in another lane: hold this lane, swing across just above the parent\n              d = `M${x1} ${y1} V${y2 - R} A${R} ${R} 0 0 ${dir > 0 ? 0 : 1} ${x1 + dir * R} ${y2} H${x2}`;\n            } else {\n              // merge parent: leave the merge node sideways, then drop down the parent's lane\n              d = `M${x1} ${y1} H${x2 - dir * R} A${R} ${R} 0 0 ${dir > 0 ? 1 : 0} ${x2} ${y1 + R} V${y2}`;\n            }\n            path.dataset.from = i;\n            path.dataset.to = p.i;\n          }\n          path.setAttribute(\"d\", d);\n          path.setAttribute(\"fill\", \"none\");\n          // first-parent edges belong to this commit's branch; a merge edge to the branch merged in\n          path.setAttribute(\"stroke\", hue(k === 0 || !p ? c : p));\n          path.setAttribute(\"stroke-width\", String(laneW >= 11 ? 1.6 : 1.3));\n          // context recedes: only the spine and your own branch keep full strength\n          const strong = c.trunk || (p && p.trunk && k > 0) || (focusSet && focusSet.has(c.full));\n          path.setAttribute(\"stroke-opacity\", strong || !focusSet ? (c.trunk ? \"0.75\" : \"1\") : \"0.45\");\n          path.setAttribute(\"stroke-linecap\", \"round\");\n          path.classList.add(\"edge\");\n          edges.appendChild(path);\n        });\n\n        let node;\n        if (c.parents.length === 0) {\n          node = document.createElementNS(NS, \"rect\");\n          const side = dotR() * 1.9;\n          node.setAttribute(\"x\", x1 - side / 2);\n          node.setAttribute(\"y\", y1 - side / 2);\n          node.setAttribute(\"width\", side);\n          node.setAttribute(\"height\", side);\n          node.setAttribute(\"fill\", hue(c));\n        } else {\n          node = document.createElementNS(NS, \"circle\");\n          node.setAttribute(\"cx\", x1);\n          node.setAttribute(\"cy\", y1);\n          node.setAttribute(\"r\", c.parents.length > 1 ? dotR() + 0.4 : dotR());\n          if (c.parents.length > 1) {\n            node.setAttribute(\"fill\", \"var(--surface)\");\n            node.setAttribute(\"stroke\", hue(c));\n            node.setAttribute(\"stroke-width\", String(laneW >= 11 ? 2 : 1.4));\n          } else {\n            node.setAttribute(\"fill\", hue(c));\n          }\n        }\n        const tips = tipsAt(c);\n        if (tips.length) {\n          const color = CP_COLOR[tips[0]];\n          const half = dotR() * 1.7;\n          node = document.createElementNS(NS, \"path\");\n          node.setAttribute(\n            \"d\",\n            `M${x1} ${y1 - half} L${x1 + half} ${y1} L${x1} ${y1 + half} L${x1 - half} ${y1} Z`\n          );\n          node.setAttribute(\"fill\", color);\n          node.setAttribute(\"stroke\", \"var(--surface)\");\n          node.setAttribute(\"stroke-width\", \"1.5\");\n\n          const rule = document.createElementNS(NS, \"line\");\n          rule.setAttribute(\"x1\", 0);\n          rule.setAttribute(\"x2\", w);\n          rule.setAttribute(\"y1\", i * PITCH + 0.5);\n          rule.setAttribute(\"y2\", i * PITCH + 0.5);\n          rule.setAttribute(\"stroke\", color);\n          rule.setAttribute(\"stroke-width\", \"1\");\n          rule.setAttribute(\"opacity\", \"0.55\");\n          edges.appendChild(rule);\n        }\n        if (focusSet && !focusSet.has(c.full) && !c.trunk && !tipsAt(c).length) node.setAttribute(\"fill-opacity\", \"0.6\");\n        node.classList.add(\"node\");\n        node.dataset.i = i;\n        nodes.appendChild(node);\n      });\n    }\n\n    /* ---------- rows ---------- */\n\n    function relative(d) {\n      const s = (Date.now() - d.getTime()) / 1000;\n      if (s < 3600) return Math.max(1, Math.round(s / 60)) + \"m ago\";\n      if (s < 86400) return Math.round(s / 3600) + \"h ago\";\n      if (s < 86400 * 30) return Math.round(s / 86400) + \"d ago\";\n      if (s < 86400 * 365) return Math.round(s / (86400 * 30)) + \"mo ago\";\n      return Math.round(s / (86400 * 365)) + \"y ago\";\n    }\n\n    function refKind(r) {\n      if (r.startsWith(\"HEAD\")) return \"head\";\n      if (r.startsWith(\"tag:\")) return \"tag\";\n      if (/^[\\w.-]+\\/.+/.test(r)) return \"remote\";\n      return \"local\";\n    }\n\n    function drawRows() {\n      rowsEl.textContent = \"\";\n      commits.forEach((c, i) => {\n        const row = document.createElement(\"div\");\n        row.className = \"row\";\n        row.dataset.i = i;\n        row.tabIndex = 0;\n        row.setAttribute(\"role\", \"button\");\n\n        const subj = document.createElement(\"div\");\n        subj.className = \"subject\";\n        const msg = document.createElement(\"span\");\n        msg.className = \"msg\";\n        const m = c.subject.match(/^([a-z]+(\\([^)]+\\))?!?:)\\s*(.*)$/);\n        if (m) {\n          const scope = document.createElement(\"em\");\n          scope.textContent = m[1] + \" \";\n          msg.append(scope, document.createTextNode(m[3]));\n        } else {\n          msg.textContent = c.subject;\n        }\n        subj.appendChild(msg);\n\n        if (c.refs.length) {\n          const refs = document.createElement(\"div\");\n          refs.className = \"refs\";\n          // checkpoints lead; a ref and its origin twin collapse into one pill\n          const cpNames = [...new Set(c.refs.map(checkpointName).filter(Boolean))];\n          cpNames.forEach((name) => {\n            const chip = document.createElement(\"span\");\n            chip.className = \"ref\";\n            chip.dataset.kind = \"checkpoint\";\n            chip.style.setProperty(\"--cp\", CP_COLOR[name]);\n            chip.textContent = cpLabel(name);\n            chip.title = cpLabel(name) + \" — a release checkpoint\";\n            refs.appendChild(chip);\n          });\n          c.refs\n            .filter((r) => !checkpointName(r) && !r.endsWith(\"/HEAD\") && !r.includes(\"/HEAD ->\"))\n            .forEach((r) => {\n            const kind = refKind(r);\n            const chip = document.createElement(\"span\");\n            chip.className = \"ref\";\n            chip.dataset.kind = kind;\n            if (kind === \"tag\") chip.innerHTML = GLYPH.tag;\n            chip.style.setProperty(\"--pill\", hue(c));\n            chip.append(\n              document.createTextNode(r.replace(\"HEAD -> \", \"\").replace(\"tag: \", \"\").replace(\"HEAD\", \"detached\"))\n            );\n            chip.title = r;\n            refs.appendChild(chip);\n          });\n          subj.appendChild(refs);\n        }\n\n        const byline = document.createElement(\"div\");\n        byline.className = \"byline\";\n        const sha = document.createElement(\"span\");\n        sha.className = \"sha\";\n        sha.textContent = c.short.slice(0, 7);\n        const who = document.createElement(\"span\");\n        who.className = \"who\";\n        const isMe = Array.isArray(meName) ? meName.includes(c.author) : !!meName && c.author === meName;\n        who.textContent = isMe ? \"You\" : c.author;\n        who.dataset.me = String(isMe);\n        if (isMe) who.title = c.author;\n        const when = document.createElement(\"span\");\n        when.className = \"when\";\n        when.textContent = relative(c.date).replace(\" ago\", \"\");\n        when.title = c.date.toLocaleString();\n        byline.append(sha, who, document.createTextNode(\"·\"), when);\n        row.dataset.mine = String(!!focusSet && focusSet.has(c.full));\n\n        const tips = tipsAt(c);\n        if (tips.length) {\n          row.dataset.checkpoint = tips.join(\" \");\n          row.style.setProperty(\"--cp\", CP_COLOR[tips[0]]);\n        }\n\n        // where this commit has got to: dev, then uat, then main\n        const stages = document.createElement(\"div\");\n        stages.className = \"stages\";\n        const said = [];\n        CP_ORDER.forEach((name) => {\n          const cp = checkpoints.find((x) => x.name === name);\n          if (!cp || !cp.tip) return;\n          const dot = document.createElement(\"i\");\n          const inIt = cp.reach.has(c.full);\n          dot.dataset.on = String(inIt);\n          dot.style.setProperty(\"--cp\", CP_COLOR[name]);\n          stages.appendChild(dot);\n          said.push((inIt ? \"in \" : \"not in \") + cpLabel(name));\n        });\n        stages.title = said.join(\" · \");\n\n        row.append(subj, stages, byline);\n        row.addEventListener(\"click\", () => select(selected === i ? null : i));\n        row.addEventListener(\"keydown\", (e) => {\n          if (e.key === \"Enter\" || e.key === \" \") {\n            e.preventDefault();\n            select(selected === i ? null : i);\n          }\n        });\n        armHover(row, i);\n        rowsEl.appendChild(row);\n      });\n    }\n\n    /* ---------- hover card ---------- */\n\n    const card = $(\"card\");\n    let hoverTimer = null,\n      hideTimer = null,\n      cardFor = null;\n\n    const initials = (name) =>\n      name\n        .split(/\\s+/)\n        .filter(Boolean)\n        .slice(0, 2)\n        .map((w) => w[0].toUpperCase())\n        .join(\"\");\n\n    function absolute(d) {\n      return d.toLocaleString(undefined, {\n        weekday: \"short\",\n        day: \"numeric\",\n        month: \"short\",\n        year: \"numeric\",\n        hour: \"numeric\",\n        minute: \"2-digit\",\n      });\n    }\n\n    function showCard(i, anchor) {\n      const c = commits[i];\n      cardFor = i;\n\n      const av = $(\"cardAvatar\");\n      av.textContent = initials(c.author);\n      av.style.background = authorColor.get(c.author) || \"var(--ink-3)\";\n      $(\"cardAuthor\").textContent = c.author;\n      $(\"cardWhen\").textContent = `${relative(c.date)} · ${absolute(c.date)}`;\n      $(\"cardSubject\").textContent = c.subject;\n\n      const body = $(\"cardBody\");\n      body.textContent = c.body || \"\";\n      body.style.display = c.body ? \"block\" : \"none\";\n\n      const stat = $(\"cardStat\");\n      if (c.stat) {\n        stat.style.display = \"flex\";\n        stat.innerHTML =\n          `<span>${c.stat.files} file${c.stat.files === 1 ? \"\" : \"s\"} changed</span>` +\n          `<span class=\"add\">+${c.stat.add}</span><span class=\"del\">−${c.stat.del}</span>`;\n      } else {\n        stat.style.display = \"none\";\n      }\n\n      const hash = $(\"cardHash\");\n      hash.innerHTML = GLYPH.copy;\n      hash.append(document.createTextNode(c.short));\n\n      $(\"cardIterate\").style.display = repoId === null ? \"none\" : \"inline-flex\";\n\n      const link = $(\"cardLink\");\n      if (repoBase) {\n        link.style.display = \"inline-flex\";\n        link.href = `${repoBase}/commit/${c.full}`;\n        link.innerHTML = GLYPH.external;\n        link.append(document.createTextNode(\"Open on GitHub\"));\n      } else {\n        link.style.display = \"none\";\n      }\n\n      card.dataset.open = \"true\";\n\n      // anchor under the row, flipping up when it would fall off the bottom\n      const r = anchor.getBoundingClientRect();\n      const cw = card.offsetWidth,\n        ch = card.offsetHeight;\n      const left = Math.max(12, Math.min(r.left + 40, window.innerWidth - cw - 12));\n      const below = r.bottom + 8;\n      const top = below + ch > window.innerHeight - 12 ? Math.max(12, r.top - ch - 8) : below;\n      card.style.left = left + \"px\";\n      card.style.top = top + \"px\";\n    }\n\n    function hideCard() {\n      card.dataset.open = \"false\";\n      cardFor = null;\n    }\n\n    function armHover(row, i) {\n      row.addEventListener(\"mouseenter\", () => {\n        clearTimeout(hideTimer);\n        clearTimeout(hoverTimer);\n        hoverTimer = setTimeout(() => showCard(i, row), 280);\n      });\n      row.addEventListener(\"mouseleave\", () => {\n        clearTimeout(hoverTimer);\n        hideTimer = setTimeout(hideCard, 180);\n      });\n      row.addEventListener(\"focus\", () => showCard(i, row));\n      row.addEventListener(\"blur\", () => {\n        if (!card.contains(document.activeElement)) hideCard();\n      });\n    }\n\n    card.addEventListener(\"mouseenter\", () => clearTimeout(hideTimer));\n    card.addEventListener(\"mouseleave\", () => (hideTimer = setTimeout(hideCard, 180)));\n    window.addEventListener(\"scroll\", hideCard, { passive: true });\n\n    $(\"cardHash\").addEventListener(\"click\", async () => {\n      if (cardFor === null) return;\n      await navigator.clipboard.writeText(commits[cardFor].full);\n      const b = $(\"cardHash\");\n      const was = commits[cardFor].short;\n      b.textContent = \"Copied\";\n      setTimeout(() => {\n        b.innerHTML = GLYPH.copy;\n        b.append(document.createTextNode(was));\n      }, 1200);\n    });\n\n    $(\"cardIterate\").addEventListener(\"click\", async () => {\n      if (cardFor === null || repoId === null || twBusy) return;\n      const c = commits[cardFor];\n      hideCard();\n      twBusy = true;\n      liveHint(\"finding the PR that owns \" + c.short + \"…\");\n      let d = null;\n      try {\n        const q = new URLSearchParams({ repo: repoId, sha: c.full });\n        const res = await fetch(\"/api/iterate?\" + q, { method: \"POST\", headers: { \"x-git-graph\": \"1\" } });\n        d = await res.json();\n        if (!res.ok) {\n          liveHint(d.error, true);\n          return;\n        }\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n        return;\n      } finally {\n        twBusy = false;\n      }\n      const pr = d.owner.pr;\n      const what = pr ? \"PR #\" + pr.number + \" \" + pr.headRefName : d.owner.branch + \" (no PR yet)\";\n      await loadWorktrees();\n      if (d.busy) {\n        liveHint(what + \" is checked out in \" + d.name + \", which is in use: \" + d.busy, true);\n        return;\n      }\n      try {\n        // the tree changed branch, so the picker's label for it is stale\n        const list = (await (await fetch(\"/api/repos\", { cache: \"no-store\" })).json()).repos;\n        drawRepos(list, d.id === null || d.id === undefined ? repoId : d.id);\n      } catch (e) {\n        // keep the old labels\n      }\n      if (d.id !== null && d.id !== undefined) await switchToWorktree(d.id);\n      liveHint(\n        what + \" in \" + d.name +\n          (d.backend ? \" · \" + d.backend.label + \" backend\" : \"\") +\n          (d.install.startsWith(\"needed\") ? \" · needs install\" : \"\") +\n          (pr && pr.state === \"MERGED\" ? \" · merged, so the next change is a new PR into \" + pr.baseRefName : \"\")\n      );\n    });\n\n    /* ---------- filtering + selection ---------- */\n\n    function ancestry(i) {\n      const set = new Set([i]);\n      const stack = [commits[i]];\n      while (stack.length) {\n        const c = stack.pop();\n        c.parents.forEach((p) => {\n          const n = byHash.get(p);\n          if (n && !set.has(n.i)) {\n            set.add(n.i);\n            stack.push(n);\n          }\n        });\n      }\n      return set;\n    }\n\n    function apply() {\n      const q = $(\"search\").value.trim().toLowerCase();\n      const anc = selected === null ? null : ancestry(selected);\n      let shown = 0;\n\n      commits.forEach((c, i) => {\n        const hit =\n          !q ||\n          c.subject.toLowerCase().includes(q) ||\n          c.author.toLowerCase().includes(q) ||\n          c.full.toLowerCase().startsWith(q) ||\n          c.refs.join(\" \").toLowerCase().includes(q);\n        const live = hit && !mutedAuthors.has(c.author) && (!anc || anc.has(i));\n        if (live) shown++;\n        const row = rowsEl.children[i];\n        row.dataset.dim = live ? \"false\" : \"true\";\n        row.dataset.sel = selected === i ? \"true\" : \"false\";\n      });\n\n      rails.querySelectorAll(\".node\").forEach((n) => {\n        const live = rowsEl.children[+n.dataset.i].dataset.dim === \"false\";\n        n.setAttribute(\"opacity\", live ? \"1\" : \"0.22\");\n      });\n      rails.querySelectorAll(\".edge\").forEach((e) => {\n        const a = e.dataset.from,\n          b = e.dataset.to;\n        const live =\n          a === undefined ||\n          (rowsEl.children[+a].dataset.dim === \"false\" && rowsEl.children[+b].dataset.dim === \"false\");\n        e.setAttribute(\"opacity\", live ? (e.getAttribute(\"stroke-dasharray\") ? \"0.5\" : \"1\") : \"0.16\");\n      });\n\n      $(\"statCommits\").innerHTML =\n        shown === commits.length\n          ? `<b>${commits.length}</b> commits`\n          : `<b>${shown}</b> of ${commits.length} commits`;\n    }\n\n    function select(i) {\n      selected = i;\n      apply();\n    }\n\n    document.addEventListener(\"keydown\", (e) => {\n      if (e.key !== \"Escape\") return;\n      if ($(\"brScrim\").dataset.open === \"true\") closeBranches();\n      else if ($(\"scrim\").dataset.open === \"true\") closePicker();\n      else if (card.dataset.open === \"true\") hideCard();\n      else if (selected !== null) select(null);\n    });\n\n    /* ---------- authors ---------- */\n\n    function drawAuthors() {\n      const box = $(\"authors\");\n      box.textContent = \"\";\n      const names = [...new Set(commits.map((c) => c.author))].sort(\n        (a, b) =>\n          commits.filter((c) => c.author === b).length - commits.filter((c) => c.author === a).length\n      );\n      authorColor = new Map(names.map((n, k) => [n, laneColor(k)]));\n      names.forEach((n, k) => {\n        const b = document.createElement(\"button\");\n        b.className = \"chip-author\";\n        b.setAttribute(\"aria-pressed\", \"true\");\n        b.style.color = laneColor(k);\n        b.innerHTML = `<i></i><span>${n}</span>`;\n        b.querySelector(\"span\").style.color = \"var(--ink-2)\";\n        b.addEventListener(\"click\", () => {\n          const on = b.getAttribute(\"aria-pressed\") === \"true\";\n          b.setAttribute(\"aria-pressed\", on ? \"false\" : \"true\");\n          if (on) mutedAuthors.add(n);\n          else mutedAuthors.delete(n);\n          apply();\n        });\n        box.appendChild(b);\n      });\n    }\n\n    /* ---------- load ---------- */\n\n    // merge subjects like \"Merge branch 'x' of https://github.com/org/repo\" name the remote for us\n    function inferRepo(raw) {\n      const m = raw.match(/github\\.com[/:]([\\w.-]+)\\/([\\w.-]+?)(?:\\.git)?(?=[\\s/'\"]|$)/im);\n      return m ? `https://github.com/${m[1]}/${m[2]}` : \"\";\n    }\n\n    function load(raw, name) {\n      const list = parse(raw);\n      if (!list.length) {\n        // keep whatever graph is already on screen rather than blanking it\n        if (!commits.length)\n          rowsEl.innerHTML = '<div class=\"empty\">No commits found &mdash; check the command output.</div>';\n        return false;\n      }\n      commits = list;\n      repoBase = remoteOverride || inferRepo(raw);\n      hideCard();\n      byHash = new Map();\n      commits.forEach((c, i) => {\n        c.i = i;\n        byHash.set(c.full, c);\n      });\n      selected = null;\n      mutedAuthors = new Set();\n      const maxLane = assignLanes(commits);\n      focusSet = computeFocus(commits);\n      rowsEl.dataset.focus = focusSet ? \"on\" : \"off\";\n      drawRails(maxLane);\n      drawRows();\n      drawCheckpointChips();\n      drawAuthors();\n      const a = commits[commits.length - 1].date,\n        b = commits[0].date;\n      const fmt = (d) => d.toLocaleDateString(undefined, { day: \"numeric\", month: \"short\", year: \"2-digit\" });\n      $(\"statSpan\").textContent = `${fmt(a)} → ${fmt(b)}`;\n      $(\"title\").textContent = name || \"Commit graph\";\n      apply();\n      return true;\n    }\n\n    /* ---------- saved projects ---------- */\n\n    const readStore = () => {\n      try {\n        return JSON.parse(localStorage.getItem(STORE) || \"{}\");\n      } catch (e) {\n        return {};\n      }\n    };\n    const writeStore = (o) => localStorage.setItem(STORE, JSON.stringify(o));\n\n    function drawSaved() {\n      const box = $(\"saved\");\n      const store = readStore();\n      box.textContent = \"\";\n      const label = document.createElement(\"span\");\n      label.className = \"label\";\n      label.textContent = Object.keys(store).length ? \"Saved\" : \"Nothing saved yet\";\n      box.appendChild(label);\n      Object.keys(store).forEach((name) => {\n        const b = document.createElement(\"button\");\n        b.innerHTML = `${name}<span>×</span>`;\n        b.style.textTransform = \"none\";\n        b.style.letterSpacing = \"0\";\n        b.style.fontSize = \"12px\";\n        b.addEventListener(\"click\", (e) => {\n          if (e.target.tagName === \"SPAN\") {\n            const s = readStore();\n            delete s[name];\n            writeStore(s);\n            applyTheme(readTheme());\n    $(\"theme\").addEventListener(\"click\", () => {\n      const next = THEME_ORDER[(THEME_ORDER.indexOf(readTheme()) + 1) % THEME_ORDER.length];\n      applyTheme(next);\n    });\n\n    drawSaved();\n            return;\n          }\n          load(store[name], name);\n          $(\"paste\").value = store[name];\n          $(\"projName\").value = name;\n        });\n        box.appendChild(b);\n      });\n    }\n\n    $(\"toggleLoader\").addEventListener(\"click\", () => {\n      const p = $(\"loader\");\n      const open = p.dataset.open === \"true\";\n      p.dataset.open = open ? \"false\" : \"true\";\n      $(\"toggleLoader\").setAttribute(\"aria-expanded\", String(!open));\n      if (!open) $(\"paste\").focus();\n    });\n\n    // the pipe that lands the output on the clipboard differs per OS\n    const GITLOG =\n      'git log --all --topo-order -200 --shortstat --pretty=format:\"@@@%H|%h|%P|%an|%aI|%D|%s%n%b\"';\n    const plat = navigator.userAgent;\n    const sink = /Win/i.test(plat) ? \" | clip\" : /Mac/i.test(plat) ? \" | pbcopy\" : \" | xclip -selection clipboard\";\n    $(\"cmdText\").textContent = GITLOG + sink;\n\n    $(\"copyCmd\").addEventListener(\"click\", async () => {\n      await navigator.clipboard.writeText($(\"cmdText\").textContent);\n      $(\"copyCmd\").textContent = \"Copied\";\n      setTimeout(() => ($(\"copyCmd\").textContent = \"Copy\"), 1400);\n    });\n\n    function hint(msg, bad) {\n      const h = $(\"loadHint\");\n      h.textContent = msg;\n      h.dataset.tone = bad ? \"bad\" : \"\";\n    }\n\n    // name a project after its checked-out branch unless the viewer names it themselves\n    function inferName(raw) {\n      const typed = $(\"projName\").value.trim();\n      if (typed) return typed;\n      const m = raw.match(/HEAD -> ([^,|\\n]+)/);\n      return m ? m[1].trim() : \"\";\n    }\n\n    function commit(raw) {\n      const name = inferName(raw);\n      if (!load(raw, name)) {\n        hint(\"That didn't look like git log output — check the format above.\", true);\n        return;\n      }\n      if (name) {\n        const s = readStore();\n        s[name] = raw;\n        writeStore(s);\n        applyTheme(readTheme());\n    $(\"theme\").addEventListener(\"click\", () => {\n      const next = THEME_ORDER[(THEME_ORDER.indexOf(readTheme()) + 1) % THEME_ORDER.length];\n      applyTheme(next);\n    });\n\n    drawSaved();\n      }\n      $(\"paste\").value = raw;\n      $(\"projName\").value = name;\n      hint(\"or paste / drop the output below\", false);\n      $(\"loader\").dataset.open = \"false\";\n      $(\"toggleLoader\").setAttribute(\"aria-expanded\", \"false\");\n    }\n\n    $(\"fromClipboard\").addEventListener(\"click\", async () => {\n      try {\n        const raw = await navigator.clipboard.readText();\n        if (!raw.trim()) return hint(\"Clipboard is empty — run the command first.\", true);\n        commit(raw);\n      } catch (e) {\n        hint(\"Your browser blocked clipboard access — paste into the box instead.\", true);\n        $(\"paste\").focus();\n      }\n    });\n\n    // pasting is the whole gesture: no second click\n    $(\"paste\").addEventListener(\"paste\", (e) => {\n      const raw = (e.clipboardData || window.clipboardData).getData(\"text\");\n      if (!raw || !raw.trim()) return;\n      e.preventDefault();\n      commit(raw);\n    });\n\n    // dropping a saved log file works too\n    const panel = $(\"loader\");\n    [\"dragenter\", \"dragover\"].forEach((t) =>\n      panel.addEventListener(t, (e) => {\n        e.preventDefault();\n        panel.dataset.drop = \"true\";\n      })\n    );\n    [\"dragleave\", \"drop\"].forEach((t) =>\n      panel.addEventListener(t, (e) => {\n        e.preventDefault();\n        panel.dataset.drop = \"false\";\n      })\n    );\n    panel.addEventListener(\"drop\", async (e) => {\n      const f = e.dataTransfer.files[0];\n      if (f) commit(await f.text());\n    });\n\n    $(\"render\").addEventListener(\"click\", () => commit($(\"paste\").value));\n\n    $(\"search\").addEventListener(\"input\", apply);\n\n    let resizeTimer = null;\n    window.addEventListener(\"resize\", () => {\n      clearTimeout(resizeTimer);\n      resizeTimer = setTimeout(() => {\n        if (!commits.length) return;\n        const before = laneW;\n        if (fitLanes(maxLaneSeen) === before) return; // same pitch, nothing to redraw\n        drawRails(maxLaneSeen);\n        apply();\n      }, 180);\n    });\n\n    /* ---------- live mode ----------\n       Only when this page is being served by the local runner. The published artifact\n       is sandboxed and same-origin-less, so it never even attempts this. */\n\n    const LOCAL =\n      /^https?:$/.test(location.protocol) && /^(localhost|127\\.0\\.0\\.1|\\[::1\\])$/.test(location.hostname);\n\n    let autoTimer = null;\n\n    function liveHint(msg, bad) {\n      const h = $(\"liveHint\");\n      h.hidden = false;\n      h.textContent = msg;\n      h.dataset.tone = bad ? \"bad\" : \"\";\n    }\n\n    let syncState = null;\n    let pushStateNow = null;\n    let repoId = null;\n    const REPO_KEY = \"commit-graph.repo\";\n\n    function drawRepos(list, current) {\n      const s = $(\"repoPick\");\n      if (!list || !list.length) return;\n      s.hidden = false;\n      const sig = list.map((r) => r.name + \":\" + (r.branch || \"\")).join(\"|\");\n      if (s.dataset.sig !== sig) {\n        s.dataset.sig = sig;\n        s.textContent = \"\";\n        list.forEach((r) => {\n          const o = document.createElement(\"option\");\n          o.value = String(r.id);\n          o.textContent = r.worktree\n            ? `   ↳ ${r.name} · ${r.branch || \"detached\"}`\n            : r.name;\n          if (r.worktree) o.title = `worktree of ${r.of} — ${r.path}`;\n          s.appendChild(o);\n        });\n        const add = document.createElement(\"option\");\n        add.value = \"__add\";\n        add.textContent = \"Add a repo…\";\n        s.appendChild(add);\n      }\n      s.value = String(current);\n      const here = list.find((r) => r.id === current);\n      if (here) {\n        localStorage.setItem(REPO_KEY, here.name);\n        const stat = $(\"statWorktree\");\n        stat.hidden = !here.worktree;\n        if (here.worktree) stat.textContent = `worktree of ${here.of}`;\n      }\n    }\n\n    const FOLDER = {\n      plain:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z\"/></svg>',\n      repo:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z\"/><circle cx=\"12\" cy=\"13\" r=\"2.2\" fill=\"currentColor\" stroke=\"none\"/></svg>',\n    };\n\n    let pickAt = null;\n\n    async function openPicker(at) {\n      $(\"scrim\").dataset.open = \"true\";\n      const list = $(\"pickList\");\n      list.innerHTML = '<div class=\"picker-empty\">Reading…</div>';\n      try {\n        const res = await fetch(`/api/browse${at ? `?path=${encodeURIComponent(at)}` : \"\"}`, {\n          cache: \"no-store\",\n        });\n        const d = await res.json();\n        if (!res.ok) throw new Error(d.error);\n        pickAt = d.path;\n        $(\"pickPath\").textContent = d.path;\n        $(\"pickPath\").title = d.path;\n        $(\"pickUp\").disabled = !d.parent;\n        $(\"pickUp\").dataset.parent = d.parent || \"\";\n        $(\"pickAdd\").disabled = !d.repo;\n        $(\"pickAdd\").textContent = d.repo ? \"Add this folder\" : \"Not a repo\";\n\n        list.textContent = \"\";\n        if (!d.entries.length) list.innerHTML = '<div class=\"picker-empty\">No sub-folders here.</div>';\n        d.entries.forEach((e) => {\n          const b = document.createElement(\"button\");\n          b.className = \"picker-row\";\n          b.dataset.repo = String(e.repo);\n          b.innerHTML = (e.repo ? FOLDER.repo : FOLDER.plain) + `<span>${e.name}</span>`;\n          if (e.repo) {\n            const tag = document.createElement(\"span\");\n            tag.className = \"badge\";\n            tag.textContent = \"git\";\n            b.appendChild(tag);\n          }\n          // a repo is the thing you're choosing; anything else is a step on the way\n          b.addEventListener(\"click\", () =>\n            e.repo ? addRepo(`${d.path}/${e.name}`) : openPicker(`${d.path}/${e.name}`)\n          );\n          list.appendChild(b);\n        });\n      } catch (e) {\n        list.innerHTML = `<div class=\"picker-empty\">${e.message || e}</div>`;\n      }\n    }\n\n    function closePicker() {\n      $(\"scrim\").dataset.open = \"false\";\n      $(\"repoPick\").value = String(repoId);\n    }\n\n    async function addRepo(p) {\n      try {\n        const res = await fetch(`/api/repos?path=${encodeURIComponent(p)}`, {\n          method: \"POST\",\n          headers: { \"x-git-graph\": \"1\" },\n        });\n        const data = await res.json();\n        if (!res.ok) return liveHint(data.error, true);\n        const norm = (s) => s.replace(/\\\\/g, \"/\").toLowerCase();\n        const added = data.repos.find((r) => norm(r.path) === norm(p));\n        closePicker();\n        drawRepos(data.repos, added ? added.id : repoId);\n        if (added) {\n          repoId = added.id;\n          syncState = null;\n          selected = null;\n          await pull(true);\n        }\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n      }\n    }\n\n    // the button says exactly what the click will do, and disables when it would do nothing\n    function drawSync() {\n      const b = $(\"sync\");\n      if (!syncState || (syncState.missing && !syncState.detached)) {\n        b.hidden = true;\n        return;\n      }\n      b.hidden = false;\n      const { target, ahead, behind, dirty } = syncState;\n      if (syncState.detached) {\n        b.disabled = true;\n        b.textContent = \"detached HEAD — no branch to sync\";\n        b.title = \"Check out a branch in this worktree first\";\n      } else if (dirty) {\n        b.disabled = true;\n        b.textContent = `${target} — commit or stash first`;\n        b.title = \"Syncing needs a clean working tree\";\n      } else if (behind === 0) {\n        b.disabled = true;\n        b.textContent = `up to date with ${target}`;\n        b.title = \"\";\n      } else {\n        b.disabled = false;\n        const how = ahead === 0 ? \"fast-forward\" : `rebase ${ahead} on top`;\n        b.innerHTML = `${how} ← ${target} <b>${behind}↓</b>`;\n        b.title =\n          ahead === 0\n            ? `Fast-forward this branch ${behind} commit(s) to ${target}`\n            : `Replay your ${ahead} commit(s) on top of ${target}; aborts untouched if it would conflict`;\n      }\n    }\n\n    let wtState = null;\n\n    const CODE_WORDS = {\n      M: \"modified\",\n      A: \"added\",\n      D: \"deleted\",\n      R: \"renamed\",\n      C: \"copied\",\n      T: \"type changed\",\n      \"?\": \"untracked\",\n      \"!\": \"conflicted\",\n    };\n\n    function fileRow(f) {\n      const row = document.createElement(\"div\");\n      row.className = \"wtFile\";\n\n      const code = document.createElement(\"span\");\n      code.className = \"wtCode\";\n      code.dataset.code = f.code;\n      code.textContent = f.code;\n      code.title = CODE_WORDS[f.code] || f.code;\n\n      // the filename is what you scan for, so the folder above it stays quiet\n      const name = document.createElement(\"span\");\n      name.className = \"wtName\";\n      const arrow = f.path.indexOf(\" -> \");\n      const shown = arrow > -1 ? f.path.slice(arrow + 4) : f.path;\n      const prefix = arrow > -1 ? f.path.slice(0, arrow) + \" → \" : \"\";\n      const cut = shown.lastIndexOf(\"/\");\n      const dim = document.createElement(\"i\");\n      dim.textContent = prefix + (cut > -1 ? shown.slice(0, cut + 1) : \"\");\n      const leaf = document.createElement(\"span\");\n      leaf.textContent = cut > -1 ? shown.slice(cut + 1) : shown;\n      name.append(dim, leaf);\n      name.title = f.path.replace(\" -> \", \" → \");\n\n      const lines = document.createElement(\"span\");\n      lines.className = \"wtLines\";\n      if (f.add != null || f.del != null) {\n        if (f.add) lines.innerHTML = '<span class=\"add\">+' + f.add + \"</span>\";\n        if (f.del) lines.innerHTML += '<span class=\"del\">-' + f.del + \"</span>\";\n      }\n\n      row.append(code, name, lines);\n      return row;\n    }\n\n    function wtGroup(title, files) {\n      if (!files.length) return null;\n      const frag = document.createDocumentFragment();\n      const head = document.createElement(\"div\");\n      head.className = \"wtGroup\";\n      head.innerHTML = title + \" <b>\" + files.length + \"</b>\";\n      frag.appendChild(head);\n      // a runaway group would put thousands of rows in the DOM; show a slice\n      const CAP = 200;\n      files.slice(0, CAP).forEach((f) => frag.appendChild(fileRow(f)));\n      if (files.length > CAP) {\n        const more = document.createElement(\"div\");\n        more.className = \"wtGroup\";\n        more.textContent = \"+\" + (files.length - CAP) + \" more\";\n        frag.appendChild(more);\n      }\n      return frag;\n    }\n\n    function drawWorkingTree() {\n      const box = $(\"wt\");\n      const st = wtState;\n      if (!LOCAL || !st || st.clean) {\n        box.hidden = true;\n        return;\n      }\n      box.hidden = false;\n\n      const n = st.staged.length + st.unstaged.length + st.untracked.length + st.conflicted.length;\n      const bits = [n + (n === 1 ? \" file\" : \" files\")];\n      const sum = $(\"wtSummary\");\n      sum.textContent = \"\";\n      sum.append(document.createTextNode(bits[0]));\n      if (st.add) {\n        const a = document.createElement(\"span\");\n        a.className = \"add\";\n        a.textContent = \"+\" + st.add;\n        sum.appendChild(a);\n      }\n      if (st.del) {\n        const d = document.createElement(\"span\");\n        d.className = \"del\";\n        d.textContent = \"-\" + st.del;\n        sum.appendChild(d);\n      }\n\n      const body = $(\"wtBody\");\n      body.textContent = \"\";\n      [\n        wtGroup(\"Merge conflicts\", st.conflicted),\n        wtGroup(\"Staged\", st.staged),\n        wtGroup(\"Changes\", st.unstaged),\n        wtGroup(\"Untracked\", st.untracked),\n      ].forEach((g) => g && body.appendChild(g));\n    }\n\n    let brData = null;\n    let brRows = [];\n    let brActive = 0;\n\n    const ago = (unix) => {\n      if (!unix) return \"\";\n      const s = Date.now() / 1000 - unix;\n      if (s < 3600) return Math.max(1, Math.round(s / 60)) + \"m\";\n      if (s < 86400) return Math.round(s / 3600) + \"h\";\n      if (s < 86400 * 30) return Math.round(s / 86400) + \"d\";\n      if (s < 86400 * 365) return Math.round(s / (86400 * 30)) + \"mo\";\n      return Math.round(s / (86400 * 365)) + \"y\";\n    };\n\n    function brDraw() {\n      const list = $(\"brList\");\n      const q = $(\"brFilter\").value.trim().toLowerCase();\n      list.textContent = \"\";\n      brRows = [];\n      if (!brData) return;\n\n      const match = (name) => !q || name.toLowerCase().includes(q);\n      const add = (b, isRemote) => {\n        const row = document.createElement(\"button\");\n        row.className = \"brRow\";\n        row.dataset.current = String(!!b.current);\n        row.innerHTML = GLYPH.branch;\n        const name = document.createElement(\"b\");\n        name.textContent = isRemote ? b.name : b.name;\n        row.appendChild(name);\n\n        const note = document.createElement(\"span\");\n        note.className = \"brNote\";\n        if (b.current) {\n          note.textContent = \"current\";\n          row.disabled = true;\n        } else if (b.held) {\n          note.textContent = \"in \" + b.held;\n          note.dataset.tone = \"held\";\n          row.disabled = true;\n        } else if (isRemote) {\n          note.textContent = \"new local · \" + ago(b.when);\n          note.dataset.tone = \"new\";\n        } else {\n          note.textContent = ago(b.when);\n        }\n        row.appendChild(note);\n\n        if (!row.disabled && !b.current) {\n          row.addEventListener(\"click\", () => doCheckout(isRemote ? b.name : b.name));\n          brRows.push(row);\n        }\n        list.appendChild(row);\n      };\n\n      const locals = brData.local.filter((b) => match(b.name));\n      const remotes = brData.remote.filter((b) => match(b.name));\n      if (!locals.length && !remotes.length) {\n        list.innerHTML = '<div class=\"picker-empty\">No branch matches.</div>';\n        return;\n      }\n      locals.forEach((b) => add(b, false));\n      if (remotes.length) {\n        const head = document.createElement(\"div\");\n        head.className = \"wtGroup\";\n        head.innerHTML = \"Remote only <b>\" + remotes.length + \"</b>\";\n        list.appendChild(head);\n        remotes.forEach((b) => add(b, true));\n      }\n      brActive = 0;\n      brRows.forEach((r, i) => (r.dataset.active = String(i === 0)));\n    }\n\n    async function openBranches() {\n      $(\"brScrim\").dataset.open = \"true\";\n      $(\"brFilter\").value = \"\";\n      $(\"brFilter\").focus();\n      $(\"brList\").innerHTML = '<div class=\"picker-empty\">Reading branches…</div>';\n      const dirty = wtState && wtState.dirty;\n      $(\"brHint\").textContent = dirty\n        ? \"Uncommitted changes come with you, unless they collide.\"\n        : \"Enter switches · Esc closes\";\n      try {\n        const res = await fetch(\"/api/branches?repo=\" + repoId, { cache: \"no-store\" });\n        const d = await res.json();\n        if (!res.ok) throw new Error(d.error);\n        brData = d;\n        brDraw();\n      } catch (e) {\n        $(\"brList\").innerHTML = '<div class=\"picker-empty\">' + (e.message || e) + \"</div>\";\n      }\n    }\n\n    function closeBranches() {\n      $(\"brScrim\").dataset.open = \"false\";\n    }\n\n    async function doCheckout(branch) {\n      $(\"brList\").innerHTML = '<div class=\"picker-empty\">Switching to ' + branch + \"…</div>\";\n      try {\n        const res = await fetch(\"/api/checkout?repo=\" + repoId + \"&branch=\" + encodeURIComponent(branch), {\n          method: \"POST\",\n          headers: { \"x-git-graph\": \"1\" },\n        });\n        const r = await res.json();\n        if (!res.ok) {\n          // the reason lives in the picker, where the attempt was made\n          $(\"brList\").innerHTML = '<div class=\"picker-empty\">' + r.error + \"</div>\";\n          return;\n        }\n        closeBranches();\n        selected = null;\n        syncState = null;\n        pushStateNow = null;\n        await pull(true);\n        liveHint(r.action === \"created\" ? \"new branch \" + r.branch + \" tracking \" + r.from : \"on \" + r.branch);\n      } catch (e) {\n        $(\"brList\").innerHTML = '<div class=\"picker-empty\">' + (e.message || e) + \"</div>\";\n      }\n    }\n\n    function drawBranchChip(branch) {\n      const chip = $(\"branchChip\");\n      if (!LOCAL || !branch) {\n        chip.hidden = true;\n        return;\n      }\n      chip.hidden = false;\n      chip.innerHTML = GLYPH.branch + \"<span>\" + branch + \"</span>\";\n      chip.title = \"Switch branch\";\n    }\n\n    const THEME_KEY = \"commit-graph.theme\";\n    const THEME_GLYPH = {\n      system:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><rect x=\"2\" y=\"4\" width=\"20\" height=\"13\" rx=\"2\"/><path d=\"M8 21h8\"/><path d=\"M12 17v4\"/></svg>',\n      light:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\"><circle cx=\"12\" cy=\"12\" r=\"4\"/><path d=\"M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4\"/></svg>',\n      dark:\n        '<svg viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z\"/></svg>',\n    };\n    const THEME_ORDER = [\"system\", \"light\", \"dark\"];\n\n    function readTheme() {\n      try {\n        const t = localStorage.getItem(THEME_KEY);\n        return THEME_ORDER.includes(t) ? t : \"system\";\n      } catch (e) {\n        return \"system\";\n      }\n    }\n\n    function applyTheme(mode) {\n      const root = document.documentElement;\n      if (mode === \"system\") root.removeAttribute(\"data-theme\");\n      else root.setAttribute(\"data-theme\", mode);\n      try {\n        if (mode === \"system\") localStorage.removeItem(THEME_KEY);\n        else localStorage.setItem(THEME_KEY, mode);\n      } catch (e) {\n        // private mode: the choice just won't outlive the tab\n      }\n      const b = $(\"theme\");\n      b.innerHTML = THEME_GLYPH[mode];\n      b.title = \"Theme: \" + mode + \" (click to change)\";\n      b.setAttribute(\"aria-label\", \"Theme: \" + mode);\n    }\n\n    let twData = null;\n    let twPoll = null;\n    let DEV_PORT = 5186;\n\n    function twRow(w) {\n      const row = document.createElement(\"div\");\n      row.className = \"twRow\";\n      row.dataset.current = String(!!w.current);\n      const dev = w.dev;\n      const running = dev && dev.status !== \"exited\";\n      row.dataset.running = String(!!running);\n\n      const where = document.createElement(\"div\");\n      where.className = \"twWhere\";\n      const name = document.createElement(\"span\");\n      name.className = \"twName\";\n      name.textContent = w.name;\n      name.title = w.path;\n      const branch = document.createElement(\"span\");\n      branch.className = \"twBranch\";\n      branch.textContent = w.detached ? \"detached\" : w.branch || \"\";\n      where.append(name, branch);\n      if (w.backend) {\n        const be = twChip(\n          w.backend.label,\n          w.backend.label === \"prod\" ? \"warn\" : w.backend.label === \"local\" ? \"done\" : \"\",\n          \"Backend: \" + w.backend.url + \" (\" + w.backend.variable + \" in \" + w.backend.from + \")\"\n        );\n        be.classList.add(\"twBackend\");\n        where.appendChild(be);\n      }\n      twMetaInto(where, w);\n\n      const installing = w.install && w.install.status === \"running\";\n      const ready = !w.ready || w.ready.ready;\n\n      const tag = document.createElement(\"span\");\n      tag.className = \"twTag\";\n      if (running)\n        tag.textContent =\n          dev.status !== \"running\" ? \"booting\" : dev.active ? \"live :\" + dev.port : \"warm\";\n      else if (installing) tag.textContent = \"installing\";\n      else if (w.ready && !w.ready.pkg) tag.textContent = \"no package\";\n      else if (!ready) tag.textContent = \"needs install\";\n      else tag.textContent = w.main ? \"main\" : \"worktree\";\n      if (!running && !ready) tag.dataset.tone = \"warn\";\n      if (running && dev.status === \"running\") tag.dataset.tone = dev.active ? \"live\" : \"warm\";\n      if (w.ready && w.ready.name) tag.title = w.ready.name;\n\n      const actions = document.createElement(\"div\");\n      actions.className = \"twActions\";\n\n      if (w.id !== null && !w.current) {\n        const open = document.createElement(\"button\");\n        open.textContent = \"Show\";\n        open.title = \"Show this worktree's history\";\n        open.addEventListener(\"click\", () => {\n          repoId = w.id;\n          syncState = null;\n          pushStateNow = null;\n          wtState = null;\n          selected = null;\n          $(\"repoPick\").value = String(w.id);\n          pull(true);\n        });\n        actions.appendChild(open);\n      }\n\n      if (running && dev.status === \"running\" && dev.active) {\n        const link = document.createElement(\"a\");\n        link.href = dev.url;\n        link.target = \"_blank\";\n        link.rel = \"noreferrer noopener\";\n        link.textContent = \"Open \" + dev.port;\n        actions.appendChild(link);\n      }\n\n      const toggle = document.createElement(\"button\");\n      const busyElsewhere = !!(twData && twData.rows.some((r) => r.name !== w.name && r.dev && r.dev.status !== \"exited\"));\n      if (!running && !ready) {\n        toggle.textContent = installing ? \"Installing…\" : (w.ready && w.ready.pm ? w.ready.pm : \"pnpm\") + \" install\";\n        toggle.disabled = installing || !(w.ready && w.ready.pkg);\n        toggle.title = w.ready && w.ready.pkg ? \"Install dependencies in this worktree\" : \"No package.json here\";\n      } else if (running && dev.active) {\n        toggle.textContent = \"Stop\";\n      } else if (running) {\n        toggle.textContent = \"Switch\";\n        toggle.title = \"Already warm — switches :\" + DEV_PORT + \" to this worktree with no restart\";\n      } else {\n        toggle.textContent = \"Boot\";\n        toggle.title = \"Starts this worktree, then switches :\" + DEV_PORT + \" to it\";\n      }\n      toggle.addEventListener(\"click\", () =>\n        !running && !ready ? installAction(w) : devAction(w, running && dev.active ? \"stop\" : \"start\")\n      );\n      actions.appendChild(toggle);\n\n      if (running && !dev.active) {\n        const drop = document.createElement(\"button\");\n        drop.textContent = \"Stop\";\n        drop.title = \"Shut this warm server down\";\n        drop.addEventListener(\"click\", (e) => {\n          e.stopPropagation();\n          devAction(w, \"stop\");\n        });\n        actions.appendChild(drop);\n      }\n\n      if (!w.main && w.id !== null && twExtraFor(w) && twExtraFor(w).cleanup && twExtraFor(w).cleanup.ok)\n        actions.appendChild(cleanupButton(w));\n      if (!w.main && w.id !== null) actions.appendChild(removeButton(w));\n\n      row.append(where, tag, actions);\n\n      // only the failures are worth reading; a healthy server just gets a port\n      const inst = w.install;\n      // keep the log up when an install finished but left nothing behind\n      if (inst && (inst.status !== \"done\" || !ready) && inst.log && inst.log.length) {\n        const log = document.createElement(\"div\");\n        log.className = \"twLog\";\n        log.textContent = inst.log.slice(-6).join(\"\\n\");\n        row.appendChild(log);\n      } else if (dev && (dev.status === \"exited\" || dev.status === \"starting\") && dev.log && dev.log.length) {\n        const log = document.createElement(\"div\");\n        log.className = \"twLog\";\n        log.textContent = dev.log.slice(-6).join(\"\\n\");\n        row.appendChild(log);\n      }\n      return row;\n    }\n\n    function drawWorktrees() {\n      const box = $(\"tw\");\n      if (!LOCAL || !twData || !twData.rows || twData.rows.length < 1) {\n        box.hidden = true;\n        return;\n      }\n      box.hidden = false;\n      if (twData.conflict) liveHint(twData.conflict, true);\n      const warm = twData.rows.filter((w) => w.dev && w.dev.status !== \"exited\").length;\n      const live = warm;\n      const blocked = twData.rows.filter((w) => w.ready && w.ready.pkg && !w.ready.ready).length;\n      $(\"twSummary\").textContent =\n        twData.rows.length +\n        (twData.rows.length === 1 ? \" tree\" : \" trees\") +\n        (warm ? \" · \" + warm + \" warm\" : \"\") +\n        (blocked ? \" · \" + blocked + \" need install\" : \"\") +\n        twExtraSummary();\n      const body = $(\"twBody\");\n      body.textContent = \"\";\n      twData.rows.forEach((w) => body.appendChild(twRow(w)));\n      twAfterDraw();\n\n      // a starting server settles within a few seconds; watch until it does\n      const starting = twData.rows.some(\n        (w) => (w.dev && w.dev.status === \"starting\") || (w.install && w.install.status === \"running\")\n      );\n      clearTimeout(twPoll);\n      if (starting && $(\"twBody\").hidden === false) twPoll = setTimeout(loadWorktrees, 1500);\n    }\n\n    async function loadWorktrees() {\n      if (!LOCAL) return;\n      try {\n        const res = await fetch(\"/api/worktrees?repo=\" + repoId, { cache: \"no-store\" });\n        const d = await res.json();\n        if (!res.ok) throw new Error(d.error);\n        twData = d;\n        loadTwExtra(false);\n        if (d.port) DEV_PORT = d.port;\n        drawWorktrees();\n      } catch (e) {\n        twData = null;\n        drawWorktrees();\n      }\n    }\n\n    /* ---------- create / remove / open a PR as a worktree ---------- */\n\n    let twArmed = { id: null, until: 0 }; // a Remove that has been clicked once and awaits the second click\n    let twBusy = false;\n\n    function switchToWorktree(id) {\n      if (id === null || id === undefined) return Promise.resolve();\n      repoId = id;\n      syncState = null;\n      pushStateNow = null;\n      wtState = null;\n      selected = null;\n      $(\"repoPick\").value = String(id);\n      return pull(true);\n    }\n\n    async function worktreeAction(params, busyLabel) {\n      if (twBusy) return null;\n      twBusy = true;\n      liveHint(busyLabel);\n      try {\n        const q = new URLSearchParams(params);\n        const res = await fetch(\"/api/worktree?\" + q, { method: \"POST\", headers: { \"x-git-graph\": \"1\" } });\n        const d = await res.json();\n        if (!res.ok) {\n          liveHint(d.error, true);\n          return null;\n        }\n        return d;\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n        return null;\n      } finally {\n        twBusy = false;\n      }\n    }\n\n    function buildTwTools() {\n      const box = $(\"twTools\");\n      if (box.dataset.built) return;\n      box.dataset.built = \"1\";\n\n      const create = document.createElement(\"form\");\n      create.className = \"twForm\";\n      create.innerHTML =\n        '<span class=\"twPrefix\">feature/</span>' +\n        '<input id=\"twNewName\" type=\"text\" placeholder=\"change-id\" spellcheck=\"false\" autocomplete=\"off\" />' +\n        '<label class=\"twCheck\"><input id=\"twNewInstall\" type=\"checkbox\" checked /> <span id=\"twSetupText\">install</span></label>' +\n        '<button type=\"submit\">Create worktree</button>';\n      create.title = \"New branch feature/<name> from origin/main, in its own worktree\";\n      create.addEventListener(\"submit\", async (e) => {\n        e.preventDefault();\n        const name = $(\"twNewName\").value.trim().toLowerCase();\n        if (!name) return $(\"twNewName\").focus();\n        const d = await worktreeAction(\n          { repo: repoId, action: \"create\", name, install: $(\"twNewInstall\").checked ? \"1\" : \"0\" },\n          \"creating feature/\" + name + \" from origin/main…\"\n        );\n        if (!d) return;\n        $(\"twNewName\").value = \"\";\n        await loadWorktrees();\n        await switchToWorktree(d.id);\n        liveHint(\n          \"created \" + d.name + \" on \" + d.branch + \" from \" + d.base + (d.installing && !d.installing.error ? \" · installing\" : \"\")\n        );\n      });\n\n      const pr = document.createElement(\"form\");\n      pr.className = \"twForm\";\n      pr.innerHTML =\n        '<span class=\"twPrefix\">#</span>' +\n        '<input id=\"twPrNumber\" type=\"text\" inputmode=\"numeric\" placeholder=\"PR\" spellcheck=\"false\" autocomplete=\"off\" />' +\n        '<button type=\"submit\">Open PR</button>';\n      pr.title = \"Check the PR's branch out in its own worktree, or go to the one that already has it\";\n      pr.addEventListener(\"submit\", async (e) => {\n        e.preventDefault();\n        const number = $(\"twPrNumber\").value.replace(/[^0-9]/g, \"\");\n        if (!number) return $(\"twPrNumber\").focus();\n        const d = await worktreeAction(\n          { repo: repoId, action: \"pr\", number, install: $(\"twNewInstall\").checked ? \"1\" : \"0\" },\n          \"opening PR #\" + number + \"…\"\n        );\n        if (!d) return;\n        $(\"twPrNumber\").value = \"\";\n        const title = d.pr && d.pr.title ? \" — \" + d.pr.title : \"\";\n        await loadWorktrees();\n        await switchToWorktree(d.id);\n        liveHint(\n          d.action === \"exists\"\n            ? \"PR #\" + number + \" is already open in \" + d.name + title\n            : \"opened PR #\" + number + \" in \" + d.name + title + (d.installing && !d.installing.error ? \" · installing\" : \"\")\n        );\n      });\n\n      box.append(create, pr);\n      twCleanAllInto(box);\n    }\n\n    function removeButton(w) {\n      const b = document.createElement(\"button\");\n      const armed = twArmed.id === w.id && Date.now() < twArmed.until;\n      b.className = armed ? \"twRemove twArmed\" : \"twRemove\";\n      b.textContent = armed ? \"Delete \" + w.name + \"?\" : \"Remove\";\n      b.title = armed\n        ? \"Deletes \" + w.path + \". The branch \" + (w.branch || \"\") + \" is kept. Click again to confirm.\"\n        : \"Remove this worktree (asks once more)\";\n      b.addEventListener(\"click\", async (e) => {\n        e.stopPropagation();\n        if (!(twArmed.id === w.id && Date.now() < twArmed.until)) {\n          twArmed = { id: w.id, until: Date.now() + 5000 };\n          drawWorktrees();\n          setTimeout(() => {\n            if (twArmed.id === w.id && Date.now() >= twArmed.until) drawWorktrees();\n          }, 5100);\n          return;\n        }\n        twArmed = { id: null, until: 0 };\n        const wasViewing = w.id === repoId;\n        const d = await worktreeAction({ repo: w.id, action: \"remove\" }, \"removing \" + w.name + \"…\");\n        if (!d) return drawWorktrees();\n        const said = \"removed \" + d.name + (d.branch ? \" · branch \" + d.branch + \" kept\" : \"\");\n        // the tree you were looking at is gone; land on the main checkout\n        const main = wasViewing && twData ? twData.rows.find((r) => r.main) : null;\n        if (main) await switchToWorktree(main.id);\n        await loadWorktrees();\n        liveHint(said);\n      });\n      return b;\n    }\n\n    /* ---------- per-tree status: agents, PR + CI, ahead/behind, clean-up ---------- */\n\n    let twExtra = null; // { at, rows: { normPath: {...} }, prError }\n    let twExtraLoading = false;\n    let twExtraTimer = null;\n\n    const twKey = (p) => String(p).replace(/\\\\/g, \"/\").toLowerCase();\n    const twExtraFor = (w) => (twExtra && twExtra.rows ? twExtra.rows[twKey(w.path)] : null);\n\n    function twAgo(ms) {\n      const s = Math.round(ms / 1000);\n      if (s < 60) return s + \"s\";\n      if (s < 3600) return Math.round(s / 60) + \"m\";\n      return Math.round(s / 3600) + \"h\";\n    }\n\n    async function loadTwExtra(force) {\n      if (!LOCAL || twExtraLoading) return;\n      if (!force && twExtra && twExtra.repo === repoId && Date.now() - twExtra.at < 45000) return;\n      twExtraLoading = true;\n      try {\n        const res = await fetch(\"/api/worktrees/extra?repo=\" + repoId + (force ? \"&force=1\" : \"\"), { cache: \"no-store\" });\n        const d = await res.json();\n        if (!res.ok) throw new Error(d.error);\n        d.repo = repoId;\n        twExtra = d;\n      } catch (e) {\n        twExtra = { repo: repoId, at: Date.now(), rows: {}, prError: String(e.message || e) };\n      } finally {\n        twExtraLoading = false;\n      }\n      if (twData) drawWorktrees();\n      clearTimeout(twExtraTimer);\n      // keep the agent dots honest while the panel is open\n      if ($(\"twBody\").hidden === false) twExtraTimer = setTimeout(() => loadTwExtra(false), 60000);\n    }\n\n    function twChip(text, tone, title, href) {\n      const el = document.createElement(href ? \"a\" : \"span\");\n      el.className = \"twChip\";\n      if (tone) el.dataset.tone = tone;\n      el.textContent = text;\n      if (title) el.title = title;\n      if (href) {\n        el.href = href;\n        el.target = \"_blank\";\n        el.rel = \"noreferrer noopener\";\n        el.addEventListener(\"click\", (e) => e.stopPropagation());\n      }\n      return el;\n    }\n\n    function twMetaInto(where, w) {\n      const x = twExtraFor(w);\n      if (!x) return;\n      const meta = document.createElement(\"span\");\n      meta.className = \"twMeta\";\n\n      const lead = x.agents && x.agents[0];\n      if (lead) {\n        const words = { working: \"working\", blocked: \"needs you?\", waiting: \"your turn\", idle: \"idle\" };\n        const tone = { working: \"live\", blocked: \"warn\", waiting: \"turn\", idle: \"\" }[lead.state];\n        const more = x.agents.length > 1 ? \" +\" + (x.agents.length - 1) : \"\";\n        const chip = twChip(\n          \"● \" + words[lead.state] + (lead.state === \"working\" ? \"\" : \" \" + twAgo(lead.age)) + more,\n          tone,\n          x.agents.map((s) => (s.title || s.id.slice(0, 8)) + \" — \" + words[s.state] + \", \" + twAgo(s.age) + \" ago\").join(\"\\n\")\n        );\n        chip.classList.add(\"twAgent\");\n        meta.appendChild(chip);\n      }\n\n      if (x.pr) {\n        const p = x.pr;\n        let text = \"#\" + p.number;\n        let tone = \"\";\n        if (p.state === \"merged\") {\n          text += \" merged → \" + p.base;\n          tone = \"done\";\n        } else {\n          if (p.draft) text += \" draft\";\n          if (x.ci) text += x.ci.state === \"pass\" ? \" ✓\" : x.ci.state === \"fail\" ? \" ✗\" : x.ci.state === \"pending\" ? \" …\" : \"\";\n          if (p.review === \"APPROVED\") text += \" approved\";\n          else if (p.review === \"CHANGES_REQUESTED\") text += \" changes asked\";\n          if (p.mergeable === \"CONFLICTING\") text += \" conflicts\";\n          tone = x.ci && x.ci.state === \"fail\" ? \"warn\" : p.mergeable === \"CONFLICTING\" ? \"warn\" : x.ci && x.ci.state === \"pass\" ? \"live\" : \"\";\n        }\n        const failing = x.ci && x.ci.failing && x.ci.failing.length ? \"\\nfailing: \" + x.ci.failing.map((f) => f.name).join(\", \") : \"\";\n        meta.appendChild(twChip(text, tone, p.title + \" → \" + p.base + failing, p.url));\n      }\n\n      if (x.gone) meta.appendChild(twChip(\"upstream gone\", \"\", \"Its remote branch was deleted\"));\n      else if (x.ahead || x.behind)\n        meta.appendChild(\n          twChip(\n            (x.ahead ? \"↑\" + x.ahead : \"\") + (x.ahead && x.behind ? \" \" : \"\") + (x.behind ? \"↓\" + x.behind : \"\"),\n            x.ahead ? \"turn\" : \"\",\n            (x.ahead ? x.ahead + \" to push\" : \"\") + (x.ahead && x.behind ? \", \" : \"\") + (x.behind ? x.behind + \" to pull\" : \"\") + \" · \" + x.upstream\n          )\n        );\n      else if (x.branch && !x.upstream && !w.main) meta.appendChild(twChip(\"not pushed\", \"\", \"No upstream yet\"));\n\n      if (x.dirty) meta.appendChild(twChip(x.dirty + \" changed\", \"warn\", \"Uncommitted or untracked files\"));\n\n      if (meta.childNodes.length) where.appendChild(meta);\n    }\n\n    function cleanupButton(w) {\n      const x = twExtraFor(w);\n      const key = \"c\" + w.id;\n      const b = document.createElement(\"button\");\n      const armed = twArmed.id === key && Date.now() < twArmed.until;\n      b.className = armed ? \"twRemove twArmed\" : \"twClean\";\n      b.textContent = armed ? \"Delete tree + branch?\" : \"Clean up\";\n      b.title = armed\n        ? \"Removes \" + w.path + \" and deletes the local branch \" + (w.branch || \"\") + \". Click again to confirm.\"\n        : x.cleanup.reason + \" — remove the worktree and delete its local branch\";\n      b.addEventListener(\"click\", async (e) => {\n        e.stopPropagation();\n        if (!(twArmed.id === key && Date.now() < twArmed.until)) {\n          twArmed = { id: key, until: Date.now() + 5000 };\n          drawWorktrees();\n          setTimeout(() => twArmed.id === key && Date.now() >= twArmed.until && drawWorktrees(), 5100);\n          return;\n        }\n        twArmed = { id: null, until: 0 };\n        const wasViewing = w.id === repoId;\n        const d = await worktreeAction({ repo: w.id, action: \"cleanup\" }, \"cleaning up \" + w.name + \"…\");\n        if (!d) return drawWorktrees();\n        const main = wasViewing && twData ? twData.rows.find((r) => r.main) : null;\n        if (main) await switchToWorktree(main.id);\n        await loadWorktrees();\n        loadTwExtra(true);\n        liveHint(\n          \"removed \" + d.name + (d.deleted ? \" and deleted \" + d.branch : \" · branch kept: \" + d.keptWhy) + \" (#\" + d.pr + \" merged)\"\n        );\n      });\n      return b;\n    }\n\n    function twCleanAllInto(box) {\n      let b = $(\"twCleanAll\");\n      if (!b) {\n        b = document.createElement(\"button\");\n        b.id = \"twCleanAll\";\n        b.className = \"twClean\";\n        b.addEventListener(\"click\", async () => {\n          if (!(twArmed.id === \"all\" && Date.now() < twArmed.until)) {\n            twArmed = { id: \"all\", until: Date.now() + 5000 };\n            twCleanAllInto(box);\n            setTimeout(() => twArmed.id === \"all\" && Date.now() >= twArmed.until && twCleanAllInto(box), 5100);\n            return;\n          }\n          twArmed = { id: null, until: 0 };\n          const viewing = twData && twData.rows.find((r) => r.id === repoId);\n          const d = await worktreeAction({ repo: repoId, action: \"cleanup-all\" }, \"cleaning up merged worktrees…\");\n          if (!d) return twCleanAllInto(box);\n          const gone = d.cleaned.map((c) => c.name);\n          const main = twData ? twData.rows.find((r) => r.main) : null;\n          if (viewing && gone.includes(viewing.name) && main) await switchToWorktree(main.id);\n          await loadWorktrees();\n          loadTwExtra(true);\n          liveHint(\n            \"cleaned \" + gone.length + (gone.length === 1 ? \" tree\" : \" trees\") +\n              (d.skipped.length ? \" · kept \" + d.skipped.map((s) => s.name + \" (\" + s.reason + \")\").join(\", \") : \"\"),\n            d.skipped.length > 0 && gone.length === 0\n          );\n        });\n        box.appendChild(b);\n      }\n      const ready = twData ? twData.rows.filter((w) => !w.main && w.id !== null && (twExtraFor(w) || {}).cleanup && twExtraFor(w).cleanup.ok) : [];\n      const armed = twArmed.id === \"all\" && Date.now() < twArmed.until;\n      b.hidden = ready.length === 0;\n      b.className = armed ? \"twClean twArmed\" : \"twClean\";\n      b.textContent = armed ? \"Delete \" + ready.length + \" trees + branches?\" : \"Clean up merged (\" + ready.length + \")\";\n      b.title = ready.map((w) => w.name + \" — \" + twExtraFor(w).cleanup.reason).join(\"\\n\");\n\n      let r = $(\"twRecheck\");\n      if (!r) {\n        r = document.createElement(\"button\");\n        r.id = \"twRecheck\";\n        r.className = \"twClean\";\n        r.textContent = \"Recheck PRs\";\n        r.title = \"Read PRs, CI and agent sessions again\";\n        r.addEventListener(\"click\", () => loadTwExtra(true));\n        box.appendChild(r);\n      }\n      r.disabled = twExtraLoading;\n    }\n\n    function twExtraSummary() {\n      if (!twExtra || !twData) return \"\";\n      let working = 0;\n      let turn = 0;\n      let merged = 0;\n      for (const w of twData.rows) {\n        const x = twExtraFor(w);\n        if (!x) continue;\n        if (x.agents && x.agents.some((s) => s.state === \"working\")) working++;\n        else if (x.agents && x.agents.some((s) => s.state === \"waiting\" || s.state === \"blocked\")) turn++;\n        if (x.cleanup && x.cleanup.ok) merged++;\n      }\n      return (\n        (working ? \" · \" + working + \" agent\" + (working === 1 ? \"\" : \"s\") + \" working\" : \"\") +\n        (turn ? \" · \" + turn + \" waiting on you\" : \"\") +\n        (merged ? \" · \" + merged + \" merged, ready to clean\" : \"\")\n      );\n    }\n\n    function twAfterDraw() {\n      const setup = twData && twData.setup;\n      const label = $(\"twSetupText\");\n      if (label) {\n        label.textContent = setup ? \"setup\" : \"install\";\n        label.parentNode.title = setup\n          ? \"From \" + setup.source + \": \" +\n            (setup.copy.length ? \"copy \" + setup.copy.join(\", \") : \"\") +\n            (setup.copy.length && setup.run.length ? \", then \" : \"\") +\n            (setup.run.length ? \"run \" + setup.run.join(\" → \") : \"\")\n          : \"Run the package manager's install in the new worktree\";\n      }\n      const box = $(\"twTools\");\n      if (box && box.dataset.built) twCleanAllInto(box);\n      if (twExtra && twExtra.prError && twExtra.repo === repoId) {\n        const t = $(\"twSummary\");\n        if (t) t.title = twExtra.prError;\n      }\n    }\n\n    async function installAction(w) {\n      try {\n        const res = await fetch(\"/api/install?repo=\" + w.id, { method: \"POST\", headers: { \"x-git-graph\": \"1\" } });\n        const d = await res.json();\n        if (!res.ok) return liveHint(d.error, true);\n        liveHint((d.copied && d.copied.length ? \"copied \" + d.copied.join(\", \") + \" — \" : \"\") + \"installing \" + w.name);\n        await loadWorktrees();\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n      }\n    }\n\n    async function devAction(w, action) {\n      try {\n        const res = await fetch(\"/api/dev?repo=\" + w.id + \"&action=\" + action, {\n          method: \"POST\",\n          headers: { \"x-git-graph\": \"1\" },\n        });\n        const d = await res.json();\n        if (!res.ok) return liveHint(d.error, true);\n        liveHint(\n          action === \"stop\"\n            ? \"stopped \" + w.name\n            : d.status === \"running\"\n              ? \"switched :\" + d.port + \" to \" + w.name\n              : \"booting \" + w.name + \" — :\" + d.port + \" switches when it is ready\"\n        );\n        await loadWorktrees();\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n      }\n    }\n\n    /* ---------- release view (local runner only) ---------- */\n\n    let view = \"changes\";\n    let rlMode = \"mine\";\n    let rlData = null;\n    let rlOpenKey = null;\n    let rlSeq = 0;\n    try {\n      const saved = localStorage.getItem(\"gg.view2\");\n      view = [\"changes\", \"graph\", \"release\", \"worktrees\"].includes(saved) ? saved : \"changes\";\n      const asked = new URLSearchParams(location.search).get(\"view\");\n      if ([\"changes\", \"graph\", \"release\", \"worktrees\"].includes(asked)) view = asked;\n      rlMode = localStorage.getItem(\"gg.rlMode\") || \"mine\";\n    } catch (e) {\n      // private mode: defaults stand\n    }\n\n    const el = (tag, cls, text) => {\n      const n = document.createElement(tag);\n      if (cls) n.className = cls;\n      if (text != null) n.textContent = text;\n      return n;\n    };\n\n\n    /* ---------- Changes: the default view (same data as the Claude Code panel) ---------- */\n\n    let chData = null;\n    let chSeq = 0;\n    let chTimer = null;\n    let chShowQuiet = false;\n    let chArmed = { key: null, until: 0 };\n    let chBusy = false;\n    const chNeedsInstall = new Set();\n\n    function chSay(msg, bad) {\n      const m = $(\"chMsg\");\n      m.textContent = msg || \"\";\n      m.dataset.tone = bad ? \"bad\" : \"\";\n    }\n\n    async function chPost(pathAndQuery) {\n      const res = await fetch(pathAndQuery, { method: \"POST\", headers: { \"x-git-graph\": \"1\" } });\n      let d = {};\n      try {\n        d = await res.json();\n      } catch (e) {\n        // empty body\n      }\n      if (!res.ok || d.error) throw new Error(d.error || \"request failed (\" + res.status + \")\");\n      return d;\n    }\n\n    function chSchedule() {\n      clearTimeout(chTimer);\n      if (view !== \"changes\") return;\n      const booting = chData && chData.changes.some((c) => c.dev.status === \"booting\");\n      chTimer = setTimeout(() => {\n        if (document.hidden) return chSchedule();\n        loadChanges(false);\n      }, booting ? 2500 : 20000);\n    }\n\n    // what a row will look like, so the table holds its shape while the first answer is read\n    function chSkeleton() {\n      const port = $(\"chPort\");\n      port.textContent = \"\";\n      port.append(el(\"span\", \"lbl\", \"On :\" + DEV_PORT), el(\"span\", \"chSkelBar\", \"\"));\n      const body = $(\"chBody\");\n      body.textContent = \"\";\n      body.setAttribute(\"aria-busy\", \"true\");\n      body.append(el(\"div\", \"chGroup\", \"My changes\"));\n      for (let i = 0; i < 5; i++) {\n        const row = el(\"div\", \"chRow chSkel\");\n        row.setAttribute(\"aria-hidden\", \"true\");\n        for (const w of [9, 46 - i * 5, 18, 14, 26, 18, 16]) {\n          const bar = el(\"span\", \"chSkelBar\", \"\");\n          bar.style.width = w + (w === 9 ? \"px\" : \"%\");\n          row.append(bar);\n        }\n        body.append(row);\n      }\n      $(\"chMeta\").textContent = \"Reading branches, worktrees and PRs…\";\n    }\n\n    function chFailed(msg) {\n      const body = $(\"chBody\");\n      body.removeAttribute(\"aria-busy\");\n      body.textContent = \"\";\n      const box = el(\"div\", \"chEmpty chError\");\n      box.append(el(\"span\", null, \"Couldn't read changes: \" + msg + \" \"));\n      const retry = el(\"button\", null, \"Try again\");\n      retry.addEventListener(\"click\", () => loadChanges(true));\n      box.append(retry);\n      body.append(box);\n      $(\"chPort\").textContent = \"\";\n      $(\"chMeta\").textContent = \"\";\n    }\n\n    function chRefreshBusy(on) {\n      const b = $(\"chRefresh\");\n      b.disabled = on;\n      b.textContent = on ? \"Refreshing…\" : \"Refresh\";\n    }\n\n    // One request at a time. A call made while one is out asks again once it lands; it never\n    // throws the earlier answer away. Dropping all but the newest meant that, with answers taking a\n    // few seconds and repo events arriving every few seconds, nothing was ever drawn.\n    let chInflight = null;\n    let chQueued = null; // null: nothing waiting; otherwise whether the waiting call forces\n    async function loadChanges(force) {\n      if (chInflight) {\n        chQueued = chQueued === true || !!force;\n        if (!chData) chSkeleton(); // a repo switch cleared the table; don't leave the old one up\n        return chInflight;\n      }\n      const forRepo = repoId ?? 0;\n      if (!chData) chSkeleton();\n      if (force) chRefreshBusy(true);\n      clearTimeout(chTimer);\n      chInflight = (async () => {\n        try {\n          const res = await fetch(\"/api/changes?repo=\" + forRepo + (force ? \"&force=1\" : \"\"), { cache: \"no-store\" });\n          const d = await res.json();\n          if (forRepo !== (repoId ?? 0)) return; // the picker moved on; the queued call reads the new repo\n          if (!res.ok || d.error) throw new Error(d.error || \"could not read changes (\" + res.status + \")\");\n          chData = d;\n          if (d.port) DEV_PORT = d.port;\n          $(\"chHeadOn\").textContent = \"On :\" + DEV_PORT;\n          $(\"chBody\").removeAttribute(\"aria-busy\");\n          if ($(\"chMsg\").dataset.tone === \"bad\") chSay(\"\");\n          renderChanges();\n        } catch (e) {\n          if (forRepo !== (repoId ?? 0)) return;\n          const msg = String(e.message || e) === \"Failed to fetch\" ? \"gg isn't answering — is it still running?\" : String(e.message || e);\n          // keep what is on screen; only an empty table turns into the error\n          if (chData) chSay(\"Couldn't refresh: \" + msg, true);\n          else chFailed(msg);\n        } finally {\n          if (force) chRefreshBusy(false);\n        }\n      })();\n      await chInflight;\n      chInflight = null;\n      if (chQueued !== null) {\n        const again = chQueued;\n        chQueued = null;\n        return loadChanges(again);\n      }\n      chSchedule();\n    }\n\n    function chAgo(ms) {\n      const s = Math.max(0, Math.round(ms / 1000));\n      if (s < 5) return \"just now\";\n      if (s < 60) return s + \"s ago\";\n      if (s < 3600) return Math.round(s / 60) + \"m ago\";\n      return Math.round(s / 3600) + \"h ago\";\n    }\n\n    const chShort = (b) => String(b || \"\").replace(/^(feature|feat|fix|design|docs|chore)\\//, \"\");\n    const chQuiet = (c) =>\n      c.kind === \"mine\" && c.dev.status === \"off\" && !(c.session && c.session.state !== \"idle\") && !(c.pr && c.pr.state === \"open\") && !c.unpushed;\n\n    function renderChanges() {\n      const d = chData;\n      if (!d) return;\n      const port = $(\"chPort\");\n      port.textContent = \"\";\n      port.append(el(\"span\", \"lbl\", \"On :\" + (d.onPort ? d.onPort.port : DEV_PORT)));\n      if (d.onPort) {\n        port.append(el(\"b\", null, d.onPort.branch || d.onPort.worktree.name));\n        const c = d.changes.find((x) => x.worktree && x.worktree.path === d.onPort.worktree.path);\n        if (c && c.backend) port.append(chBackendChip(c.backend));\n        const open = el(\"a\", null, \"Open\");\n        open.href = \"http://localhost:\" + d.onPort.port;\n        open.target = \"_blank\";\n        open.rel = \"noreferrer noopener\";\n        port.append(open);\n      } else port.append(el(\"span\", null, \"nothing yet; Preview a change\"));\n\n      const body = $(\"chBody\");\n      body.textContent = \"\";\n      const mine = d.changes.filter((c) => c.kind === \"mine\");\n      const loud = mine.filter((c) => !chQuiet(c));\n      const quiet = mine.filter(chQuiet);\n      const group = (label, list, extra) => {\n        const g = el(\"div\", \"chGroup\");\n        g.append(el(\"span\", null, label + \" · \" + list.length));\n        if (extra) g.append(extra);\n        body.append(g);\n      };\n\n      let toggle = null;\n      if (quiet.length) {\n        toggle = el(\"button\", null, chShowQuiet ? \"hide \" + quiet.length + \" quiet\" : \"+ \" + quiet.length + \" quiet branches\");\n        toggle.title = \"Branches with no server, no working session, no open PR and nothing unpushed\";\n        toggle.addEventListener(\"click\", () => {\n          chShowQuiet = !chShowQuiet;\n          renderChanges();\n        });\n      }\n      group(\"My changes\", loud, toggle);\n      for (const c of loud) body.append(chRow(c));\n      if (chShowQuiet) for (const c of quiet) body.append(chRow(c));\n      if (!loud.length && !chShowQuiet) body.append(el(\"div\", \"chEmpty\", \"Nothing running or open. Start a session in Claude Code, or show the quiet branches.\"));\n\n      const review = d.changes.filter((c) => c.kind === \"review\");\n      group(\"To review\", review);\n      for (const c of review) body.append(chRow(c));\n      if (!review.length) body.append(el(\"div\", \"chEmpty\", \"No open PRs waiting on you or headed for dev.\"));\n\n      const shipped = d.changes.filter((c) => c.kind === \"shipped\");\n      group(\"Shipped · last 3 days\", shipped);\n      for (const c of shipped) body.append(chRow(c));\n      if (!shipped.length) body.append(el(\"div\", \"chEmpty\", \"Nothing of yours merged in the last 3 days.\"));\n\n      $(\"chMeta\").textContent =\n        (d.prError ? d.prError + \" · \" : \"\") +\n        \"updated \" + chAgo(Date.now() - d.at) +\n        (d.refreshing || d.stale ? \" · updating…\" : \"\") +\n        (d.refreshError && !d.refreshing ? \" · last update failed: \" + d.refreshError : \"\");\n    }\n\n    function chBackendChip(b) {\n      const chip = el(\"span\", \"chChip\", b.label);\n      if (b.label === \"prod\") chip.dataset.tone = \"prod\";\n      chip.title = b.url + \" (\" + b.variable + \" in \" + b.from + \")\";\n      return chip;\n    }\n\n    function chRow(c) {\n      const row = el(\"div\", \"chRow\");\n      row.dataset.live = String(c.dev.status === \"live\");\n      const key = c.kind + \":\" + c.branch;\n\n      const st = el(\"span\", \"chState\");\n      const working = c.session && c.session.state !== \"idle\";\n      if (c.dev.status === \"live\") st.dataset.s = \"live\";\n      else if (working) st.dataset.s = \"work\";\n      st.setAttribute(\"role\", \"img\");\n      st.setAttribute(\"aria-label\", c.dev.status === \"live\" ? \"on the port\" : working ? \"a session is working\" : \"idle\");\n\n      const name = el(\"div\", \"chName\");\n      const head = el(\"strong\", null, c.title || chShort(c.branch));\n      head.title = c.title || c.branch;\n      const bits = [c.branch];\n      if (c.kind === \"review\" && c.author) bits.unshift(c.author);\n      if (c.worktree) bits.push(c.worktree.name);\n      if (c.session && c.session.title) bits.push(\"session: \" + c.session.title);\n      if (c.unpushed) bits.push(c.unpushed + \" unpushed\");\n      const sub = el(\"small\", null, bits.join(\" · \"));\n      sub.title = c.worktree ? c.worktree.path : c.branch;\n      name.append(head, sub);\n\n      const on = el(\"div\");\n      if (c.dev.status === \"live\") {\n        const chip = el(\"span\", \"chChip\", \"● live\");\n        chip.dataset.tone = \"live\";\n        on.append(chip);\n      } else if (c.dev.status === \"warm\" || c.dev.status === \"booting\") on.append(el(\"span\", \"chChip\", c.dev.status));\n      else on.append(el(\"span\", \"chChip\", c.worktree ? \"off\" : \"no tree\"));\n\n      const be = el(\"div\");\n      if (c.worktree && chData.backends.length) {\n        const sel = el(\"select\", \"chSel\");\n        sel.setAttribute(\"aria-label\", \"Backend for \" + c.branch);\n        const labels = [...new Set([...(c.backend ? [c.backend.label] : []), ...chData.backends])];\n        if (!c.backend) sel.append(new Option(\"none\", \"\"));\n        for (const l of labels) sel.append(new Option(l, l, false, !!c.backend && c.backend.label === l));\n        if (c.backend && c.backend.label === \"prod\") sel.dataset.tone = \"prod\";\n        if (c.backend) sel.title = c.backend.url + \" (\" + c.backend.variable + \" in \" + c.backend.from + \")\";\n        sel.addEventListener(\"change\", () => chSwitchBackend(c, sel));\n        be.append(sel);\n      } else if (c.backend) be.append(chBackendChip(c.backend));\n      else be.append(el(\"span\", \"chChip\", \"—\"));\n\n      const pr = el(\"div\", \"chPr\");\n      if (c.pr) {\n        const top = el(\"span\");\n        const a = el(\"a\", null, \"#\" + c.pr.number);\n        a.href = c.pr.url || \"#\";\n        a.target = \"_blank\";\n        a.rel = \"noreferrer noopener\";\n        top.append(a);\n        if (c.pr.state === \"merged\") top.append(document.createTextNode(\" merged → \" + c.pr.base));\n        else {\n          if (c.pr.draft) top.append(document.createTextNode(\" draft\"));\n          else if (c.pr.review === \"APPROVED\") top.append(document.createTextNode(\" approved\"));\n          if (c.pr.checks) {\n            const ck = el(\"span\", null, c.pr.checks === \"pass\" ? \" ✓\" : c.pr.checks === \"fail\" ? \" ✗ \" + c.pr.failing.join(\", \") : \" …\");\n            ck.dataset.c = c.pr.checks;\n            ck.title =\n              (c.pr.checks === \"pass\" ? \"required checks pass\" : c.pr.checks === \"fail\" ? \"required checks failing\" : \"required checks running\") +\n              (c.pr.optionalFailing.length ? \"; optional failing: \" + c.pr.optionalFailing.join(\", \") : \"\");\n            top.append(ck);\n          }\n          if (c.pr.mergeable === \"CONFLICTING\") {\n            const k = el(\"span\", null, \" conflicts\");\n            k.dataset.c = \"fail\";\n            top.append(k);\n          }\n        }\n        pr.append(top);\n        if (c.pr.state === \"open\" && c.pr.base !== \"dev\") pr.append(el(\"span\", null, \"into \" + c.pr.base));\n      } else pr.append(el(\"span\", null, \"no PR\"));\n\n      const dots = el(\"div\", \"chDots\");\n      const where = [\"dev\", \"uat\", \"main\"].filter((s) => c.stages[s]);\n      dots.title = where.length ? \"in \" + where.join(\", \") : \"not in dev, uat or main yet\";\n      dots.setAttribute(\"role\", \"img\");\n      dots.setAttribute(\"aria-label\", dots.title);\n      for (const s of [\"dev\", \"uat\", \"main\"]) {\n        const i = el(\"i\");\n        i.dataset.on = String(!!c.stages[s]);\n        dots.append(i);\n      }\n\n      const act = el(\"div\", \"chAct\");\n      act.append(chAction(c, key));\n\n      row.append(st, name, on, be, pr, dots, act);\n      return row;\n    }\n\n    function chAction(c, key) {\n      const btn = (label, fn, primary) => {\n        const b = el(\"button\", null, label);\n        if (primary) b.dataset.primary = \"true\";\n        b.addEventListener(\"click\", async () => {\n          if (chBusy) return;\n          chBusy = true;\n          b.disabled = true;\n          try {\n            await fn(b);\n          } catch (e) {\n            chSay(String(e.message || e), true);\n          } finally {\n            chBusy = false;\n            b.disabled = false;\n          }\n        });\n        return b;\n      };\n      if (c.kind === \"shipped\") {\n        const b = btn(\"Iterate\", () => chClaim(c.pr ? String(c.pr.number) : c.branch, \"iterating on \" + c.branch));\n        b.title = \"Check this change's branch out in an idle worktree; the next change goes out as a new PR\";\n        return b;\n      }\n      if (c.kind === \"review\" || !c.worktree) {\n        const b = btn(\"Load + preview\", () => chClaim(c.pr ? String(c.pr.number) : c.branch, \"loading \" + c.branch));\n        b.title = \"Check it out in an idle worktree and put it on :\" + DEV_PORT;\n        return b;\n      }\n      const p = c.pr;\n      if (p && p.state === \"open\" && p.base === \"dev\" && !p.draft && p.checks === \"pass\" && p.mergeable !== \"CONFLICTING\") {\n        const armed = chArmed.key === key && Date.now() < chArmed.until;\n        const b = btn(armed ? \"Merge #\" + p.number + \" into dev?\" : \"Merge to dev\", async () => {\n          if (!(chArmed.key === key && Date.now() < chArmed.until)) {\n            chArmed = { key, until: Date.now() + 6000 };\n            renderChanges();\n            setTimeout(() => {\n              if (chArmed.key === key && Date.now() >= chArmed.until) renderChanges();\n            }, 6100);\n            return;\n          }\n          chArmed = { key: null, until: 0 };\n          chSay(\"merging #\" + p.number + \" into dev…\");\n          const d = await chPost(\"/api/merge?repo=\" + (repoId ?? 0) + \"&number=\" + p.number);\n          chSay(\"merged #\" + d.number + \" \" + d.branch + \" into dev with a merge commit\");\n          await loadChanges(true);\n        }, !armed);\n        if (armed) b.dataset.armed = \"true\";\n        b.title = armed\n          ? \"Click again to merge #\" + p.number + \" into dev with a merge commit. This changes dev for everyone.\"\n          : \"Required checks pass. Asks once before it merges.\";\n        return b;\n      }\n      if (c.dev.status === \"live\") {\n        const a = el(\"a\", null, \"Open :\" + DEV_PORT);\n        a.href = \"http://localhost:\" + DEV_PORT;\n        a.target = \"_blank\";\n        a.rel = \"noreferrer noopener\";\n        return a;\n      }\n      if (chNeedsInstall.has(c.worktree.path)) {\n        return btn(\"Install\", async () => {\n          await chPost(\"/api/install?repo=\" + c.worktree.id);\n          chNeedsInstall.delete(c.worktree.path);\n          chSay(\"installing in \" + c.worktree.name + \"; Preview when it finishes (Worktrees tab shows progress)\");\n          renderChanges();\n        });\n      }\n      const b = btn(\"Preview\", () => chPreview(c.worktree, c.branch));\n      if (c.worktree.id === null || c.worktree.id === undefined) {\n        b.disabled = true;\n        b.title = \"gg has not listed this worktree yet; refresh\";\n      } else b.title = \"Put \" + c.branch + \" on :\" + DEV_PORT + \" (stays warm when you switch away)\";\n      return b;\n    }\n\n    async function chPreview(tree, label) {\n      chSay(\"starting \" + label + \" on :\" + DEV_PORT + \"…\");\n      try {\n        await chPost(\"/api/dev?repo=\" + tree.id);\n      } catch (e) {\n        if (/no node_modules|run install/.test(String(e.message))) {\n          chNeedsInstall.add(tree.path);\n          renderChanges();\n          throw new Error(tree.name + \" needs an install first; use Install on its row\");\n        }\n        throw e;\n      }\n      chSay(label + \" is starting on :\" + DEV_PORT);\n      await loadChanges(false);\n    }\n\n    async function chClaim(target, doing) {\n      chSay(doing + \"… (finding an idle worktree)\");\n      const d = await chPost(\"/api/claim?repo=\" + (repoId ?? 0) + \"&target=\" + encodeURIComponent(target));\n      if (d.busy) {\n        chSay(d.how, true);\n        return;\n      }\n      if (String(d.install).startsWith(\"needed\")) {\n        await chPost(\"/api/install?repo=\" + d.id);\n        chSay(d.target + \" is in \" + d.name + \"; installing (the lockfile differs), then Preview it\");\n        await loadChanges(false);\n        return;\n      }\n      await chPreview({ id: d.id, path: d.path, name: d.name }, d.target);\n    }\n\n    async function chSwitchBackend(c, sel) {\n      const to = sel.value;\n      if (!to) return;\n      let main = \"\";\n      if (c.worktree.main) {\n        if (!confirm(\"This is your main checkout. Write VITE_API_URL for \" + to + \" into its .env.local?\")) {\n          renderChanges();\n          return;\n        }\n        main = \"&main=1\";\n      }\n      sel.disabled = true;\n      try {\n        const d = await chPost(\"/api/backend?repo=\" + c.worktree.id + \"&to=\" + encodeURIComponent(to) + main);\n        chSay(\n          c.worktree.name + \" now uses \" + to + \" (.env.local)\" + (d.restarted ? \"; its server restarted\" : \"\") + (d.warning ? \". Note: \" + d.warning : \"\"),\n          !!d.warning\n        );\n        await loadChanges(false);\n      } catch (e) {\n        chSay(String(e.message || e), true);\n        renderChanges();\n      }\n    }\n\n    function setView(v) {\n      view = v;\n      document.body.dataset.view = v;\n      $(\"release\").hidden = v !== \"release\";\n      $(\"changes\").hidden = v !== \"changes\";\n      if (v === \"changes\") loadChanges(false);\n      else if (graphStale) {\n        graphStale = false;\n        pull(false);\n      }\n      else clearTimeout(chTimer);\n      if (v === \"worktrees\") {\n        $(\"twHead\").setAttribute(\"aria-expanded\", \"true\");\n        $(\"twBody\").hidden = false;\n        $(\"twTools\").hidden = false;\n        buildTwTools();\n        loadWorktrees();\n      }\n      [...$(\"viewTabs\").querySelectorAll(\"button\")].forEach((b) => b.setAttribute(\"aria-selected\", String(b.dataset.view === v)));\n      try {\n        localStorage.setItem(\"gg.view2\", v);\n      } catch (e) {}\n      if (v === \"release\") loadRelease(false);\n    }\n\n    async function loadRelease(force) {\n      const seq = ++rlSeq;\n      $(\"rlMeta\").textContent = force ? \"Refreshing the registry…\" : \"Reading the release registry…\";\n      $(\"rlMeta\").dataset.tone = \"\";\n      try {\n        const res = await fetch(\"/api/release?repo=\" + repoId + (force ? \"&force=1\" : \"\"), { cache: \"no-store\" });\n        const d = await res.json();\n        if (seq !== rlSeq) return;\n        if (!res.ok || d.error) throw new Error(d.error || \"release view failed\");\n        rlData = d;\n        renderRelease();\n      } catch (e) {\n        if (seq !== rlSeq) return;\n        $(\"rlMeta\").textContent = String(e.message || e);\n        $(\"rlMeta\").dataset.tone = \"bad\";\n      }\n    }\n\n    function tagEl(t) {\n      const s = el(\"span\", \"rlTag\", t.text);\n      s.dataset.kind = t.kind;\n      return s;\n    }\n\n    function actionEl(a, onDetail) {\n      if (!a) return null;\n      if (a.detail) {\n        const b = el(\"button\", \"\", a.label);\n        b.addEventListener(\"click\", onDetail);\n        return b;\n      }\n      const l = el(\"a\", \"\", a.label);\n      l.href = a.href;\n      l.target = \"_blank\";\n      l.rel = \"noreferrer noopener\";\n      return l;\n    }\n\n    function prRow(r) {\n      const key = \"pr\" + r.pr;\n      const wrap = el(\"div\");\n      const row = el(\"div\", \"rlRow\");\n      row.dataset.open = String(rlOpenKey === key);\n\n      const main = el(\"button\", \"rlMain\");\n      main.setAttribute(\"aria-expanded\", String(rlOpenKey === key));\n      main.title = \"Show where this change is stuck\";\n      main.append(el(\"span\", \"id\", r.id), el(\"span\", \"ttl\", r.title));\n      const toggle = () => {\n        rlOpenKey = rlOpenKey === key ? null : key;\n        renderRelease();\n      };\n      main.addEventListener(\"click\", toggle);\n\n      const tags = el(\"div\", \"rlTags\");\n      r.tags.forEach((t) => tags.appendChild(tagEl(t)));\n      if (r.stage === \"review\" && !r.tags.length && rlData && rlData.requireApproval)\n        tags.appendChild(tagEl({ kind: \"ok\", text: r.mine ? \"Green and clean\" : \"Ready to review\" }));\n\n      const act = el(\"div\", \"rlAct\");\n      const a = actionEl(r.action, () => {\n        rlOpenKey = key;\n        renderRelease();\n      });\n      if (a) act.appendChild(a);\n      else if (r.wait) act.appendChild(el(\"span\", \"wait\", r.wait));\n\n      row.append(main, tags, act, el(\"span\", \"rlBy\", r.byline));\n      wrap.appendChild(row);\n\n      if (rlOpenKey === key) {\n        const card = el(\"div\", \"rlCard\");\n        card.appendChild(el(\"span\", \"where\", \"Reading the gates…\"));\n        wrap.appendChild(card);\n        fillCard(card, r);\n      }\n      return wrap;\n    }\n\n    async function fillCard(card, r) {\n      try {\n        const res = await fetch(\n          \"/api/release/change?repo=\" + repoId + \"&id=\" + encodeURIComponent(r.changeId || \"\") + \"&pr=\" + r.pr,\n          { cache: \"no-store\" }\n        );\n        const d = await res.json();\n        if (!res.ok || d.error) throw new Error(d.error || \"could not read this change\");\n        card.textContent = \"\";\n\n        const top = el(\"div\", \"top\");\n        const h = el(\"h4\", \"\", d.title || r.title);\n        h.appendChild(el(\"span\", \"\", \"#\" + r.pr));\n        top.append(h, el(\"span\", \"open\", \"● Open\"));\n        card.appendChild(top);\n        card.appendChild(\n          el(\"span\", \"where\", (d.branch || r.branch) + \" → \" + (d.base || r.base) + (d.head ? \" · head \" + d.head : \"\") + (d.planning ? \" · Planning \" + d.planning : \"\"))\n        );\n\n        const gates = el(\"div\", \"rlGates\");\n        d.gates.forEach((g) => {\n          const s = el(\"span\", \"s\", g.state);\n          s.dataset.s = g.state;\n          const t = el(\"span\", \"t\", g.text);\n          (g.links || []).forEach((lk) => {\n            const a = el(\"a\", \"\", lk.label);\n            a.href = lk.href;\n            a.target = \"_blank\";\n            a.rel = \"noreferrer noopener\";\n            t.appendChild(a);\n          });\n          gates.append(el(\"span\", \"g\", g.name), s, t);\n        });\n        card.appendChild(gates);\n\n        if (d.conflicts) {\n          const c = el(\"div\", \"rlConf\");\n          if (!d.conflicts.files.length) {\n            c.appendChild(el(\"span\", \"\", \"git finds no conflicting files right now. GitHub may not have recomputed yet.\"));\n          } else {\n            const p = el(\"span\");\n            p.append(el(\"b\", \"\", d.conflicts.files.length + (d.conflicts.files.length === 1 ? \" file\" : \" files\") + \" conflict with \" + d.integration + \": \"));\n            d.conflicts.files.slice(0, 6).forEach((f, i) => {\n              if (i) p.append(\", \");\n              p.append(el(\"code\", \"\", f));\n            });\n            if (d.conflicts.files.length > 6) p.append(\" and \" + (d.conflicts.files.length - 6) + \" more\");\n            c.appendChild(p);\n            if (d.conflicts.with.length) {\n              const w = el(\"span\");\n              w.append(el(\"b\", \"\", \"Collides with: \"));\n              d.conflicts.with.forEach((x, i) => {\n                if (i) w.append(\" · \");\n                w.append(el(\"code\", \"\", x.id + (x.pr ? \" #\" + x.pr : \"\")));\n              });\n              c.appendChild(w);\n            }\n            // the release flow's rule, said where the decision is made\n            c.appendChild(\n              el(\"span\", \"\", \"Resolve it on this branch: stack on that change (Depends-On) or wait for it to release. Never merge \" + d.integration + \" in.\")\n            );\n          }\n          card.appendChild(c);\n        }\n\n        const acts = el(\"div\", \"acts\");\n        const blockers = d.gates.filter((g) => g.state === \"BLOCKED\" && !/^Stage|^Production/.test(g.name)).length;\n        acts.appendChild(el(\"span\", \"note\", blockers ? blockers + (blockers === 1 ? \" gate is\" : \" gates are\") + \" blocked before this can be staged.\" : \"\"));\n        const btns = el(\"div\", \"btns\");\n        const open = el(\"a\", \"\", \"Open #\" + r.pr);\n        open.href = r.url;\n        open.target = \"_blank\";\n        open.rel = \"noreferrer noopener\";\n        btns.appendChild(open);\n        if (r.action && r.action.href && r.action.href !== r.url) btns.appendChild(actionEl(r.action));\n        acts.appendChild(btns);\n        card.appendChild(acts);\n      } catch (e) {\n        card.textContent = String(e.message || e);\n      }\n    }\n\n    function group(title, note, items, opts) {\n      const g = el(\"section\", \"rlGroup\");\n      const head = el(\"div\", \"rlGroupHead\");\n      head.append(el(\"h3\", \"\", title), el(\"span\", \"n\", String(opts && opts.count != null ? opts.count : items.length)));\n      if (note) head.appendChild(el(\"p\", \"\", note));\n      g.appendChild(head);\n      items.forEach((n) => g.appendChild(n));\n      if (opts && opts.more) g.appendChild(opts.more);\n      return g;\n    }\n\n    function plainRow(id, title, tags, act, byline, faded) {\n      const row = el(\"div\", \"rlRow\");\n      if (faded) row.dataset.faded = \"true\";\n      const main = el(\"div\", \"rlMain\");\n      main.append(el(\"span\", \"id\", id), el(\"span\", \"ttl\", title));\n      const t = el(\"div\", \"rlTags\");\n      (tags || []).forEach((x) => t.appendChild(tagEl(x)));\n      const a = el(\"div\", \"rlAct\");\n      if (act) a.appendChild(act);\n      row.append(main, t, a, el(\"span\", \"rlBy\", byline || \"\"));\n      return row;\n    }\n\n    let rlDevAll = false;\n\n    function renderRelease() {\n      const d = rlData;\n      if (!d) return;\n      if (d.untracked) {\n        $(\"rlHeadline\").textContent = \"This repository isn’t in the release registry.\";\n        $(\"rlDetail\").textContent = (d.slug || \"It\") + \" has no entry in codewiki’s changes/repos.yml, so there is no release status to show.\";\n        $(\"rlPipe\").textContent = \"\";\n        $(\"rlGroups\").textContent = \"\";\n        $(\"rlMeta\").textContent = \"\";\n        return;\n      }\n\n      $(\"rlHeadline\").textContent = d.verdict.headline;\n      $(\"rlDetail\").textContent = d.verdict.detail;\n      const at = new Date(d.registryAt);\n      $(\"rlMeta\").textContent =\n        \"Registry \" + at.toLocaleTimeString(undefined, { hour: \"numeric\", minute: \"2-digit\" }) + (d.liveCi ? \" · CI live\" : \" · CI from the registry\");\n      $(\"rlMeta\").dataset.tone = \"\";\n\n      const pipe = $(\"rlPipe\");\n      pipe.textContent = \"\";\n      d.pipeline.forEach((p) => {\n        const s = el(\"div\", \"rlStation\");\n        if (p.tone) s.dataset.tone = p.tone;\n        if (p.cp) s.dataset.cp = p.cp;\n        if (p.title) s.title = p.title;\n        s.append(el(\"b\", \"\", p.label), el(\"strong\", \"\", p.count), el(\"span\", \"\", p.sub));\n        pipe.appendChild(s);\n      });\n\n      [...$(\"rlSeg\").querySelectorAll(\"button\")].forEach((b) => b.setAttribute(\"aria-selected\", String(b.dataset.mode === rlMode)));\n\n      const out = $(\"rlGroups\");\n      out.textContent = \"\";\n      const rows = d.rows.filter((r) => r.stage !== \"offbase\");\n      const by = (fn) => rows.filter(fn).map(prRow);\n\n      if (!d.requireApproval) {\n        // no review gate: what is blocked, what is still being checked, what is ready\n        const only = (fn) => by((r) => (rlMode === \"mine\" ? r.mine : true) && fn(r));\n        const blocked = only((r) => r.stage === \"author\");\n        if (blocked.length)\n          out.appendChild(\n            group(\n              rlMode === \"mine\" ? \"Needs you\" : \"Blocked by its author\",\n              rlMode === \"mine\" ? \"Your PRs, blocked by something only you can fix\" : \"CI, conflicts, a draft or requested changes\",\n              blocked\n            )\n          );\n        const checking = only((r) => r.stage === \"review\");\n        if (checking.length)\n          out.appendChild(group(\"Still checking\", \"No CI result on the latest commit yet, or GitHub hasn't worked out whether it merges\", checking));\n        const ready = only((r) => r.stage === \"ready\");\n        if (ready.length) out.appendChild(group(\"Ready for UAT\", \"CI green and merges cleanly. Waiting for the release coordinator to select them\", ready));\n      } else if (rlMode === \"mine\") {\n        const needs = by((r) => r.mine && r.stage === \"author\");\n        if (needs.length) out.appendChild(group(\"Needs you\", \"Your PRs, blocked by something only you can fix\", needs));\n        const waiting = by((r) => r.mine && r.stage === \"review\");\n        if (waiting.length) out.appendChild(group(\"Waiting on a reviewer\", \"Green and clean. Each needs an approval from someone other than you.\", waiting));\n        const approved = by((r) => r.mine && r.stage === \"approved\");\n        if (approved.length) out.appendChild(group(\"Approved, not labelled\", \"These can take the ready-for-uat label\", approved));\n        const ready = by((r) => r.mine && r.stage === \"ready\");\n        if (ready.length) out.appendChild(group(\"Ready for UAT\", \"Waiting for the release coordinator to select them\", ready));\n        const others = rows.filter((r) => !r.mine && (r.stage === \"review\" || r.stage === \"author\"));\n        others.sort((a, b) => (a.stage === \"review\" ? 0 : 1) - (b.stage === \"review\" ? 0 : 1));\n        if (others.length) out.appendChild(group(\"You could review\", \"Nothing ships without a second approver, so reviewing is release work\", others.map(prRow)));\n      } else {\n        const blocked = by((r) => r.stage === \"author\");\n        if (blocked.length) out.appendChild(group(\"Blocked by its author\", \"CI, conflicts, a draft or requested changes\", blocked));\n        const review = by((r) => r.stage === \"review\");\n        if (review.length) out.appendChild(group(\"Needs an approval\", \"Green and clean, waiting for someone other than the author\", review));\n        const approved = by((r) => r.stage === \"approved\");\n        if (approved.length) out.appendChild(group(\"Approved, not labelled\", \"These can take the ready-for-uat label\", approved));\n        const ready = by((r) => r.stage === \"ready\");\n        if (ready.length) out.appendChild(group(\"Ready for UAT\", \"Waiting for the release coordinator to select them\", ready));\n      }\n\n      // a change with a part in another repo ships whole or not at all\n      const half = d.halfReady.slice().sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0));\n      if (half.length) {\n        const items = half.map((h) => {\n          const ok = (s) => [\"on-integration\", \"released\", \"controller-published\"].includes(s);\n          const repos = [];\n          h.parts.forEach((p) => {\n            if (!repos.some((x) => x.repo === p.repo && x.ok === ok(p.status))) repos.push({ repo: p.repo, ok: ok(p.status) });\n          });\n          const lagging = h.parts.filter((p) => !ok(p.status));\n          const text = lagging.map((p) => p.repo + \" #\" + p.pr + \" \" + p.status).slice(0, 3).join(\" · \") || \"one part is not ready\";\n          return plainRow(h.id, text, repos.map((x) => ({ kind: x.ok ? \"ok\" : \"warn\", text: x.repo })), null, h.mine ? \"You\" : h.owner);\n        });\n        out.appendChild(group(\"Half-ready across repos\", \"One part is ready, another is not. The whole change waits.\", items));\n      }\n\n      const dev = d.inDev;\n      if (dev.total) {\n        const list = rlMode === \"mine\" ? dev.rows.slice().sort((a, b) => (b.mine ? 1 : 0) - (a.mine ? 1 : 0)) : dev.rows;\n        const shown = rlDevAll ? list : list.slice(0, 3);\n        const items = shown.map((r) =>\n          plainRow(r.id, \"In \" + d.roles.integration + (r.repos.length > 1 ? \" · \" + r.repos.join(\", \") : \"\"), r.deps ? [{ kind: \"info\", text: \"Stacked on \" + r.deps }] : [], null, (r.mine ? \"You\" : r.owner) + \" · \" + r.age, !rlDevAll)\n        );\n        const more = el(\"button\", \"rlMore\", rlDevAll ? \"Show fewer\" : \"Show all \" + dev.total);\n        more.addEventListener(\"click\", () => {\n          rlDevAll = !rlDevAll;\n          renderRelease();\n        });\n        const note =\n          dev.mine + \" yours. Newest \" + dev.newest + \", oldest \" + dev.oldest + \".\" +\n          (d.noRelease ? \" No coordinated release has been recorded yet, so nothing moves on to \" + (d.roles.staging || \"uat\") + \".\" : \"\");\n        out.appendChild(group(\"In \" + d.roles.integration + \", waiting for a release\", note, items, { count: dev.total, more }));\n      }\n\n      const hy = d.hygiene;\n      const hyRows = [];\n      hy.offBase.forEach((o) => {\n        const a = el(\"a\", \"\", \"Open #\" + o.pr);\n        a.href = o.url;\n        a.target = \"_blank\";\n        a.rel = \"noreferrer noopener\";\n        hyRows.push(\n          plainRow(\"#\" + o.pr + \" targets \" + o.base, \"Only the release system may write \" + o.base + (o.noId ? \", and it has no Change-ID\" : \"\"), [{ kind: \"fail\", text: \"Breaks the flow\" }], a, o.byline)\n        );\n      });\n      if (hy.local.gone) hyRows.push(plainRow(hy.local.gone + \" branches gone on origin\", \"Local branches whose remote branch was deleted\", [], null, \"local\"));\n      if (hy.local.never)\n        hyRows.push(plainRow(hy.local.never + \" never pushed\", hy.local.newestNever ? \"Newest: \" + hy.local.newestNever.name : \"\", [], null, \"local\"));\n      if (hy.local.unpushed) hyRows.push(plainRow(hy.local.unpushed + \" with unpushed commits\", \"Ahead of their remote branch\", [], null, \"local\"));\n      if (hyRows.length) out.appendChild(group(\"Hygiene\", \"Not blocking this release, but it will confuse the next one\", hyRows));\n    }\n\n    function drawPush() {\n      const b = $(\"push\");\n      const p = pushStateNow;\n      if (!p || !p.branch) {\n        b.hidden = true;\n        return;\n      }\n      b.hidden = false;\n      if (!p.upstream) {\n        b.disabled = false;\n        b.textContent = `publish → origin/${p.branch}`;\n        b.title = `Push ${p.branch} to origin and track it`;\n      } else if (p.behind > 0) {\n        b.disabled = true;\n        b.textContent = `push blocked — ${p.behind}↓ on ${p.upstream}`;\n        b.title = \"Sync first; this tool never force-pushes\";\n      } else if (p.ahead === 0) {\n        b.disabled = true;\n        b.textContent = `nothing to push`;\n        b.title = \"\";\n      } else {\n        b.disabled = false;\n        b.innerHTML = `push <b>${p.ahead}↑</b> → ${p.upstream}`;\n        b.title = `Push ${p.ahead} commit(s) to ${p.upstream}`;\n      }\n    }\n\n    async function doPush() {\n      const b = $(\"push\");\n      const was = b.innerHTML;\n      b.disabled = true;\n      b.textContent = \"Pushing…\";\n      try {\n        const res = await fetch(`/api/push?repo=${repoId}`, {\n          method: \"POST\",\n          headers: { \"x-git-graph\": \"1\" },\n        });\n        const r = await res.json();\n        if (!res.ok) {\n          liveHint(r.error, true);\n          b.innerHTML = was;\n          b.disabled = false;\n          return;\n        }\n        await pull(true);\n        liveHint(\n          r.action === \"none\"\n            ? \"nothing to push\"\n            : r.action === \"published\"\n              ? `published ${r.branch} → ${r.upstream}`\n              : `pushed ${r.pushed} → ${r.upstream}`\n        );\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n        b.innerHTML = was;\n        b.disabled = false;\n      }\n    }\n\n    async function doSync() {\n      const b = $(\"sync\");\n      const was = b.innerHTML;\n      b.disabled = true;\n      b.textContent = \"Syncing…\";\n      try {\n        const res = await fetch(\n          `/api/sync?repo=${repoId}&target=${encodeURIComponent(syncState.target)}`,\n          { method: \"POST\", headers: { \"x-git-graph\": \"1\" } }\n        );\n        const r = await res.json();\n        if (!res.ok) {\n          liveHint(r.conflicts?.length ? `${r.error}: ${r.conflicts.slice(0, 3).join(\", \")}` : r.error, true);\n          b.innerHTML = was;\n          b.disabled = false;\n          return;\n        }\n        await pull(false);\n        liveHint(\n          r.action === \"none\"\n            ? `already up to date with ${r.target}`\n            : `${r.action} · ${r.branch} ← ${r.target} · undo: ${r.undo}`\n        );\n      } catch (e) {\n        liveHint(String(e.message || e), true);\n        b.innerHTML = was;\n        b.disabled = false;\n      }\n    }\n\n    // a fetch on a big repo can outlive a later request; only the newest one may paint\n    let pullSeq = 0;\n\n    // one graph read at a time; asks made meanwhile become one more read after it\n    let pullInflight = null;\n    let pullInflightRepo = null;\n    let pullAgain = null; // null, or whether the queued read fetches\n    let graphStale = false;\n    async function pull(doFetch) {\n      if (pullInflight) {\n        if (pullInflightRepo !== repoId) pullSeq++; // a different repo was picked: drop the old answer\n        pullAgain = pullAgain === true || !!doFetch;\n        return pullInflight;\n      }\n      pullInflightRepo = repoId;\n      pullInflight = pullNow(doFetch);\n      try {\n        await pullInflight;\n      } finally {\n        pullInflight = null;\n      }\n      if (pullAgain !== null) {\n        const again = pullAgain;\n        pullAgain = null;\n        return pull(again);\n      }\n    }\n\n    async function pullNow(doFetch) {\n      const seq = ++pullSeq;\n      const btn = $(\"refresh\");\n      const was = btn.textContent;\n      btn.disabled = true;\n      btn.textContent = doFetch ? \"Fetching…\" : \"Loading…\";\n      try {\n        const q = new URLSearchParams();\n        if (doFetch) q.set(\"fetch\", \"1\");\n        if (repoId !== null) q.set(\"repo\", String(repoId));\n        const res = await fetch(`/api/log?${q}`, { cache: \"no-store\" });\n        const data = await res.json();\n        if (seq !== pullSeq) return; // superseded while in flight — drop it\n        if (!res.ok) throw new Error(data.error || \"runner error\");\n        repoId = data.repoId;\n        drawRepos(data.repos, data.repoId);\n        cpServer = data.checkpoints || null;\n        meName = data.me || null;\n        syncState = data.sync;\n        pushStateNow = data.push;\n        wtState = data.status;\n        drawSync();\n        drawPush();\n        drawWorkingTree();\n        loadWorktrees();\n        if (view === \"release\") loadRelease(false);\n\n        const before = new Set(commits.map((c) => c.full));\n        remoteOverride = data.remote || \"\";\n        // the picker already names the repo, so the heading carries the branch\n        const keepSel = selected !== null && commits[selected] ? commits[selected].full : null;\n        if (!load(data.log, LOCAL ? data.repo : `${data.repo} · ${data.branch}`))\n          throw new Error(\"no commits in this repo\");\n        drawBranchChip(data.branch);\n        if (keepSel && byHash.has(keepSel)) select(byHash.get(keepSel).i);\n\n        const fresh = commits.filter((c) => !before.has(c.full)).length;\n        const time = new Date().toLocaleTimeString(undefined, { hour: \"numeric\", minute: \"2-digit\" });\n        liveHint(before.size === 0 ? `live · ${time}` : `${fresh ? `+${fresh} new` : \"up to date\"} · ${time}`);\n      } catch (e) {\n        if (seq === pullSeq) liveHint(String(e.message || e), true);\n      } finally {\n        if (seq === pullSeq) {\n          btn.disabled = false;\n          btn.textContent = was;\n        }\n      }\n    }\n\n    if (LOCAL) {\n      $(\"refresh\").hidden = false;\n      $(\"auto\").hidden = false;\n      $(\"refresh\").addEventListener(\"click\", () => pull(true));\n      $(\"viewTabs\").hidden = false;\n      [...$(\"viewTabs\").querySelectorAll(\"button\")].forEach((b) => b.addEventListener(\"click\", () => setView(b.dataset.view)));\n      [...$(\"rlSeg\").querySelectorAll(\"button\")].forEach((b) =>\n        b.addEventListener(\"click\", () => {\n          rlMode = b.dataset.mode;\n          try {\n            localStorage.setItem(\"gg.rlMode\", rlMode);\n          } catch (e) {}\n          rlOpenKey = null;\n          renderRelease();\n        })\n      );\n      $(\"rlFetch\").addEventListener(\"click\", () => loadRelease(true));\n      $(\"chRefresh\").addEventListener(\"click\", () => loadChanges(true));\n      $(\"chLoad\").addEventListener(\"submit\", async (e) => {\n        e.preventDefault();\n        const target = $(\"chTarget\").value.trim().replace(/^#/, \"\");\n        if (!target) return $(\"chTarget\").focus();\n        if (chBusy) return;\n        chBusy = true;\n        try {\n          await chClaim(target, \"loading \" + target);\n          $(\"chTarget\").value = \"\";\n        } catch (err) {\n          chSay(String(err.message || err), true);\n        } finally {\n          chBusy = false;\n        }\n      });\n      document.addEventListener(\"visibilitychange\", () => {\n        if (!document.hidden && view === \"changes\") loadChanges(false);\n      });\n      setView(view);\n      $(\"sync\").addEventListener(\"click\", doSync);\n      $(\"push\").addEventListener(\"click\", doPush);\n      $(\"twHead\").addEventListener(\"click\", () => {\n        const open = $(\"twHead\").getAttribute(\"aria-expanded\") === \"true\";\n        $(\"twHead\").setAttribute(\"aria-expanded\", open ? \"false\" : \"true\");\n        $(\"twBody\").hidden = open;\n        $(\"twTools\").hidden = open;\n        if (!open) {\n          buildTwTools();\n          loadWorktrees();\n        }\n      });\n      $(\"branchChip\").addEventListener(\"click\", openBranches);\n      $(\"brFilter\").addEventListener(\"input\", brDraw);\n      $(\"brScrim\").addEventListener(\"click\", (e) => e.target === $(\"brScrim\") && closeBranches());\n      $(\"brFilter\").addEventListener(\"keydown\", (e) => {\n        if (e.key === \"Enter\" && brRows[brActive]) {\n          e.preventDefault();\n          brRows[brActive].click();\n        } else if (e.key === \"ArrowDown\" || e.key === \"ArrowUp\") {\n          e.preventDefault();\n          if (!brRows.length) return;\n          brActive = (brActive + (e.key === \"ArrowDown\" ? 1 : brRows.length - 1)) % brRows.length;\n          brRows.forEach((r, i) => (r.dataset.active = String(i === brActive)));\n          brRows[brActive].scrollIntoView({ block: \"nearest\" });\n        }\n      });\n      $(\"wtHead\").addEventListener(\"click\", () => {\n        const open = $(\"wtHead\").getAttribute(\"aria-expanded\") === \"true\";\n        $(\"wtHead\").setAttribute(\"aria-expanded\", open ? \"false\" : \"true\");\n        $(\"wtBody\").hidden = open;\n      });\n      $(\"pickUp\").addEventListener(\"click\", (e) => openPicker(e.target.dataset.parent || null));\n      $(\"pickAdd\").addEventListener(\"click\", () => pickAt && addRepo(pickAt));\n      $(\"pickCancel\").addEventListener(\"click\", closePicker);\n      $(\"scrim\").addEventListener(\"click\", (e) => e.target === $(\"scrim\") && closePicker());\n\n      $(\"repoPick\").addEventListener(\"change\", (e) => {\n        if (e.target.value === \"__add\") return openPicker(null);\n        repoId = Number(e.target.value);\n        syncState = null;\n        pushStateNow = null;\n        wtState = null;\n        selected = null;\n        $(\"search\").value = \"\";\n        pull(true);\n        chData = null;\n        if (view === \"changes\") loadChanges(false);\n      });\n      $(\"auto\").addEventListener(\"click\", () => {\n        const b = $(\"auto\");\n        const on = b.getAttribute(\"aria-pressed\") === \"true\";\n        b.setAttribute(\"aria-pressed\", on ? \"false\" : \"true\");\n        clearInterval(autoTimer);\n        autoTimer = on ? null : setInterval(() => pull(true), 60000);\n        if (!on) pull(true);\n      });\n    }\n\n    applyTheme(readTheme());\n    $(\"theme\").addEventListener(\"click\", () => {\n      const next = THEME_ORDER[(THEME_ORDER.indexOf(readTheme()) + 1) % THEME_ORDER.length];\n      applyTheme(next);\n    });\n\n    drawSaved();\n    if (SEED.trim()) load(SEED, SEED_NAME);\n    else if (LOCAL) rowsEl.innerHTML = '<div class=\"empty\">Reading this repo…</div>';\n    /* ---------- live: the runner says when this tool or the repo changed ---------- */\n    if (LOCAL && \"EventSource\" in window) {\n      const myBuild = (document.querySelector('meta[name=\"gg-build\"]') || {}).content || null;\n      let opens = 0;\n      let lastLivePull = 0;\n      let liveTimer = null;\n      const livePull = () => {\n        // a burst of saves becomes one refresh, and refreshes stay at least 2.5s apart\n        clearTimeout(liveTimer);\n        const wait = Math.max(0, 2500 - (Date.now() - lastLivePull));\n        liveTimer = setTimeout(() => {\n          lastLivePull = Date.now();\n          // Changes reads its own cached answer; the graph catches up when it is shown\n          if (view === \"changes\") {\n            graphStale = true;\n            loadChanges(false);\n            return;\n          }\n          pull(false); // it reloads the worktree list itself\n        }, wait);\n      };\n      const es = new EventSource(\"/api/events\");\n      es.addEventListener(\"open\", () => {\n        // after the runner restarts, what it knows (dev servers, refs) may have moved on\n        if (++opens > 1) livePull();\n      });\n      es.addEventListener(\"build\", (e) => {\n        try {\n          const b = JSON.parse(e.data).build;\n          if (myBuild && b && b !== myBuild) location.reload();\n        } catch {\n          // a malformed event is not a reason to reload\n        }\n      });\n      // the runner finished a background read of Changes; pick up the new answer\n      es.addEventListener(\"changes\", () => {\n        if (view === \"changes\" && !document.hidden) loadChanges(false);\n      });\n      es.addEventListener(\"repo\", (e) => {\n        try {\n          if (JSON.parse(e.data).repo === repoId) livePull();\n        } catch {\n          // ignore\n        }\n      });\n    }\n\n    // fetch on open, so the sync button reflects the remote rather than a stale clone,\n    // and reopen on whichever repo this tab was last looking at\n    if (LOCAL)\n      (async () => {\n        try {\n          const list = (await (await fetch(\"/api/repos\", { cache: \"no-store\" })).json()).repos;\n          const want = list.find((r) => r.name === localStorage.getItem(REPO_KEY));\n          if (want) repoId = want.id;\n          drawRepos(list, want ? want.id : 0);\n          if (view === \"changes\") loadChanges(false);\n        } catch {\n          // no list endpoint reachable; pull() still falls back to the launch repo\n        }\n        pull(true);\n      })();\n  })();\n</script>\n";

const git = async (args, at) => (await run("git", args, { cwd: at, maxBuffer: 64 * 1024 * 1024 })).stdout;

const norm = (p) => path.resolve(p).toLowerCase().split(path.sep).join("/");

const isRepo = (p) => {
  try {
    return fs.existsSync(path.join(p, ".git"));
  } catch {
    return false;
  }
};

/**
 * Every repo this instance can show: the one you launched in, its siblings on
 * disk, any extra paths on the command line, and anything added from the UI.
 * The page picks by index, so a page can never point git at an arbitrary path.
 */
let repos = [];
let launchRoot = cwd;

// ids are positions in this list; it only ever appends, so a repo's id is stable
// for the life of the process even as repos appear or disappear on disk
const order = [];

function discover(launch) {
  const found = [launch];
  const parent = path.dirname(launch);
  try {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const p = path.join(parent, entry.name);
      if (p !== launch && isRepo(p)) found.push(p);
    }
  } catch {
    // parent unreadable — the launch repo alone is fine
  }
  for (const extra of [...extraPaths, ...readSaved()]) {
    const p = path.resolve(clean(extra));
    if (isRepo(p) && !found.includes(p)) found.push(p);
  }
  for (const p of found) if (!order.some((q) => norm(q) === norm(p))) order.push(p);
  repos = order.map((p, id) => ({
    id,
    name: path.basename(p),
    path: p,
    gone: !isRepo(p),
    ...(wtMeta.get(norm(p)) ? { worktree: true, ...wtMeta.get(norm(p)) } : {}),
  }));
}

/** every worktree attached to a repo; the first entry is the main one */
async function worktreesOf(at) {
  try {
    const out = await git(["worktree", "list", "--porcelain"], at);
    const list = [];
    let cur = null;
    for (const raw of out.split(String.fromCharCode(10))) {
      const line = raw.trimEnd();
      if (line.startsWith("worktree ")) {
        cur = { path: path.resolve(line.slice(9).trim()) };
        list.push(cur);
      } else if (!cur) continue;
      else if (line.startsWith("branch ")) cur.branch = line.slice(7).trim().replace("refs/heads/", "");
      else if (line === "detached") cur.detached = true;
      else if (line === "bare") cur.bare = true;
    }
    return list.filter((w) => !w.bare);
  } catch {
    return []; // old git, or not a work tree
  }
}

/** worktree metadata by normalised path: which repo it belongs to, and its branch */
const wtMeta = new Map();

/**
 * Linked worktrees usually live nowhere near their repo (C:wt-uat for a repo in
 * Documents), so the folder scan can't find them — ask git instead.
 */
// One scan at a time: a request that arrives mid-scan waits for that scan instead of
// starting its own (overlapping scans fought over git and none ever finished).
let expanding = null;
function expandWorktrees() {
  if (!expanding) expanding = expandOnce().finally(() => (expanding = null));
  return expanding;
}

async function expandOnce() {
  // Every worktree of a repo lists the same set, so ask each repo once: skip known
  // worktrees and anything an earlier listing already covered.
  const listed = new Set();
  for (const r of [...repos]) {
    if (r.gone || r.worktree || listed.has(norm(r.path))) continue;
    const list = await worktreesOf(r.path);
    for (const w of list) listed.add(norm(w.path));
    if (list.length < 2) continue;
    const main = list[0];
    for (const w of list.slice(1)) {
      if (!isRepo(w.path)) continue; // pruned but still listed
      wtMeta.set(norm(w.path), { of: path.basename(main.path), branch: w.branch || null, detached: !!w.detached });
      if (!order.some((p) => norm(p) === norm(w.path))) order.push(w.path);
    }
  }
  repos = order.map((p, id) => ({ id, name: path.basename(p), path: p, gone: !isRepo(p), ...(wtMeta.get(norm(p)) ? { worktree: true, ...wtMeta.get(norm(p)) } : {}) }));
}

/** repos still on disk, for the picker */
const liveRepos = () => {
  const live = repos.filter((r) => !r.gone);
  const group = (r) => (r.worktree ? r.of : r.name);
  return [...live]
    .sort((a, b) => {
      // the launch repo heads the list and keeps its own worktrees with it
      const home = repos[0] ? repos[0].name : null;
      const ga = group(a);
      const gb = group(b);
      if (ga !== gb) {
        if (ga === home) return -1;
        if (gb === home) return 1;
        return ga.localeCompare(gb);
      }
      if (!!a.worktree !== !!b.worktree) return a.worktree ? 1 : -1;
      return a.name.localeCompare(b.name);
    })
    .map(({ id, name, path: p, worktree, of, branch, detached }) => ({
      id,
      name,
      path: p,
      worktree,
      of,
      branch,
      detached,
    }));
};

const SAVED = path.join(process.env.USERPROFILE || process.env.HOME || ".", ".claude", "git-graph-repos.json");

function readSaved() {
  try {
    return JSON.parse(fs.readFileSync(SAVED, "utf8"));
  } catch {
    return [];
  }
}

function save(list) {
  try {
    fs.mkdirSync(path.dirname(SAVED), { recursive: true });
    fs.writeFileSync(SAVED, JSON.stringify(list, null, 2));
  } catch (e) {
    console.error("could not save repo list:", e.message);
  }
}

// no id means the launch repo; an id gg doesn't know is refused, never quietly swapped for the
// launch repo (right after a restart that booted the main checkout instead of the tree asked for)
const repoAt = (id) => {
  if (id === null || id === undefined || id === "") return repos[0];
  const r = repos[Number(id)];
  if (!r) throw new Error("gg doesn't know repo id " + id + " (it may have just restarted); reload and try again");
  return r;
};

// "Copy as path" on Windows wraps the path in quotes; drag-and-drop can add whitespace
const clean = (p) => (p || "").trim().replace(/^["']|["']$/g, "").trim();

/** directory listing for the folder picker — names only, never file contents */
function browse(at) {
  const dir = at ? path.resolve(clean(at)) : path.dirname(launchRoot);
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules")
    .map((e) => ({ name: e.name, repo: isRepo(path.join(dir, e.name)) }))
    .sort((a, b) => (a.repo === b.repo ? a.name.localeCompare(b.name) : a.repo ? -1 : 1));
  const up = path.dirname(dir);
  return { path: dir, parent: up === dir ? null : up, repo: isRepo(dir), entries };
}

/** the ref to sync from: the requested one, else this branch's own upstream */
async function resolveTarget(at, wanted) {
  if (wanted && /^[\w.\-/]+$/.test(wanted)) {
    try {
      await git(["rev-parse", "--verify", "--quiet", wanted], at);
      return wanted;
    } catch {
      // not in this repo — fall through to the upstream
    }
  }
  try {
    return (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], at)).trim();
  } catch {
    return null;
  }
}

/** how far HEAD sits from a target ref, plus whether the tree is clean */
async function tracking(at, wanted) {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (branch === "HEAD") return { target: null, detached: true };
  const target = await resolveTarget(at, wanted);
  if (!target) return { target: wanted || null, missing: true };
  const counts = await git(["rev-list", "--left-right", "--count", `${target}...HEAD`], at);
  const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
  const dirty = (await statusOf(at)).dirty;
  return { target, ahead, behind, dirty, inferred: target !== wanted };
}

const zsplit = (s) => s.split("\0").filter((x) => x !== "");

/** --name-status -z: letter, path; renames carry old and new */
function parseNameStatus(z) {
  const t = zsplit(z);
  const out = [];
  for (let i = 0; i < t.length; i++) {
    const code = t[i];
    if (!/^[A-Z][0-9]*$/.test(code)) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const from = t[++i];
      const to = t[++i];
      out.push({ code: letter, path: from + " -> " + to, key: to });
    } else {
      const p = t[++i];
      out.push({ code: letter, path: p, key: p });
    }
  }
  return out;
}

function parseNumstat(z) {
  const t = zsplit(z);
  const m = new Map();
  const n = (v) => (v === "-" ? null : Number(v));
  for (let i = 0; i < t.length; i++) {
    const bits = t[i].split("\t");
    if (bits.length < 3) continue;
    if (bits[2] === "") {
      i++; // old path
      const to = t[++i];
      if (to) m.set(to, { add: n(bits[0]), del: n(bits[1]) });
    } else {
      m.set(bits[2], { add: n(bits[0]), del: n(bits[1]) });
    }
  }
  return m;
}

/**
 * The working tree by CONTENT, not by stat. `git status` reports files whose
 * mtime moved but whose bytes are identical; diffing against the index instead
 * means a merely-touched file never shows up here and never blocks a sync.
 */
async function statusOf(at) {
  const [workZ, indexZ, untrackedZ, conflictZ] = await Promise.all([
    git(["diff", "--name-status", "-z"], at),
    git(["diff", "--cached", "--name-status", "-z"], at),
    // --directory collapses an untracked folder to one entry, the way git status does;
    // without it a stray node_modules lists twenty thousand files
    git(["ls-files", "--others", "--exclude-standard", "--directory", "--no-empty-directory", "-z"], at),
    git(["diff", "--name-only", "--diff-filter=U", "-z"], at),
  ]);

  const conflicted = new Set(zsplit(conflictZ));
  const unstaged = parseNameStatus(workZ).filter((f) => !conflicted.has(f.key));
  const staged = parseNameStatus(indexZ).filter((f) => !conflicted.has(f.key));
  const untracked = zsplit(untrackedZ).map((p) => ({ code: "?", path: p, key: p }));
  const conflicts = [...conflicted].map((p) => ({ code: "!", path: p, key: p }));

  let add = 0;
  let del = 0;
  try {
    const work = parseNumstat(await git(["diff", "--numstat", "-z"], at));
    const index = parseNumstat(await git(["diff", "--cached", "--numstat", "-z"], at));
    const attach = (list, m) => list.forEach((f) => Object.assign(f, m.get(f.key) || {}));
    attach(unstaged, work);
    attach(conflicts, work);
    attach(staged, index);
    for (const f of [...staged, ...unstaged]) {
      add += f.add || 0;
      del += f.del || 0;
    }
  } catch {
    // counts are a bonus; the file list stands without them
  }

  // untracked files do not block a rebase, so they do not count as dirty
  const blocking = staged.length + unstaged.length + conflicts.length;
  return {
    clean: blocking + untracked.length === 0,
    dirty: blocking > 0,
    staged,
    unstaged,
    untracked,
    conflicted: conflicts,
    add,
    del,
  };
}

const TAB = String.fromCharCode(9);

async function refList(at, scope) {
  const out = await git(
    ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)%09%(upstream:short)%09%(committerdate:unix)", scope],
    at
  );
  return out
    .split(String.fromCharCode(10))
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .map((l) => {
      const bits = l.split(TAB);
      return { name: bits[0], upstream: bits[1] || null, when: Number(bits[2]) || 0 };
    });
}

/** every branch you could switch to, newest first, with who already holds it */
async function branchesOf(at) {
  const [local, remote, wts] = await Promise.all([
    refList(at, "refs/heads"),
    refList(at, "refs/remotes"),
    worktreesOf(at),
  ]);
  const heldBy = new Map();
  for (const w of wts) if (w.branch) heldBy.set(w.branch, path.basename(w.path));

  let current = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (current === "HEAD") current = null;

  const here = path.basename(at);
  const locals = local.map((b) => ({
    ...b,
    held: heldBy.get(b.name) && heldBy.get(b.name) !== here ? heldBy.get(b.name) : null,
    current: b.name === current,
  }));

  // a remote branch is only worth listing when no local branch already tracks it
  const haveLocal = new Set(local.map((b) => b.name));
  const tracked = new Set(local.map((b) => b.upstream).filter(Boolean));
  const remotes = remote
    .filter((b) => b.name.includes("/") && !b.name.endsWith("/HEAD") && !tracked.has(b.name))
    .map((b) => ({ ...b, local: b.name.split("/").slice(1).join("/") }))
    .filter((b) => !haveLocal.has(b.local));

  return { current, detached: !current, local: locals, remote: remotes };
}

const firstError = (e) => {
  const lines = String(e.stderr || e.message || e)
    .split(String.fromCharCode(10))
    .map((l) => l.trim())
    .filter(Boolean);
  const head = lines.find((l) => l.startsWith("error:"));
  if (head && head.includes("overwritten by checkout")) {
    // git lists the colliding paths on the lines after the error; name them
    const files = lines.filter((l) => !/^(error|fatal|Please|Aborting)/.test(l) && !l.endsWith(":"));
    const more = files.length > 3 ? " (+" + (files.length - 3) + " more)" : "";
    return "would overwrite " + files.slice(0, 3).join(", ") + more + " — commit or stash first";
  }
  return (head ? head.slice(6).trim() : lines[0]) || "checkout failed";
};

/**
 * Switch branches. Unlike sync, a dirty tree is not refused up front: git carries
 * uncommitted changes across when they don't collide, which is what every editor
 * does. When they would collide, git's own message comes back verbatim.
 */
async function checkout(at, wanted) {
  if (!/^[\w.\-/]+$/.test(wanted || "")) throw new Error("not a valid branch name");

  const gitDir = path.resolve(at, (await git(["rev-parse", "--git-dir"], at)).trim());
  for (const f of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if (fs.existsSync(path.join(gitDir, f)))
      throw new Error("a merge or rebase is in progress — finish or abort it first");
  }

  const current = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (current === wanted) return { action: "none", branch: wanted };

  // a branch can only be checked out in one worktree at a time
  const held = (await worktreesOf(at)).find((w) => w.branch === wanted && norm(w.path) !== norm(at));
  if (held) throw new Error(wanted + " is already checked out in " + path.basename(held.path));

  const before = (await git(["rev-parse", "HEAD"], at)).trim();
  const has = async (ref) => {
    try {
      await git(["show-ref", "--verify", "--quiet", ref], at);
      return true;
    } catch {
      return false;
    }
  };

  const after = async () => (await git(["rev-parse", "HEAD"], at)).trim();

  if (await has("refs/heads/" + wanted)) {
    try {
      await git(["checkout", wanted], at);
    } catch (e) {
      throw new Error(firstError(e));
    }
    return { action: "switched", branch: wanted, before, after: await after() };
  }

  const remotes = (await git(["remote"], at))
    .split(String.fromCharCode(10))
    .map((r) => r.trim())
    .filter(Boolean);
  const head = wanted.split("/")[0];
  let remoteRef = remotes.includes(head) ? wanted : null;
  if (!remoteRef) {
    for (const r of remotes) {
      if (await has("refs/remotes/" + r + "/" + wanted)) {
        remoteRef = r + "/" + wanted;
        break;
      }
    }
  }
  if (!remoteRef || !(await has("refs/remotes/" + remoteRef))) throw new Error(wanted + " not found");
  const local = remoteRef.split("/").slice(1).join("/");
  if (await has("refs/heads/" + local)) {
    try {
      await git(["checkout", local], at);
    } catch (e) {
      throw new Error(firstError(e));
    }
    return { action: "switched", branch: local, before, after: await after() };
  }
  try {
    await git(["checkout", "-b", local, "--track", remoteRef], at);
  } catch (e) {
    throw new Error(firstError(e));
  }
  return { action: "created", branch: local, from: remoteRef, before, after: await after() };
}

/**
 * Dev servers, one per worktree.
 *
 * The page never sends a command or a path — only a repo index from the list this
 * process discovered, plus an optional port it validates. The command itself is
 * fixed here (or set once with --dev-cmd at launch), so nothing a page says can
 * become a shell argument.
 */
const devs = new Map();
// --dev-port wins, then { "devPort": n } in ~/.claude/git-graph.json, then 5186. Google sign-in
// only returns to the localhost ports the auth provider allows, so the port is worth pinning.
const configDevPort = (() => {
  try {
    const file = path.join(process.env.USERPROFILE || process.env.HOME || ".", ".claude", "git-graph.json");
    const n = Number(JSON.parse(fs.readFileSync(file, "utf8")).devPort);
    return Number.isInteger(n) && n > 0 && n < 65536 ? n : null;
  } catch {
    return null;
  }
})();
const DEV_BASE = Number(flag("--dev-port", configDevPort || 5186));
const WARM_MAX = Math.max(1, Number(flag("--warm", 3)));
const DEV_CMD = flag("--dev-cmd", "pnpm");
const LOG_KEEP = 40;

function devState(p) {
  const d = devs.get(norm(p));
  if (!d) return null;
  return {
    status: d.status,
    port: DEV_BASE,
    internal: d.port,
    url: "http://localhost:" + DEV_BASE,
    pid: d.proc && d.proc.pid,
    code: d.code,
    log: d.log.slice(-12),
    command: d.command,
    active: active === norm(p),
    lastUsed: d.lastUsed,
  };
}

/**
 * A fresh worktree has no node_modules, so `pnpm dev` resolves no vite and dies
 * with "'vite' is not recognized". Read that off disk instead of finding out by
 * failing. Never junction node_modules into a worktree — `git worktree remove`
 * deletes through the junction.
 */
function readiness(at) {
  const has = (f) => {
    try {
      return fs.existsSync(path.join(at, f));
    } catch {
      return false;
    }
  };
  const pkg = has("package.json");
  // .bin alone is wrong for a project with no binaries; the package managers'
  // own bookkeeping files are the reliable "an install happened here" marker
  const installed =
    has("node_modules") &&
    (has(path.join("node_modules", ".bin")) ||
      has(path.join("node_modules", ".modules.yaml")) ||
      has(path.join("node_modules", ".package-lock.json")) ||
      has(path.join("node_modules", ".yarn-state.yml")));
  const bin = installed;
  let pm = "pnpm";
  if (!has("pnpm-lock.yaml")) {
    if (has("yarn.lock")) pm = "yarn";
    else if (has("package-lock.json")) pm = "npm";
  }
  let name = null;
  try {
    name = JSON.parse(fs.readFileSync(path.join(at, "package.json"), "utf8")).name || null;
  } catch {
    // no or unreadable package.json
  }
  return { pkg, installed: installed && bin, pm, name, ready: pkg && installed && bin };
}

const installs = new Map();

function installState(p) {
  const i = installs.get(norm(p));
  if (!i) return null;
  return { status: i.status, code: i.code, log: i.log.slice(-12), command: i.command };
}

/** copy the files a worktree needs but git does not track */
function seedEnv(at) {
  const copied = [];
  if (norm(at) === norm(launchRoot)) return copied;
  for (const f of [".env", ".env.local", "amplify_outputs.json"]) {
    const from = path.join(launchRoot, f);
    const to = path.join(at, f);
    try {
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.copyFileSync(from, to);
        copied.push(f);
      }
    } catch {
      // unreadable or locked; the install still stands
    }
  }
  return copied;
}

function startInstall(repo) {
  const key = norm(repo.path);
  const live = installs.get(key);
  if (live && live.status === "running") return installState(repo.path);

  const info = readiness(repo.path);
  if (!info.pkg) throw new Error("no package.json in " + repo.name);

  const copied = seedEnv(repo.path);
  if (info.pm === "pnpm" && lockfileCurrent(repo.path)) {
    const entry = { proc: null, command: "pnpm install", status: "done", code: 0, copied, log: ["skipped: node_modules already matches pnpm-lock.yaml"] };
    installs.set(key, entry);
    const state = installState(repo.path);
    state.copied = copied;
    return state;
  }
  const command = info.pm + " install";
  const proc = spawn(command, { shell: true, cwd: repo.path, windowsHide: true });
  const entry = { proc, command, status: "running", code: null, log: [], copied };
  installs.set(key, entry);
  if (copied.length) entry.log.push("copied " + copied.join(", ") + " from " + path.basename(launchRoot));

  const take = (buf) => {
    for (const raw of String(buf).split(String.fromCharCode(10))) {
      const line = raw.trimEnd();
      if (!line) continue;
      entry.log.push(line);
      if (entry.log.length > LOG_KEEP) entry.log.shift();
    }
  };
  proc.stdout.on("data", take);
  proc.stderr.on("data", take);
  proc.on("exit", (code) => {
    entry.status = code === 0 ? "done" : "failed";
    entry.code = code;
  });
  proc.on("error", (e) => {
    entry.status = "failed";
    entry.log.push(String(e.message || e));
  });

  console.log("install: " + repo.name + " -> " + command + (copied.length ? " (copied " + copied.join(", ") + ")" : ""));
  const state = installState(repo.path);
  state.copied = copied;
  return state;
}

/**
 * Switching worktrees without a cold start.
 *
 * One Vite process cannot change its root — root, config, module graph and dep
 * cache are fixed when it boots. So every worktree gets its own Vite on a
 * private port, and a proxy on DEV_PORT decides which one answers. The browser
 * never leaves http://localhost:<DEV_PORT>, so the session cookie survives, and
 * switching to an already-warm tree is a pointer move, not a four-second boot.
 *
 * WARM_MAX servers stay alive; past that the least recently used is stopped.
 */
const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13) + String.fromCharCode(10);

let active = null;
const watchers = new Set();

const runningDevs = () => [...devs.entries()].filter((pair) => pair[1].status !== "exited");

// Vite --host binds both 0.0.0.0 and ::, so a port is free only when both are
function portIsFree(port) {
  const on = (host) =>
    new Promise((resolve) => {
      const probe = net.createServer();
      probe.once("error", (e) => resolve(e.code !== "EADDRINUSE" && e.code !== "EACCES")); // no IPv6 here is fine
      probe.listen({ port, host, exclusive: true }, () => probe.close(() => resolve(true)));
    });
  return on("0.0.0.0").then((v4) => v4 && on("::"));
}

// the next private port that neither our pool nor another program holds
async function freeInternalPort() {
  const used = new Set([...devs.values()].filter((d) => d.status !== "exited").map((d) => d.port));
  for (let port = DEV_BASE + 1; port < DEV_BASE + 400; port++) {
    if (used.has(port) || port === PORT) continue;
    if (await portIsFree(port)) return port;
  }
  throw new Error("no free port after :" + DEV_BASE);
}

function announceSwitch() {
  for (const res of watchers) {
    try {
      res.write("data: switch" + NL + NL);
    } catch {
      watchers.delete(res);
    }
  }
}

function setActive(key) {
  if (active === key) return;
  active = key;
  const entry = devs.get(key);
  if (entry) entry.lastUsed = Date.now();
  announceSwitch();
}

function killTree(entry) {
  if (!entry || !entry.proc) return;
  try {
    if (process.platform === "win32")
      spawnSync("taskkill", ["/pid", String(entry.proc.pid), "/T", "/F"], { windowsHide: true, timeout: 10000 });
    else process.kill(-entry.proc.pid, "SIGTERM");
  } catch {
    try {
      entry.proc.kill();
    } catch {
      // already gone
    }
  }
}

function trimPool() {
  const idle = runningDevs()
    .filter((pair) => pair[0] !== active)
    .sort((a, b) => (a[1].lastUsed || 0) - (b[1].lastUsed || 0));
  let over = runningDevs().length - WARM_MAX;
  while (over > 0 && idle.length) {
    const pair = idle.shift();
    killTree(pair[1]);
    pair[1].status = "exited";
    console.log("dev evict: " + path.basename(pair[0]) + " (coldest, keeping " + WARM_MAX + " warm)");
    over--;
  }
}

async function startDev(repo, opts = {}) {
  const key = norm(repo.path);
  const existing = devs.get(key);

  // already warm: the whole point — no boot, just a pointer move
  if (existing && existing.status !== "exited") {
    setActive(key);
    return devState(repo.path);
  }

  const info = readiness(repo.path);
  if (!info.ready)
    throw new Error(
      info.pkg
        ? repo.name + " has no node_modules — run install first"
        : repo.name + " has no package.json, so there is nothing to serve"
    );

  const port = await freeInternalPort();
  const command = DEV_CMD + " --dir " + JSON.stringify(repo.path) + " dev --port " + port + " --strictPort";
  const proc = spawn(command, { shell: true, cwd: repo.path, windowsHide: true });
  const entry = { proc, port, command, status: "starting", code: null, log: [], lastUsed: Date.now(), warmOnly: !!opts.warmOnly };
  devs.set(key, entry);

  const take = (buf) => {
    for (const raw of String(buf).split(NL)) {
      const line = raw.trimEnd();
      if (!line) continue;
      entry.log.push(line);
      if (entry.log.length > LOG_KEEP) entry.log.shift();
      if (entry.status === "starting" && (line.includes("Local:") || line.includes("ready in"))) {
        entry.status = "running";
        if (!entry.warmOnly) setActive(key); // take the port only once it can answer
      }
    }
  };
  proc.stdout.on("data", take);
  proc.stderr.on("data", take);
  proc.on("exit", (code) => {
    entry.status = "exited";
    entry.code = code;
    if (active === key) {
      const next = runningDevs()[0];
      setActive(next ? next[0] : null);
    }
  });
  proc.on("error", (e) => {
    entry.status = "exited";
    entry.log.push(String(e.message || e));
  });

  trimPool();
  console.log("dev boot: " + repo.name + " on internal :" + port);
  return devState(repo.path);
}

function stopDev(repo) {
  const key = norm(repo.path);
  const entry = devs.get(key);
  if (!entry || entry.status === "exited") return devState(repo.path);
  killTree(entry);
  entry.status = "exited";
  if (active === key) {
    const next = runningDevs().find((pair) => pair[0] !== key);
    setActive(next ? next[0] : null);
  }
  console.log("dev stop: " + repo.name);
  return devState(repo.path);
}

function stopAllDevs() {
  for (const pair of devs) if (pair[1].status !== "exited") killTree(pair[1]);
}
process.on("exit", stopAllDevs);
process.on("SIGINT", () => {
  stopAllDevs();
  process.exit(0);
});

/* ---- live updates for open pages: a new build of this tool, or a change in the repo ---- */

const eventClients = new Set();
function broadcast(type, data) {
  const msg = "event: " + type + "\ndata: " + JSON.stringify(data) + "\n\n";
  for (const res of eventClients) {
    try {
      res.write(msg);
    } catch {
      eventClients.delete(res);
    }
  }
}
setInterval(() => {
  for (const res of eventClients) {
    try {
      res.write(": keepalive\n\n");
    } catch {
      eventClients.delete(res);
    }
  }
}, 25000).unref();

// The page is re-read from disk whenever the file changes, so a page-only edit needs no restart.
let pageCache = { mtime: 0, html: HTML, build: digest(HTML) };
function pageHtml() {
  try {
    const st = fs.statSync(SELF);
    if (st.mtimeMs !== pageCache.mtime) {
      const line = splitSelf(fs.readFileSync(SELF, "utf8")).html;
      const html = JSON.parse(line.slice("const HTML = ".length).replace(/;$/, ""));
      pageCache = { mtime: st.mtimeMs, html, build: digest(html) };
    }
  } catch {
    // half-written by another session: keep serving the last page that parsed
  }
  return pageCache.html.replace("<title>", '<meta name="gg-build" content="' + pageCache.build + '"><title>');
}
const currentBuild = () => {
  pageHtml();
  return pageCache.build;
};

if (IS_CHILD && process.send) {
  process.on("message", (m) => {
    if (m === "shutdown") {
      stopAllDevs();
      setTimeout(() => process.exit(0), 300);
    } else if (m === "reload-pages") {
      broadcast("build", { build: currentBuild() });
    }
  });
}

/*
 * Watch the repo a page is looking at, so commits, checkouts, staging and saved files show up
 * without a refresh. At most WATCH_MAX repos are watched; the least recently viewed is dropped.
 * Our own git reads do not write the index, but each refresh still opens a short quiet window.
 */
const repoWatchers = new Map();
const WATCH_MAX = 3;
const WATCH_IGNORE = /(^|[\\/])(node_modules|dist|coverage|\.cache|\.vite|\.turbo)([\\/]|$)|(^|[\\/])objects([\\/]|$)|(^|[\\/])logs([\\/]|$)|\.lock$/;

function stopWatching(key) {
  const entry = repoWatchers.get(key);
  if (!entry) return;
  for (const close of entry.closers) {
    try {
      close();
    } catch {
      // already closed
    }
  }
  clearTimeout(entry.timer);
  repoWatchers.delete(key);
}

async function watchRepo(repo) {
  const key = norm(repo.path);
  const existing = repoWatchers.get(key);
  if (existing) {
    existing.last = Date.now();
    return existing;
  }
  if (repoWatchers.size >= WATCH_MAX) {
    const oldest = [...repoWatchers.entries()].sort((a, b) => a[1].last - b[1].last)[0];
    if (oldest) stopWatching(oldest[0]);
  }
  const entry = { closers: [], last: Date.now(), timer: null, quietUntil: 0 };
  repoWatchers.set(key, entry);

  const ping = (file) => {
    if (file && WATCH_IGNORE.test(String(file))) return;
    if (Date.now() < entry.quietUntil) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => broadcast("repo", { repo: repo.id }), 900);
  };
  const add = (dir, opts) => {
    try {
      const w = fs.watch(dir, opts, (event, file) => ping(file));
      w.on("error", () => {});
      entry.closers.push(() => w.close());
    } catch {
      // folder gone, or the platform cannot watch it
    }
  };

  const root = path.resolve(repo.path);
  add(root, { recursive: true });
  try {
    // a linked worktree keeps its HEAD and index, and the shared refs, outside its own folder
    const gitDir = path.resolve(root, (await git(["rev-parse", "--git-dir"], root)).trim());
    const common = path.resolve(root, (await git(["rev-parse", "--git-common-dir"], root)).trim());
    const inside = (p) => p === root || p.startsWith(root + path.sep);
    if (!inside(gitDir)) add(gitDir, { recursive: false });
    if (!inside(common)) {
      add(common, { recursive: false });
      add(path.join(common, "refs"), { recursive: true });
    }
  } catch {
    // not a repository any more
  }
  return entry;
}

function quietRepo(repo, ms) {
  const entry = repoWatchers.get(norm(repo.path));
  if (entry) entry.quietUntil = Date.now() + ms;
}

/* ---- the proxy that holds DEV_PORT ---- */

// an open tab listens here and reloads itself when the active worktree changes
const RELOAD_TAG =
  "<script>(function(){try{var s=new EventSource(" +
  JSON.stringify("/__gg/switch") +
  ");s.onmessage=function(){location.reload();};}catch(e){}})();</script>";

const PLACEHOLDER_STYLE =
  "font:14px ui-monospace,monospace;background:#121513;color:#a7afa3;display:grid;place-items:center;height:100vh;margin:0";

function placeholderPage(res, message) {
  res.writeHead(503, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(
    "<!doctype html><meta charset=utf-8><title>git-graph</title><body style=" +
      JSON.stringify(PLACEHOLDER_STYLE) +
      "><div>" +
      message +
      "</div>" +
      RELOAD_TAG +
      "</body>"
  );
}

const proxy = http.createServer((req, res) => {
  if (req.url === "/__gg/ping") {
    res.writeHead(200, { "content-type": "text/plain", "x-git-graph": "1" });
    res.end("ok");
    return;
  }

  if (req.url === "/__gg/switch") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write("retry: 1000" + NL + NL);
    watchers.add(res);
    req.on("close", () => watchers.delete(res));
    return;
  }

  const entry = active && devs.get(active);
  if (!entry || entry.status !== "running") {
    placeholderPage(res, active ? "starting the dev server…" : "no dev server running — pick a worktree in git-graph");
    return;
  }

  const up = http.request(
    { host: "127.0.0.1", port: entry.port, path: req.url, method: req.method, headers: req.headers },
    (ures) => {
      const type = String(ures.headers["content-type"] || "");
      // inject the reloader into pages, so a switch lands in the tab you have open
      if (type.includes("text/html") && !ures.headers["content-encoding"]) {
        const chunks = [];
        ures.on("data", (c) => chunks.push(c));
        ures.on("end", () => {
          let html = Buffer.concat(chunks).toString("utf8");
          html = html.includes("</head>") ? html.replace("</head>", RELOAD_TAG + "</head>") : html + RELOAD_TAG;
          const headers = Object.assign({}, ures.headers);
          delete headers["content-length"];
          res.writeHead(ures.statusCode, headers);
          res.end(html);
        });
        return;
      }
      res.writeHead(ures.statusCode, ures.headers);
      ures.pipe(res);
    }
  );
  up.on("error", () => {
    if (!res.headersSent) placeholderPage(res, "the dev server stopped answering");
    else res.end();
  });
  req.pipe(up);
});

// Vite's HMR is a websocket on the same origin, so upgrades have to be proxied too
proxy.on("upgrade", (req, socket, head) => {
  const entry = active && devs.get(active);
  if (!entry || entry.status !== "running") return socket.destroy();
  const up = http.request({
    host: "127.0.0.1",
    port: entry.port,
    path: req.url,
    method: req.method,
    headers: req.headers,
  });
  up.on("upgrade", (ures, usocket, uhead) => {
    const lines = ["HTTP/1.1 101 Switching Protocols"];
    for (const k of Object.keys(ures.headers)) lines.push(k + ": " + ures.headers[k]);
    socket.write(lines.join(CRLF) + CRLF + CRLF);
    if (uhead && uhead.length) usocket.unshift(uhead);
    usocket.pipe(socket);
    socket.pipe(usocket);
    usocket.on("error", () => socket.destroy());
    socket.on("error", () => usocket.destroy());
  });
  up.on("error", () => socket.destroy());
  up.end();
});

proxy.on("error", (e) => {
  console.error("dev port " + DEV_BASE + " unavailable (" + e.code + ") — another process holds it");
});
let portConflict = null;

const onRequest = proxy.listeners("request")[0];
const onUpgrade = proxy.listeners("upgrade")[0];
const proxy6 = http.createServer(onRequest);
proxy6.on("upgrade", onUpgrade);
proxy6.on("error", () => {
  // no IPv6 loopback on this machine, or someone else holds it; selfTest reports
});

function probe(host) {
  return new Promise((resolve) => {
    const req = http.get({ host, port: DEV_BASE, path: "/__gg/ping", timeout: 2500 }, (res) => {
      resolve(res.headers["x-git-graph"] === "1" ? "ours" : "foreign");
      res.resume();
    });
    req.on("error", (e) => resolve(e.code === "ECONNREFUSED" ? "closed" : "error"));
    req.on("timeout", () => {
      req.destroy();
      resolve("error");
    });
  });
}

async function selfTest() {
  const [v4, v6] = await Promise.all([probe("127.0.0.1"), probe("::1")]);
  const bad = [];
  if (v4 === "foreign") bad.push("127.0.0.1");
  if (v6 === "foreign") bad.push("::1");
  if (bad.length) {
    portConflict =
      "another process already answers on :" + DEV_BASE + " (" + bad.join(", ") + ") — stop it and restart gg";
    console.error("  !! " + portConflict);
  } else {
    portConflict = null;
  }
}

let listening = 0;
const announce = () => {
  if (++listening === 1) console.log("           http://localhost:" + DEV_BASE + "   (worktree switcher)");
  setTimeout(selfTest, 200);
};

proxy.listen(DEV_BASE, "127.0.0.1", announce);
try {
  proxy6.listen(DEV_BASE, "::1", announce);
} catch {
  // IPv6 unavailable; IPv4 alone still serves
}

/* ---------- release view ----------
 * The codewiki tracker owns release status: it writes changes/.facts.json about every 30
 * minutes, one record per Change-ID with each PR's CI, approval, labels and which of
 * dev / uat / main its commits reach. This view only READS that record. It adds the two
 * things the tracker cannot know — live CI on open PRs (the record can be half an hour
 * old) and this machine's branches — and it never writes anything back.
 */
const CONFIG_PATH = path.join(process.env.USERPROFILE || process.env.HOME || ".", ".claude", "git-graph.json");

function readConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return {};
  }
}

// --registry owner/repo, else GIT_GRAPH_REGISTRY, else { "registry": "owner/repo" } in CONFIG_PATH
const REGISTRY_REPO = flag("--registry", process.env.GIT_GRAPH_REGISTRY || readConfig().registry || null);
const REGISTRY_PATH = "changes/.facts.json";
const REGISTRY_TTL = 25 * 60 * 1000;

const gh = async (args, at) =>
  (await run("gh", args, { cwd: at || launchRoot, maxBuffer: 256 * 1024 * 1024, windowsHide: true })).stdout;

let facts = null;
let factsFetchedAt = 0;
let factsError = null;

async function loadFacts(force) {
  if (!REGISTRY_REPO) {
    factsError =
      "no release registry is configured; start gg with --registry owner/repo, or put a registry entry in " +
      CONFIG_PATH;
    return null;
  }
  if (facts && !force && Date.now() - factsFetchedAt < REGISTRY_TTL) return facts;
  try {
    const args = ["api", "-H", "Accept: application/vnd.github.raw", "repos/" + REGISTRY_REPO + "/contents/" + REGISTRY_PATH];
    // gh keeps its own disk cache, so a reopened runner doesn't pull 9 MB again
    if (!force) args.splice(1, 0, "--cache", "25m");
    facts = JSON.parse(await gh(args));
    factsFetchedAt = Date.now();
    factsError = null;
  } catch (e) {
    factsError = String(e.stderr || e.message || e).trim().split(NL)[0] || "could not read the release registry";
  }
  return facts;
}

let ghLogin = null;
async function me() {
  if (ghLogin) return ghLogin;
  try {
    ghLogin = (await gh(["api", "user", "--jq", ".login"])).trim();
  } catch {
    ghLogin = "";
  }
  return ghLogin;
}

async function ownerRepo(at) {
  try {
    const url = (await git(["remote", "get-url", "origin"], at)).trim();
    const m = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i);
    return m ? m[1] + "/" + m[2] : null;
  } catch {
    return null;
  }
}

const ciOf = (rollup) => {
  const list = rollup || [];
  if (!list.length) return { state: "none", failing: [] };
  const bad = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const failing = list.filter((c) => bad.includes(c.conclusion) || bad.includes(c.state));
  if (failing.length)
    return {
      state: "fail",
      failing: failing.map((c) => ({ name: c.name || c.context, url: c.detailsUrl || c.targetUrl || null })),
    };
  if (list.some((c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING")) return { state: "pending", failing: [] };
  return { state: "pass", failing: [] };
};

async function liveOpenPrs(slug, at) {
  try {
    const out = await gh(
      [
        "pr", "list", "--repo", slug, "--state", "open", "--limit", "100", "--json",
        "number,title,headRefName,headRefOid,baseRefName,author,mergeable,isDraft,reviewDecision,reviewRequests,statusCheckRollup,updatedAt,url,labels",
      ],
      at
    );
    return JSON.parse(out);
  } catch {
    return null; // offline or no gh: the registry's own CI column still stands
  }
}

/** local branches the registry can't see: never pushed, remote deleted, unpushed commits */
async function localHygiene(at) {
  const out = await git(
    ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)|%(upstream)|%(upstream:track)|%(committerdate:unix)", "refs/heads"],
    at
  );
  const rows = out.split(NL).filter(Boolean).map((l) => {
    const [name, up, track, when] = l.split("|");
    return { name, up, track, when: Number(when) };
  });
  const never = rows.filter((r) => !r.up);
  return {
    never: never.length,
    newestNever: never[0] ? { name: never[0].name, when: never[0].when } : null,
    gone: rows.filter((r) => r.track.includes("gone")).length,
    unpushed: rows.filter((r) => /ahead/.test(r.track)).length,
  };
}

const ageOf = (iso) => {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (!isFinite(s)) return "";
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
  if (s < 86400) return Math.round(s / 3600) + "h";
  return Math.round(s / 86400) + "d";
};

function planningOf(body) {
  const field = (k) => {
    const m = String(body || "").match(new RegExp("^" + k + ":[ \\t]*(.*)$", "m"));
    return m ? m[1].trim() : "";
  };
  return {
    planning: field("Planning").toLowerCase(),
    spec: field("Spec"),
    plan: field("Plan"),
    briefType: field("Brief-Type"),
    reason: field("Planning-Reason"),
  };
}

/** the registry keys repos by short name; a PR record carries the full slug */
function registryKeyFor(F, slug) {
  if (!slug) return null;
  const name = slug.split("/")[1];
  const repos = F.config.repos || {};
  if (repos[name]) return name;
  const want = slug.toLowerCase();
  for (const c of Object.values(F.changes)) {
    for (const p of Object.values(c.parts || {})) {
      if (String(p.repository || "").toLowerCase() === want && p.repo_name && repos[p.repo_name]) return p.repo_name;
    }
  }
  return null;
}

/** the whole release view for one repository, grouped for "mine" and "team" */
/**
 * What each checkpoint branch contains, read from git. The registry's own "reachable" flags lag:
 * a release merges each change's feature tip, so a PR's merge commit into dev never reaches uat or
 * main — its head commit does. Cached per ref tip; null when the remote refs are missing.
 */
const ancestryCache = new Map();
async function ancestry(at, roles) {
  const refs = {
    dev: "origin/" + (roles.integration || "dev"),
    uat: "origin/" + (roles.staging || "uat"),
    main: "origin/" + (roles.production || "main"),
  };
  const out = { tips: {} };
  try {
    for (const [k, ref] of Object.entries(refs)) {
      const tip = (await git(["rev-parse", "--verify", "-q", ref], at)).trim();
      const ck = at + "|" + ref;
      const hit = ancestryCache.get(ck);
      out.tips[k] = tip;
      if (hit && hit.tip === tip) {
        out[k] = hit.set;
        continue;
      }
      const set = new Set((await git(["rev-list", ref], at)).split(NL).filter(Boolean));
      ancestryCache.set(ck, { tip, set });
      out[k] = set;
    }
  } catch (e) {
    return null;
  }
  return out;
}

/** where one change's merged work sits in this repo: "main", "uat", "dev", or null if nothing merged */
function placeOf(c, key, anc) {
  const ps = Object.values(c.parts || {}).filter((p) => (p.repo_name || "") === key && p.state === "merged");
  if (!ps.length) return null;
  if (!anc) return c.status === "released" ? "main" : "dev";
  // the head is what a release carries; the merge commit covers squash merges and the old dev→uat flow
  const has = (set) => ps.every((p) => (p.head && set.has(p.head)) || (p.merge_commit && set.has(p.merge_commit)));
  if (has(anc.main)) return "main";
  if (has(anc.uat)) return "uat";
  return "dev";
}

async function releaseView(repo, force) {
  const F = await loadFacts(force);
  if (!F) return { error: factsError || "the release registry could not be read" };

  const slug = await ownerRepo(repo.path);
  const key = registryKeyFor(F, slug);
  if (!key) return { untracked: true, slug, registryAt: F.generated_at };
  const roles = F.config.repos[key];
  const integration = roles.integration || "dev";

  const [login, live, local, anc] = await Promise.all([me(), liveOpenPrs(slug, repo.path), localHygiene(repo.path), ancestry(repo.path, roles)]);

  // every PR the registry knows for this repo, by url
  const byUrl = new Map();
  const changes = Object.values(F.changes);
  for (const c of changes) {
    for (const [u, p] of Object.entries(c.parts || {})) {
      if ((p.repo_name || "") === key || String(p.repository || "").endsWith("/" + slug.split("/")[1])) byUrl.set(u, { c, p });
    }
  }

  // open PRs: live data where we have it, the registry otherwise
  const openPrs = (live || [...byUrl.values()].filter((x) => x.p.state === "open").map((x) => ({
    number: Number(String(x.p.url).split("/").pop()), title: x.p.title, headRefName: x.p.branch, baseRefName: x.p.base,
    author: { login: x.p.author }, mergeable: x.p.mergeable === false ? "CONFLICTING" : x.p.mergeable ? "MERGEABLE" : "UNKNOWN",
    isDraft: x.p.draft, reviewDecision: x.p.approved ? "APPROVED" : "", statusCheckRollup: null, updatedAt: x.p.updated_at,
    url: x.p.url, labels: (x.p.labels || []).map((n) => ({ name: n })), _registryCi: x.p.checks,
  })));

  const rows = openPrs.map((pr) => {
    const hit = byUrl.get(pr.url);
    const c = hit && hit.c;
    const p = hit && hit.p;
    const ci = pr.statusCheckRollup ? ciOf(pr.statusCheckRollup)
      : { state: pr._registryCi === "success" ? "pass" : pr._registryCi === "failure" ? "fail" : "none", failing: [] };
    const merge = pr.mergeable === "CONFLICTING" ? "conflict" : pr.mergeable === "MERGEABLE" ? "clean" : "unknown";
    const approved = !!(p && p.approved) || pr.reviewDecision === "APPROVED";
    const exception = !!(p && p.owner_review_exception);
    const ready = (pr.labels || []).some((l) => l.name === (F.config.labels && F.config.labels.ready_for_uat || "ready-for-uat"))
      || !!(p && p.ready_label);
    const changesRequested = pr.reviewDecision === "CHANGES_REQUESTED" || !!(p && p.review_blocked);
    const metaErrors = (p && p.metadata_errors) || [];
    const noId = !c || String(c.id).startsWith("unlabeled/") || (p && p.explicit_change_id === false);
    const offBase = pr.baseRefName !== integration;
    const mine = !!login && pr.author && pr.author.login === login;

    const tags = [];
    if (ci.state === "fail") tags.push({ kind: "fail", text: "CI failing" });
    if (ci.state === "pending") tags.push({ kind: "info", text: "CI running" });
    if (merge === "conflict") tags.push({ kind: "warn", text: "Conflicts with " + integration });
    if (pr.isDraft) tags.push({ kind: "info", text: "Draft" });
    if (changesRequested) tags.push({ kind: "fail", text: "Changes requested" });
    if (metaErrors.length) tags.push({ kind: "fail", text: "Metadata invalid" });
    if (noId) tags.push({ kind: "info", text: "No Change-ID" });
    if (exception) tags.push({ kind: "info", text: "Owner exception" });
    if (!REQUIRE_APPROVAL && approved) tags.push({ kind: "ok", text: "Approved" });
    if (!hit) tags.push({ kind: "info", text: "Not in the registry yet" });

    const blocked = ci.state === "fail" || merge === "conflict" || pr.isDraft || changesRequested || metaErrors.length > 0;
    const green = ci.state === "pass" && merge === "clean";
    let stage;
    if (offBase) stage = "offbase";
    else if (!REQUIRE_APPROVAL) {
      // no review gate: blocked, ready, or not yet checkable (no CI result / merge not computed)
      if (blocked || ci.state === "pending") stage = "author";
      else if (green || ready) stage = "ready";
      else stage = "review";
    } else if (ready) stage = "ready";
    else if (blocked || ci.state === "pending") stage = "author";
    else if (approved || exception) stage = "approved";
    else stage = "review";

    let action = null;
    if (ci.state === "fail") action = { label: "Open failing check", href: (ci.failing[0] && ci.failing[0].url) || pr.url + "/checks" };
    else if (merge === "conflict") action = { label: "See what it conflicts with", detail: true };
    else if (!REQUIRE_APPROVAL && (stage === "review" || stage === "ready")) action = { label: "Open PR", href: pr.url };
    else if (stage === "review" && mine) action = { label: "Ask for a review", href: pr.url };
    else if (stage === "review" && !mine) action = { label: "Review", href: pr.url + "/files" };
    else if (stage === "approved") action = { label: "Open PR", href: pr.url };

    return {
      id: c && !noId ? c.id : (pr.headRefName || "").replace(/^feature\//, ""),
      changeId: c ? c.id : null,
      pr: pr.number, url: pr.url, title: pr.title, author: pr.author ? pr.author.login : "", mine,
      branch: pr.headRefName, base: pr.baseRefName, age: ageOf(pr.updatedAt),
      ci: ci.state, merge, approved, exception, ready, green, stage, tags, action,
      wait: !action && stage === "author" ? (mine ? "" : "Waiting on author") : "",
      byline: (mine ? "You" : pr.author ? pr.author.login : "") + " · #" + pr.number + " · " + ageOf(pr.updatedAt),
    };
  });

  // changes by where their commits are, counted once each for this repo; git decides, not the registry
  const here = changes.filter((c) => c.repos && c.repos[key] && c.status !== "abandoned");
  const placed = here.map((c) => ({ c, at: placeOf(c, key, anc) })).filter((x) => x.at);
  // still in dev = merged and the change is otherwise done; a half-merged change is in-progress, not waiting
  const inDev = placed.filter((x) => x.at === "dev" && ["on-integration", "released"].includes(x.c.status)).map((x) => x.c);
  const inUat = placed.filter((x) => x.at === "uat").map((x) => x.c);
  const released = placed.filter((x) => x.at === "main").map((x) => x.c);
  const registryLags = anc ? placed.filter((x) => (x.at === "main") !== (x.c.status === "released")).length : 0;
  const uatIsMain = !!(anc && anc.tips.uat && anc.tips.uat === anc.tips.main);
  const noRelease = !inUat.length && !released.length;

  const halfReady = here.filter((c) => (c.flags || []).includes("half-ready")).map((c) => ({
    id: c.id, owner: c.owner, mine: c.owner === login,
    parts: Object.values(c.parts || {}).map((p) => ({
      repo: p.repo_name || String(p.repository || "").split("/").pop(), pr: Number(String(p.url).split("/").pop()),
      status: p.status, url: p.url,
    })),
  }));

  const devRows = inDev
    .slice()
    .sort((a, b) => Date.parse(b.last_moved) - Date.parse(a.last_moved))
    .map((c) => ({
      id: c.id, owner: c.owner, mine: c.owner === login, age: ageOf(c.last_moved),
      repos: Object.keys(c.repos || {}), deps: (c.depends_on || []).length,
    }));

  const ages = devRows.map((r) => r.age);
  const openCount = rows.filter((r) => r.stage !== "offbase").length;
  const readyCount = rows.filter((r) => r.stage === "ready").length;
  const approvedCount = rows.filter((r) => r.stage === "approved").length;
  const failing = rows.filter((r) => r.ci === "fail").length;
  const conflicting = rows.filter((r) => r.merge === "conflict").length;
  const unapproved = rows.filter((r) => r.stage !== "offbase" && !r.approved && !r.exception).length;

  let verdict;
  if (readyCount) verdict = { tone: "ok", headline: readyCount + (readyCount === 1 ? " change is" : " changes are") + " ready for UAT." };
  else verdict = { tone: "warn", headline: "Nothing can go to UAT yet." };
  const bits = [];
  const checking = rows.filter((r) => r.stage === "review").length;
  if (REQUIRE_APPROVAL) {
    if (unapproved === openCount && openCount) bits.push("None of the " + openCount + " open PRs has an approval from someone other than its author.");
    else if (unapproved) bits.push(unapproved + " of " + openCount + " open PRs still need an approval from someone other than their author.");
    if (approvedCount) bits.push(approvedCount + " approved " + (approvedCount === 1 ? "PR still needs" : "PRs still need") + " the ready-for-uat label.");
  } else if (checking) {
    bits.push(checking + " " + (checking === 1 ? "PR is" : "PRs are") + " still waiting on a CI result or a merge check.");
  }
  if (failing || conflicting) bits.push([failing ? failing + " failing CI" : "", conflicting ? conflicting + " conflicting with " + integration : ""].filter(Boolean).join(" and ") + ".");
  verdict.detail = bits.join(" ");

  return {
    registryAt: F.generated_at, liveCi: !!live, me: login, requireApproval: REQUIRE_APPROVAL, repoKey: key, roles: { integration, staging: roles.staging, production: roles.production },
    verdict,
    pipeline: [
      { key: "local", label: "Local only", count: String(local.never), sub: "never pushed" },
      { key: "review", label: "In review", count: String(openCount), sub: "open PRs into " + integration },
      { key: "ready", label: "Ready for UAT", count: String(readyCount), tone: readyCount ? "" : "warn",
        sub: !REQUIRE_APPROVAL
          ? readyCount ? "green and mergeable" : failing || conflicting ? "blocked on CI and conflicts" : "none yet"
          : readyCount ? "eligible" : unapproved ? "blocked on approvals" : "none labelled",
        title: REQUIRE_APPROVAL
          ? "A change lands here with green CI on its latest commit, an approval from someone other than its author, and every repo's part ready."
          : "A change lands here when CI passes on its latest commit and it merges cleanly into " + integration + ". Approvals are shown but not required; start gg with --require-approval to gate on them." },
      { key: "dev", label: "In " + integration, count: String(inDev.length), sub: "waiting for a release", cp: "dev" },
      { key: "uat", label: "In " + (roles.staging || "uat"), count: String(inUat.length),
        sub: inUat.length ? "staged, not yet in " + (roles.production || "main") : uatIsMain ? "same as " + (roles.production || "main") : "none staged",
        cp: "uat",
        title: "Counted from git: a change is here when every merged PR's head commit is in origin/" + (roles.staging || "uat") + " but not origin/" + (roles.production || "main") + "." },
      { key: "main", label: "In " + (roles.production || "main"), count: String(released.length), sub: "released", cp: "main",
        title: registryLags
          ? "Counted from git. The registry disagrees on " + registryLags + (registryLags === 1 ? " change" : " changes") + "; this count follows git."
          : "Counted from git: every merged PR's head commit is in origin/" + (roles.production || "main") + "." },
    ],
    rows,
    halfReady,
    inDev: { total: inDev.length, mine: devRows.filter((r) => r.mine).length, newest: ages[0] || "", oldest: ages[ages.length - 1] || "", rows: devRows },
    hygiene: {
      offBase: rows.filter((r) => r.stage === "offbase").map((r) => ({ pr: r.pr, url: r.url, base: r.base, byline: r.byline, noId: !r.changeId || r.id === r.branch })),
      noId: rows.filter((r) => r.tags.some((t) => t.text === "No Change-ID")).length,
      local,
    },
    noRelease,
    registryLags,
  };
}

/** one change, gate by gate, for the detail panel */
async function releaseChange(repo, changeId, prNumber) {
  const F = await loadFacts(false);
  if (!F) return { error: factsError || "the release registry could not be read" };
  const slug = await ownerRepo(repo.path);
  const key = registryKeyFor(F, slug);
  const roleSet = (key && F.config.repos[key]) || {};
  const integration = roleSet.integration || "dev";
  const production = roleSet.production || "main";
  const staging = roleSet.staging || "uat";
  const anc = await ancestry(repo.path, roleSet);

  const c = changeId ? F.changes[changeId] : null;
  const parts = c ? Object.values(c.parts || {}) : [];
  const part = parts.find((p) => String(p.url).endsWith("/pull/" + prNumber)) || parts.find((p) => p.state === "open");
  const live = (await liveOpenPrs(slug, repo.path)) || [];
  const pr = live.find((x) => x.number === Number(prNumber));
  const ci = pr ? ciOf(pr.statusCheckRollup) : { state: part && part.checks === "success" ? "pass" : part && part.checks === "failure" ? "fail" : "none", failing: [] };
  const merge = pr ? (pr.mergeable === "CONFLICTING" ? "conflict" : pr.mergeable === "MERGEABLE" ? "clean" : "unknown") : part && part.mergeable === false ? "conflict" : "unknown";
  const plan = planningOf(part && part.body_head);
  const gates = [];

  // Implementation: a linked spec and plan is not the same as a reviewed one
  if (plan.planning === "full" && plan.spec && plan.plan) {
    const sha = (plan.spec.match(/blob\/([0-9a-f]{40})\//) || [])[1];
    gates.push({ name: "Implementation", state: "UNKNOWN",
      text: "Spec and plan are linked" + (sha ? " at codewiki " + sha.slice(0, 7) : "") + ". The registry doesn’t record whether a person reviewed them.",
      links: [{ label: "Spec", href: plan.spec }, { label: "Plan", href: plan.plan }] });
  } else if (plan.planning === "brief" && plan.briefType && plan.reason) {
    gates.push({ name: "Implementation", state: "READY", text: "Brief planning (" + plan.briefType + "): " + plan.reason });
  } else {
    gates.push({ name: "Implementation", state: "BLOCKED", text: "No planning recorded in the PR body." });
  }

  // Source readiness
  const why = [];
  if (ci.state === "fail") why.push("CI fails" + (ci.failing[0] ? " (" + ci.failing[0].name + ")" : ""));
  if (ci.state === "pending") why.push("CI is still running");
  if (ci.state === "none") why.push("no CI result on the latest commit");
  const approved = !!(part && part.approved) || (pr && pr.reviewDecision === "APPROVED");
  const exception = !!(part && part.owner_review_exception);
  if (REQUIRE_APPROVAL && !approved && !exception) why.push("no approval from someone other than its author");
  if ((pr && pr.reviewDecision === "CHANGES_REQUESTED") || (part && part.review_blocked)) why.push("changes were requested");
  if (merge === "conflict") why.push("conflicts with " + integration);
  const meta = (part && part.metadata_errors) || [];
  if (meta.length) why.push("metadata: " + meta.join("; "));
  if (part && part.state === "merged") why.length = 0;
  gates.push({ name: "Source readiness", state: why.length ? "BLOCKED" : "READY",
    text: why.length ? why.join(" · ").replace(/^./, (s) => s.toUpperCase()) + "." : part && part.state === "merged" ? "Merged into " + integration + "." : (REQUIRE_APPROVAL
      ? "CI passes on the latest commit and it has " + (approved ? "an approval" : "the owner exception") + "."
      : "CI passes on the latest commit and it merges cleanly into " + integration + "." + (approved ? " It is also approved." : "")) });

  // Depends on: a stacked change can't ship ahead of what it carries
  const deps = (c && c.depends_on) || [];
  if (deps.length) {
    const ds = deps.map((d) => {
      const dc = F.changes[d];
      const dp = dc ? Object.values(dc.parts || {}).find((p) => (p.repo_name || "") === key) : null;
      const where = dc ? placeOf(dc, key, anc) : null;
      return { id: d, status: where === "main" ? "released" : where === "uat" ? "in-uat" : where === "dev" ? "on-integration" : dc ? dc.status : "unknown", pr: dp ? Number(String(dp.url).split("/").pop()) : null };
    });
    const waiting = ds.filter((d) => !["on-integration", "in-uat", "released"].includes(d.status));
    const say = (d) => d.id + (d.pr ? " #" + d.pr : "") + " is " + ({ "in-review": "still in review", "in-progress": "in progress", "on-integration": "in " + integration, "in-uat": "in " + staging, released: "released", incomplete: "incomplete" }[d.status] || d.status);
    gates.push({ name: "Depends on", state: waiting.length ? "WAITING" : "READY", text: ds.map(say).join(" · ") + "." });
  }

  // Other repos this change needs
  const others = parts.filter((p) => (p.repo_name || "") !== key);
  if (others.length) {
    const notReady = others.filter((p) => !["on-integration", "released", "controller-published"].includes(p.status));
    gates.push({ name: "Other repos", state: notReady.length ? "WAITING" : "READY",
      text: others.map((p) => (p.repo_name || "?") + " #" + String(p.url).split("/").pop() + " " + p.status).join(" · ") + "." });
  }

  // What it conflicts with: the merges into dev that touched the same files
  let conflicts = null;
  if (merge === "conflict" && part && part.branch) {
    try {
      await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "origin/" + integration, "origin/" + part.branch], repo.path);
      conflicts = { files: [], with: [] };
    } catch (e) {
      const files = String(e.stdout || "").split(NL).slice(1).map((s) => s.trim()).filter(Boolean);
      const mergeToChange = new Map();
      for (const ch of Object.values(F.changes)) for (const p of Object.values(ch.parts || {})) if (p.merge_commit && (p.repo_name || "") === key) mergeToChange.set(p.merge_commit, { id: ch.id, pr: Number(String(p.url).split("/").pop()) });
      const withMap = new Map();
      for (const f of files.slice(0, 12)) {
        let shas = [];
        try {
          shas = (await git(["log", "--first-parent", "--format=%H", "origin/" + production + "..origin/" + integration, "--", f], repo.path)).split(NL).filter(Boolean);
        } catch {
          shas = [];
        }
        for (const s of shas) {
          const hit = mergeToChange.get(s);
          if (!hit || hit.id === changeId) continue;
          const w = withMap.get(hit.id) || { id: hit.id, pr: hit.pr, files: [] };
          if (!w.files.includes(f)) w.files.push(f);
          withMap.set(hit.id, w);
        }
      }
      conflicts = { files, with: [...withMap.values()] };
    }
  }

  const at = c ? placeOf(c, key, anc) : null;
  const partsHere = parts.filter((p) => (p.repo_name || "") === key);
  const allMerged = partsHere.length > 0 && partsHere.every((p) => p.state === "merged");
  if (at === "main" || at === "uat") {
    gates.push({ name: "Stage on " + staging, state: "READY", text: "Its head commit is in origin/" + staging + "." });
  } else if (at === "dev" && allMerged) {
    gates.push({ name: "Stage on " + staging, state: "WAITING", text: "In " + integration + "; waits for the release coordinator to put it in a release." });
  } else {
    gates.push({ name: "Stage on " + staging, state: "NOT REACHED", text: "After it merges into " + integration + " and a release picks it up." });
  }
  gates.push(at === "main"
    ? { name: "Production · Close", state: "READY", text: "Its head commit is in origin/" + production + "." }
    : { name: "Production · Close", state: "NOT REACHED", text: "After staging and acceptance." });

  return {
    id: changeId, pr: prNumber, url: pr ? pr.url : part && part.url, title: pr ? pr.title : part && part.title,
    branch: part && part.branch, base: (pr && pr.baseRefName) || (part && part.base), head: part && part.head ? String(part.head).slice(0, 9) : "",
    planning: plan.planning, gates, conflicts, integration,
    movement: c ? (c.movement || []).slice(0, 4) : [],
  };
}

/** the repo you are looking at, plus every worktree that shares its history */
/*
 * Create, remove, and open a pull request as a worktree. The behaviour follows Worktrunk's
 * `wt switch -c`, `wt remove` and `wt switch pr:N` (https://github.com/max-sixty/worktrunk,
 * MIT / Apache-2.0), fitted to this release flow: new work is feature/<name> cut from
 * origin/main, worktrees sit at short paths, dependencies are a real install, and nothing
 * is ever forced.
 */
const WT_ROOT = flag("--wt-root", null);
const WT_SLUG = /^[a-z0-9][a-z0-9._-]{0,47}$/;

function worktreeRoot(mainPath) {
  if (WT_ROOT) return path.resolve(WT_ROOT);
  // C:\wt\<name> on Windows: short enough for deep node_modules (MAX_PATH), and one Defender
  // folder exclusion covers every tree. "wtRoot" in ~/.claude/git-graph.json overrides it.
  return defaultWtRoot(mainPath);
}

async function mainWorktreeOf(repo) {
  const list = await worktreesOf(repo.path);
  return list.length ? list[0].path : repo.path;
}

async function refExists(at, ref) {
  try {
    await git(["show-ref", "--verify", "--quiet", ref], at);
    return true;
  } catch {
    return false;
  }
}

function gitMessage(e) {
  const lines = String(e.stderr || e.message || e)
    .split(String.fromCharCode(10))
    .map((l) => l.trim())
    .filter(Boolean);
  const head = lines.find((l) => l.startsWith("fatal:") || l.startsWith("error:"));
  const msg = (head || lines[0] || "git failed").replace(/^(fatal|error):\s*/, "");
  // Windows refuses paths past 260 characters unless git is told it may use long ones
  if (/filename too long/i.test(lines.join(" ")))
    return "a file path is longer than Windows allows here — run `git config --global core.longpaths true`, or start gg with a shorter --wt-root";
  return msg;
}

/** claims gg is working on now, by repo and target: a repeated request joins the running one */
const claimsInFlight = new Map();

async function registerWorktree(dest) {
  // A tree gg already lists only changed branch: read that one tree instead of listing every repo's
  // worktrees again (about 7 s with 60 trees, a quarter of the panel's 30 s).
  const known = repos.find((r) => r.worktree && norm(r.path) === norm(dest));
  if (known) {
    const branch = (await git(["branch", "--show-current"], dest).catch(() => "")).trim() || null;
    wtMeta.set(norm(dest), { ...(wtMeta.get(norm(dest)) || {}), branch, detached: !branch });
    repos = repos.map((r) => (r === known ? { ...r, branch, detached: !branch } : r));
    return repos.find((r) => norm(r.path) === norm(dest)) || null;
  }
  discover(launchRoot);
  await expandWorktrees();
  return repos.find((r) => norm(r.path) === norm(dest)) || null;
}

function maybeInstall(added, install) {
  if (!added || !install) return null;
  try {
    return setupOrInstall(added);
  } catch (e) {
    return { error: String(e.message || e) };
  }
}

async function createWorktree(repo, name, install) {
  if (!WT_SLUG.test(name || "")) throw new Error("use lowercase letters, digits, dots, dashes or underscores (48 at most)");
  const main = await mainWorktreeOf(repo);
  const branch = "feature/" + name;
  const dest = path.join(worktreeRoot(main), name);
  if (fs.existsSync(dest)) throw new Error(dest + " already exists");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (await refExists(main, "refs/heads/" + branch)) throw new Error(branch + " already exists — switch to it from the branch list");

  try {
    await git(["fetch", "--quiet", "origin", "main"], main);
  } catch {
    // offline: branch from the origin/main we last fetched
  }
  if (!(await refExists(main, "refs/remotes/origin/main"))) throw new Error("origin/main not found");
  try {
    // --no-track: a feature branch publishes to its own name, never back to main
    await git(["worktree", "add", "--no-track", "-b", branch, dest, "origin/main"], main);
  } catch (e) {
    throw new Error(gitMessage(e));
  }

  const added = await registerWorktree(dest);
  console.log("worktree add: " + dest + " on " + branch);
  return { action: "created", id: added && added.id, name: path.basename(dest), path: dest, branch, base: "origin/main", installing: maybeInstall(added, install) };
}

// rmdir /s does not follow junctions, and neither does fs.rm; both only unlink them
async function finishDelete(dest) {
  console.log("finishing delete: " + dest);
  if (process.platform === "win32") {
    try {
      await run("cmd", ["/d", "/c", "rmdir", "/s", "/q", dest], { timeout: 20 * 60 * 1000, windowsHide: true });
    } catch {
      // whatever is left gets a second try below
    }
  }
  if (fs.existsSync(dest)) {
    try {
      await fs.promises.rm(dest, { recursive: true, force: true, maxRetries: 6, retryDelay: 500 });
    } catch (e) {
      throw new Error(
        "git unregistered " + path.basename(dest) + " but part of the folder could not be deleted (" + String(e.code || e.message || e) +
          "); close anything using it and delete the folder"
      );
    }
  }
}

async function removeWorktree(repo) {
  const main = await mainWorktreeOf(repo);
  const dest = path.resolve(repo.path);
  if (norm(dest) === norm(main)) throw new Error("the main checkout cannot be removed");
  if (norm(dest) === norm(launchRoot)) throw new Error("gg was started in this worktree; start gg from another folder to remove it");
  const inst = installs.get(norm(dest));
  if (inst && inst.status === "running") throw new Error("an install is still running here; wait for it to finish");

  // `git worktree remove` deletes THROUGH a junction or symlink: a node_modules linked to another
  // checkout would take that checkout's packages with it. Refuse instead of finding out.
  let linked = false;
  try {
    linked = fs.lstatSync(path.join(dest, "node_modules")).isSymbolicLink();
  } catch {
    // no node_modules at all is fine
  }
  if (linked) throw new Error("node_modules here links to another folder, and removing would delete through it — unlink it first");

  const dev = devs.get(norm(dest));
  if (dev && dev.status !== "exited") {
    stopDev(repo);
    await new Promise((r) => setTimeout(r, 1200)); // let the dev server release its file locks
  }

  const holder = (await worktreesOf(main)).find((w) => norm(w.path) === norm(dest));
  const branch = holder ? holder.branch || null : null;
  try {
    // never --force: uncommitted or untracked work makes git refuse, which is the point
    await git(["worktree", "remove", dest], main);
  } catch (e) {
    // On Windows git can unregister the tree and delete its .git link, then stop with "Directory
    // not empty" on a folder something still holds. It had already checked the tree was clean,
    // so finish the delete instead of leaving an orphaned copy of the repo behind.
    const listed = (await worktreesOf(main)).some((w) => norm(w.path) === norm(dest));
    if (listed || !fs.existsSync(dest) || fs.existsSync(path.join(dest, ".git"))) throw new Error(gitMessage(e));
    await finishDelete(dest);
  }

  stopWatching(norm(dest));
  discover(launchRoot);
  await expandWorktrees();
  console.log("worktree remove: " + dest);
  return { action: "removed", name: path.basename(dest), path: dest, branch };
}

async function openPrWorktree(repo, number, install) {
  const n = Number(number);
  if (!Number.isInteger(n) || n < 1 || n > 10000000) throw new Error("that is not a PR number");
  const main = await mainWorktreeOf(repo);

  let pr;
  try {
    const out = await run(
      "gh",
      ["pr", "view", String(n), "--json", "number,title,state,headRefName,baseRefName,isCrossRepository,url"],
      { cwd: main, timeout: 20000 }
    );
    pr = JSON.parse(out.stdout);
  } catch (e) {
    const text = String(e.stderr || e.message || e);
    if (/could not resolve|not found|no pull requests/i.test(text)) throw new Error("PR #" + n + " not found in this repo");
    throw new Error("could not read PR #" + n + " — is the GitHub CLI installed and signed in?");
  }

  // a PR from a fork has no branch of ours; give it a local name of its own
  const local = pr.isCrossRepository ? "pr-" + n : pr.headRefName;
  if (!/^[\w.\-/]+$/.test(local)) throw new Error("PR #" + n + " has a branch name this tool will not pass to git");

  const holder = (await worktreesOf(main)).find((w) => w.branch === local);
  if (holder) {
    const known = await registerWorktree(holder.path);
    return { action: "exists", id: known && known.id, name: path.basename(holder.path), path: holder.path, branch: local, pr };
  }

  const dest = path.join(worktreeRoot(main), "pr-" + n);
  if (fs.existsSync(dest)) throw new Error(dest + " already exists");
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    if (pr.isCrossRepository) {
      await git(["fetch", "--quiet", "origin", "pull/" + n + "/head:" + local], main);
      await git(["worktree", "add", dest, local], main);
    } else {
      await git(["fetch", "--quiet", "origin", pr.headRefName], main);
      if (await refExists(main, "refs/heads/" + local)) await git(["worktree", "add", dest, local], main);
      else await git(["worktree", "add", "--track", "-b", local, dest, "origin/" + local], main);
    }
  } catch (e) {
    throw new Error(gitMessage(e));
  }

  const added = await registerWorktree(dest);
  console.log("worktree for PR #" + n + ": " + dest);
  return { action: "created", id: added && added.id, name: path.basename(dest), path: dest, branch: local, pr, installing: maybeInstall(added, install) };
}

/*
 * Worktree status, setup and clean-up, after Worktrunk (https://github.com/max-sixty/worktrunk,
 * MIT / Apache-2.0): post-create hooks (`[post-create]` in wt.toml), the agent markers and the
 * CI / PR / ahead-behind columns of `wt list --full`, and `wt remove` once a branch is merged.
 * Merging itself stays a pull request into dev; gg only tidies up after one has merged.
 */

/* ---- setup after create ---- */

// User config only: a repo's own files never get to choose what runs on this machine.
//   ~/.claude/git-graph.json → { "setup": { "<repo folder name>" | "*": { "copy": [...], "run": [...] } } }
function setupFor(main) {
  const all = readConfig().setup || {};
  const name = path.basename(main);
  const key = all[name] ? name : all["*"] ? "*" : null;
  if (!key) return null;
  const s = all[key] || {};
  const safe = (f) => typeof f === "string" && f.trim() && !path.isAbsolute(f) && !f.split(/[\\/]/).includes("..");
  const copy = (Array.isArray(s.copy) ? s.copy : []).filter(safe);
  const steps = (Array.isArray(s.run) ? s.run : typeof s.run === "string" ? [s.run] : []).filter(
    (c) => typeof c === "string" && c.trim()
  );
  return { copy, run: steps, source: CONFIG_PATH, key };
}

function copyFromMain(main, at, list) {
  const copied = [];
  for (const f of list) {
    const from = path.join(main, f);
    const to = path.join(at, f);
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true, errorOnExist: false, force: false });
      copied.push(f);
    } catch {
      // locked or unreadable; the remaining steps still run
    }
  }
  return copied;
}

function runSetup(repo, main, setup) {
  const key = norm(repo.path);
  const live = installs.get(key);
  if (live && live.status === "running") return installState(repo.path);

  const command = setup.run.length ? setup.run.join(" && ") : "copy only";
  const entry = { proc: null, command: "setup: " + command, status: "running", code: null, log: [], copied: [] };
  installs.set(key, entry);
  const say = (line) => {
    entry.log.push(line);
    if (entry.log.length > LOG_KEEP) entry.log.shift();
  };

  entry.copied = copyFromMain(main, repo.path, setup.copy);
  if (entry.copied.length) say("copied " + entry.copied.join(", ") + " from " + path.basename(main));

  const step = (i) => {
    if (i >= setup.run.length) {
      entry.status = "done";
      entry.code = 0;
      say("setup finished");
      return;
    }
    // a pnpm install against the lockfile node_modules already came from is ~13 minutes of nothing here
    if (/^\s*pnpm\s+(i|install)\b/.test(setup.run[i]) && lockfileCurrent(repo.path)) {
      say("skipped `" + setup.run[i] + "`: node_modules already matches pnpm-lock.yaml");
      step(i + 1);
      return;
    }
    say("$ " + setup.run[i]);
    const proc = spawn(setup.run[i], { shell: true, cwd: repo.path, windowsHide: true });
    entry.proc = proc;
    const take = (buf) => {
      for (const raw of String(buf).split(NL)) if (raw.trimEnd()) say(raw.trimEnd());
    };
    proc.stdout.on("data", take);
    proc.stderr.on("data", take);
    proc.on("error", (e) => {
      entry.status = "failed";
      say(String(e.message || e));
    });
    proc.on("exit", (code) => {
      if (entry.status === "failed") return;
      if (code !== 0) {
        entry.status = "failed";
        entry.code = code;
        say("stopped: `" + setup.run[i] + "` exited " + code);
        return;
      }
      step(i + 1);
    });
  };
  step(0);
  console.log("setup: " + repo.name + " -> " + command);
  return installState(repo.path);
}

// what create / open-PR runs: the configured setup, else the plain install
function setupOrInstall(added) {
  const owner = repos.find((r) => !r.worktree && r.name === added.of);
  const main = owner ? owner.path : launchRoot;
  const setup = setupFor(main);
  return setup ? runSetup(added, main, setup) : startInstall(added);
}

/* ---- which Claude sessions are working in which tree ---- */

const PROJECTS_DIR = path.join(process.env.USERPROFILE || process.env.HOME || ".", ".claude", "projects");
const AGENT_WINDOW = 6 * 60 * 60 * 1000;
const agentCache = new Map(); // file -> { key, info }

function readTail(file, bytes) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// Read off the transcript's tail: whose turn it is, and how long since anything happened.
function agentInfo(file, mtime) {
  const lines = readTail(file, 256 * 1024).split(NL);
  let cwd = null;
  let last = null;
  let title = null;
  let titleRank = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    let j;
    try {
      j = JSON.parse(lines[i]);
    } catch {
      continue; // the first line of a tail is usually cut
    }
    if (!cwd && j.cwd && !j.isSidechain) cwd = j.cwd;
    if (!last && (j.type === "user" || j.type === "assistant") && !j.isSidechain && !j.isMeta) last = j;
    const rank = j.type === "custom-title" ? 3 : j.type === "agent-name" ? 2 : j.type === "ai-title" ? 1 : 0;
    if (rank > titleRank) {
      titleRank = rank;
      title = j.customTitle || j.agentName || j.aiTitle || null;
    }
    if (cwd && last && titleRank === 3) break;
  }
  if (!cwd || !last) return null;

  const age = Date.now() - mtime;
  const msg = last.message || {};
  const parts = Array.isArray(msg.content) ? msg.content : [];
  let state;
  if (last.type === "assistant") {
    if (msg.stop_reason === "end_turn" || msg.stop_reason === "stop_sequence" || msg.stop_reason === "max_tokens")
      state = "waiting";
    else if (parts.some((p) => p.type === "tool_use")) state = age < 90 * 1000 ? "working" : "blocked";
    else state = age < 90 * 1000 ? "working" : "waiting";
  } else {
    state = age < 5 * 60 * 1000 ? "working" : "idle";
  }
  return { cwd, state, age, title, id: path.basename(file, ".jsonl") };
}

function agentSessions() {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(PROJECTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return out;
  }
  const now = Date.now();
  for (const d of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(PROJECTS_DIR, d.name)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const file = path.join(PROJECTS_DIR, d.name, f);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      if (now - st.mtimeMs > AGENT_WINDOW) continue;
      const key = st.mtimeMs + ":" + st.size;
      const hit = agentCache.get(file);
      let info;
      if (hit && hit.key === key) info = hit.info;
      else {
        try {
          info = agentInfo(file, st.mtimeMs);
        } catch {
          info = null;
        }
        agentCache.set(file, { key, info });
      }
      // age moves on even when the file does not
      if (info) out.push({ ...info, age: now - st.mtimeMs, state: info.state === "working" && now - st.mtimeMs > 5 * 60 * 1000 ? "idle" : info.state });
    }
  }
  return out;
}

// a session belongs to the deepest tree that holds its working folder
function agentsByTree(paths) {
  const keys = paths.map((p) => norm(p));
  const by = new Map(keys.map((k) => [k, []]));
  for (const s of agentSessions()) {
    const c = norm(s.cwd);
    let best = null;
    for (const k of keys) if ((c === k || c.startsWith(k + "/")) && (!best || k.length > best.length)) best = k;
    if (best) by.get(best).push(s);
  }
  for (const list of by.values()) list.sort((a, b) => a.age - b.age);
  return by;
}

const busyAgent = (list) => (list || []).find((s) => (s.state === "working" || s.state === "blocked") && s.age < 10 * 60 * 1000);

/* ---- PR, CI and branch state for every tree ---- */

const prCache = new Map(); // slug -> { at, open, merged, error }
const PR_TTL = 90 * 1000;

async function prIndex(main, force) {
  const slug = await ownerRepo(main);
  if (!slug) return { slug: null, open: [], merged: [], error: "origin is not a GitHub repo" };
  const hit = prCache.get(slug);
  if (hit && !force && Date.now() - hit.at < PR_TTL) return hit;
  let merged = [];
  let error = null;
  const [open] = await Promise.all([
    liveOpenPrs(slug, main),
    gh(
      [
        "pr", "list", "--repo", slug, "--state", "merged", "--limit", "200", "--json",
        "number,title,headRefName,headRefOid,baseRefName,mergedAt,url,isCrossRepository,author",
      ],
      main
    )
      .then((out) => {
        merged = JSON.parse(out);
      })
      .catch((e) => {
        error = "could not read merged PRs — " + (String(e.stderr || e.message || e).trim().split(NL)[0] || "is gh signed in?");
      }),
  ]);
  if (!open && !error) error = "could not read open PRs — is gh signed in?";
  const entry = { slug, at: Date.now(), open: open || [], merged, error };
  prCache.set(slug, entry);
  return entry;
}

function prFor(idx, branch) {
  if (!branch) return null;
  const m = branch.match(/^pr-(\d+)$/); // a fork's PR checked out under its number
  const want = (p) => (m ? p.number === Number(m[1]) : p.headRefName === branch);
  const open = idx.open.find(want);
  if (open) return { state: "open", pr: open };
  const merged = idx.merged.filter(want).sort((a, b) => String(b.mergedAt).localeCompare(String(a.mergedAt)))[0];
  return merged ? { state: "merged", pr: merged } : null;
}

async function branchTable(main) {
  const out = await git(
    ["for-each-ref", "refs/heads", "--format=%(refname:short)" + TAB + "%(upstream:short)" + TAB + "%(upstream:track)" + TAB + "%(objectname)"],
    main
  );
  const by = new Map();
  for (const line of out.split(NL)) {
    if (!line.trim()) continue;
    const [name, upstream, track, sha] = line.split(TAB);
    const ahead = /ahead (\d+)/.exec(track || "");
    const behind = /behind (\d+)/.exec(track || "");
    by.set(name, {
      upstream: upstream || null,
      gone: (track || "").includes("gone"),
      ahead: ahead ? Number(ahead[1]) : 0,
      behind: behind ? Number(behind[1]) : 0,
      sha,
    });
  }
  return by;
}

// `git status` on 70-odd trees is the slow part (6s warm, 20s cold), so a count holds for two
// minutes; Recheck and every clean-up read it fresh, and git itself refuses to remove a dirty tree
const dirtyCache = new Map();
async function dirtyCount(at, force) {
  const key = norm(at);
  const hit = dirtyCache.get(key);
  if (!force && hit && Date.now() - hit.at < 2 * 60 * 1000) return hit.n;
  const n = await dirtyCountNow(at);
  dirtyCache.set(key, { at: Date.now(), n });
  return n;
}

async function dirtyCountNow(at) {
  try {
    // --no-optional-locks: never take index.lock out from under a session committing in that tree
    const out = (await run("git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"], {
      cwd: at,
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })).stdout;
    return out.split(NL).filter((l) => l.trim()).length;
  } catch {
    return null;
  }
}

async function eachLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

// Every commit on the branch is already in the merged PR, so deleting it loses nothing.
async function inMergedPr(main, sha, pr) {
  if (!sha) return false;
  if (sha === pr.headRefOid) return true;
  const ancestor = async (of) => {
    try {
      await git(["merge-base", "--is-ancestor", sha, of], main);
      return true;
    } catch {
      return false;
    }
  };
  if (pr.headRefOid && (await ancestor(pr.headRefOid))) return true;
  return !!pr.baseRefName && (await refExists(main, "refs/remotes/origin/" + pr.baseRefName)) && ancestor("origin/" + pr.baseRefName);
}

async function cleanupVerdict(main, w, pr, dirty, agents, table) {
  if (norm(w.path) === norm(main)) return { ok: false, reason: "main checkout" };
  if (!pr || pr.state !== "merged") return { ok: false, reason: pr ? "PR still open" : "no merged PR" };
  if (norm(w.path) === norm(launchRoot)) return { ok: false, reason: "gg was started here" };
  if (dirty === null) return { ok: false, reason: "could not read its changes" };
  if (dirty > 0) return { ok: false, reason: dirty + " uncommitted " + (dirty === 1 ? "change" : "changes") };
  const busy = busyAgent(agents);
  if (busy) return { ok: false, reason: "a Claude session is " + busy.state + " here" };
  const b = table.get(w.branch);
  if (!(await inMergedPr(main, b && b.sha, pr.pr)))
    return { ok: false, reason: "has commits that are not in #" + pr.pr.number };
  return { ok: true, reason: "#" + pr.pr.number + " merged into " + pr.pr.baseRefName };
}

async function worktreeExtras(repo, force) {
  const main = await mainWorktreeOf(repo);
  const list = await worktreesOf(main);
  const [idx, table] = await Promise.all([prIndex(main, force), branchTable(main).catch(() => new Map())]);
  const agents = agentsByTree(list.map((w) => w.path));
  const dirty = await eachLimited(list, 8, (w) => dirtyCount(w.path, force));
  const rows = {};
  await eachLimited(list, 4, async (w, i) => {
    const pr = prFor(idx, w.branch);
    const b = (w.branch && table.get(w.branch)) || null;
    const mine = agents.get(norm(w.path)) || [];
    const ci = pr && pr.state === "open" ? ciOf(pr.pr.statusCheckRollup) : null;
    rows[norm(w.path)] = {
      branch: w.branch || null,
      dirty: dirty[i],
      upstream: b ? b.upstream : null,
      gone: b ? b.gone : false,
      ahead: b ? b.ahead : 0,
      behind: b ? b.behind : 0,
      pr: pr
        ? {
            state: pr.state,
            number: pr.pr.number,
            title: pr.pr.title,
            url: pr.pr.url,
            base: pr.pr.baseRefName,
            draft: !!pr.pr.isDraft,
            review: pr.pr.reviewDecision || null,
            mergeable: pr.pr.mergeable || null,
            mergedAt: pr.pr.mergedAt || null,
          }
        : null,
      ci,
      agents: mine.slice(0, 4).map((s) => ({ state: s.state, age: s.age, title: s.title, id: s.id })),
      cleanup: await cleanupVerdict(main, w, pr, dirty[i], mine, table),
    };
  });
  return { slug: idx.slug, prError: idx.error, at: Date.now(), rows };
}

/* ---- changes: the shared contract the page's Changes tab and the Claude Code panel both read ---- */

const RELEASE_BRANCHES = new Set(["dev", "uat", "main", "master", "HEAD"]);
const SHIPPED_DAYS = 3;
const CHANGES_TTL = 20 * 1000;
const changesCache = new Map(); // main path -> { at, payload }
const stageCache = new Map(); // sha:tipsha -> boolean

async function originTips(main) {
  const tips = {};
  for (const b of ["dev", "uat", "main"]) {
    try {
      tips[b] = (await git(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/" + b], main)).trim() || null;
    } catch {
      tips[b] = null;
    }
  }
  return tips;
}

async function stagesOf(main, sha, tips) {
  const out = { dev: false, uat: false, main: false };
  if (!sha) return out;
  for (const b of ["dev", "uat", "main"]) {
    if (!tips[b]) continue;
    const key = sha + ":" + tips[b];
    if (!stageCache.has(key)) {
      let inside = false;
      try {
        await git(["merge-base", "--is-ancestor", sha, tips[b]], main);
        inside = true;
      } catch {
        inside = false;
      }
      stageCache.set(key, inside);
    }
    out[b] = stageCache.get(key);
  }
  return out;
}

function devStatusOf(p) {
  const d = devs.get(norm(p));
  if (!d || d.status === "exited") return "off";
  if (d.status === "running" && active === norm(p)) return "live";
  return d.status === "running" ? "warm" : "booting";
}

const requiredCache = new Map(); // slug:base -> { at, names }
/** the checks a branch's rulesets require; null when GitHub will not say */
async function requiredChecks(main, slug, base) {
  if (!slug || !base) return null;
  const key = slug + ":" + base;
  const hit = requiredCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.names;
  let names = null;
  try {
    const rules = JSON.parse(await gh(["api", "repos/" + slug + "/rules/branches/" + base], main));
    names = rules
      .filter((r) => r.type === "required_status_checks")
      .flatMap((r) => ((r.parameters && r.parameters.required_status_checks) || []).map((c) => c.context));
  } catch {
    names = null;
  }
  requiredCache.set(key, { at: Date.now(), names });
  return names;
}

/** checks as branch protection sees them: only required ones decide; optional failures are listed apart */
function checksOf(rollup, required) {
  const list = rollup || [];
  if (!list.length) return { checks: null, failing: [], optionalFailing: [] };
  const nameOf = (c) => c.name || c.context;
  const bad = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"];
  const isBad = (c) => bad.includes(c.conclusion) || bad.includes(c.state);
  const isPending = (c) => (c.status && c.status !== "COMPLETED") || c.state === "PENDING";
  const need = required && required.length ? new Set(required) : null;
  const decides = need ? list.filter((c) => need.has(nameOf(c))) : list;
  const failing = [...new Set(decides.filter(isBad).map(nameOf))];
  const optionalFailing = need ? [...new Set(list.filter((c) => !need.has(nameOf(c)) && isBad(c)).map(nameOf))] : [];
  const missing = need ? [...need].filter((n) => !list.some((c) => nameOf(c) === n)) : [];
  const checks = failing.length ? "fail" : decides.some(isPending) || missing.length ? "pending" : "pass";
  return { checks, failing, optionalFailing };
}

function prSummary(p, state, required) {
  if (!p) return null;
  const ci = state === "open" ? checksOf(p.statusCheckRollup, required) : null;
  return {
    number: p.number,
    title: p.title || null,
    url: p.url || null,
    state,
    draft: !!p.isDraft,
    review: p.reviewDecision || null,
    checks: ci ? ci.checks : null,
    failing: ci ? ci.failing : [],
    optionalFailing: ci ? ci.optionalFailing : [],
    mergeable: p.mergeable || null,
    base: p.baseRefName || null,
  };
}

/** the backends a tree can be pointed at: config "backends" for the repo, else every VITE_API_URL line in the main checkout's .env */
function backendChoices(main) {
  const cfg = readConfig();
  const name = path.basename(main);
  const fromConfig = cfg.backends && cfg.backends[name];
  const found = {};
  if (fromConfig && typeof fromConfig === "object") {
    for (const [label, url] of Object.entries(fromConfig)) if (typeof url === "string" && /^https?:\/\//.test(url)) found[label] = url;
    return found;
  }
  const variable = cfg.backendVar || "VITE_API_URL";
  let text = "";
  try {
    text = fs.readFileSync(path.join(main, ".env"), "utf8");
  } catch {
    return found;
  }
  for (const raw of text.split(/\r?\n/)) {
    const m = new RegExp("^\\s*#?\\s*" + variable.replace(/[.]/g, "\\.") + "\\s*=\\s*[\"'`]?([^\"'`\\s#]+)").exec(raw);
    if (!m) continue;
    const label = labelOf(m[1]);
    if (["prod", "uat", "dev", "local"].includes(label) && !found[label]) found[label] = m[1];
  }
  return found;
}

function labelOf(url) {
  let h = url;
  try {
    h = new URL(url).hostname;
  } catch {
    // not a URL
  }
  h = h.toLowerCase();
  const has = (w) => new RegExp("(^|[-.])" + w + "([-.\\d]|$)").test(h);
  if (h === "localhost" || h === "127.0.0.1" || h.endsWith(".localhost")) return "local";
  if (/ngrok|trycloudflare|loca\.lt/.test(h)) return "tunnel";
  if (has("prod") || has("production")) return "prod";
  if (has("uat")) return "uat";
  if (has("dev") || has("staging") || has("stage")) return "dev";
  return h;
}

/** what moves every second (servers, the port, .env files) is read per request over the cached list */
function freshen(payload, list) {
  const live = active ? devs.get(active) : null;
  const onTree = live && live.status !== "exited" ? list.find((w) => norm(w.path) === active) : null;
  return {
    ...payload,
    onPort: onTree
      ? {
          port: DEV_BASE,
          branch: onTree.branch || null,
          worktree: { path: onTree.path, name: path.basename(onTree.path), id: (repos.find((r) => norm(r.path) === norm(onTree.path)) || {}).id ?? null },
        }
      : null,
    changes: payload.changes.map((c) =>
      c.worktree ? { ...c, dev: { status: devStatusOf(c.worktree.path) }, backend: backendOf(c.worktree.path) } : c
    ),
  };
}

async function computeChanges(repo, main, force) {

  const [list, , idx, table, tips, login] = await Promise.all([
    worktreesOf(main),
    null,
    prIndex(main, force),
    branchTable(main).catch(() => new Map()),
    originTips(main),
    me(),
  ]);
  const extra = { rows: {} };
  for (const [k, v] of agentsByTree(list.map((w) => w.path))) extra.rows[k] = { agents: v };
  const byPath = (p) => repos.find((r) => norm(r.path) === norm(p)) || null;
  const bases = [...new Set(idx.open.map((p) => p.baseRefName).filter(Boolean))];
  const req = {};
  await Promise.all(bases.map(async (b) => (req[b] = await requiredChecks(main, idx.slug, b))));
  const stageCut = Date.now() - SHIPPED_DAYS * 24 * 3600 * 1000;
  const stageShas = new Set();
  for (const w of list) {
    const b = w.branch && table.get(w.branch);
    const s = (b && b.sha) || w.head;
    if (s) stageShas.add(s);
  }
  for (const p of idx.open) if (p.headRefOid) stageShas.add(p.headRefOid);
  for (const p of idx.merged) if (p.headRefOid && p.mergedAt && Date.parse(p.mergedAt) >= stageCut) stageShas.add(p.headRefOid);
  await eachLimited([...stageShas], 8, (s) => stagesOf(main, s, tips));
  const changes = [];
  const seen = new Set();

  // mine: every branch checked out in a tree, then my open PRs with no tree
  for (const w of list) {
    if (!w.branch || RELEASE_BRANCHES.has(w.branch) || seen.has(w.branch)) continue;
    seen.add(w.branch);
    const x = extra.rows[norm(w.path)] || {};
    const hitPr = prFor(idx, w.branch);
    const b = table.get(w.branch);
    const lead = (x.agents || [])[0] || null;
    const known = byPath(w.path);
    changes.push({
      branch: w.branch,
      title: hitPr ? hitPr.pr.title : null,
      worktree: { path: w.path, name: path.basename(w.path), id: known ? known.id : null, main: norm(w.path) === norm(main) },
      kind: hitPr && hitPr.state === "merged" ? "shipped" : "mine",
      author: login || null,
      backend: backendOf(w.path),
      dev: { status: devStatusOf(w.path) },
      pr: hitPr ? prSummary(hitPr.pr, hitPr.state, req[hitPr.pr.baseRefName]) : null,
      stages: await stagesOf(main, (b && b.sha) || w.head, tips),
      session: lead ? { title: lead.title || null, state: lead.state } : null,
      unpushed: b ? (b.upstream ? b.ahead : null) : null,
      mergedAt: hitPr && hitPr.state === "merged" ? hitPr.pr.mergedAt || null : null,
    });
  }
  const recent = Date.now() - SHIPPED_DAYS * 24 * 3600 * 1000;
  // a merged PR's tree that is older than the shipped window is clutter, not a change
  for (let i = changes.length - 1; i >= 0; i--) {
    const c = changes[i];
    if (c.kind === "shipped" && c.mergedAt && Date.parse(c.mergedAt) < recent) changes.splice(i, 1);
  }

  for (const p of idx.open) {
    if (seen.has(p.headRefName) || RELEASE_BRANCHES.has(p.headRefName)) continue;
    const author = (p.author && p.author.login) || null;
    const mine = !!login && author === login;
    const asked = (p.reviewRequests || []).some((r) => r && (r.login === login || r.name === login));
    if (!mine && !asked && p.baseRefName !== "dev") continue;
    seen.add(p.headRefName);
    changes.push({
      branch: p.headRefName,
      title: p.title || null,
      worktree: null,
      kind: mine ? "mine" : "review",
      author,
      backend: null,
      dev: { status: "off" },
      pr: prSummary(p, "open", req[p.baseRefName]),
      stages: await stagesOf(main, p.headRefOid || null, tips),
      session: null,
      unpushed: null,
      mergedAt: null,
    });
  }

  for (const p of idx.merged) {
    if (seen.has(p.headRefName) || RELEASE_BRANCHES.has(p.headRefName)) continue;
    if (!p.mergedAt || Date.parse(p.mergedAt) < recent) continue;
    const author = (p.author && p.author.login) || null;
    if (login && author && author !== login) continue;
    seen.add(p.headRefName);
    changes.push({
      branch: p.headRefName,
      title: p.title || null,
      worktree: null,
      kind: "shipped",
      author,
      backend: null,
      dev: { status: "off" },
      pr: prSummary(p, "merged"),
      stages: await stagesOf(main, p.headRefOid || null, tips),
      session: null,
      unpushed: null,
      mergedAt: p.mergedAt,
    });
  }

  // When each change was last touched, newest first: its last commit, its last checkout or commit in
  // that tree (logs/HEAD; not the index, which any git status rewrites), and a Claude session working
  // there. A PR with no tree here goes by when the PR last moved.
  const shaOf = (c) => {
    const b = table.get(c.branch);
    return (b && b.sha) || null;
  };
  const commitAt = new Map();
  const shas = [...new Set(changes.filter((c) => c.worktree).map(shaOf).filter(Boolean))];
  if (shas.length) {
    try {
      const out = await git(["show", "-s", "--format=%H %ct", ...shas], main);
      for (const line of out.split(NL)) {
        const [h, t] = line.trim().split(" ");
        if (h && t) commitAt.set(h, Number(t) * 1000);
      }
    } catch {
      // a sha gone from the object store; the other signals still count
    }
  }
  const headLogAt = (tree) => {
    try {
      const dotGit = path.join(tree, ".git");
      const st = fs.statSync(dotGit);
      const gitDir = st.isDirectory()
        ? dotGit
        : path.resolve(tree, fs.readFileSync(dotGit, "utf8").replace(/^gitdir:\s*/, "").trim());
      return fs.statSync(path.join(gitDir, "logs", "HEAD")).mtimeMs;
    } catch {
      return 0;
    }
  };
  const prMoved = new Map();
  for (const p of idx.open) if (p.updatedAt) prMoved.set(p.headRefName, Date.parse(p.updatedAt));
  for (const p of idx.merged) if (p.mergedAt && !prMoved.has(p.headRefName)) prMoved.set(p.headRefName, Date.parse(p.mergedAt));
  for (const c of changes) {
    let t = 0;
    if (c.worktree) {
      t = Math.max(commitAt.get(shaOf(c)) || 0, headLogAt(c.worktree.path));
      const agents = (extra.rows[norm(c.worktree.path)] || {}).agents || [];
      if (agents.length) t = Math.max(t, Date.now() - Math.min(...agents.map((a) => a.age)));
    }
    if (!t) t = prMoved.get(c.branch) || (c.mergedAt ? Date.parse(c.mergedAt) : 0);
    c.edited = t ? new Date(t).toISOString() : null;
  }
  changes.sort((a, b) => (Date.parse(b.edited || "") || 0) - (Date.parse(a.edited || "") || 0));

  const live = active ? devs.get(active) : null;
  const onTree = live && live.status !== "exited" ? list.find((w) => norm(w.path) === active) : null;
  const payload = {
    repo: path.basename(main),
    slug: idx.slug,
    me: login || null,
    at: Date.now(),
    prError: idx.error || null,
    port: DEV_BASE,
    backends: Object.keys(backendChoices(main)),
    onPort: onTree
      ? { port: DEV_BASE, branch: onTree.branch || null, worktree: { path: onTree.path, name: path.basename(onTree.path), id: (byPath(onTree.path) || {}).id ?? null } }
      : null,
    changes,
  };
  return payload;
}

/*
 * Stale-while-revalidate. Any answer we have is returned at once, marked stale when it is older
 * than CHANGES_TTL, and one refresh per repo runs behind it; when that lands, pages get a
 * "changes" event and re-read. The last answer is kept on disk, so a fresh gg paints at once too.
 */
const CHANGES_DISK = path.join(process.env.USERPROFILE || process.env.HOME || ".", ".claude", "git-graph-changes.json");
const changesFlight = new Map(); // main path -> Promise<payload>
const changesErr = new Map(); // main path -> last refresh error
let changesDiskRead = false;

function primeChangesFromDisk() {
  if (changesDiskRead) return;
  changesDiskRead = true;
  try {
    const saved = JSON.parse(fs.readFileSync(CHANGES_DISK, "utf8")) || {};
    for (const [k, v] of Object.entries(saved.payloads || {})) if (v && v.payload && !changesCache.has(k)) changesCache.set(k, v);
    // "is this commit in dev/uat/main" never changes for a given pair of commits, so it outlives a restart
    for (const [k, v] of saved.stages || []) if (!stageCache.has(k)) stageCache.set(k, v);
    for (const [k, v] of Object.entries(saved.required || {})) if (!requiredCache.has(k)) requiredCache.set(k, v);
  } catch {
    // first run, or an unreadable file: nothing to show early
  }
}

function saveChangesToDisk() {
  try {
    const tmp = CHANGES_DISK + ".tmp";
    const stages = [...stageCache].slice(-6000);
    fs.writeFileSync(tmp, JSON.stringify({ v: 2, payloads: Object.fromEntries(changesCache), stages, required: Object.fromEntries(requiredCache) }));
    fs.renameSync(tmp, CHANGES_DISK);
  } catch {
    // the in-memory answer still stands
  }
}

function refreshChanges(repo, main, force) {
  const key = norm(main);
  if (changesFlight.has(key)) return changesFlight.get(key);
  const job = computeChanges(repo, main, force)
    .then((payload) => {
      changesCache.set(key, { at: Date.now(), payload });
      changesErr.delete(key);
      saveChangesToDisk();
      broadcast("changes", { repo: repo.id });
      return payload;
    })
    .catch((e) => {
      changesErr.set(key, String(e.message || e));
      broadcast("changes", { repo: repo.id, error: true });
      throw e;
    })
    .finally(() => changesFlight.delete(key));
  changesFlight.set(key, job);
  return job;
}

async function changesOf(repo, force) {
  const main = await mainWorktreeOf(repo);
  const key = norm(main);
  primeChangesFromDisk();
  const hit = changesCache.get(key);
  const list = await worktreesOf(main);
  if (hit && !force) {
    const stale = Date.now() - hit.at >= CHANGES_TTL;
    if (stale) refreshChanges(repo, main, false).catch(() => {}); // the error is reported below, next time
    return {
      ...freshen(hit.payload, list),
      at: hit.at,
      stale,
      refreshing: changesFlight.has(key),
      refreshError: changesErr.get(key) || null,
    };
  }
  const payload = await refreshChanges(repo, main, force);
  return { ...freshen(payload, list), stale: false, refreshing: false, refreshError: null };
}

/** point a tree at another backend: rewrite VITE_API_URL in its .env.local only, then restart its warm server */
async function switchBackend(repo, to, allowMain) {
  const main = await mainWorktreeOf(repo);
  const choices = backendChoices(main);
  const url = choices[to];
  if (!url) throw new Error("no " + to + " backend known; add it under backends." + path.basename(main) + " in ~/.claude/git-graph.json");
  if (norm(repo.path) === norm(main) && !allowMain) throw new Error("that is the main checkout; confirm to write its .env.local");
  // already talking to that backend: write nothing and leave a running server alone. Restarting it
  // here made "Latest uat · prod data" reboot a tree that only needed the new commits, which Vite
  // picks up by itself.
  const already = backendOf(repo.path);
  if (already && already.url === url) {
    console.log("backend: " + repo.name + " already on " + to);
    return { backend: already, restarted: false, unchanged: true, warning: null, file: null };
  }
  const variable = readConfig().backendVar || "VITE_API_URL";
  const file = path.join(repo.path, ".env.local");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text ? text.split(/\r?\n/) : [];
  const re = new RegExp("^\\s*(export\\s+)?" + variable.replace(/[.]/g, "\\.") + "\\s*=");
  let done = false;
  const next = lines.map((l) => {
    if (!re.test(l)) return l;
    if (done) return "# " + l;
    done = true;
    return variable + "=" + JSON.stringify(url);
  });
  if (!done) {
    if (next.length && next[next.length - 1] !== "") next.push("");
    next.splice(next.length - 1, 0, "# set by gg: backend " + to, variable + "=" + JSON.stringify(url));
  }
  fs.writeFileSync(file + ".tmp", next.join(eol));
  fs.renameSync(file + ".tmp", file);
  const now = backendOf(repo.path);
  const warning = now && now.url !== url ? now.from + " sets " + variable + " later and still wins" : null;
  let restarted = false;
  const d = devs.get(norm(repo.path));
  if (d && d.status !== "exited") {
    const wasActive = active === norm(repo.path);
    const before = active;
    stopDev(repo);
    await startDev(repo, { warmOnly: !wasActive });
    if (!wasActive && before && active !== before) setActive(before); // a warm tree stays warm
    restarted = true;
  }
  console.log("backend: " + repo.name + " -> " + to + (restarted ? " (dev server restarted)" : ""));
  return { backend: now, restarted, warning, file };
}

let mergeBusy = false;
/** merge one PR into dev with a merge commit, only when GitHub says checks pass and it can merge */
async function mergeToDev(repo, number) {
  if (!/^\d+$/.test(String(number || ""))) throw new Error("give a PR number");
  if (mergeBusy) throw new Error("another merge is running; one PR at a time");
  mergeBusy = true;
  try {
    const main = await mainWorktreeOf(repo);
    const p = JSON.parse(
      await gh(["pr", "view", String(number), "--json", "number,baseRefName,state,isDraft,mergeable,statusCheckRollup,headRefName,title"], main)
    );
    if (p.state !== "OPEN") throw new Error("PR #" + number + " is " + String(p.state).toLowerCase());
    if (p.baseRefName !== "dev") throw new Error("PR #" + number + " targets " + p.baseRefName + ", not dev");
    if (p.isDraft) throw new Error("PR #" + number + " is a draft");
    // only the checks branch protection requires decide; an optional one (bundle) may be red
    let required = [];
    try {
      required = JSON.parse(await gh(["pr", "checks", String(number), "--required", "--json", "name,bucket"], main));
    } catch (e) {
      // gh exits non-zero when a required check fails or is pending, and still prints the JSON
      try {
        required = JSON.parse(String(e.stdout || "[]"));
      } catch {
        throw new Error("could not read PR #" + number + "'s required checks");
      }
    }
    const red = required.filter((c) => c.bucket === "fail" || c.bucket === "cancel");
    if (red.length) throw new Error("required checks failing: " + red.map((c) => c.name).join(", "));
    if (required.some((c) => c.bucket === "pending")) throw new Error("required checks still running");
    if (p.mergeable === "CONFLICTING") throw new Error("PR #" + number + " has conflicts with dev");
    await gh(["pr", "merge", String(number), "--merge"], main);
    prCache.clear();
    for (const v of changesCache.values()) v.at = 0;
    console.log("merge: PR #" + number + " " + p.headRefName + " -> dev");
    return { merged: true, number: p.number, branch: p.headRefName, title: p.title };
  } finally {
    mergeBusy = false;
  }
}

/* ---- clean up a tree whose PR has merged ---- */

async function cleanupWorktree(repo, idx) {
  const main = await mainWorktreeOf(repo);
  const holder = (await worktreesOf(main)).find((w) => norm(w.path) === norm(repo.path));
  if (!holder) throw new Error(repo.name + " is not a worktree of this repo");
  if (norm(holder.path) === norm(main)) throw new Error("the main checkout cannot be cleaned up");
  if (!holder.branch) throw new Error(repo.name + " is detached; use Remove");
  const index = idx || (await prIndex(main, true));
  const pr = prFor(index, holder.branch);
  if (!pr) throw new Error("no merged PR for " + holder.branch);
  if (pr.state !== "merged") throw new Error("#" + pr.pr.number + " is still open");

  const busy = busyAgent(agentsByTree([holder.path]).get(norm(holder.path)));
  if (busy) throw new Error("a Claude session is " + busy.state + " in " + repo.name + (busy.title ? " (" + busy.title + ")" : ""));

  try {
    await git(["fetch", "--quiet", "origin", pr.pr.baseRefName], main);
  } catch {
    // offline: judge against the base we last fetched
  }
  const sha = (await git(["rev-parse", "refs/heads/" + holder.branch], main)).trim();
  if (!(await inMergedPr(main, sha, pr.pr)))
    throw new Error(holder.branch + " has commits that are not in #" + pr.pr.number + "; push them or use Remove");

  let removed;
  try {
    removed = await removeWorktree(repo); // every Remove guard still applies, and git refuses a dirty tree
  } catch (e) {
    const why = String(e.message || e);
    if (/modified or untracked/i.test(why)) throw new Error(repo.name + " has uncommitted or untracked files; commit or discard them first");
    throw e;
  }
  let deleted = false;
  let keptWhy = null;
  try {
    // -D because the merge landed on origin/<base>, not on a local branch -d would check against;
    // the check above is what makes it safe
    await git(["branch", "-D", holder.branch], main);
    deleted = true;
  } catch (e) {
    keptWhy = gitMessage(e);
  }
  console.log("cleanup: " + holder.path + (deleted ? " and " + holder.branch : ""));
  return { action: "cleaned", name: removed.name, path: removed.path, branch: holder.branch, deleted, keptWhy, pr: pr.pr.number };
}

async function cleanupMerged(repo) {
  const main = await mainWorktreeOf(repo);
  const idx = await prIndex(main, true);
  const list = (await worktreesOf(main)).slice(1).filter((w) => w.branch && prFor(idx, w.branch) && prFor(idx, w.branch).state === "merged");
  const cleaned = [];
  const skipped = [];
  for (const w of list) {
    // ids shift after every removal, so find the tree by its path each time
    const r = repos.find((x) => norm(x.path) === norm(w.path));
    if (!r) continue;
    try {
      cleaned.push(await cleanupWorktree(r, idx));
    } catch (e) {
      skipped.push({ name: path.basename(w.path), reason: String(e.message || e) });
    }
  }
  return { action: "cleaned-all", cleaned, skipped };
}

/*
 * Every Vite dev server running in this repo's trees, whoever started it: gg's own pool, other
 * Claude sessions' previews, a terminal. Read from the process list, so nothing has to register.
 */
const serversCache = new Map(); // main path -> { at, list }
async function viteProcesses() {
  if (process.platform === "win32") {
    const ps =
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'vite' } | " +
      "ForEach-Object { [string]$_.ProcessId + [char]9 + $_.CommandLine }";
    const out = (await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })).stdout;
    return out.split(NL).map((l) => l.trim()).filter(Boolean).map((l) => {
      const at = l.indexOf(TAB);
      return { pid: Number(l.slice(0, at)), cmd: l.slice(at + 1) };
    });
  }
  const out = (await run("ps", ["-eo", "pid=,args="], { timeout: 10000 })).stdout;
  return out.split(NL).map((l) => l.trim()).filter((l) => /vite/.test(l)).map((l) => {
    const m = /^(\d+)\s+(.*)$/.exec(l);
    return m ? { pid: Number(m[1]), cmd: m[2] } : null;
  }).filter(Boolean);
}

async function serversOf(repo, force) {
  const main = await mainWorktreeOf(repo);
  const key = norm(main);
  const hit = serversCache.get(key);
  if (hit && !force && Date.now() - hit.at < 8000) return hit.list;
  const trees = await worktreesOf(main);
  const list = [];
  for (const p of await viteProcesses().catch(() => [])) {
    const port = /--port\D{1,4}(\d{2,5})/.exec(p.cmd);
    // the tree is the folder above node_modules in vite's own path
    const where = /([A-Za-z]:[\\/][^"]*?|\/[^"]*?)[\\/]node_modules[\\/]/.exec(p.cmd);
    if (!port || !where) continue;
    const dir = norm(where[1]);
    const tree = trees
      .filter((t) => dir === norm(t.path) || dir.startsWith(norm(t.path) + "/"))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!tree) continue; // another repo's server
    const internal = Number(port[1]);
    const ours = [...devs.entries()].find(([k, d]) => d.port === internal && d.status !== "exited");
    const live = !!ours && active === ours[0];
    list.push({
      pid: p.pid,
      port: live ? DEV_BASE : internal,
      internal,
      url: "http://localhost:" + (live ? DEV_BASE : internal),
      path: tree.path,
      name: path.basename(tree.path),
      branch: tree.branch || null,
      detached: !!tree.detached,
      gg: !!ours,
      live,
      backend: backendOf(tree.path),
    });
  }
  list.sort((a, b) => Number(b.live) - Number(a.live) || a.port - b.port);
  serversCache.set(key, { at: Date.now(), list });
  return list;
}

async function familyOf(repo) {
  const list = await worktreesOf(repo.path);
  const main = list.length ? list[0].path : repo.path;
  const rows = (list.length ? list : [{ path: repo.path }]).map((w) => {
    const known = repos.find((r) => norm(r.path) === norm(w.path));
    return {
      id: known ? known.id : null,
      name: path.basename(w.path),
      path: w.path,
      branch: w.branch || null,
      detached: !!w.detached,
      main: norm(w.path) === norm(main),
      current: norm(w.path) === norm(repo.path),
      dev: devState(w.path),
      ready: readiness(w.path),
      install: installState(w.path),
      backend: backendOf(w.path),
    };
  });
  return { of: path.basename(main), port: DEV_BASE, warm: WARM_MAX, conflict: portConflict, rows, setup: setupFor(main) };
}

/**
 * The release checkpoints, straight from git. The page only sees the commits it loaded, and a
 * frozen origin/main can sit far below that window — so how much is waiting at each stage is
 * counted here with rev-list, not derived from what happens to be on screen.
 */
async function checkpointInfo(at) {
  const out = {};
  for (const name of ["dev", "uat", "main"]) {
    const ref = "refs/remotes/origin/" + name;
    try {
      const sha = (await git(["rev-parse", "--verify", "--quiet", ref], at)).trim();
      const when = (await git(["log", "-1", "--format=%cI", ref], at)).trim();
      out[name] = { sha, short: sha.slice(0, 9), when };
    } catch {
      // no such remote branch in this repo
    }
  }
  // each stage against the next one it is promoted to
  for (const [from, to] of [
    ["dev", "uat"],
    ["uat", "main"],
    ["dev", "main"],
  ]) {
    if (!out[from] || !out[to]) continue;
    try {
      const n = (await git(["rev-list", "--count", "refs/remotes/origin/" + to + "..refs/remotes/origin/" + from], at)).trim();
      out[from]["ahead_" + to] = Number(n);
    } catch {
      // unrelated histories; leave the count out rather than guess
    }
  }
  return out;
}

/**
 * Every author name that is you in this repo. One person commits under several identities —
 * the local git config, and GitHub's noreply address when a PR is merged on the web — so match
 * by email (yours, or <id>+<login>@users.noreply.github.com) and return the names those use.
 */
const meCache = new Map();
async function whoAmI(at) {
  const key = norm(at);
  if (meCache.has(key)) return meCache.get(key);
  const emails = new Set();
  const names = new Set();
  try {
    const email = (await git(["config", "user.email"], at)).trim().toLowerCase();
    if (email) emails.add(email);
    const name = (await git(["config", "user.name"], at)).trim();
    if (name) names.add(name);
  } catch {
    // no identity configured
  }
  let login = null;
  try {
    login = (await run("gh", ["api", "user", "--jq", ".login"], { timeout: 6000 })).stdout.trim().toLowerCase() || null;
  } catch {
    // gh missing or signed out; the git identity alone still works
  }
  try {
    const out = await git(["log", "--all", "-4000", "--format=%an%x09%ae"], at);
    for (const line of out.split(String.fromCharCode(10))) {
      const [an, ae] = line.split(String.fromCharCode(9));
      if (!an || !ae) continue;
      const mail = ae.trim().toLowerCase();
      if (emails.has(mail) || (login && mail.endsWith("+" + login + "@users.noreply.github.com"))) names.add(an.trim());
    }
  } catch {
    // history unreadable; fall back to the configured name
  }
  const list = [...names];
  meCache.set(key, list);
  return list;
}

/** where the current branch stands against its own upstream */
async function pushInfo(at) {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (branch === "HEAD") return { branch: null };
  let upstream = null;
  try {
    upstream = (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], at)).trim();
  } catch {
    return { branch, upstream: null }; // never pushed — publishing would set it
  }
  const [behind, ahead] = (await git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`], at))
    .trim()
    .split(/\s+/)
    .map(Number);
  return { branch, upstream, ahead, behind };
}

/**
 * Push the current branch to origin, fast-forward only. Refuses when the
 * upstream has commits we don't — that would need a force push, which this
 * tool will not do under any circumstance.
 */
async function push(at) {
  const info = await pushInfo(at);
  if (!info.branch) throw new Error("detached HEAD — check out a branch first");

  if (!info.upstream) {
    await git(["push", "--set-upstream", "origin", info.branch], at);
    const after = await pushInfo(at);
    return { action: "published", branch: info.branch, upstream: after.upstream, pushed: null };
  }
  if (info.behind > 0)
    throw new Error(
      `${info.upstream} has ${info.behind} commit${info.behind === 1 ? "" : "s"} you don't — sync first, then push`
    );
  if (info.ahead === 0) return { action: "none", branch: info.branch, upstream: info.upstream, pushed: 0 };

  await git(["push"], at);
  return { action: "push", branch: info.branch, upstream: info.upstream, pushed: info.ahead };
}

/**
 * Bring `target` into the checked-out branch: fast-forward when we have no local
 * commits, otherwise rebase. Refuses on a dirty tree, detached HEAD, or an
 * unfinished merge/rebase, and aborts back to the starting commit on conflict.
 * Never pushes, never force-updates a remote.
 */
async function sync(at, wanted) {
  const gitDir = path.resolve(at, (await git(["rev-parse", "--git-dir"], at)).trim());
  for (const f of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"]) {
    if (fs.existsSync(path.join(gitDir, f)))
      throw new Error("a merge or rebase is already in progress — finish or abort it first");
  }

  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (branch === "HEAD") throw new Error("detached HEAD — check out a branch first");
  if ((await statusOf(at)).dirty)
    throw new Error("you have uncommitted changes — commit or stash them first");

  await git(["fetch", "--prune", "origin"], at);
  const target = await resolveTarget(at, wanted);
  if (!target) throw new Error(`${wanted} not found, and this branch has no upstream`);

  const before = (await git(["rev-parse", "HEAD"], at)).trim();
  const [behind, ahead] = (await git(["rev-list", "--left-right", "--count", `${target}...HEAD`], at))
    .trim()
    .split(/\s+/)
    .map(Number);

  const done = async (action) => ({
    action,
    branch,
    target,
    ahead,
    behind,
    before,
    after: (await git(["rev-parse", "HEAD"], at)).trim(),
    undo: `git reset --hard ${before.slice(0, 12)}`,
  });

  if (behind === 0) return done("none");
  if (ahead === 0) {
    await git(["merge", "--ff-only", target], at);
    return done("fast-forward");
  }

  try {
    await git(["rebase", target], at);
  } catch (e) {
    let conflicts = [];
    try {
      conflicts = (await git(["diff", "--name-only", "--diff-filter=U"], at)).trim().split("\n").filter(Boolean);
    } catch {
      // couldn't read the conflicted set; the abort below still restores the branch
    }
    try {
      await git(["rebase", "--abort"], at);
    } catch {
      // rebase never started, nothing to abort
    }
    const err = new Error(
      conflicts.length
        ? `rebase hits conflicts in ${conflicts.length} file${conflicts.length === 1 ? "" : "s"} — aborted, nothing changed`
        : `rebase onto ${target} failed — aborted, nothing changed`
    );
    err.conflicts = conflicts;
    throw err;
  }
  return done("rebase");
}

async function snapshot(at, doFetch, target) {
  const root = (await git(["rev-parse", "--show-toplevel"], at)).trim();

  let fetched = false;
  if (doFetch) {
    try {
      await git(["fetch", "--prune", "--all"], at);
      fetched = true;
    } catch {
      // offline, or no remote configured — the local history is still worth drawing
    }
  }

  let remote = "";
  try {
    const url = (await git(["remote", "get-url", "origin"], at)).trim();
    const m = url.match(/github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i);
    if (m) remote = `https://github.com/${m[1]}/${m[2]}`;
  } catch {
    // no origin
  }

  let branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"], at)).trim();
  if (branch === "HEAD") branch = "detached";

  const log = await git(
    ["log", "--all", "--topo-order", `-${COUNT}`, "--shortstat", "--pretty=format:@@@%H|%h|%P|%an|%aI|%D|%s%n%b"],
    at
  );

  return {
    repo: path.basename(root),
    branch,
    remote,
    fetched,
    log,
    defaultTarget: DEFAULT_TARGET,
    sync: await tracking(at, target || DEFAULT_TARGET),
    status: await statusOf(at),
    push: await pushInfo(at),
    checkpoints: await checkpointInfo(at),
    me: await whoAmI(at),
  };
}

// One route that throws outside its own try must cost that request a 500, not the whole server:
// the supervisor only restarts gg on the next edit, so a crash here left every panel action
// refused (ECONNREFUSED) until someone touched this file.
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    console.error("gg: " + req.method + " " + req.url + " failed: " + (e && e.stack ? e.stack : e));
    if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
    if (!res.writableEnded) res.end(JSON.stringify({ error: String((e && e.message) || e) }));
  });
});

async function handleRequest(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");

  const guarded = () => req.method === "POST" && req.headers["x-git-graph"] === "1";

  if (url.pathname === "/api/release") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const payload = JSON.stringify(await releaseView(repo, url.searchParams.get("force") === "1"));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/release/change") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const payload = JSON.stringify(
        await releaseChange(repo, url.searchParams.get("id") || null, Number(url.searchParams.get("pr")))
      );
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/browse") {
    try {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(browse(url.searchParams.get("path"))));
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: e.code === "EACCES" ? "no permission to read that folder" : e.message }));
    }
    return;
  }

  if (url.pathname === "/api/repos") {
    // adding a repo is a write to the saved list, so it carries the same guard
    if (req.method === "POST") {
      if (!guarded()) {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
        return;
      }
      const p = path.resolve(clean(url.searchParams.get("path")));
      if (!isRepo(p)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `${p} is not a git repository` }));
        return;
      }
      const saved = readSaved();
      if (!saved.includes(p)) save([...saved, p]);
      discover(launchRoot);
      await expandWorktrees();
      console.log(`added repo ${p}`);
    }
    discover(launchRoot);
    await expandWorktrees();
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ repos: liveRepos() }));
    return;
  }

  if (url.pathname === "/api/worktrees") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      // build the payload before any header goes out, or a throw here kills the process
      const payload = JSON.stringify(await familyOf(repo));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/worktrees/extra") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const payload = JSON.stringify(await worktreeExtras(repo, url.searchParams.get("force") === "1"));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/servers") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const payload = JSON.stringify({ at: Date.now(), port: DEV_BASE, servers: await serversOf(repo, url.searchParams.get("force") === "1") });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/worktree") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const action = url.searchParams.get("action");
      const install = url.searchParams.get("install") === "1";
      let out;
      if (action === "create") out = await createWorktree(repo, url.searchParams.get("name"), install);
      else if (action === "remove") out = await removeWorktree(repo);
      else if (action === "pr") out = await openPrWorktree(repo, url.searchParams.get("number"), install);
      else if (action === "cleanup") out = await cleanupWorktree(repo);
      else if (action === "cleanup-all") out = await cleanupMerged(repo);
      else throw new Error("unknown worktree action");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/changes") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const payload = JSON.stringify(await changesOf(repo, url.searchParams.get("force") === "1"));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(payload);
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/backend") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const out = await switchBackend(repo, String(url.searchParams.get("to") || ""), url.searchParams.get("main") === "1");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/claim") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const target = String(url.searchParams.get("target") || "");
      if (!/^#?\d+$/.test(target) && !/^[\w.\-\/]+$/.test(target)) throw new Error("give a branch or PR number");
      // The panel gives up at 30 s and asks once more while this claim still runs. A second claim of
      // the same target would switch the same tree at the same time and lose to its git lock, so it
      // waits for the first and gets the same answer.
      const key = repo.path + "|" + target;
      let running = claimsInFlight.get(key);
      if (!running) {
        running = (async () => {
          const t0 = Date.now();
          const main = await mainWorktreeOf(repo);
          const t1 = Date.now();
          const out = await claimTree({ repo: main, target, by: "gg page", noInstall: true });
          const t2 = Date.now();
          const added = out.busy ? repos.find((r) => norm(r.path) === norm(out.path)) || null : await registerWorktree(out.path);
          // the panel gives up after 30 s; these say which part took the time
          out.ms = { main: t1 - t0, claim: t2 - t1, register: Date.now() - t2 };
          out.id = added ? added.id : null;
          out.name = path.basename(out.path);
          for (const v of changesCache.values()) v.at = 0;
          console.log("claim: " + target + " -> " + out.path + " in " + (Date.now() - t0) + " ms");
          return out;
        })().finally(() => claimsInFlight.delete(key));
        claimsInFlight.set(key, running);
      }
      const out = await running;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/merge") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const out = await mergeToDev(repo, url.searchParams.get("number"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/iterate") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const sha = url.searchParams.get("sha") || "";
      if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error("give a commit sha");
      const main = await mainWorktreeOf(repo);
      const out = await iterateOn({ repo: main, sha, by: "gg page", noInstall: true });
      const added = out.busy ? repos.find((r) => norm(r.path) === norm(out.path)) || null : await registerWorktree(out.path);
      out.id = added ? added.id : null;
      out.backend = backendOf(out.path);
      out.name = path.basename(out.path);
      console.log("iterate: " + sha.slice(0, 9) + " -> " + (out.owner.pr ? "PR #" + out.owner.pr.number : out.owner.branch) + " in " + out.path);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/install") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(startInstall(repo)));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/dev") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const stop = url.searchParams.get("action") === "stop";
      const state = stop ? stopDev(repo) : await startDev(repo);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(state || {}));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/branches") {
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify(await branchesOf(repo.path)));
    } catch (e) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }

  if (url.pathname === "/api/checkout") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const result = await checkout(repo.path, url.searchParams.get("branch"));
      console.log(`checkout ${result.action}: ${repo.name} -> ${result.branch}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e).trim() }));
    }
    return;
  }

  if (url.pathname === "/api/push") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const result = await push(repo.path);
      console.log(`push ${result.action}: ${repo.name} ${result.branch} → ${result.upstream}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      const msg = String(e.stderr || e.message || e).trim().split("\n").filter(Boolean).pop() || "push failed";
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  // writes require a custom header, so a random web page can't POST here cross-origin
  if (url.pathname === "/api/sync") {
    if (!guarded()) {
      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "POST with x-git-graph: 1" }));
      return;
    }
    try {
      const repo = repoAt(url.searchParams.get("repo"));
      const result = await sync(repo.path, url.searchParams.get("target") || DEFAULT_TARGET);
      console.log(`sync ${result.action}: ${repo.name} ${result.branch} ← ${result.target}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (e) {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e).trim(), conflicts: e.conflicts || [] }));
    }
    return;
  }

  if (url.pathname === "/api/log") {
    let repo;
    try {
      repo = repoAt(url.searchParams.get("repo"));
    } catch (e) {
      // a tab still holding a repo id from before a restart; answer it, don't let it stop gg
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(e.message || e), repos: liveRepos() }));
      return;
    }
    watchRepo(repo).catch(() => {});
    try {
      const data = await snapshot(repo.path, url.searchParams.get("fetch") === "1", url.searchParams.get("target"));
      quietRepo(repo, 1500);
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ ...data, repoId: repo.id, repos: liveRepos() }));
    } catch (e) {
      const msg = /not a git repository/i.test(String(e.stderr || e))
        ? `${repo.path} is not a git repository`
        : String(e.stderr || e.message || e).trim().split("\n")[0];
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: msg }));
    }
    return;
  }

  if (url.pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    res.write("retry: 1500\n\n");
    res.write("event: build\ndata: " + JSON.stringify({ build: currentBuild() }) + "\n\n");
    eventClients.add(res);
    req.on("close", () => eventClients.delete(res));
    return;
  }

  if (url.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(pageHtml());
    return;
  }

  res.writeHead(404, { "content-type": "text/plain" });
  res.end("not found");
}

server.on("error", (e) => {
  if (e.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is busy — already running? Try: node git-graph.mjs --port ${PORT + 1}`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, "127.0.0.1", async () => {
  let root = cwd;
  try {
    root = (await git(["rev-parse", "--show-toplevel"], cwd)).trim();
  } catch {
    console.error(`${cwd} is not a git repository.`);
    process.exit(1);
  }
  launchRoot = path.resolve(root);
  discover(launchRoot);
  await expandWorktrees();
  console.log(`git-graph  ${repos[0].name}  (+${repos.length - 1} more in the picker)`);
  console.log(`           http://127.0.0.1:${PORT}   (ctrl-c to stop)`);
});
