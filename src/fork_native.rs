//! HERDR FORK (geocine): native helpers for the geocine mod, imported as `"geocine"`.
//!
//! The mod used to start a process for each of these (Git's sh, cmd, PowerShell, robocopy):
//! 100-450 ms each on Windows, mostly the process starting. Here they are a thread and a
//! syscall or two. They read this computer only; the mod keeps its shell path for other
//! machines (`on`). Each call runs on its own thread, so the window never waits on a disk.
//!
//! Kept in this one file (and `defaults/geocine.d.ts`) so rebasing on upstream touches only
//! the few lines that register it in mods.rs and main.rs.

use std::{
    cmp::Ordering,
    collections::{HashSet, VecDeque},
    path::{Path, PathBuf},
};

use herdr_shell::{HostError, HostModule, HostValue};
use serde_json::{Value, json};

use crate::mods::{from_host, to_host};

pub const DECLARATIONS: &str = include_str!("../defaults/geocine.d.ts");

pub fn module() -> HostModule {
    HostModule::new("geocine")
        .declarations(DECLARATIONS)
        .async_function("listDirs", |a| {
            let paths = strings(a.get(0));
            let limit = a.get(1).map(from_host).and_then(|v| v.as_u64()).unwrap_or(5000) as usize;
            Ok(off_thread(move || Ok(Value::Array(paths.iter().map(|p| list_dir(p, limit)).collect()))))
        })
        .async_function("walk", |a| {
            let root = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let o = a.get(1).map(from_host).unwrap_or(Value::Null);
            let opts = WalkOptions {
                depth: o["depth"].as_u64().unwrap_or(12) as usize,
                prune: names(&o["prune"]),
                top_prune: names(&o["topPrune"]),
                max_dirs: o["maxDirs"].as_u64().unwrap_or(20000) as usize,
                max_files: o["maxFiles"].as_u64().unwrap_or(40000) as usize,
            };
            Ok(off_thread(move || walk(Path::new(&root), &opts)))
        })
        .async_function("findRepos", |a| {
            let root = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let o = a.get(1).map(from_host).unwrap_or(Value::Null);
            let opts = RepoSearch {
                depth: o["depth"].as_u64().unwrap_or(3) as usize,
                prune: names(&o["prune"]),
                max: o["max"].as_u64().unwrap_or(500) as usize,
                max_dirs: o["maxDirs"].as_u64().unwrap_or(20000) as usize,
                times: o["times"].as_bool().unwrap_or(false),
            };
            Ok(off_thread(move || find_repos(Path::new(&root), &opts)))
        })
        .async_function("dirtyRepos", |a| {
            let root = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let rels = strings(a.get(1));
            Ok(off_thread(move || Ok(dirty_repos(Path::new(&root), &rels))))
        })
        .async_function("kinds", |a| {
            let root = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let rels = strings(a.get(1));
            Ok(off_thread(move || Ok(kinds(Path::new(&root), &rels))))
        })
        .async_function("blame", |a| {
            let cwd = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let name = a.get(1).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            Ok(off_thread(move || blame(Path::new(&cwd), &name)))
        })
        .async_function("readText", |a| {
            let path = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            Ok(off_thread(move || Ok(read_text(Path::new(&path)))))
        })
        .async_function("copyFile", |a| {
            let src = a.get(0).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let dir = a.get(1).map(from_host).and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
            let max = a.get(2).map(from_host).and_then(|v| v.as_u64()).unwrap_or(u64::MAX);
            Ok(off_thread(move || copy_file(Path::new(&src), Path::new(&dir), max)))
        })
}

fn strings(v: Option<&HostValue>) -> Vec<String> {
    v.map(from_host).and_then(|v| v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_owned)).collect())).unwrap_or_default()
}

fn names(v: &Value) -> HashSet<String> {
    v.as_array().map(|a| a.iter().filter_map(|s| s.as_str().map(str::to_lowercase)).collect()).unwrap_or_default()
}

