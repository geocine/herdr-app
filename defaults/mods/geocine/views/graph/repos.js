// Manygit: the repositories under a folder that isn't one itself, after github.com/rabeeh-ta/manygit.
// Ported from rabeeh-ta/herdr-git-graph `repos.js` (MIT, (c) 2026 Rabeeh T A). See NOTICE.md.
// Finding them is lib/repos.js (shared with Changes and Files); here, each row's status.
import { readTextFile } from "herdr";
import { gitRead } from "../../lib/git.js";
export { DEPTH, depthOf, unsearched, findRepos } from "../../lib/repos.js";
// Everything a row shows, in one git call: manygit needs six to eight.
const REPO_STATUS = ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=normal"];

export function parseRepoStatus(stdout) {
  // head: HEAD's hash (null before the first commit); staged: changes already in the index.
  // gone: the upstream is configured but no longer exists (git prints no branch.ab).
  const s = { branch: null, detached: false, head: null, upstream: null, gone: false, ahead: 0, behind: 0, dirty: 0, staged: 0 };
  let counted = false;
  for (const rec of stdout.split("\0")) {
    if (!rec) continue;
    if (!rec.startsWith("# ")) { s.dirty++; if (/^[12] [^.]/.test(rec)) s.staged++; continue; }
    const [key, ...rest] = rec.slice(2).split(" "), value = rest.join(" ");
    if (key === "branch.oid") s.head = /^[0-9a-f]{40,64}$/.test(value) ? value : null;
    else if (key === "branch.head") { s.detached = value === "(detached)"; s.branch = s.detached ? null : value; }
    else if (key === "branch.upstream") s.upstream = value;
    else if (key === "branch.ab") {
      const m = /^\+(\d+) -(\d+)$/.exec(value);
      if (m) { s.ahead = +m[1]; s.behind = +m[2]; counted = true; }
    }
  }
  s.gone = Boolean(s.upstream) && !counted;
  return s;
}

/** A row's status: one git call, and `git remote` only when the branch has no upstream. */
export async function readRepo(path, on) {
  const r = await gitRead(REPO_STATUS, path, { on });
  if (r.code !== 0) return { error: (r.stderr || "git status failed").trim().split(/\r?\n/).pop() };
  const st = parseRepoStatus(r.stdout);
  // No upstream: does it have a remote at all? This computer: its .git/config says, without a
  // second process (most repos in a big folder are local or unpushed branches).
  if (!st.upstream) {
    const config = on ? null : await readTextFile(`${path}/.git/config`).catch(() => null);
    st.hasRemote = typeof config === "string" ? /^\s*\[remote\s+"/m.test(config) : Boolean((await gitRead(["remote"], path, { on })).stdout.trim());
  }
  return st;
}

/** A repository's remotes and their URLs, for the row's menu. */
export async function readRemotes(path, on) {
  const r = await gitRead(["config", "--get-regexp", "^remote\\..*\\.url$"], path, { on });
  return r.stdout.split(/\r?\n/).map((l) => /^remote\.(.+)\.url (.+)$/.exec(l.trim())).filter(Boolean).map((m) => ({ name: m[1], url: m[2] }));
}

// A remote's page in the browser: http(s) without its credentials, and ssh:// or scp-style URLs on
// their host. A host must have a dot, so paths, ssh aliases and `..` have none.
const HOST = "([a-zA-Z0-9][a-zA-Z0-9-]*(?:\\.[a-zA-Z0-9-]+)+)";
export function webUrl(url) {
  const tail = "\\/(.+?)(?:\\.git)?\\/?$";
  let m = new RegExp(`^(https?):\\/\\/(?:[^/]*@)?${HOST}(:\\d+)?${tail}`).exec(url);
  if (m) return `${m[1]}://${m[2]}${m[3] ?? ""}/${m[4]}`;
  m = new RegExp(`^ssh:\\/\\/(?:[^@/]+@)?${HOST}(?::\\d+)?${tail}`).exec(url)
    ?? new RegExp(`^(?:[^@/:]+@)?${HOST}:(?!\\/)(.+?)(?:\\.git)?\\/?$`).exec(url);
  return m ? `https://${m[1]}/${m[2]}` : null;
}

// What a row says of its upstream (manygit's states, in Herdr's colors).
export function syncOf(st) {
  if (!st) return { kind: "loading", text: "…" };
  if (st.error) return { kind: "error", text: "error" };
  if (st.detached) return { kind: "ok", text: "" };
  if (!st.upstream) return st.hasRemote ? { kind: "unpushed", text: "not pushed" } : { kind: "local", text: "no remote" };
  if (st.gone) return { kind: "gone", text: "upstream gone" };
  if (st.ahead || st.behind) return { kind: "counts", text: "" };
  return { kind: "ok", text: "" };
}

/** Runs fn over items, at most `limit` at a time. */
export async function pool(items, limit, fn) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => { while (next < items.length) await fn(items[next++]); }));
}
