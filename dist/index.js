#!/usr/bin/env node
/**
 * SLF Guardian GitHub Action.
 *
 * Runs on a pull request, finds the packages and source files the PR changed,
 * asks the SLF Guardian API about them, writes a job summary, and fails the job
 * when the worst verdict reaches the configured threshold.
 *
 * No dependencies: Node 20's global fetch and child_process are enough.
 */

const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync, appendFileSync, statSync } = require("node:fs");
const path = require("node:path");

const API = (process.env.SLF_API_BASE || "https://slfguardian.com").replace(/\/+$/, "");

// GitHub exposes a JS action's inputs as INPUT_<NAME>, uppercased with spaces
// turned into underscores; hyphens stay, so "api-key" arrives as INPUT_API-KEY.
function input(name, fallback) {
  const dashed = `INPUT_${name.toUpperCase().replace(/[ ]/g, "_")}`;
  const underscored = dashed.replace(/-/g, "_");
  const value = process.env[dashed] ?? process.env[underscored];
  return value === undefined || value === "" ? fallback : value;
}

const KEY = String(input("api-key", "")).trim();
const FAIL_ON = String(input("fail-on", "block")).trim().toLowerCase();
const CHECK_PACKAGES = String(input("check-packages", "true")).trim().toLowerCase() !== "false";
const AUDIT_CODE = String(input("audit-code", "true")).trim().toLowerCase() !== "false";
const MAX_FILES = Math.max(1, Math.min(40, Number(input("max-files", 40))));

const VERDICT_RANK = { pass: 0, warn: 1, review: 2, block: 3, never: 9 };
const CODE_EXT = new Set([
  ".py", ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".sh", ".bash",
  ".sql", ".rb", ".php", ".go", ".java", ".kt", ".ps1", ".yml", ".yaml",
]);
const MAX_AUDIT_BYTES = 400_000;

function log(message) {
  process.stdout.write(`${message}\n`);
}

function git(args, options = {}) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, ...options });
}