/// Runs `f` on a thread of its own; the script's promise settles with its answer.
fn off_thread(
    f: impl FnOnce() -> Result<Value, String> + Send + 'static,
) -> impl std::future::Future<Output = Result<HostValue, HostError>> + Send {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        let _ = tx.send_blocking(f());
    });
    async move {
        let v = rx.recv().await.map_err(|_| HostError::new("the disk read was lost"))?.map_err(HostError::new)?;
        Ok(to_host(&v))
    }
}

/// What readTextFile reads at most; past it the mod probes the file's head instead.
const READ_MAX: u64 = 1024 * 1024;

/// A text file as the preview shows it, worked out here rather than in the script: QuickJS
/// took ~17 ms of a 500 KB open on the UI thread for the NUL check, the CRLF regex and the
/// line count. -> `{missing}`, `{fallback}` (not UTF-8, too big, unreadable: the mod probes
/// it), `{binary}`, or `{text, raw?, crlf, bom, lines}`; `raw` (the bytes as on disk, which
/// a save must still find) only when it differs from `text`.
fn read_text(path: &Path) -> Value {
    let bytes = match std::fs::metadata(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return json!({ "missing": true }),
        Ok(m) if m.is_file() && m.len() <= READ_MAX => match std::fs::read(path) {
            Ok(b) => b,
            Err(_) => return json!({ "fallback": true }),
        },
        _ => return json!({ "fallback": true }),
    };
    let Ok(raw) = String::from_utf8(bytes) else { return json!({ "fallback": true }) };
    text_doc(raw)
}

fn text_doc(raw: String) -> Value {
    if raw.contains('\0') {
        return json!({ "binary": true });
    }
    let bom = raw.starts_with('\u{feff}');
    let crlf = raw.contains("\r\n");
    let body = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    // Windows (\r\n) and old Mac (\r) line ends: one row each.
    let text = if body.contains('\r') { body.replace("\r\n", "\n").replace('\r', "\n") } else { body.to_owned() };
    let lines = 1 + memchr_count(text.as_bytes());
    if text.len() == raw.len() {
        json!({ "text": text, "crlf": crlf, "bom": bom, "lines": lines })
    } else {
        json!({ "text": text, "raw": raw, "crlf": crlf, "bom": bom, "lines": lines })
    }
}

fn memchr_count(b: &[u8]) -> usize {
    b.iter().filter(|&&c| c == b'\n').count()
}

/// A link (symlink or junction) to a folder is a folder; a dangling one is a file.
fn is_dir_following(path: &Path, link: bool, dir: bool) -> bool {
    if link { std::fs::metadata(path).is_ok_and(|m| m.is_dir()) } else { dir }
}

/// Folders first, then natural order ignoring case ("file2" before "file10"), then the name.
fn natural(a: &str, b: &str) -> Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return Ordering::Less,
            (_, None) => return Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let (mut n, mut m) = (String::new(), String::new());
                while let Some(c) = x.peek().copied().filter(char::is_ascii_digit) { n.push(c); x.next(); }
                while let Some(d) = y.peek().copied().filter(char::is_ascii_digit) { m.push(d); y.next(); }
                let (n, m) = (n.trim_start_matches('0'), m.trim_start_matches('0'));
                let o = n.len().cmp(&m.len()).then_with(|| n.cmp(m));
                if o != Ordering::Equal { return o; }
            }
            (Some(c), Some(d)) => {
                let o = c.to_lowercase().cmp(d.to_lowercase());
                if o != Ordering::Equal { return o; }
                x.next();
                y.next();
            }
        }
    }
}

/// One folder: { path, entries: [{name, dir}] (folders first, natural order, the first `limit`),
/// more } or { path, error }. `.git` is left out.
fn list_dir(path: &str, limit: usize) -> Value {
    let read = match std::fs::read_dir(path) {
        Ok(r) => r,
        Err(e) => return json!({ "path": path, "error": format!("Cannot open this folder: {e}") }),
    };
    let mut list: Vec<(String, bool)> = Vec::new();
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" {
            continue;
        }
        let Ok(t) = entry.file_type() else { continue };
        list.push((name, is_dir_following(&entry.path(), t.is_symlink(), t.is_dir())));
        // Enough to sort and cut, as the mod did (it read limit + 1).
        if list.len() > limit.saturating_mul(4).max(limit + 1) {
            break;
        }
    }
    list.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| natural(&a.0, &b.0)));
    let more = list.len() > limit;
    list.truncate(limit);
    let entries: Vec<Value> = list.into_iter().map(|(name, dir)| json!({ "name": name, "dir": dir })).collect();
    json!({ "path": path, "entries": entries, "more": more })
}

