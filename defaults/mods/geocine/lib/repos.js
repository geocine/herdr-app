// The git repositories in a folder: the folder's own and the ones below it (a parent folder
// holding several projects, a repo with others inside). Shared by Changes, Files and Graph.
// This computer: one native walk (geocine.findRepos, a few ms, no process). Another machine:
// one `find` there. Answers are kept per folder until a refresh or a new .git drops them.
// After rabeeh-ta/herdr-git-graph `repos.js` (MIT, (c) 2026 Rabeeh T A). See NOTICE.md.
import { exec } from "herdr";
import * as native from "geocine";
import { slash } from "./where.js";

export const DEPTH = { min: 1, max: 5, default: 3 };
// Never descended into: manygit's list, plus every hidden folder and macOS's Library.
export const PRUNE = ["node_modules", "vendor", "venv", "__pycache__", "dist", "build", "target", "site-packages", "Library", "$RECYCLE.BIN", "System Volume Information"];
// A folder of hundreds of projects is normal (a clone of every repo of an org): the walk is
// native and cheap; the cost is one git read per repo, done as they are needed.
const MAX = 3000, MAX_DIRS = 150000;

const norm = (p) => slash(p).replace(/\/+$/, "") || "/";
const same = (a, b) => (/^[a-z]:/i.test(a) ? a.toLowerCase() === b.toLowerCase() : a === b);

// A home folder, a drive or a folder above a home isn't searched: too big to walk. home: this
// machine's, or null for another machine, whose usual places count instead.
export function unsearched(cwd, home) {
  const dir = norm(cwd);
  if (dir === "/" || dir === "/root" || /^[a-z]:$/i.test(dir) || /^\/(home|Users)(\/[^/]+)?$/.test(dir) || /^[a-z]:\/Users(\/[^/]+)?$/i.test(dir)) return true;
  if (!home) return false;
  const h = norm(home);
  return same(dir, h) || (/^[a-z]:/i.test(h) ? h.toLowerCase().startsWith(dir.toLowerCase() + "/") : h.startsWith(dir + "/"));
}

export const depthOf = (value) => (Number.isInteger(value) && value >= DEPTH.min && value <= DEPTH.max ? value : DEPTH.default);

// Another machine: one `find` walk. A repository `depth` folders down has its .git one further.
export function findArgs(root, depth) {
  return ["-H", root, "-mindepth", "1", "-maxdepth", String(depthOf(depth) + 1),
    "(", "-name", ".git", "-print", "-prune", ")", "-o",
    "(", "-type", "d", "(", "-name", ".*", ...PRUNE.flatMap((n) => ["-o", "-name", n]), ")", "-prune", ")"];
}

// Kept 30 s: a repo made or removed is also seen by the views' watches (fresh), and a refresh click.
const KEEP = 30000;
/** fn over items, `n` at a time (a folder of 40 repos doesn't start 160 git processes at once),
 *  the answers in items' order. */
export async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); }
  }));
  return out;
}
// Git reads side by side: a process start costs ~12 ms on Windows, so more than one core helps;
// past ~10 nothing more is gained (measured over 770 repos).
export const AT_ONCE = 10;

/** items with a `prefix` ("dir/" or ""), most recently changed first, by discover's times. */
export function recentFirst(items, rels) {
  const at = (r) => rels?.times?.get(r.prefix.replace(/\/$/, "")) ?? 0;
  return [...items].sort((a, b) => at(b) - at(a));
}

/** Of these repos (prefixes "dir/" or "", under root), the ones that are clean: nothing git
 *  status would show. This computer only (one native read, ~3 ms a repo, side by side); another
 *  machine: none known (all are read with git). A repo gitoxide can't read isn't in the set. */
export async function cleanRepos(root, prefixes, on) {
  if (on || !prefixes.length) return new Set();
  const rels = prefixes.map((p) => p.replace(/\/$/, ""));
  const states = await native.dirtyRepos(norm(root), rels).catch(() => []);
  return new Set(states.filter(([, s]) => s === "clean").map(([rel]) => (rel ? `${rel}/` : "")));
}

const cache = new Map();   // JSON [on, root, depth] -> { at, p: Promise<rels> }
export function forgetFound() { cache.clear(); }

/** The repositories at and below root, as paths relative to it ("" root itself), sorted.
 *  fresh: look again rather than answer from what was found a moment ago. On this computer the
 *  answer also carries `times`: rel -> ms its .git/index was last written (recent ones first is
 *  the order to read them in: where changes most likely are). */
export function discover(root, on, depth, fresh = false) {
  const base = norm(root), d = depthOf(depth), key = JSON.stringify([on ?? null, base, d]), hit = cache.get(key);
  if (hit && !fresh && Date.now() - hit.at < KEEP) return hit.p;
  if (cache.size > 32) cache.clear();
  const p = (async () => {
    let rels, times = new Map();
    if (!on) {
      const found = await native.findRepos(base, { depth: d, prune: PRUNE, max: MAX, maxDirs: MAX_DIRS, times: true });
      times = new Map(found); rels = found.map(([rel]) => rel);
    }
    else {
      const r = await exec("find", findArgs(base, d), { on }).catch(() => ({ stdout: "" }));
      rels = r.stdout.split("\n").map((l) => l.trim()).filter((l) => /\/\.git$/.test(l)).map((l) => l.slice(0, -5))
        .map((p) => (p === base ? "" : p.startsWith(base + "/") ? p.slice(base.length + 1) : null)).filter((p) => p !== null);
    }
    const out = [...new Set(rels)].slice(0, MAX).sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
    out.times = times;
    return out;
  })();
  p.catch(() => { if (cache.get(key)?.p === p) cache.delete(key); });
  cache.set(key, { at: Date.now(), p });
  return p;
}

/** The repositories below root (not root itself), grouped by the folder they sit in: [{ path, name, group }]. */
export async function findRepos(root, on, depth, fresh = false) {
  const base = norm(root);
  return (await discover(base, on, depth, fresh)).filter((rel) => rel).map((rel) => {
    const cut = rel.lastIndexOf("/");
    return { path: `${base}/${rel}`, name: cut < 0 ? rel : rel.slice(cut + 1), group: cut < 0 ? "" : rel.slice(0, cut) };
  }).sort((a, b) => (a.group === b.group ? a.name.localeCompare(b.name) : a.group.localeCompare(b.group)));
}