function changedFiles() {
  if (process.env.SLF_TEST_FILES) {
    return process.env.SLF_TEST_FILES.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const baseRef = process.env.GITHUB_BASE_REF;
  const baseSha = process.env.GITHUB_BASE_SHA || process.env.GITHUB_EVENT_BEFORE;
  try {
    const explicit = process.env.SLF_BASE_SHA;
    if (explicit) return split(git(["diff", "--name-only", `${explicit}...HEAD`]));
    if (baseRef) {
      try {
        git(["rev-parse", "--verify", `origin/${baseRef}`]);
        return split(git(["diff", "--name-only", `origin/${baseRef}...HEAD`]));
      } catch {
        /* shallow clone: fall through */
      }
    }
    if (baseSha && !/^0+$/.test(baseSha)) return split(git(["diff", "--name-only", `${baseSha}...HEAD`]));
    return split(git(["diff", "--name-only", "HEAD~1...HEAD"]));
  } catch (err) {
    log(`could not compute changed files: ${String(err.message || err).split("\n")[0]}`);
    return [];
  }
}

function split(text) {
  return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

function fileAtRef(ref, file) {
  try {
    return git(["show", `${ref}:${file}`]);
  } catch {
    return null;
  }
}

function packageNamesFromManifest(file, text) {
  if (!text) return [];
  const names = new Set();
  if (file.endsWith("package.json")) {
    try {
      const parsed = JSON.parse(text);
      for (const block of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
        for (const name of Object.keys(parsed[block] || {})) names.add(`npm:${name}`);
      }
    } catch {
      /* invalid JSON, skip */
    }
  } else if (/(^|\/)requirements[^/]*\.txt$/.test(file)) {
    for (const line of text.split(/\r?\n/)) {
      const clean = line.trim();
      if (!clean || clean.startsWith("#") || clean.startsWith("-")) continue;
      const match = clean.match(/^([A-Za-z0-9._-]+)/);
      if (match) names.add(`pypi:${match[1]}`);
    }
  } else if (file.endsWith("pyproject.toml")) {
    const inDeps = /(^|\n)\s*(dependencies|dev-dependencies|optional-dependencies)\s*=/;
    if (inDeps.test(text)) {
      for (const match of text.matchAll(/["']([A-Za-z0-9._-]+)\s*(?:\[[^\]]*\])?\s*(?:[<>=!~][^"']*)?["']/g)) {
        names.add(`pypi:${match[1]}`);
      }
    }
  }
  return [...names];
}

async function post(path_, payload) {
  const res = await fetch(`${API}${path_}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${KEY}` },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const hint =
      res.status === 401
        ? "API key rejected: set the repo secret and pass it as api-key."
        : res.status === 402
          ? "No credits left on this key. Top up or use a paid key; failed calls are not billed."
          : res.status === 429
            ? "Rate limited (20 calls/minute per key). Re-run the job."
            : text.slice(0, 300);
    throw new Error(`SLF Guardian ${path_} returned ${res.status}: ${hint}`);
  }
  return json;
}

function rank(verdict) {
  return VERDICT_RANK[String(verdict || "pass").toLowerCase()] ?? 1;
}

function worst(verdicts) {
  return verdicts.reduce((acc, v) => (rank(v) > rank(acc) ? String(v).toLowerCase() : acc), "pass");
}

async function main() {
  if (!KEY) {
    throw new Error("api-key input is required. Free key: curl -X POST https://slfguardian.com/v1/keys");
  }
  const files = changedFiles();
  log(`changed files: ${files.length}`);
  if (!files.length) {
    log("nothing to check");
    return finish("pass", 0, []);
  }

  const results = [];

  // ---- packages
  if (CHECK_PACKAGES) {
    const manifests = files.filter((f) => f.endsWith("package.json") || /requirements[^/]*\.txt$/.test(f) || f.endsWith("pyproject.toml"));
    const wanted = new Map(); // name -> {ecosystem, name}
    for (const file of manifests) {
      const after = existsSync(file) ? readFileSync(file, "utf8") : null;
      const baseRef = process.env.SLF_BASE_SHA || (process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null);
      const before = baseRef ? fileAtRef(baseRef, file) : null;
      const afterNames = packageNamesFromManifest(file, after);
      const beforeNames = new Set(packageNamesFromManifest(file, before));
      const added = afterNames.filter((n) => !beforeNames.has(n));
      const list = before === null ? afterNames : added;
      for (const entry of list.slice(0, 20)) {
        const [ecosystem, name] = entry.split(":");
        wanted.set(entry, { ecosystem, name });
      }
    }
    const packages = [...wanted.values()].slice(0, 20);
    if (packages.length) {
      log(`checking ${packages.length} package(s)`);
      const body = packages.length === 1 ? packages[0] : { packages };
      const res = await post("/v1/package", body);
      // Single answers carry verdict+flags; batches carry packages[] plus block/review lists.
      const rows = Array.isArray(res.packages) ? res.packages : [res];
      const items = rows.flatMap((row) =>
        (Array.isArray(row.flags) ? row.flags : []).map((flag) => ({
          id: flag.id,
          note: `${row.name || packages[0]?.name || "package"}: ${flag.note || ""}`,
        })),
      );
      const verdict = Array.isArray(res.packages)
        ? worst(rows.map((row) => row.verdict))
        : res.verdict || "pass";
      results.push({ kind: "package", verdict, items });
    }
  }

  // ---- code audit
  if (AUDIT_CODE) {
    const codeFiles = files.filter((f) => CODE_EXT.has(path.extname(f).toLowerCase()) && existsSync(f));
    const picked = [];
    let bytes = 0;
    for (const file of codeFiles.slice(0, MAX_FILES)) {
      const size = statSync(file).size;
      if (bytes + size > MAX_AUDIT_BYTES) continue;
      bytes += size;
      picked.push({ path: file, content: readFileSync(file, "utf8") });
    }
    if (picked.length) {
      log(`auditing ${picked.length} file(s), ${bytes} bytes`);
      const res = await post("/v1/audit", { files: picked });
      results.push({ kind: "audit", verdict: res.verdict || "pass", items: Array.isArray(res.findings) ? res.findings : [] });
    }
  }

  const verdict = worst(results.map((r) => r.verdict));
  const findings = results.reduce((n, r) => n + (r.items ? r.items.length : 0), 0);
  return finish(verdict, findings, results);
}

function finish(verdict, findings, results) {
  const lines = [
    "## SLF Guardian check",
    "",
    `**Verdict: ${verdict.toUpperCase()}** · ${findings} finding(s)`,
    "",
  ];
  for (const r of results) {
    lines.push(`### ${r.kind === "package" ? "Packages" : "Code audit"} — ${String(r.verdict).toUpperCase()}`);
    const list = Array.isArray(r.items) ? r.items : [];
    if (!list.length) lines.push("", "No findings.");
    for (const f of list.slice(0, 25)) {
      const where = f.line ? `:${f.line}` : "";
      lines.push(`- \`${f.id || f.category || "finding"}\`${where} — ${f.note || f.message || ""}`);
    }
    lines.push("");
  }
  lines.push(
    `<sub>Static analysis, not a guarantee: a pass is not proof that code or a package is safe. ` +
      `Failed calls are not billed. <a href="https://slfguardian.com/api">SLF Guardian API</a></sub>`,
  );
  const summary = lines.join("\n");
  log(summary);

  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `verdict=${verdict}\nfindings=${findings}\n`);
  }

  const threshold = FAIL_ON === "never" ? 99 : rank(FAIL_ON);
  if (rank(verdict) >= threshold && FAIL_ON !== "never") {
    log(`failing the job: verdict ${verdict} reached the fail-on threshold ${FAIL_ON}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  log(`::error::${String(err.message || err)}`);
  process.exitCode = 1;
});