struct WalkOptions {
    depth: usize,
    prune: HashSet<String>,
    top_prune: HashSet<String>,
    max_dirs: usize,
    max_files: usize,
}

/// Every path below root, breadth first: { dirs: [rel], files: [rel], cut: ["dirs"|"files"] },
/// "/"-separated. A pruned folder or a link to one is listed but not entered; `.git` is skipped.
fn walk(root: &Path, o: &WalkOptions) -> Result<Value, String> {
    std::fs::read_dir(root).map_err(|e| format!("Cannot read this folder: {e}"))?;
    let (mut dirs, mut files) = (Vec::new(), Vec::new());
    let (mut cut_dirs, mut cut_files) = (false, false);
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::from([(root.to_path_buf(), String::new(), 0)]);
    while let Some((dir, rel, level)) = queue.pop_front() {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let r = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok(t) = entry.file_type() else { continue };
            let link = t.is_symlink();
            if is_dir_following(&entry.path(), link, t.is_dir()) {
                if name == ".git" {
                    continue;
                }
                if dirs.len() >= o.max_dirs {
                    cut_dirs = true;
                    continue;
                }
                let low = name.to_lowercase();
                let enter = !link && !o.prune.contains(&low) && !(level == 0 && o.top_prune.contains(&low)) && level + 1 < o.depth;
                if enter {
                    queue.push_back((entry.path(), r.clone(), level + 1));
                }
                dirs.push(r);
            } else {
                if files.len() >= o.max_files {
                    cut_files = true;
                    continue;
                }
                files.push(r);
            }
        }
    }
    let cut: Vec<&str> = [(cut_dirs, "dirs"), (cut_files, "files")].into_iter().filter(|(c, _)| *c).map(|(_, n)| n).collect();
    Ok(json!({ "dirs": dirs, "files": files, "cut": cut }))
}

struct RepoSearch {
    depth: usize,
    prune: HashSet<String>,
    max: usize,
    max_dirs: usize,
    times: bool,
}

/// The git repositories at and below root: ["" (root itself), "a", "a/b", ...], "/"-separated.
/// A folder holding `.git` (a folder, or a file: a worktree or submodule) is one, and repos
/// inside repos count too. Folders `depth` levels down at most; hidden folders, pruned names and
/// links aren't entered; at most `max_dirs` folders read. Only folder listings: a few ms where
/// the mod's walk took a process per level.
fn find_repos(root: &Path, o: &RepoSearch) -> Result<Value, String> {
    std::fs::read_dir(root).map_err(|e| format!("Cannot read this folder: {e}"))?;
    let mut found: Vec<String> = Vec::new();
    let mut queue: VecDeque<(PathBuf, String, usize)> = VecDeque::from([(root.to_path_buf(), String::new(), 0)]);
    let mut read = 0;
    while let Some((dir, rel, level)) = queue.pop_front() {
        if found.len() >= o.max || read >= o.max_dirs {
            break;
        }
        read += 1;
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                found.push(rel.clone());
                continue;
            }
            if level >= o.depth || name.starts_with('.') || o.prune.contains(&name.to_lowercase()) {
                continue;
            }
            let Ok(t) = entry.file_type() else { continue };
            if t.is_dir() && !t.is_symlink() {
                queue.push_back((entry.path(), if rel.is_empty() { name } else { format!("{rel}/{name}") }, level + 1));
            }
        }
    }
    found.sort_by(|a, b| natural(a, b));
    found.dedup();
    if !o.times {
        return Ok(json!(found));
    }
    // With times: [[rel, ms]], when the repo last changed as git keeps it (its .git/index
    // written: a stage, a commit, a checkout); a worktree's .git file stands in. 0: unknown.
    let stamp = |rel: &str| -> u64 {
        let git = root.join(rel).join(".git");
        let index = if git.is_dir() { git.join("index") } else { git };
        std::fs::metadata(index)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_millis() as u64)
    };
    Ok(Value::Array(found.iter().map(|rel| json!([rel, stamp(rel)])).collect()))
}

/// Whether each repo (rels, relative to root) has anything `git status` would show: staged,
/// edited, deleted or untracked-and-not-ignored files. [[rel, "clean" | "dirty" | "unknown"]].
/// Read with gitoxide in this process, several repos side by side: a folder of 770 repos in
/// ~2 s where a `git status` each took ~14 s (a process start is ~12 ms on Windows). Reads
/// only: nothing is written under .git (no index refresh, no lock). "unknown" (a submodule,
/// an error, a format it can't read) means: ask git. Only "clean" is trusted, so a mistake
/// costs a git read, never a hidden change.
fn dirty_repos(root: &Path, rels: &[String]) -> Value {
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    let next = AtomicUsize::new(0);
    let out: Vec<std::sync::Mutex<&'static str>> = rels.iter().map(|_| std::sync::Mutex::new("unknown")).collect();
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).clamp(2, 8).min(rels.len().max(1));
    std::thread::scope(|s| {
        for _ in 0..threads {
            s.spawn(|| loop {
                let i = next.fetch_add(1, AtomicOrdering::Relaxed);
                let Some(rel) = rels.get(i) else { break };
                let state = match repo_dirty(&root.join(rel)) {
                    Ok(true) => "dirty",
                    Ok(false) => "clean",
                    Err(_) => "unknown",
                };
                *out[i].lock().unwrap() = state;
            });
        }
    });
    Value::Array(rels.iter().zip(out).map(|(rel, s)| json!([rel, s.into_inner().unwrap()])).collect())
}

fn repo_dirty(path: &Path) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    let repo = gix::open(path)?;
    let mut items = repo
        .status(gix::progress::Discard)?
        .untracked_files(gix::status::UntrackedFiles::Files)
        .index_worktree_rewrites(None)
        .into_iter(None)?;
    // The first thing it finds settles it; an error item (a submodule it can't read) is unknown.
    match items.next() {
        Some(item) => item.map(|_| true).map_err(Into::into),
        None => Ok(false),
    }
}

/// Which of rels (relative to root) exist: [[rel, "d" | "f"]]; missing ones are left out.
fn kinds(root: &Path, rels: &[String]) -> Value {
    Value::Array(
        rels.iter()
            .filter_map(|rel| std::fs::metadata(root.join(rel)).ok().map(|m| json!([rel, if m.is_dir() { "d" } else { "f" }])))
            .collect(),
    )
}

/// Copies one file into `dir` (made if missing), keeping its name, unless it is over `max`
/// bytes: { copied, size, missing }.
fn copy_file(src: &Path, dir: &Path, max: u64) -> Result<Value, String> {
    let meta = match std::fs::metadata(src) {
        Ok(m) if m.is_file() => m,
        _ => return Ok(json!({ "copied": false, "size": null, "missing": true })),
    };
    let size = meta.len();
    if size > max {
        return Ok(json!({ "copied": false, "size": size, "missing": false }));
    }
    let name = src.file_name().ok_or("no file name")?;
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot make the cache folder: {e}"))?;
    std::fs::copy(src, dir.join(name)).map_err(|e| format!("Cannot copy this file: {e}"))?;
    Ok(json!({ "copied": true, "size": size, "missing": false }))
}

/// The read-only git the mod runs (lib/git.js READ): no locks, no index refresh, plain output.
const GIT_READ: &[&str] = &[
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "diff.autoRefreshIndex=false",
    "-c",
    "core.quotepath=false",
    "-c",
    "color.ui=false",
];

fn git_out(cwd: &Path, args: &[&str]) -> Result<Option<String>, String> {
    let out = crate::spawn::command("git")
        .args(GIT_READ)
        .args(args)
        .current_dir(cwd)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("Cannot start git: {e}"))?;
    Ok(out.status.success().then(|| String::from_utf8_lossy(&out.stdout).into_owned()))
}

/// Who last changed each line of `name` (in folder `cwd`), as it is on disk: git blame read
/// and parsed here, so its output (a megabyte for a long file) never reaches the script.
/// null when git can't say (not committed, not a repo); an error when git can't start.
fn blame(cwd: &Path, name: &str) -> Result<Value, String> {
    static USER: std::sync::Mutex<Option<(PathBuf, String)>> = std::sync::Mutex::new(None);
    let Some(out) = git_out(cwd, &["blame", "--porcelain", "--", name])? else { return Ok(Value::Null) };
    let user = {
        let mut u = USER.lock().unwrap_or_else(|p| p.into_inner());
        match u.as_ref() {
            Some((dir, name)) if dir == cwd => name.clone(),
            _ => {
                let name = git_out(cwd, &["config", "user.name"]).ok().flatten().unwrap_or_default().trim().to_owned();
                *u = Some((cwd.to_path_buf(), name.clone()));
                name
            }
        }
    };
    Ok(parse_blame(&out, &user))
}

/// `git blame --porcelain` -> { rows: [commit index per row, -1 none], commits: [{ hash,
/// author, time (ms), summary, mine, uncommitted }] }, as lib/preview/blame.js's parse.
fn parse_blame(out: &str, user: &str) -> Value {
    struct Commit<'a> {
        hash: &'a str,
        author: &'a str,
        time: u64,
        summary: &'a str,
        uncommitted: bool,
    }
    let mut commits: Vec<Commit> = Vec::new();
    let mut index: std::collections::HashMap<&str, usize> = std::collections::HashMap::new();
    let mut rows: Vec<i64> = Vec::new();
    let (mut cur, mut row): (Option<usize>, usize) = (None, 0);
    for line in out.split('\n') {
        if line.starts_with('\t') {
            if let Some(c) = cur {
                if rows.len() <= row {
                    rows.resize(row + 1, -1);
                }
                rows[row] = c as i64;
            }
            continue;
        }
        let head = line.get(..40).filter(|h| line.as_bytes().get(40) == Some(&b' ') && h.bytes().all(|b| b.is_ascii_hexdigit()));
        if let Some(head) = head {
            let c = *index.entry(head).or_insert_with(|| {
                commits.push(Commit { hash: head, author: "", time: 0, summary: "", uncommitted: head.bytes().all(|b| b == b'0') });
                commits.len() - 1
            });
            cur = Some(c);
            // "<hash> <orig> <final> [<n>]": final is the 1-based line in the file.
            row = line[41..].split(' ').nth(1).and_then(|n| n.parse::<usize>().ok()).unwrap_or(1).saturating_sub(1);
            continue;
        }
        let Some(c) = cur.map(|c| &mut commits[c]) else { continue };
        if let Some(a) = line.strip_prefix("author ") {
            c.author = a;
        } else if let Some(t) = line.strip_prefix("author-time ") {
            c.time = t.trim().parse::<u64>().unwrap_or(0) * 1000;
        } else if let Some(s) = line.strip_prefix("summary ") {
            c.summary = s;
        }
    }
    let commits: Vec<Value> = commits
        .iter()
        .map(|c| {
            let mine = c.uncommitted || (!user.is_empty() && c.author == user);
            json!({ "hash": c.hash, "author": c.author, "time": c.time, "summary": c.summary, "mine": mine, "uncommitted": c.uncommitted })
        })
        .collect();
    json!({ "rows": rows, "commits": commits })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_docs_normalize_line_ends_and_keep_the_disk_bytes() {
        let plain = text_doc("a\nb\n".into());
        assert_eq!(plain["text"], "a\nb\n");
        assert_eq!(plain["lines"], 3);
        assert!(plain.get("raw").is_none(), "raw is sent only when it differs");
        let win = text_doc("\u{feff}a\r\nb\rc".into());
        assert_eq!(win["text"], "a\nb\nc");
        assert_eq!(win["raw"], "\u{feff}a\r\nb\rc");
        assert_eq!((win["crlf"].as_bool(), win["bom"].as_bool(), win["lines"].as_u64()), (Some(true), Some(true), Some(3)));
        assert_eq!(text_doc("a\0b".into()), json!({ "binary": true }));
        assert_eq!(read_text(Path::new("Z:/surely/not/here.txt")), json!({ "missing": true }));
    }

    #[test]
    fn blame_rows_point_at_their_commits() {
        let a = "a".repeat(40);
        let z = "0".repeat(40);
        let out = format!(
            "{a} 1 1 2\nauthor Ann\nauthor-time 1700000000\nsummary fix: it\nfilename x\n\tline one\n\
             {a} 2 2\n\tline two\n\
             {z} 3 3 1\nauthor Not Committed Yet\nauthor-time 0\nsummary Version of x\n\tline three\n"
        );
        let v = parse_blame(&out, "Ann");
        assert_eq!(v["rows"], json!([0, 0, 1]));
        assert_eq!(v["commits"][0], json!({ "hash": a, "author": "Ann", "time": 1_700_000_000_000u64, "summary": "fix: it", "mine": true, "uncommitted": false }));
        assert_eq!(v["commits"][1]["uncommitted"], true);
        assert_eq!(parse_blame(&out, "Bob")["commits"][0]["mine"], false);
        assert_eq!(parse_blame("", "")["rows"], json!([]));
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("herdr-fork-native-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn folders_first_in_natural_order_without_git() {
        let d = scratch("list");
        for f in ["file10.txt", "file2.txt", "B.txt", "a.txt"] {
            std::fs::write(d.join(f), "").unwrap();
        }
        for f in ["zeta", "Alpha", ".git"] {
            std::fs::create_dir(d.join(f)).unwrap();
        }
        let v = list_dir(d.to_str().unwrap(), 5000);
        let names: Vec<&str> = v["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Alpha", "zeta", "a.txt", "B.txt", "file2.txt", "file10.txt"]);
        assert_eq!(v["entries"][0]["dir"], true);
        assert_eq!(v["more"], false);
        let cut = list_dir(d.to_str().unwrap(), 2);
        assert_eq!(cut["entries"].as_array().unwrap().len(), 2);
        assert_eq!(cut["more"], true);
        assert!(list_dir(d.join("nope").to_str().unwrap(), 10)["error"].is_string());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn walk_prunes_limits_and_skips_git() {
        let d = scratch("walk");
        for p in ["src/deep/x", "node_modules/pkg", ".git/objects", "AppData/Local"] {
            std::fs::create_dir_all(d.join(p)).unwrap();
        }
        for f in ["src/a.rs", "src/deep/x/b.rs", "node_modules/pkg/i.js", "top.md"] {
            std::fs::write(d.join(f), "").unwrap();
        }
        let o = WalkOptions { depth: 12, prune: names(&json!(["node_modules"])), top_prune: names(&json!(["AppData"])), max_dirs: 100, max_files: 100 };
        let v = walk(&d, &o).unwrap();
        let has = |k: &str, p: &str| v[k].as_array().unwrap().iter().any(|x| x == p);
        assert!(has("dirs", "src/deep/x") && has("files", "src/deep/x/b.rs") && has("files", "top.md"));
        assert!(has("dirs", "node_modules") && !has("dirs", "node_modules/pkg"), "pruned: listed, not entered");
        assert!(has("dirs", "AppData") && !has("dirs", "AppData/Local"), "pruned at the top");
        assert!(!has("dirs", ".git"));
        let shallow = walk(&d, &WalkOptions { depth: 1, max_files: 0, ..o }).unwrap();
        assert!(!shallow["dirs"].as_array().unwrap().iter().any(|x| x == "src/deep"));
        assert_eq!(shallow["cut"], json!(["files"]));
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn find_repos_sees_nested_ones_and_skips_pruned_and_hidden() {
        let d = scratch("repos");
        for p in [".git", "api/.git", "api/vendor/lib/.git", "web/app/.git", "node_modules/pkg/.git", ".cache/x/.git", "docs", "a/b/c/d/.git"] {
            std::fs::create_dir_all(d.join(p)).unwrap();
        }
        std::fs::create_dir_all(d.join("wt")).unwrap();
        std::fs::write(d.join("wt/.git"), "gitdir: elsewhere").unwrap();
        let o = RepoSearch { depth: 3, prune: names(&json!(["node_modules", "vendor"])), max: 500, max_dirs: 20000, times: false };
        assert_eq!(find_repos(&d, &o).unwrap(), json!(["", "api", "web/app", "wt"]), "a/b/c/d is 4 down");
        assert_eq!(find_repos(&d, &RepoSearch { depth: 4, ..o }).unwrap(), json!(["", "a/b/c/d", "api", "web/app", "wt"]));
        assert_eq!(find_repos(&d, &RepoSearch { depth: 0, prune: HashSet::new(), max: 500, max_dirs: 20000, times: false }).unwrap(), json!([""]));
        let timed = find_repos(&d, &RepoSearch { depth: 3, prune: names(&json!(["node_modules", "vendor"])), max: 500, max_dirs: 20000, times: true }).unwrap();
        assert_eq!(timed.as_array().unwrap().iter().map(|p| p[0].clone()).collect::<Vec<_>>(), vec![json!(""), json!("api"), json!("web/app"), json!("wt")]);
        assert!(find_repos(&d.join("nope"), &RepoSearch { depth: 3, prune: HashSet::new(), max: 5, max_dirs: 5, times: false }).is_err());
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn dirty_repos_matches_what_git_status_shows() {
        let d = scratch("dirty");
        let git = |dir: &Path, args: &[&str]| {
            let ok = std::process::Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false"]).args(args).current_dir(dir).output().map(|o| o.status.success()).unwrap_or(false);
            assert!(ok, "git {args:?}");
        };
        for name in ["clean", "edited", "new", "ignored", "staged"] {
            let r = d.join(name);
            std::fs::create_dir_all(r.join("src")).unwrap();
            git(&r, &["init", "-q"]);
            std::fs::write(r.join(".gitignore"), "out/\n").unwrap();
            std::fs::write(r.join("src/a.txt"), "one\n").unwrap();
            git(&r, &["add", "-A"]);
            git(&r, &["commit", "-qm", "init"]);
        }
        std::fs::write(d.join("edited/src/a.txt"), "two, longer\n").unwrap();
        std::fs::write(d.join("new/b.txt"), "new\n").unwrap();
        std::fs::create_dir_all(d.join("ignored/out")).unwrap();
        std::fs::write(d.join("ignored/out/build.js"), "x\n").unwrap();
        std::fs::write(d.join("staged/src/a.txt"), "staged change\n").unwrap();
        git(&d.join("staged"), &["add", "src/a.txt"]);
        std::fs::create_dir_all(d.join("plain")).unwrap();
        let rels: Vec<String> = ["clean", "edited", "new", "ignored", "staged", "plain"].map(String::from).to_vec();
        assert_eq!(
            dirty_repos(&d, &rels),
            json!([["clean", "clean"], ["edited", "dirty"], ["new", "dirty"], ["ignored", "clean"], ["staged", "dirty"], ["plain", "unknown"]])
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn kinds_and_copies() {
        let d = scratch("kinds");
        std::fs::create_dir(d.join("sub")).unwrap();
        std::fs::write(d.join("f.png"), [1u8, 2, 3]).unwrap();
        assert_eq!(kinds(&d, &["sub".into(), "f.png".into(), "gone".into()]), json!([["sub", "d"], ["f.png", "f"]]));
        let c = copy_file(&d.join("f.png"), &d.join("cache/k"), 10).unwrap();
        assert_eq!(c, json!({ "copied": true, "size": 3, "missing": false }));
        assert_eq!(std::fs::read(d.join("cache/k/f.png")).unwrap(), [1, 2, 3]);
        assert_eq!(copy_file(&d.join("f.png"), &d.join("c2"), 2).unwrap()["copied"], false);
        assert_eq!(copy_file(&d.join("nope.png"), &d.join("c3"), 10).unwrap()["missing"], true);
        std::fs::remove_dir_all(&d).unwrap();
    }
}
