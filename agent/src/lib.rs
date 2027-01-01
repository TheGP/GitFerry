use gitferry_proto::{
    BlameLine, BlameResult, ChangedFile, CommitDetails, CommitSummary, CompareResult, DiffResult,
    EditableFile, FileHistoryEntry, FileHistoryResult, RebaseCommit, RebaseStep, RefEntry,
    RepoAction, RepoSnapshot, RepoState, Request, Response, SavedFile, SearchResult, StatusEntry,
    WorktreeEntry,
};
use notify::{EventKind, RecursiveMode, Watcher};
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock, Weak,
};

#[doc(hidden)]
pub mod gix_reads;

mod file_links;
pub use file_links::working_file;

const MAX_DIFF_BYTES: usize = 512 * 1024;
const MAX_EDIT_BYTES: usize = 1024 * 1024;

fn hide_console(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    #[cfg(not(windows))]
    let _ = command;
}

pub fn handle(request: Request) -> Response {
    let result = match request {
        Request::Snapshot {
            path,
            offset,
            limit,
        } => snapshot(&path, offset, limit).map(Response::Snapshot),
        Request::SuggestWorktreePath { path, branch } => suggest_worktree_path(&path, &branch).map(Response::WorktreePath),
        Request::State { path } => state(&path).map(Response::State),
        Request::Watch { path, timeout_ms } => watch(&path, timeout_ms).map(Response::Changed),
        Request::RebasePlan { path, onto } => rebase_plan(&path, &onto).map(Response::RebasePlan),
        Request::Search {
            path,
            query,
            offset,
            limit,
        } => search(&path, &query, offset, limit).map(Response::Search),
        Request::FindChanges {
            path,
            query,
            offset,
            limit,
        } => search(&path, &format!("code:{query}"), offset, limit).map(Response::Search),
        Request::BranchHistory { path, base, head, offset, limit } =>
            branch_history(&path, &base, &head, offset, limit).map(Response::Search),
        Request::CommitDetails { path, hash } => {
            commit_details(&path, &hash).map(Response::CommitDetails)
        }
        Request::Compare { path, base, head } => {
            compare(&path, &base, &head).map(Response::Compare)
        }
        Request::FileHistory {
            path,
            file,
            revision,
            offset,
            limit,
        } => file_history(&path, &file, &revision, offset, limit).map(Response::FileHistory),
        Request::Blame {
            path,
            file,
            revision,
            start_line,
            limit,
        } => blame(&path, &file, &revision, start_line, limit).map(Response::Blame),
        Request::TrackedFiles { path, query, limit } => {
            tracked_files(&path, &query, limit).map(Response::TrackedFiles)
        }
        Request::Diff {
            path,
            target,
            file,
            ignore_whitespace,
            full_context,
        } => diff_with_context(&path, &target, &file, ignore_whitespace, full_context)
            .map(Response::Diff),
        Request::ReadFile { path, file } => read_file(&path, &file).map(Response::EditableFile),
        Request::WorkingFile { file, repository } => working_file(&file, repository.as_deref()).map(Response::WorkingFile),
        Request::ReadNotes { path } => read_notes(&path).map(Response::EditableFile),
        Request::SaveNotes { path, content, expected_content } => save_notes(&path, &content, &expected_content).map(Response::EditableFile),
        Request::SaveFile {
            path,
            file,
            content,
            expected_content,
            stage,
        } => save_file(&path, &file, &content, &expected_content, stage).map(Response::SavedFile),
        Request::Action {
            path,
            action: operation,
            cancel_token,
        } => action_with_progress(&path, operation, cancel_token.as_deref(), |_| {})
            .map(Response::Action),
        Request::Cancel { token } => cancel_operation(&token).map(Response::Action),
    };
    result.unwrap_or_else(Response::Error)
}

fn git(repo: &Path, args: &[&str]) -> Result<Output, String> {
    git_with_env(repo, args, &[])
}

fn git_with_env(
    repo: &Path,
    args: &[&str],
    environment: &[(&str, &str)],
) -> Result<Output, String> {
    let mut command = Command::new("git");
    hide_console(&mut command);
    for &(name, value) in environment {
        command.env(name, value);
    }
    let output = command
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .output()
        .map_err(|error| format!("Cannot run Git: {error}"))?;
    if output.status.success() {
        Ok(output)
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

struct OperationMarker {
    active: PathBuf,
    cancel: PathBuf,
}

impl Drop for OperationMarker {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.active);
        let _ = std::fs::remove_file(&self.cancel);
    }
}

fn marker_paths(token: &str) -> Result<(PathBuf, PathBuf), String> {
    if token.len() != 36
        || !token.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
    {
        return Err("Invalid operation token".to_string());
    }
    let directory = std::env::temp_dir().join("gitferry-ops");
    Ok((
        directory.join(format!("{token}.active")),
        directory.join(format!("{token}.cancel")),
    ))
}

pub fn cancel_operation(token: &str) -> Result<String, String> {
    let (active, cancel) = marker_paths(token)?;
    if !active.is_file() {
        return Err("Operation already finished".to_string());
    }
    std::fs::write(cancel, []).map_err(|error| error.to_string())?;
    Ok("Cancelling operation".to_string())
}

fn git_with_progress(
    repo: &Path,
    args: &[&str],
    cancel_token: Option<&str>,
    progress: &mut impl FnMut(&str),
) -> Result<Output, String> {
    let marker = cancel_token
        .map(|token| {
            let (active, cancel) = marker_paths(token)?;
            std::fs::create_dir_all(active.parent().ok_or("Invalid operation marker")?)
                .map_err(|error| error.to_string())?;
            let _ = std::fs::remove_file(&cancel);
            std::fs::write(&active, []).map_err(|error| error.to_string())?;
            Ok::<_, String>(OperationMarker { active, cancel })
        })
        .transpose()?;
    let mut command = Command::new("git");
    hide_console(&mut command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() == -1 {
                    Err(std::io::Error::last_os_error())
                } else {
                    Ok(())
                }
            });
        }
    }
    let mut child = command
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Cannot run Git: {error}"))?;
    let mut stdout = child.stdout.take().ok_or("Git stdout unavailable")?;
    let stderr_pipe = child.stderr.take().ok_or("Git stderr unavailable")?;
    let child = Arc::new(Mutex::new(child));
    let finished = Arc::new(AtomicBool::new(false));
    let watcher = marker.as_ref().map(|marker| {
        let child = Arc::clone(&child);
        let finished = Arc::clone(&finished);
        let cancel = marker.cancel.clone();
        std::thread::spawn(move || {
            while !finished.load(Ordering::Relaxed) {
                if cancel.is_file() {
                    #[cfg(windows)]
                    {
                        let pid = child.lock().ok().map(|process| process.id());
                        if let Some(pid) = pid {
                            let mut command = Command::new(r"C:\Windows\System32\taskkill.exe");
                            hide_console(&mut command);
                            let _ = command
                                .args(["/T", "/F", "/PID", &pid.to_string()])
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .status();
                        }
                    }
                    #[cfg(unix)]
                    if let Ok(process) = child.lock() {
                        unsafe {
                            libc::kill(-(process.id() as i32), libc::SIGKILL);
                        }
                    }
                    break;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        })
    });
    let output_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        stdout.read_to_end(&mut bytes).map(|_| bytes)
    });
    let mut stderr = Vec::new();
    let mut line = Vec::new();
    let mut last = String::new();
    let mut stream = std::io::BufReader::new(stderr_pipe);
    let mut byte = [0];
    let read_result = loop {
        match stream.read(&mut byte) {
            Ok(0) => break Ok(()),
            Ok(_) => {
                stderr.push(byte[0]);
                if byte[0] == b'\r' || byte[0] == b'\n' {
                    let message = text(&line).trim().to_string();
                    if !message.is_empty() && message != last {
                        progress(&message);
                        last = message;
                    }
                    line.clear();
                } else {
                    line.push(byte[0]);
                }
            }
            Err(error) => break Err(error.to_string()),
        }
    };
    finished.store(true, Ordering::Relaxed);
    if let Some(watcher) = watcher {
        let _ = watcher.join();
    }
    read_result?;
    let output = Output {
        status: child
            .lock()
            .map_err(|error| error.to_string())?
            .wait()
            .map_err(|error| error.to_string())?,
        stdout: output_reader
            .join()
            .map_err(|_| "Git stdout reader failed".to_string())?
            .map_err(|error| error.to_string())?,
        stderr,
    };
    if marker
        .as_ref()
        .is_some_and(|marker| marker.cancel.is_file())
    {
        return Err("Operation cancelled".to_string());
    }
    if output.status.success() {
        Ok(output)
    } else {
        Err(text(&output.stderr).trim().to_string())
    }
}

fn repo_root(path: &str) -> Result<PathBuf, String> {
    // Every request resolves its repository; remembering the answer saves a git process per request.
    static ROOTS: std::sync::OnceLock<
        std::sync::Mutex<std::collections::HashMap<String, PathBuf>>,
    > = std::sync::OnceLock::new();
    let roots = ROOTS.get_or_init(Default::default);
    if let Some(root) = roots.lock().ok().and_then(|roots| roots.get(path).cloned()) {
        if root.is_dir() {
            return Ok(root);
        }
    }
    let candidate = Path::new(path)
        .canonicalize()
        .map_err(|error| format!("Cannot open repository path: {error}"))?;
    let output = git(&candidate, &["rev-parse", "--show-toplevel"])?;
    let root = String::from_utf8_lossy(&output.stdout).trim_end_matches(['\r', '\n']).to_string();
    if root.is_empty() {
        return Err("This path is not a Git working tree".to_string());
    }
    let root = PathBuf::from(root)
        .canonicalize()
        .map_err(|error| error.to_string())?;
    // A subdirectory can become a nested repository later. Only cache actual checkout roots;
    // remembering a subdirectory-to-ancestor mapping would route subsequent links incorrectly.
    if candidate == root {
        if let Ok(mut roots) = roots.lock() {
            roots.insert(path.to_string(), root.clone());
        }
    }
    Ok(root)
}

fn git_dir(repo: &Path) -> Option<PathBuf> {
    git(repo, &["rev-parse", "--absolute-git-dir"])
        .ok()
        .map(|output| PathBuf::from(text(&output.stdout).trim()))
}

/// In-progress operation and rebase Edit pause, from one git-dir lookup.
fn operation_state(repo: &Path) -> (Option<String>, bool) {
    match git_dir(repo) {
        Some(dir) => operation_in(&dir),
        None => (None, false),
    }
}

/// In-progress operation and rebase Edit pause for the repository whose git dir is `dir`.
fn operation_in(dir: &Path) -> (Option<String>, bool) {
    let operation = if dir.join("rebase-merge").exists() || dir.join("rebase-apply").exists() {
        Some("rebase".to_string())
    } else if dir.join("MERGE_HEAD").exists() {
        Some("merge".to_string())
    } else if dir.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry_pick".to_string())
    } else if dir.join("REVERT_HEAD").exists() {
        Some("revert".to_string())
    } else {
        None
    };
    let pause =
        operation.as_deref() == Some("rebase") && dir.join("rebase-merge").join("amend").is_file();
    (operation, pause)
}

/// Cheap fingerprint of every branch, remote and tag target, so callers can tell when refs moved.
fn refs_hash(repo: &Path) -> String {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    if let Ok(output) = git(repo, &["for-each-ref", "--format=%(refname) %(objectname)"]) {
        output.stdout.hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

/// Runs a closure on its own thread inside `scope`, turning a panic into an error.
fn joined<T>(handle: std::thread::ScopedJoinHandle<'_, T>) -> Result<T, String> {
    handle
        .join()
        .map_err(|_| "Git worker thread failed".to_string())
}

/// Whether a file event can change what the app shows; Git's object store, logs and lock files never do.
fn relevant_change(event: &notify::Event, git_dir: &Path) -> bool {
    if matches!(event.kind, EventKind::Access(_)) {
        return false;
    }
    event.paths.is_empty()
        || event.paths.iter().any(|path| {
            if let Ok(relative) = path.strip_prefix(git_dir) {
                if relative.components().next().is_some_and(|part| {
                    part.as_os_str() == "objects" || part.as_os_str() == "logs"
                }) {
                    return false;
                }
            }
            let mut in_git_dir = false;
            for part in path.components() {
                let name = part.as_os_str().to_string_lossy();
                if name == "node_modules"
                    || name == "target"
                    || (in_git_dir && (name == "objects" || name == "logs"))
                {
                    return false;
                }
                if name == ".git" {
                    in_git_dir = true;
                }
            }
            // Other tools' `git status` briefly creates index.lock without changing anything.
            let in_git_dir = in_git_dir || path.starts_with(git_dir);
            !(in_git_dir
                && path
                    .extension()
                    .is_some_and(|extension| extension == "lock"))
                && path != git_dir
                && path.file_name().is_none_or(|name| name != ".git")
        })
}

#[derive(Default)]
struct WatchState {
    changes: u64,
    delivered: u64,
    error: Option<String>,
}

struct RepoWatch {
    _watcher: notify::RecommendedWatcher,
    state: Arc<(Mutex<WatchState>, std::sync::Condvar)>,
    last_used: std::time::Instant,
}

fn start_watch(root: &Path) -> Result<RepoWatch, String> {
    let git_dir = git(root, &["rev-parse", "--absolute-git-dir"])?;
    let git_dir = PathBuf::from(text(&git_dir.stdout).trim())
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let common_dir = common_git_dir(root)?;
    let state = Arc::new((Mutex::new(WatchState::default()), std::sync::Condvar::new()));
    let shared = state.clone();
    let events_git_dir = common_dir.clone();
    let mut watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
        let (lock, wake) = &*shared;
        let Ok(mut state) = lock.lock() else { return };
        match result {
            Ok(event) if relevant_change(&event, &events_git_dir) => state.changes += 1,
            Ok(_) => return,
            Err(error) => state.error = Some(error.to_string()),
        }
        wake.notify_all();
    })
    .map_err(|error| error.to_string())?;
    watcher
        .watch(root, RecursiveMode::Recursive)
        .map_err(|error| error.to_string())?;
    // Linked worktrees share refs and packed-refs outside their own Git directory.
    if !common_dir.starts_with(root) {
        watcher
            .watch(&common_dir, RecursiveMode::Recursive)
            .map_err(|error| error.to_string())?;
    }
    if !git_dir.starts_with(root) && !git_dir.starts_with(&common_dir) {
        watcher
            .watch(&git_dir, RecursiveMode::Recursive)
            .map_err(|error| error.to_string())?;
    }
    Ok(RepoWatch {
        _watcher: watcher,
        state,
        last_used: std::time::Instant::now(),
    })
}

/// Waits up to `timeout_ms` for a relevant change and reports whether one happened.
/// The watcher outlives each call, so changes made between calls (while the caller refreshes) still count.
pub fn watch(path: &str, timeout_ms: u64) -> Result<bool, String> {
    static WATCHES: std::sync::OnceLock<Mutex<std::collections::HashMap<PathBuf, RepoWatch>>> =
        std::sync::OnceLock::new();
    let root = repo_root(path)?;
    let watches = WATCHES.get_or_init(Default::default);
    let state = {
        let mut watches = watches.lock().map_err(|_| "Watcher lock failed")?;
        // Forget repositories nobody has asked about for a while, such as closed tabs.
        watches.retain(|_, watch| watch.last_used.elapsed() < std::time::Duration::from_secs(300));
        if !watches.contains_key(&root) {
            let watch = start_watch(&root)?;
            watches.insert(root.clone(), watch);
        }
        let watch = watches.get_mut(&root).ok_or("Watcher missing")?;
        watch.last_used = std::time::Instant::now();
        watch.state.clone()
    };
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_millis(timeout_ms.clamp(1_000, 60_000));
    let (lock, wake) = &*state;
    let mut current = lock.lock().map_err(|_| "Watcher lock failed")?;
    loop {
        if let Some(error) = current.error.take() {
            drop(current);
            if let Ok(mut watches) = watches.lock() {
                watches.remove(&root);
            }
            return Err(error);
        }
        if current.changes > current.delivered {
            // Let a burst of writes (a commit, a formatter run) finish before the caller reads the repository.
            drop(current);
            std::thread::sleep(std::time::Duration::from_millis(250));
            let mut current = lock.lock().map_err(|_| "Watcher lock failed")?;
            current.delivered = current.changes;
            return Ok(true);
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            return Ok(false);
        }
        current = wake
            .wait_timeout(current, remaining)
            .map_err(|_| "Watcher lock failed")?
            .0;
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn display_path(path: &Path) -> String {
    let path = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(path) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{path}");
    }
    #[cfg(windows)]
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    path.to_string()
}

fn branch(repo: &Path) -> String {
    git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map(|output| text(&output.stdout).trim().to_string())
        .unwrap_or_else(|_| "Detached HEAD".to_string())
}

fn head(repo: &Path) -> Option<String> {
    git(repo, &["rev-parse", "--verify", "HEAD"])
        .ok()
        .map(|output| text(&output.stdout).trim().to_string())
}

fn operation(repo: &Path) -> Option<String> {
    let git_dir = git(repo, &["rev-parse", "--absolute-git-dir"]).ok()?;
    let dir = PathBuf::from(text(&git_dir.stdout).trim());
    if dir.join("rebase-merge").exists() || dir.join("rebase-apply").exists() {
        Some("rebase".to_string())
    } else if dir.join("MERGE_HEAD").exists() {
        Some("merge".to_string())
    } else if dir.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry_pick".to_string())
    } else if dir.join("REVERT_HEAD").exists() {
        Some("revert".to_string())
    } else {
        None
    }
}

fn rebase_edit_pause(repo: &Path) -> bool {
    let Ok(git_dir) = git(repo, &["rev-parse", "--absolute-git-dir"]) else {
        return false;
    };
    PathBuf::from(text(&git_dir.stdout).trim())
        .join("rebase-merge")
        .join("amend")
        .is_file()
}

/// "<mtime ns>:<size>" of a working-tree file, which changes whenever the file does; empty if it is missing.
fn worktree_revision(repo: &Path, path: &str) -> String {
    std::fs::symlink_metadata(repo.join(path))
        .ok()
        .and_then(|metadata| {
            let modified = metadata
                .modified()
                .ok()?
                .duration_since(std::time::UNIX_EPOCH)
                .ok()?;
            Some(format!("{}:{}", modified.as_nanos(), metadata.len()))
        })
        .unwrap_or_default()
}

fn status(repo: &Path) -> Result<Vec<StatusEntry>, String> {
    let output = git(
        repo,
        &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
    )?;
    let fields: Vec<&[u8]> = output.stdout.split(|byte| *byte == 0).collect();
    let mut entries = Vec::new();
    let mut index = 0;
    while index < fields.len() && !fields[index].is_empty() {
        let field = fields[index];
        if field.len() < 4 || field[2] != b' ' {
            return Err("Git returned an invalid status entry".to_string());
        }
        let index_state = field[0] as char;
        let worktree_state = field[1] as char;
        let original_path =
            if matches!(index_state, 'R' | 'C') || matches!(worktree_state, 'R' | 'C') {
                index += 1;
                Some(text(
                    fields
                        .get(index)
                        .ok_or("Git returned an incomplete rename")?,
                ))
            } else {
                None
            };
        let path = text(&field[3..]);
        let worktree_revision = worktree_revision(repo, &path);
        entries.push(StatusEntry {
            path,
            index: index_state.to_string(),
            worktree: worktree_state.to_string(),
            original_path,
            worktree_revision,
            index_revision: String::new(),
        });
        index += 1;
    }
    if entries
        .iter()
        .any(|entry| entry.index != " " && entry.index != "?")
    {
        if let Ok(staged) = git(
            repo,
            &[
                "diff",
                "--cached",
                "--raw",
                "--no-renames",
                "--no-abbrev",
                "-z",
            ],
        ) {
            let mut records = staged.stdout.split(|byte| *byte == 0);
            while let (Some(header), Some(path)) = (records.next(), records.next()) {
                let hash = text(header).split_whitespace().nth(3).map(str::to_string);
                let path = text(path);
                if let Some(entry) = entries.iter_mut().find(|entry| entry.path == path) {
                    entry.index_revision = hash.unwrap_or_default();
                }
            }
        }
    }
    Ok(entries)
}

fn refs(repo: &Path, current_branch: &str) -> Result<Vec<RefEntry>, String> {
    let output = git(
        repo,
        &[
            "for-each-ref",
            "--format=%(refname)%00%(objectname)%00%(upstream:track)%00%(*objectname)%00",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
        ],
    )?;
    let mut entries = Vec::new();
    for line in output.stdout.split(|byte| *byte == b'\n') {
        let fields: Vec<&[u8]> = line.split(|byte| *byte == 0).collect();
        if fields.len() < 2 || fields[0].is_empty() {
            continue;
        }
        let full_name = text(fields[0]);
        let (kind, name) = if let Some(name) = full_name.strip_prefix("refs/heads/") {
            ("branch", name)
        } else if let Some(name) = full_name.strip_prefix("refs/remotes/") {
            ("remote", name)
        } else if let Some(name) = full_name.strip_prefix("refs/tags/") {
            ("tag", name)
        } else {
            continue;
        };
        let track = fields.get(2).map(|field| text(field)).unwrap_or_default();
        let tracking_count = |label: &str| {
            track
                .split([',', '[', ']'])
                .find_map(|part| part.trim().strip_prefix(label)?.parse::<u32>().ok())
                .unwrap_or(0)
        };
        entries.push(RefEntry {
            name: name.to_string(),
            kind: kind.to_string(),
            target: text(
                if kind == "tag" && fields.get(3).is_some_and(|field| !field.is_empty()) {
                    fields[3]
                } else {
                    fields[1]
                },
            ),
            is_head: kind == "branch" && name == current_branch,
            ahead: tracking_count("ahead "),
            behind: tracking_count("behind "),
        });
    }
    if let Ok(output) = git(repo, &["stash", "list", "--format=%gd%x00%H%x00%gs%x1e"]) {
        for record in output.stdout.split(|byte| *byte == 0x1e) {
            let fields: Vec<&[u8]> = record.trim_ascii().split(|byte| *byte == 0).collect();
            if fields.len() < 3 || fields[0].is_empty() {
                continue;
            }
            entries.push(RefEntry {
                name: format!("{} · {}", text(fields[0]), text(fields[2])),
                kind: "stash".to_string(),
                target: text(fields[1]),
                is_head: false,
                ahead: 0,
                behind: 0,
            });
        }
    }
    entries.extend(submodule_entries(repo));
    Ok(entries)
}

fn submodule_entries(repo: &Path) -> Vec<RefEntry> {
    let mut entries = Vec::new();
    // `git submodule status` starts several processes of its own; skip it when there are no submodules.
    let has_submodules = repo.join(".gitmodules").is_file();
    if let Some(output) = has_submodules
        .then(|| git(repo, &["submodule", "status", "--recursive"]).ok())
        .flatten()
    {
        for line in output.stdout.split(|byte| *byte == b'\n') {
            if line.len() < 42 {
                continue;
            }
            entries.push(RefEntry {
                name: text(&line[42..]).trim().to_string(),
                kind: "submodule".to_string(),
                target: text(&line[1..41]),
                is_head: false,
                ahead: 0,
                behind: 0,
            });
        }
    }
    entries
}

fn stash_history_helpers(repo: &Path) -> Result<(Option<String>, HashSet<String>), String> {
    let stash = text(
        &git(
            repo,
            &["for-each-ref", "--format=%(objectname)", "refs/stash"],
        )?
        .stdout,
    )
    .trim()
    .to_string();
    if stash.is_empty() {
        // Without refs/stash there are no stash helper parents to inspect.
        return Ok((None, HashSet::new()));
    }
    let output = git(repo, &["rev-list", "--parents", "-n", "1", &stash])?;
    let parents = text(&output.stdout);
    let mut hidden = HashSet::new();
    let current_head = head(repo);
    for helper in parents.split_whitespace().skip(2) {
        if current_head.as_deref() == Some(helper) {
            continue;
        }
        let containing_refs = git(
            repo,
            &[
                "for-each-ref",
                &format!("--contains={helper}"),
                "--format=%(refname)",
                "refs/heads",
                "refs/remotes",
                "refs/tags",
            ],
        )?;
        if containing_refs.stdout.is_empty() {
            hidden.insert(helper.to_string());
        }
    }
    Ok((Some(stash), hidden))
}

fn log(
    repo: &Path,
    offset: usize,
    limit: usize,
    filter: Option<(&str, &str)>,
) -> Result<(Vec<CommitSummary>, bool), String> {
    let limit = limit.clamp(1, 200);
    let (stash_commit, hidden_helpers) = if matches!(filter, Some(("range", _))) {
        // A branch comparison includes every commit in its range.
        (None, HashSet::new())
    } else {
        stash_history_helpers(repo)?
    };
    let needs_filtering = !hidden_helpers.is_empty();
    // Only re-read earlier commits when hidden stash helpers shift page offsets.
    let requested_end = offset
        .checked_add(limit + 1)
        .ok_or("History offset is too large")?;
    let count = if needs_filtering {
        requested_end
            .checked_add(hidden_helpers.len())
            .ok_or("History offset is too large")?
    } else {
        limit + 1
    };
    let count_arg = format!("--max-count={count}");
    let skip_arg = format!("--skip={offset}");
    let mut args = match filter {
        Some(("hash", hash)) => vec!["log", hash],
        Some(("range", _)) => vec!["log"],
        _ => vec!["log", "HEAD", "--all"],
    };
    if !needs_filtering {
        args.push(&skip_arg);
    }
    args.extend([
        count_arg.as_str(),
        "--format=%H%x00%P%x00%s%x00%an%x00%at%x00%D%x1e",
    ]);
    // --skip/--max-count enable revision walking; override them after those options.
    if matches!(filter, Some(("hash", _))) { args.push("--no-walk"); }
    let pathspec;
    if let Some((kind, term)) = filter {
        match kind {
            "hash" => {},
            "range" => args.extend([term, "--"]),
            "author" => args.extend(["--author", term]),
            "code" => args.extend(["-S", term]),
            "path" => {
                pathspec = literal_path(term)?;
                args.extend(["--", pathspec.as_str()]);
            }
            _ => args.extend(["--fixed-strings", "--grep", term]),
        }
    }
    let output = git(repo, &args)?;
    let mut commits = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0x1e) {
        let record = record.trim_ascii_start();
        let fields: Vec<&[u8]> = record.split(|byte| *byte == 0).collect();
        if fields.len() < 6 || fields[0].is_empty() {
            continue;
        }
        let hash = text(fields[0]);
        if hidden_helpers.contains(&hash) {
            continue;
        }
        let mut parents: Vec<String> = text(fields[1])
            .split_whitespace()
            .map(str::to_string)
            .collect();
        if stash_commit.as_deref() == Some(hash.as_str()) {
            parents.truncate(1);
        }
        commits.push(CommitSummary {
            hash,
            parents,
            subject: text(fields[2]),
            author: text(fields[3]),
            timestamp: text(fields[4]).parse().unwrap_or_default(),
            decorations: text(fields[5])
                .trim()
                .split(", ")
                .filter(|part| !part.is_empty())
                .map(str::to_string)
                .collect(),
        });
    }
    let visible_offset = if needs_filtering { offset } else { 0 };
    let has_more = commits.len() > visible_offset + limit;
    let commits: Vec<_> = commits
        .into_iter()
        .skip(visible_offset)
        .take(limit)
        .collect();
    Ok((commits, has_more))
}

/// Which implementation answers snapshot and state reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadBackend {
    /// gitoxide in-process, falling back to the Git CLI when gitoxide cannot read the repository.
    Auto,
    /// The Git CLI only.
    Git,
    /// gitoxide only, returning its errors instead of falling back.
    Gix,
}

/// `GITFERRY_READS=git` or `GITFERRY_READS=gix` pins a backend; anything else means `Auto`.
fn read_backend() -> ReadBackend {
    static BACKEND: std::sync::OnceLock<ReadBackend> = std::sync::OnceLock::new();
    *BACKEND.get_or_init(|| match std::env::var("GITFERRY_READS").as_deref() {
        Ok("git") => ReadBackend::Git,
        Ok("gix") => ReadBackend::Gix,
        _ => ReadBackend::Auto,
    })
}

fn with_backend<T>(
    backend: ReadBackend,
    gix: impl FnOnce() -> Result<T, String>,
    git: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    match backend {
        ReadBackend::Git => git(),
        ReadBackend::Gix => gix(),
        ReadBackend::Auto => gix().or_else(|_| git()),
    }
}

fn repo_name(root: &Path) -> String {
    root.file_name()
        .unwrap_or(root.as_os_str())
        .to_string_lossy()
        .into_owned()
}

pub fn snapshot(path: &str, offset: usize, limit: usize) -> Result<RepoSnapshot, String> {
    snapshot_with(path, offset, limit, read_backend())
}

pub fn restore_snapshot(path: &str, offset: usize, limit: usize) -> Result<RepoSnapshot, String> {
    load_snapshot(path, offset, limit, read_backend(), true)
}

pub fn snapshot_with(
    path: &str,
    offset: usize,
    limit: usize,
    backend: ReadBackend,
) -> Result<RepoSnapshot, String> {
    load_snapshot(path, offset, limit, backend, false)
}

fn load_snapshot(path: &str, offset: usize, limit: usize, backend: ReadBackend, restoring: bool) -> Result<RepoSnapshot, String> {
    let root = repo_root(path)?;
    let mut snapshot = with_backend(
        backend,
        || gix_snapshot(&root, offset, limit),
        || git_snapshot(&root, offset, limit),
    )?;
    snapshot.common_git_dir = display_path(&common_git_dir(&root)?);
    snapshot.worktrees = linked_worktrees(&root)?;
    mark_merged_worktrees(&root, &snapshot.common_git_dir, &snapshot.refs, &mut snapshot.worktrees, restoring);
    snapshot.repository_name = snapshot
        .worktrees
        .first()
        .map(|entry| repo_name(Path::new(&entry.path)))
        .unwrap_or_else(|| repo_name(&root));
    Ok(snapshot)
}

fn common_git_dir(root: &Path) -> Result<PathBuf, String> {
    // --path-format=absolute is unavailable in older macOS Git. Unknown rev-parse
    // options are echoed with success, which would turn the output into a bogus path.
    let output = git(root, &["rev-parse", "--git-common-dir"])?;
    let path = root.join(text(&output.stdout).trim());
    path.canonicalize().map_err(|error|
        format!("Cannot resolve repository metadata directory {}: {error}", path.display()))
}

fn forget_worktree(root: &Path, path: &str, expected_head: Option<&str>, branch: &str, confirmed: bool) -> Result<String, String> {
    if !confirmed { return Err("Confirm removal of the stale worktree registration first".into()); }
    let target = Path::new(path);
    if !target.is_absolute() { return Err("An absolute worktree path is required".into()); }
    let trees = linked_worktrees(root)?;
    let index = trees.iter().position(|tree| Path::new(&tree.path) == target)
        .ok_or("This folder is no longer registered as a worktree; refresh the repository")?;
    let tree = &trees[index];
    if index == 0 || tree.bare { return Err("The primary repository cannot be forgotten".into()); }
    if tree.head.as_deref() != expected_head || tree.branch != branch {
        return Err("The worktree changed since confirmation; refresh and try again".into());
    }
    if !tree.prunable { return Err("This is a live worktree; use Remove worktree instead".into()); }
    match std::fs::symlink_metadata(target.join(".git")) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        _ => return Err("The worktree has a Git link or cannot be inspected; repair it before removing its registration".into()),
    }
    ensure_worktree_commits_reachable(root, tree)?;
    let common = common_git_dir(root)?;
    let worktrees = common.join("worktrees").canonicalize().map_err(|error| error.to_string())?;
    if worktrees != common.join("worktrees") { return Err("Worktree metadata is outside its expected directory".into()); }
    let mut matched = Vec::new();
    for entry in std::fs::read_dir(&worktrees).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        if !entry.file_type().map_err(|error| error.to_string())?.is_dir() { continue; }
        let admin = entry.path().canonicalize().map_err(|error| error.to_string())?;
        if admin.parent() != Some(worktrees.as_path()) || admin != entry.path() { continue; }
        let Ok(link) = std::fs::read_to_string(admin.join("gitdir")) else { continue };
        if Path::new(link.trim_end_matches(['\r', '\n'])) == target.join(".git") { matched.push(admin); }
    }
    if matched.len() != 1 { return Err("Cannot identify this worktree's registration safely".into()); }
    let admin = &matched[0];
    if ["locked", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"].iter().any(|name| admin.join(name).exists()) {
        return Err("The worktree is locked or has an unfinished Git operation; recover it before removing its registration".into());
    }
    let backup_path = common.join("gitferry-removed-worktrees");
    std::fs::create_dir_all(&backup_path).map_err(|error| error.to_string())?;
    let backup = backup_path.canonicalize().map_err(|error| error.to_string())?;
    if backup != backup_path { return Err("Worktree recovery directory is redirected; cannot remove the registration safely".into()); }
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?.as_nanos();
    let destination = backup.join(format!("{}-{nonce}", admin.file_name().ok_or("Invalid worktree registration")?.to_string_lossy()));
    // Move only this verified metadata directory. Keep the checkout, index and reflog for recovery.
    // Recheck the missing link immediately before moving so a repaired checkout is not forgotten.
    match std::fs::symlink_metadata(target.join(".git")) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        _ => return Err("The worktree was repaired or cannot be inspected; refresh and try again".into()),
    }
    std::fs::rename(admin, &destination).map_err(|error| format!("Cannot remove stale worktree registration: {error}"))?;
    Ok(format!("Stale worktree registration removed. The branch and remaining folder files were kept.\nGit metadata saved for recovery: {}", display_path(&destination)))
}

fn ensure_worktree_commits_reachable(root: &Path, tree: &WorktreeEntry) -> Result<(), String> {
    if tree.branch == "Detached HEAD" {
        let head = tree.head.as_deref().ok_or("The detached worktree has no commit")?;
        let reachable = git(root, &["for-each-ref", &format!("--contains={head}"), "--format=%(refname)", "refs/heads", "refs/remotes", "refs/tags"])?;
        if reachable.stdout.is_empty() { return Err("Create a branch for this detached worktree's commits before removing it".into()); }
    }
    Ok(())
}

fn remove_worktree(root: &Path, path: &str, expected_head: Option<&str>, branch: &str, confirmed: bool) -> Result<Output, String> {
    if !confirmed { return Err("Confirm worktree removal first".into()); }
    if !Path::new(path).is_absolute() { return Err("An absolute worktree path is required".into()); }
    let target = Path::new(path).canonicalize().map_err(|error| format!("Cannot open worktree: {error}"))?;
    let trees = linked_worktrees(root)?;
    let index = trees.iter().position(|tree| Path::new(&tree.path).canonicalize().ok().as_ref() == Some(&target))
        .ok_or("This folder is not a worktree of this repository")?;
    let tree = &trees[index];
    if index == 0 || tree.bare { return Err("The primary repository cannot be removed as a linked worktree".into()); }
    if tree.prunable { return Err("This worktree's Git link is missing. Use Forget stale worktree to remove its registration while keeping remaining files.".into()); }
    if tree.head.as_deref() != expected_head || tree.branch != branch {
        return Err("The worktree changed since confirmation; refresh and try again".into());
    }
    if operation(&target).is_some() { return Err("Finish or abort the worktree's Git operation before removing it".into()); }
    ensure_worktree_commits_reachable(root, tree)?;
    // Run from another registered checkout, even when the request comes from the removed checkout.
    // Git checks cleanliness and locks; never force or recursively delete folders ourselves.
    let controller = trees.iter().find(|tree| Path::new(&tree.path).is_dir()
        && Path::new(&tree.path).canonicalize().ok().as_ref() != Some(&target))
        .ok_or("No other repository directory is available to remove this worktree")?;
    let controller = Path::new(&controller.path);
    git(controller, &["worktree", "remove", "--", &display_path(&target)]).map_err(|error| {
        let removed = linked_worktrees(controller).is_ok_and(|trees|
            !trees.iter().any(|tree| Path::new(&tree.path).canonicalize().ok().as_ref() == Some(&target)));
        if removed && target.exists() {
            format!("Worktree removed from Git, but folder cleanup failed: {}. Close programs using this folder before deleting the remaining files.\n\n{error}", display_path(&target))
        } else { error }
    })
}

pub fn suggest_worktree_path(path: &str, branch: &str) -> Result<String, String> {
    let root = repo_root(path)?;
    validate_branch(&root, branch)?;
    let trees = linked_worktrees(&root)?;
    let primary = trees.first().ok_or("Cannot find the primary worktree")?;
    let base = format!("{}-{}", primary.path, branch.replace('/', "-"));
    let key = |path: &str| if cfg!(windows) { path.replace('\\', "/").to_lowercase() } else { path.to_owned() };
    let registered: HashSet<_> = trees.iter().map(|tree| key(&tree.path)).collect();
    let mut candidate = base.clone();
    let mut suffix = 2;
    loop {
        if !registered.contains(&key(&candidate)) {
            // A dangling symlink still occupies its name.
            match std::fs::symlink_metadata(&candidate) {
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(candidate),
                Err(error) => return Err(format!("Cannot check {candidate}: {error}")),
                Ok(_) => {}
            }
        }
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }
}

fn linked_worktrees(root: &Path) -> Result<Vec<WorktreeEntry>, String> {
    // NUL separators preserve spaces, newlines and non-ASCII paths without Git's quoting rules.
    let (output, separator) = match git(root, &["worktree", "list", "--porcelain", "-z"]) {
        Ok(output) => (output, '\0'),
        Err(error) if error.contains("unknown switch `z'") || error.contains("unknown option `z'") =>
            (git(root, &["worktree", "list", "--porcelain"])
                .map_err(|error| format!("Cannot list repository worktrees: {error}"))?, '\n'),
        Err(error) => return Err(format!("Cannot list repository worktrees: {error}")),
    };
    parse_worktrees(&text(&output.stdout), separator)
}

fn parse_worktrees(output: &str, separator: char) -> Result<Vec<WorktreeEntry>, String> {
    let mut entries = Vec::new();
    let mut current: Option<WorktreeEntry> = None;
    for field in output.split(separator) {
        if let Some(path) = field.strip_prefix("worktree ") {
            if let Some(entry) = current.take() {
                entries.push(entry);
            }
            let path = if separator == '\n' && path.starts_with('"') {
                let (decoded, _) = gix::quote::ansi_c::undo(path.as_bytes().into())
                    .map_err(|error| format!("Cannot decode worktree path: {error}"))?;
                PathBuf::from(text(decoded.as_ref()))
            } else { PathBuf::from(path) };
            let path = path.canonicalize().unwrap_or(path);
            // A linked checkout's .git file is written when it is registered, not on each commit.
            // Use its stable mtime on filesystems which do not expose birth time.
            let created_at = std::fs::metadata(path.join(".git")).ok()
                .and_then(|metadata| metadata.created().or_else(|_| metadata.modified()).ok())
                .and_then(|created| created.duration_since(std::time::UNIX_EPOCH).ok())
                .and_then(|duration| u64::try_from(duration.as_millis()).ok());
            current = Some(WorktreeEntry {
                path: display_path(&path),
                created_at,
                branch: "Detached HEAD".into(),
                head: None,
                bare: false,
                prunable: false,
                merged_into: None,
            });
        } else if let Some(entry) = current.as_mut() {
            if let Some(head) = field.strip_prefix("HEAD ") {
                entry.head = Some(head.to_string());
            } else if let Some(branch) = field.strip_prefix("branch refs/heads/") {
                entry.branch = branch.to_string();
            } else if field == "bare" {
                entry.bare = true;
            } else if field == "prunable" || field.starts_with("prunable ") {
                entry.prunable = true;
            }
        }
    }
    if let Some(entry) = current {
        entries.push(entry);
    }
    Ok(entries)
}

// Only startup snapshots can share a running scan. A refresh after an edit or
// discard needs fresh status even if another scan is still checking sibling trees.
type BadgeScan = OnceLock<HashMap<String, String>>;

fn badge_scan(common_dir: &str, base: &str, restoring: bool) -> Arc<BadgeScan> {
    if !restoring { return Arc::default(); }
    static SCANS: OnceLock<Mutex<HashMap<(String, String), Weak<BadgeScan>>>> = OnceLock::new();
    let mut scans = SCANS.get_or_init(Mutex::default).lock().unwrap();
    scans.retain(|_, scan| scan.strong_count() > 0);
    let entry = scans.entry((common_dir.to_owned(), base.to_owned())).or_default();
    if let Some(scan) = entry.upgrade().filter(|scan| scan.get().is_none()) {
        return scan;
    }
    let scan = Arc::new(BadgeScan::new());
    *entry = Arc::downgrade(&scan);
    scan
}

fn mark_merged_worktrees(root: &Path, common_dir: &str, refs: &[RefEntry], worktrees: &mut [WorktreeEntry], restoring: bool) {
    // Match the automatic comparison destination in App.tsx: prefer fetched remote refs.
    let names = ["main", "master", "develop", "trunk"];
    let base = names.iter().find_map(|name| refs.iter().find(|entry|
        entry.kind == "remote" && entry.name == format!("origin/{name}")))
        .or_else(|| names.iter().find_map(|name| refs.iter().find(|entry|
            entry.kind == "remote" && entry.name.ends_with(&format!("/{name}")))))
        .or_else(|| names.iter().find_map(|name| refs.iter().find(|entry|
            entry.kind == "branch" && entry.name == *name)));
    let Some(base) = base else { return };
    let scan = badge_scan(common_dir, &base.target, restoring);
    let clean = scan.get_or_init(|| clean_merged_heads(root, &base.target, worktrees, &names));
    for tree in worktrees {
        if !tree.bare && !tree.prunable && !names.contains(&tree.branch.as_str())
            && tree.head.as_ref().is_some_and(|head| clean.get(&tree.path) == Some(head))
        {
            tree.merged_into = Some(base.name.clone());
        }
    }
}

fn clean_merged_heads(root: &Path, base: &str, worktrees: &[WorktreeEntry], names: &[&str]) -> HashMap<String, String> {
    let mut clean = HashMap::new();
    // One ancestry query covers all named worktrees, including unopened checkouts.
    // Pin the base hash so a concurrent ref update cannot change the meaning of this snapshot.
    let Ok(output) = git(root, &["for-each-ref", "--format=%(objectname)",
        &format!("--merged={base}"), "refs/heads"]) else { return clean };
    let mut contained: HashSet<String> = text(&output.stdout).lines().map(str::to_owned).collect();
    let mut detached = HashMap::new();
    for tree in worktrees {
        if tree.bare || tree.prunable || names.contains(&tree.branch.as_str()) { continue; }
        let Some(head) = tree.head.as_ref() else { continue };
        if tree.branch == "Detached HEAD" && !contained.contains(head) {
            let included = detached.entry(head.clone()).or_insert_with(||
                git(root, &["merge-base", "--is-ancestor", head, base]).is_ok());
            if *included { contained.insert(head.clone()); }
        }
        // Check each checkout separately, even when two worktrees share a HEAD.
        // Collapse untracked directories since we only need to know whether Git reports any changes.
        if contained.contains(head) && git(Path::new(&tree.path), &[
            "status", "--porcelain=v1", "-z", "--untracked-files=normal", "--ignore-submodules=none",
        ]).is_ok_and(|output| output.stdout.is_empty()) {
            clean.insert(tree.path.clone(), head.clone());
        }
    }
    clean
}

fn gix_snapshot(root: &Path, offset: usize, limit: usize) -> Result<RepoSnapshot, String> {
    let repo = gix_reads::open(root)?;
    let head = gix_reads::head(&repo)?;
    let references = gix_reads::raw_references(&repo)?;
    let refs_hash = gix_reads::refs_hash(&references);
    let references = gix_reads::resolve(&repo, references);
    // Status is the slowest part and submodule status runs Git, so both overlap the history walk.
    let shared = repo.clone().into_sync();
    let (status, submodules, mut refs, (commits, has_more)) = std::thread::scope(|scope| {
        let status = scope.spawn(|| gix_reads::status(&shared.to_thread_local(), root));
        let submodules = scope.spawn(|| submodule_entries(root));
        let refs = gix_reads::ref_entries(&repo, &references, &head);
        let log = if head.id.is_some() {
            gix_reads::log(&repo, &references, &head, offset, limit)
        } else {
            Ok((Vec::new(), false))
        };
        Ok::<_, String>((joined(status)??, joined(submodules)?, refs, log?))
    })?;
    refs.extend(submodules);
    let (operation, rebase_edit_pause) = operation_in(repo.git_dir());
    Ok(RepoSnapshot {
        name: repo_name(root),
        path: display_path(root),
        branch: head.branch,
        head: head.id.map(|id| id.to_string()),
        status,
        refs,
        remotes: gix_reads::remote_names(&repo),
        commits,
        has_more,
        operation,
        rebase_edit_pause,
        refs_hash,
        common_git_dir: String::new(),
        repository_name: String::new(),
        worktrees: Vec::new(),
    })
}

fn git_snapshot(root: &Path, offset: usize, limit: usize) -> Result<RepoSnapshot, String> {
    // The parts are independent git reads; running them side by side hides most process start-up time.
    let (branch_and_refs, head_and_log, status, remotes, operation, refs_hash) =
        std::thread::scope(|scope| {
            let branch_and_refs = scope.spawn(|| {
                let current = branch(root);
                refs(root, &current).map(|refs| (current, refs))
            });
            let head_and_log = scope.spawn(|| {
                let head = head(root);
                let log = if head.is_some() {
                    log(root, offset, limit, None)
                } else {
                    Ok((Vec::new(), false))
                };
                log.map(|log| (head, log))
            });
            let status = scope.spawn(|| status(root));
            let remotes = scope.spawn(|| remote_names(root));
            let operation = scope.spawn(|| operation_state(root));
            let refs_hash = scope.spawn(|| refs_hash(root));
            Ok::<_, String>((
                joined(branch_and_refs)??,
                joined(head_and_log)??,
                joined(status)??,
                joined(remotes)??,
                joined(operation)?,
                joined(refs_hash)?,
            ))
        })?;
    let (current_branch, refs) = branch_and_refs;
    let (head, (commits, has_more)) = head_and_log;
    let (operation, rebase_edit_pause) = operation;
    Ok(RepoSnapshot {
        name: repo_name(root),
        path: display_path(root),
        branch: current_branch,
        head,
        status,
        refs,
        remotes,
        commits,
        has_more,
        operation,
        rebase_edit_pause,
        refs_hash,
        common_git_dir: String::new(),
        repository_name: String::new(),
        worktrees: Vec::new(),
    })
}

pub fn state(path: &str) -> Result<RepoState, String> {
    state_with(path, read_backend())
}

pub fn state_with(path: &str, backend: ReadBackend) -> Result<RepoState, String> {
    let root = repo_root(path)?;
    with_backend(backend, || gix_state(&root), || git_state(&root))
}

fn gix_state(root: &Path) -> Result<RepoState, String> {
    let repo = gix_reads::open(root)?;
    let head = gix_reads::head(&repo)?;
    let (operation, rebase_edit_pause) = operation_in(repo.git_dir());
    Ok(RepoState {
        branch: head.branch,
        head: head.id.map(|id| id.to_string()),
        status: gix_reads::status(&repo, root)?,
        operation,
        rebase_edit_pause,
        refs_hash: gix_reads::refs_hash(&gix_reads::raw_references(&repo)?),
    })
}

fn git_state(root: &Path) -> Result<RepoState, String> {
    let (branch, head, status, operation, refs_hash) = std::thread::scope(|scope| {
        let branch = scope.spawn(|| branch(root));
        let head = scope.spawn(|| head(root));
        let status = scope.spawn(|| status(root));
        let operation = scope.spawn(|| operation_state(root));
        let refs_hash = scope.spawn(|| refs_hash(root));
        Ok::<_, String>((
            joined(branch)?,
            joined(head)?,
            joined(status)??,
            joined(operation)?,
            joined(refs_hash)?,
        ))
    })?;
    let (operation, rebase_edit_pause) = operation;
    Ok(RepoState {
        branch,
        head,
        status,
        operation,
        rebase_edit_pause,
        refs_hash,
    })
}

pub fn branch_history(
    path: &str,
    base: &str,
    head: &str,
    offset: usize,
    limit: usize,
) -> Result<SearchResult, String> {
    if !valid_hash(base) || !valid_hash(head) {
        return Err("Invalid commit ID".to_string());
    }
    let root = repo_root(path)?;
    let range = format!("{base}..{head}");
    let (commits, has_more) = log(&root, offset, limit.min(200), Some(("range", &range)))?;
    Ok(SearchResult { commits, has_more })
}

pub fn search(
    path: &str,
    query: &str,
    offset: usize,
    limit: usize,
) -> Result<SearchResult, String> {
    let root = repo_root(path)?;
    if head(&root).is_none() {
        return Ok(SearchResult {
            commits: Vec::new(),
            has_more: false,
        });
    }
    let code_term = query.strip_prefix("code:");
    let query = query.trim();
    if query.is_empty() {
        return Ok(SearchResult {
            commits: Vec::new(),
            has_more: false,
        });
    }
    let (kind, term) = if let Some(term) = query.strip_prefix("author:") {
        ("author", term.trim())
    } else if let Some(term) = query.strip_prefix("path:") {
        ("path", term.trim())
    } else if let Some(term) = code_term {
        ("code", term)
    } else {
        ("message", query)
    };
    if term.is_empty() {
        return Err("Search term cannot be empty".to_string());
    }
    let hash = if kind == "message" { search_commit_hash(&root, term)? } else { None };
    let filter = hash.as_deref().map(|hash| ("hash", hash)).unwrap_or((kind, term));
    let (commits, has_more) = log(&root, offset, limit, Some(filter))?;
    Ok(SearchResult { commits, has_more })
}

fn search_commit_hash(root: &Path, query: &str) -> Result<Option<String>, String> {
    if !(4..=64).contains(&query.len()) || !query.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Ok(None);
    }
    let output = git(root, &["rev-parse", &format!("--disambiguate={}", query.to_ascii_lowercase())])?;
    let objects = text(&output.stdout);
    let mut hashes = objects.lines();
    let Some(hash) = hashes.next() else { return Ok(None) };
    if hashes.next().is_some() { return Err("Commit hash prefix is ambiguous; enter a longer hash".into()); }
    // A hexadecimal message or a blob/tree id must still use ordinary message search.
    Ok(git(root, &["rev-parse", "--verify", "--quiet", &format!("{hash}^{{commit}}")]).ok()
        .map(|output| text(&output.stdout).trim().to_owned()).filter(|hash| valid_hash(hash)))
}

fn valid_hash(hash: &str) -> bool {
    (hash.len() == 40 || hash.len() == 64) && hash.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_revision(revision: &str) -> bool {
    revision == "HEAD" || valid_hash(revision)
}

pub fn file_history(
    path: &str,
    file: &str,
    revision: &str,
    offset: usize,
    limit: usize,
) -> Result<FileHistoryResult, String> {
    if !valid_revision(revision) {
        return Err("Invalid history revision".to_string());
    }
    let root = repo_root(path)?;
    let literal_file = literal_path(file)?;
    let limit = limit.clamp(1, 100);
    if offset > 10_000 {
        return Err("File history page is too deep".to_string());
    }
    // Git applies --skip before --follow has traversed older names.
    let count = format!("--max-count={}", offset + limit + 1);
    let output = git(
        &root,
        &[
            "log",
            "--follow",
            "--name-only",
            "-z",
            "--no-decorate",
            &count,
            "--format=%x1e%H%x00%s%x00%an%x00%at%x00",
            revision,
            "--",
            &literal_file,
        ],
    )?;
    let mut commits = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0x1e).skip(1) {
        let mut fields = record.splitn(5, |byte| *byte == 0);
        let (Some(hash), Some(subject), Some(author), Some(timestamp), Some(names)) = (
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
            fields.next(),
        ) else {
            continue;
        };
        let historical_path = names
            .split(|byte| *byte == 0)
            .filter_map(|name| {
                let name = name.strip_prefix(b"\n").unwrap_or(name);
                (!name.is_empty()).then(|| text(name))
            })
            .next()
            .unwrap_or_else(|| file.to_string());
        commits.push(FileHistoryEntry {
            hash: text(hash),
            subject: text(subject),
            author: text(author),
            timestamp: text(timestamp).parse().unwrap_or_default(),
            path: historical_path,
        });
    }
    let has_more = commits.len() > offset + limit;
    let commits = commits.into_iter().skip(offset).take(limit).collect();
    Ok(FileHistoryResult { commits, has_more })
}

pub fn blame(
    path: &str,
    file: &str,
    revision: &str,
    start_line: usize,
    limit: usize,
) -> Result<BlameResult, String> {
    if !valid_revision(revision) || start_line == 0 {
        return Err("Invalid blame revision or line".to_string());
    }
    let root = repo_root(path)?;
    literal_path(file)?;
    let limit = limit.clamp(1, 300);
    let range = format!("{start_line},+{}", limit + 1);
    let output = git(
        &root,
        &[
            "blame",
            "--line-porcelain",
            "-L",
            &range,
            revision,
            "--",
            file,
        ],
    )?;
    let mut lines = Vec::new();
    let mut hash = String::new();
    let mut line_number = 0;
    let mut author = String::new();
    let mut timestamp = 0;
    let mut summary = String::new();
    for raw in output.stdout.split(|byte| *byte == b'\n') {
        let line = text(raw);
        if let Some(content) = line.strip_prefix('\t') {
            if valid_hash(&hash) {
                lines.push(BlameLine {
                    line: line_number,
                    hash: hash.clone(),
                    author: author.clone(),
                    timestamp,
                    summary: summary.clone(),
                    content: content.trim_end_matches('\r').to_string(),
                });
            }
            continue;
        }
        let mut parts = line.split_whitespace();
        if let (Some(commit), Some(_original), Some(final_line)) =
            (parts.next(), parts.next(), parts.next())
        {
            let commit = commit.trim_start_matches('^');
            if valid_hash(commit) {
                hash = commit.to_string();
                line_number = final_line.parse().unwrap_or_default();
                author.clear();
                timestamp = 0;
                summary.clear();
                continue;
            }
        }
        if let Some(value) = line.strip_prefix("author ") {
            author = value.trim_end_matches('\r').to_string();
        } else if let Some(value) = line.strip_prefix("author-time ") {
            timestamp = value.trim().parse().unwrap_or_default();
        } else if let Some(value) = line.strip_prefix("summary ") {
            summary = value.trim_end_matches('\r').to_string();
        }
    }
    let has_more = lines.len() > limit;
    lines.truncate(limit);
    Ok(BlameResult { lines, has_more })
}

pub fn tracked_files(path: &str, query: &str, limit: usize) -> Result<Vec<String>, String> {
    if query.len() > 256 {
        return Err("File search is too long".to_string());
    }
    let root = repo_root(path)?;
    let output = git(&root, &["ls-files", "-z", "--cached", "--full-name"])?;
    let query = query.to_lowercase();
    let mut files = Vec::new();
    for file in output.stdout.split(|byte| *byte == 0) {
        if file.is_empty() {
            continue;
        }
        let file = text(file);
        if file.to_lowercase().contains(&query) && files.last() != Some(&file) {
            files.push(file);
            if files.len() >= limit.clamp(1, 100) {
                break;
            }
        }
    }
    Ok(files)
}

pub fn commit_details(path: &str, hash: &str) -> Result<CommitDetails, String> {
    if !valid_hash(hash) {
        return Err("Invalid commit ID".to_string());
    }
    let root = repo_root(path)?;
    let output = git(
        &root,
        &[
            "show",
            "-s",
            "--format=%H%x00%s%x00%b%x00%an%x00%ae%x00%at%x00%P%x00%T%x00%B",
            hash,
        ],
    )?;
    let fields: Vec<&[u8]> = output
        .stdout
        .trim_ascii_end()
        .split(|byte| *byte == 0)
        .collect();
    if fields.len() != 9 {
        return Err("Git returned invalid commit details".to_string());
    }
    let parents: Vec<String> = text(fields[6])
        .split_whitespace()
        .map(str::to_string)
        .collect();
    let (files, additions, deletions) =
        changed_files(&root, parents.first().map(String::as_str), hash)?;
    Ok(CommitDetails {
        hash: text(fields[0]),
        subject: text(fields[1]),
        body: text(fields[2]),
        message: text(fields[8]),
        author: text(fields[3]),
        author_email: text(fields[4]),
        timestamp: text(fields[5]).parse().unwrap_or_default(),
        parents,
        files,
        tree: text(fields[7]),
        additions: Some(additions),
        deletions: Some(deletions),
        can_edit_message: can_edit_commit_message(&root, &text(fields[0])).unwrap_or(false),
    })
}

fn can_edit_commit_message(root: &Path, hash: &str) -> Result<bool, String> {
    if operation(root).is_some() || git(root, &["symbolic-ref", "--quiet", "HEAD"]).is_err() {
        return Ok(false);
    }
    let ancestors = git(root, &["merge-base", "--is-ancestor", hash, "HEAD"]);
    if ancestors.is_err() { return Ok(false); }
    Ok(git(root, &["for-each-ref", "--format=%(refname)", "--contains", hash, "refs/remotes/"])?
        .stdout.is_empty())
}

/// Rewrite only commit objects and the current branch ref: never touch the index or worktree.
fn reword_commit(root: &Path, hash: &str, message: &str, branch: &str, expected_head: &str) -> Result<String, String> {
    if !valid_hash(hash) || !valid_hash(expected_head) { return Err("Invalid commit ID".into()); }
    let canonical_hash = hash.to_ascii_lowercase();
    let canonical_head = expected_head.to_ascii_lowercase();
    let hash = canonical_hash.as_str();
    let expected_head = canonical_head.as_str();
    validate_branch(root, branch)?;
    if message.trim().is_empty() || message.len() > 8 * 1024 || message.contains('\0') {
        return Err("Commit message must be nonempty and at most 8 KiB".into());
    }
    let branch_ref = format!("refs/heads/{branch}");
    let check_head = || -> Result<(), String> {
        if head(root).as_deref() != Some(expected_head)
            || text(&git(root, &["symbolic-ref", "--quiet", "HEAD"])?.stdout).trim() != branch_ref {
            return Err("Current branch changed; reopen the commit message editor".into());
        }
        Ok(())
    };
    check_head()?;
    if !can_edit_commit_message(root, hash)? {
        return Err("Only unpushed commits on the current branch can have their message edited".into());
    }
    let range = format!("{hash}..{expected_head}");
    let descendants = git(root, &["rev-list", "--reverse", "--topo-order", "--ancestry-path", &range])?;
    let mut rewritten = HashMap::<String, String>::new();
    let message = message.replace("\r\n", "\n");
    for old in std::iter::once(hash).chain(std::str::from_utf8(&descendants.stdout).map_err(|error| error.to_string())?.split_whitespace()) {
        let object = git(root, &["cat-file", "commit", old])?.stdout;
        let boundary = object.windows(2).position(|bytes| bytes == b"\n\n").ok_or("Invalid commit object")?;
        let mut next = Vec::new();
        for line in object[..boundary].split(|byte| *byte == b'\n') {
            if line.starts_with(b"gpgsig ") || line.starts_with(b"gpgsig-sha256 ") || line.starts_with(b"mergetag ") {
                return Err("This history contains signed commits or merge tags. Use a signing-aware Git rebase to edit its message.".into());
            }
            if old == hash && line.starts_with(b"encoding ") { continue; }
            if let Some(parent) = line.strip_prefix(b"parent ") {
                let parent = std::str::from_utf8(parent).map_err(|error| error.to_string())?;
                next.extend_from_slice(format!("parent {}", rewritten.get(parent).map(String::as_str).unwrap_or(parent)).as_bytes());
            } else { next.extend_from_slice(line); }
            next.push(b'\n');
        }
        next.push(b'\n');
        if old == hash {
            next.extend_from_slice(message.trim_end().as_bytes());
            next.push(b'\n');
        } else { next.extend_from_slice(&object[boundary + 2..]); }
        let new_hash = git_with_input(root, &["hash-object", "-w", "-t", "commit", "--stdin"], &next)?;
        rewritten.insert(old.to_string(), text(&new_hash.stdout).trim().to_string());
    }
    check_head()?;
    if !can_edit_commit_message(root, hash)? { return Err("The commit is now pushed or a Git operation started; reopen its editor".into()); }
    let new_head = rewritten.get(expected_head).ok_or("Current branch is not a descendant of this commit")?;
    // Compare-and-swap prevents losing commits added while this message was being edited.
    git(root, &["update-ref", "-m", "gitferry: edit commit message", &branch_ref, new_head, expected_head])?;
    Ok(rewritten.get(hash).ok_or("Commit was not rewritten")?.clone())
}

/// Files changed from `from` (or the empty tree for a root commit) to `to`, with line counts and totals.
fn changed_files(
    root: &Path,
    from: Option<&str>,
    to: &str,
) -> Result<(Vec<ChangedFile>, u64, u64), String> {
    let run = |format: &str| match from {
        Some(from) => git(root, &["diff", format, "-z", from, to]),
        None => git(
            root,
            &[
                "diff-tree",
                "--root",
                "-r",
                "--no-commit-id",
                format,
                "-z",
                to,
            ],
        ),
    };
    let output = run("--name-status")?;
    let fields_changed: Vec<&[u8]> = output.stdout.split(|byte| *byte == 0).collect();
    let mut files = Vec::new();
    let mut index = 0;
    while index + 1 < fields_changed.len() && !fields_changed[index].is_empty() {
        let state = text(fields_changed[index]);
        let path_index = if state.starts_with('R') || state.starts_with('C') {
            index + 2
        } else {
            index + 1
        };
        if let Some(file) = fields_changed.get(path_index) {
            files.push(ChangedFile {
                path: text(file),
                status: state,
                additions: None,
                deletions: None,
            });
        }
        index = path_index + 1;
    }
    let numstat = run("--numstat")?;
    // Records are "added\tdeleted\tpath\0", or "added\tdeleted\t\0old\0new\0" for renames and copies.
    let records: Vec<&[u8]> = numstat.stdout.split(|byte| *byte == 0).collect();
    let (mut additions, mut deletions) = (0, 0);
    let mut index = 0;
    while index < records.len() && !records[index].is_empty() {
        let record = text(records[index]);
        let mut parts = record.splitn(3, '\t');
        let (added, deleted, inline_path) =
            (parts.next(), parts.next(), parts.next().unwrap_or(""));
        let path = if inline_path.is_empty() {
            index += 2;
            records
                .get(index)
                .map(|path| text(path))
                .unwrap_or_default()
        } else {
            inline_path.to_string()
        };
        index += 1;
        let added = added.and_then(|value| value.parse::<u64>().ok());
        let deleted = deleted.and_then(|value| value.parse::<u64>().ok());
        additions += added.unwrap_or(0);
        deletions += deleted.unwrap_or(0);
        if let Some(file) = files.iter_mut().find(|file| file.path == path) {
            file.additions = added;
            file.deletions = deleted;
        }
    }
    Ok((files, additions, deletions))
}

/// What `head` changes since it diverged from `base` (`git diff base...head`), plus how many commits that is.
pub fn compare(path: &str, base: &str, head: &str) -> Result<CompareResult, String> {
    if !valid_hash(base) || !valid_hash(head) {
        return Err("Invalid commit ID".to_string());
    }
    let root = repo_root(path)?;
    let merge_base = text(&git(&root, &["merge-base", base, head])?.stdout)
        .trim()
        .to_string();
    if !valid_hash(&merge_base) {
        return Err("These branches have no common history".to_string());
    }
    let range = format!("{base}..{head}");
    let commits = text(&git(&root, &["rev-list", "--count", &range])?.stdout)
        .trim()
        .parse()
        .unwrap_or_default();
    let (files, additions, deletions) = changed_files(&root, Some(&merge_base), head)?;
    Ok(CompareResult {
        merge_base,
        commits,
        files,
        additions,
        deletions,
    })
}

pub fn diff(path: &str, target: &str, file: &str) -> Result<DiffResult, String> {
    diff_with_options(path, target, file, false)
}

fn editable_path(root: &Path, file: &str) -> Result<PathBuf, String> {
    literal_path(file)?;
    let path = root.join(file);
    let metadata = std::fs::symlink_metadata(&path).map_err(|error| error.to_string())?;
    if !metadata.file_type().is_file() {
        return Err("Only regular files can be edited in GitFerry".to_string());
    }
    let canonical = path.canonicalize().map_err(|error| error.to_string())?;
    if !canonical.starts_with(root) {
        return Err("File is outside the repository".to_string());
    }
    Ok(path)
}

fn read_limited(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let file = std::fs::File::open(path).map_err(|error| error.to_string())?;
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    Ok(bytes)
}

fn editable_content(path: &Path) -> Result<String, String> {
    let bytes = read_limited(path, MAX_EDIT_BYTES)?;
    if bytes.len() > MAX_EDIT_BYTES {
        return Err("File is too large for the in-app editor (1 MiB limit)".to_string());
    }
    if bytes.contains(&0) {
        return Err("Binary files cannot be edited in GitFerry".to_string());
    }
    let content = String::from_utf8(bytes)
        .map_err(|_| "Only UTF-8 text files can be edited in GitFerry".to_string())?;
    let without_crlf = content.replace("\r\n", "");
    let kinds = u8::from(content.contains("\r\n"))
        + u8::from(without_crlf.contains('\n'))
        + u8::from(without_crlf.contains('\r'));
    if kinds > 1 {
        return Err("Files with mixed line endings cannot be edited in GitFerry".to_string());
    }
    Ok(content)
}

// Notes are data, not an editable source buffer: mixed LF/CRLF is valid JSONL.
fn notes_content(root: &Path) -> Result<String, String> {
    let path = root.join(".gitferry/notes.jsonl");
    if !path.try_exists().map_err(|error| error.to_string())? { return Ok(String::new()); }
    let path = editable_path(root, ".gitferry/notes.jsonl")?;
    let bytes = read_limited(&path, MAX_EDIT_BYTES)?;
    if bytes.len() > MAX_EDIT_BYTES { return Err("Notes exceed the 1 MiB limit".into()); }
    if bytes.contains(&0) { return Err("Notes must be UTF-8 text, not binary".into()); }
    String::from_utf8(bytes).map_err(|_| "Notes must be UTF-8 text".into())
}

pub fn read_notes(path: &str) -> Result<EditableFile, String> {
    Ok(EditableFile { content: notes_content(&repo_root(path)?)? })
}

pub fn save_notes(path: &str, content: &str, expected_content: &str) -> Result<EditableFile, String> {
    if content.len() > MAX_EDIT_BYTES || content.contains('\0') { return Err("Invalid notes content or notes exceed 1 MiB".into()); }
    for (index, line) in content.trim_start_matches('\u{feff}').lines().enumerate().filter(|(_, line)| !line.trim().is_empty()) {
        let value: serde_json::Value = serde_json::from_str(line).map_err(|error| format!("Notes line {}: {error}", index + 1))?;
        if !value.is_object() || value["id"].as_str().is_none_or(|id| id.trim().is_empty()) {
            return Err(format!("Invalid notes entry at line {}", index + 1));
        }
        if value["deleted"] != true && ["file", "quote", "note"].iter().any(|key| value[key].as_str().is_none_or(|text| text.trim().is_empty())) {
            return Err(format!("Notes line {} requires file, quote and note", index + 1));
        }
    }
    let root = repo_root(path)?;
    let directory = root.join(".gitferry");
    std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
    let directory = directory.canonicalize().map_err(|error| error.to_string())?;
    if !directory.starts_with(&root) { return Err("Notes directory is outside the repository".into()); }
    // Keep coordination files out of the worktree, including linked checkouts.
    let git_dir = text(&git(&root, &["rev-parse", "--absolute-git-dir"])?.stdout);
    let lock_path = PathBuf::from(git_dir.trim()).join("gitferry-notes.lock");
    match std::fs::symlink_metadata(&lock_path) {
        Ok(metadata) if !metadata.file_type().is_file() => return Err("Notes lock must be a regular file".into()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }
    // OS locks release on process exit, including a crash. Keep the inode stable for other writers.
    let lock = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&lock_path)
        .map_err(|error| format!("Cannot lock notes for writing: {error}"))?;
    lock.try_lock().map_err(|error| format!("Cannot lock notes for writing: {error}"))?;
    let result = (|| {
        if notes_content(&root)? != expected_content { return Err("Notes changed since validation; reread and retry".into()); }
        let normalized = content.replace("\r\n", "\n");
        let mut temporary = tempfile::NamedTempFile::new_in(&directory).map_err(|error| error.to_string())?;
        temporary.write_all(normalized.as_bytes()).map_err(|error| error.to_string())?;
        temporary.as_file().sync_all().map_err(|error| error.to_string())?;
        temporary.persist(directory.join("notes.jsonl")).map_err(|error| error.to_string())?;
        Ok(EditableFile { content: normalized })
    })();
    drop(lock);
    result
}

pub fn read_file(path: &str, file: &str) -> Result<EditableFile, String> {
    let root = repo_root(path)?;
    let file_path = editable_path(&root, file)?;
    Ok(EditableFile {
        content: editable_content(&file_path)?,
    })
}

pub fn save_file(
    path: &str,
    file: &str,
    content: &str,
    expected_content: &str,
    stage: bool,
) -> Result<SavedFile, String> {
    if content.len() > MAX_EDIT_BYTES {
        return Err("File is too large for the in-app editor (1 MiB limit)".to_string());
    }
    if content.contains('\0') {
        return Err("Binary files cannot be edited in GitFerry".to_string());
    }
    let root = repo_root(path)?;
    let file_path = editable_path(&root, file)?;
    if editable_content(&file_path)? != expected_content {
        return Err(
            "File changed on disk since editing began. Copy your edits before reloading it."
                .to_string(),
        );
    }
    std::fs::write(&file_path, content).map_err(|error| error.to_string())?;
    let warning = if stage {
        let literal_file = literal_path(file)?;
        git(&root, &["add", "--", &literal_file])
            .err()
            .map(|error| format!("File saved, but staging failed: {error}"))
    } else {
        None
    };
    Ok(SavedFile {
        staged: stage && warning.is_none(),
        warning,
    })
}

pub fn diff_with_options(
    path: &str,
    target: &str,
    file: &str,
    ignore_whitespace: bool,
) -> Result<DiffResult, String> {
    diff_with_context(path, target, file, ignore_whitespace, false)
}

pub fn diff_with_context(
    path: &str,
    target: &str,
    file: &str,
    ignore_whitespace: bool,
    full_context: bool,
) -> Result<DiffResult, String> {
    let root = repo_root(path)?;
    let literal_file = literal_path(file)?;
    let include_index = target.starts_with("staged:") || target == "staged-file";
    let run_diff = |args: &[&str]| {
        let mut args = args.to_vec();
        if include_index {
            // Read the index id atomically with the patch. A separate status read can race git add.
            args.splice(1..1, ["--raw", "--no-abbrev", "-z", "--patch"]);
        }
        // These bytes are also used for staging and exact file snapshots.
        args.insert(1, "--no-textconv");
        if ignore_whitespace {
            args.insert(1, "-w");
        }
        if full_context {
            args.insert(1, "--unified=1000000");
        }
        git(&root, &args)
    };
    let output = match target {
        "working" => run_diff(&["diff", "--no-ext-diff", "--no-color", "--", &literal_file])?,
        "staged" => run_diff(&[
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-color",
            "--",
            &literal_file,
        ])?,
        pinned if pinned.strip_prefix("staged:").is_some_and(valid_hash) => run_diff(&[
            "diff", "--cached", "--no-ext-diff", "--no-color",
            &pinned["staged:".len()..], "--", &literal_file,
        ])?,
        "staged-file" => {
            // Comparing the index to the empty tree returns an entire file, without writing objects
            // or modifying the index. hash-object chooses the repository's SHA-1/SHA-256 format.
            let empty = git_with_input(&root, &["hash-object", "-t", "tree", "--stdin"], b"")?;
            let empty = text(&empty.stdout);
            run_diff(&["diff", "--cached", "--no-ext-diff", "--no-color", empty.trim(), "--", &literal_file])?
        }
        "untracked" => {
            let file_path = root.join(file);
            let canonical = file_path
                .canonicalize()
                .map_err(|error| error.to_string())?;
            if !canonical.starts_with(&root) {
                return Err("File is outside the repository".to_string());
            }
            let bytes = read_limited(&canonical, MAX_DIFF_BYTES)?;
            let truncated = bytes.len() > MAX_DIFF_BYTES;
            let preview = &bytes[..bytes.len().min(MAX_DIFF_BYTES)];
            return Ok(DiffResult {
                index_revision: None,
                text: if preview.contains(&0) {
                    "Binary file".to_string()
                } else {
                    text(preview)
                },
                truncated,
            });
        }
        hash if valid_hash(hash) => {
            let output = git(&root, &["rev-list", "--parents", "-n", "1", hash])?;
            let parent = text(&output.stdout)
                .split_whitespace()
                .nth(1)
                .map(str::to_string);
            if let Some(parent) = parent {
                run_diff(&[
                    "diff",
                    "--no-ext-diff",
                    "--no-color",
                    &parent,
                    hash,
                    "--",
                    &literal_file,
                ])?
            } else {
                run_diff(&[
                    "show",
                    "--format=",
                    "--no-ext-diff",
                    "--no-color",
                    hash,
                    "--",
                    &literal_file,
                ])?
            }
        }
        range
            if range
                .split_once("..")
                .is_some_and(|(from, to)| valid_hash(from) && valid_hash(to)) =>
        {
            let (from, to) = range.split_once("..").unwrap_or_default();
            run_diff(&[
                "diff",
                "--no-ext-diff",
                "--no-color",
                from,
                to,
                "--",
                &literal_file,
            ])?
        }
        _ => return Err("Invalid diff target".to_string()),
    };
    let mut patch = output.stdout.as_slice();
    let mut index_revision = None;
    if include_index && !patch.is_empty() {
        // --raw -z --patch separates the raw records from the normal patch with two NULs.
        let end = patch.windows(2).position(|pair| pair == [0, 0])
            .ok_or("Missing staged diff header")?;
        let mut fields = patch[..end].split(|byte| *byte == 0);
        if let (Some(header), Some(_), None) = (fields.next(), fields.next(), fields.next()) {
            index_revision = text(header).split_whitespace().nth(3).map(str::to_owned);
        }
        patch = &patch[end + 2..];
    }
    // A full index snapshot includes Git headers and a '+' per line. Check
    // the pinned blob size so those bytes do not count against the editor limit.
    let mut limit = MAX_DIFF_BYTES;
    if target == "staged-file" && full_context && patch.len() > limit {
        if let Some(oid) = index_revision.as_deref().filter(|oid| valid_hash(oid)) {
            let size = git(&root, &["cat-file", "-s", oid])?;
            if text(&size.stdout).trim().parse::<usize>().is_ok_and(|n| n <= MAX_EDIT_BYTES) {
                limit = patch.len();
            }
        }
    }
    Ok(DiffResult {
        index_revision,
        text: text(&patch[..patch.len().min(limit)]),
        truncated: patch.len() > limit,
    })
}

pub fn action(path: &str, action: RepoAction) -> Result<String, String> {
    action_with_progress(path, action, None, |_| {})
}

pub fn rebase_plan(path: &str, onto: &str) -> Result<Vec<RebaseCommit>, String> {
    let root = repo_root(path)?;
    validate_branch(&root, onto)?;
    let base = format!("refs/heads/{onto}");
    git(&root, &["rev-parse", "--verify", &base])?;
    let range = format!("{base}..HEAD");
    if !git(&root, &["rev-list", "--merges", "-n", "1", &range])?
        .stdout
        .is_empty()
    {
        return Err("Interactive rebase currently supports linear history only".to_string());
    }
    let output = git(
        &root,
        &[
            "log",
            "--reverse",
            "--topo-order",
            "--format=%H%x00%s%x00%B%x1e",
            &range,
        ],
    )?;
    let commits: Vec<RebaseCommit> = text(&output.stdout)
        .split('\x1e')
        .filter_map(|record| {
            let record = record.trim_start_matches(['\r', '\n']);
            let (hash, rest) = record.split_once('\0')?;
            let (subject, message) = rest.split_once('\0')?;
            Some(RebaseCommit {
                hash: hash.to_string(),
                subject: subject.to_string(),
                message: message.trim_end_matches(['\r', '\n']).to_string(),
            })
        })
        .collect();
    if commits.is_empty() {
        return Err(format!("No commits on this branch to rebase onto {onto}"));
    }
    Ok(commits)
}

struct TodoFile(PathBuf);

impl Drop for TodoFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn encode_message(message: &str) -> String {
    message
        .as_bytes()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn interactive_rebase(
    repo: &Path,
    branch: &str,
    onto: &str,
    steps: &[RebaseStep],
) -> Result<Output, String> {
    if operation(repo).is_some() {
        return Err("Finish or abort the current Git operation first".to_string());
    }
    if !text(&git(repo, &["status", "--porcelain"])?.stdout)
        .trim()
        .is_empty()
    {
        return Err("Commit or stash working changes before interactive rebase".to_string());
    }
    let current = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map_err(|_| "Check out a branch before interactive rebase".to_string())?;
    if text(&current.stdout).trim() != branch {
        return Err("Current branch changed; reopen the rebase plan".to_string());
    }
    let expected = rebase_plan(&repo.to_string_lossy(), onto)?;
    let known: HashSet<&str> = expected.iter().map(|item| item.hash.as_str()).collect();
    let selected: HashSet<&str> = steps.iter().map(|item| item.hash.as_str()).collect();
    if steps.len() != expected.len() || selected != known {
        return Err("Rebase plan changed; reopen it before starting".to_string());
    }
    let executable = std::env::current_exe().map_err(|error| error.to_string())?;
    let executable = executable.to_string_lossy().replace('\\', "/");
    let repo_path = repo.to_string_lossy().replace('\\', "/");
    let mut todo = String::new();
    let mut kept = false;
    for step in steps {
        match step.action.as_str() {
            "pick" | "reword" | "edit" => kept = true,
            "fixup" | "squash" if kept => {}
            "fixup" | "squash" => {
                return Err("Fixup and Squash need an earlier kept commit".to_string());
            }
            "drop" => {}
            _ => return Err("Invalid rebase action".to_string()),
        }
        let subject = expected
            .iter()
            .find(|item| item.hash == step.hash)
            .ok_or("Rebase plan changed; reopen it before starting")?
            .subject
            .replace(['\r', '\n'], " ");
        if step.action == "reword" {
            let message = step
                .message
                .as_deref()
                .ok_or("Reword needs a commit message")?;
            if message.trim().is_empty() || message.len() > 8 * 1024 || message.contains('\0') {
                return Err("Reword message must be nonempty and at most 8 KiB".to_string());
            }
            todo.push_str(&format!("pick {} {}\n", step.hash, subject));
            todo.push_str(&format!(
                "exec {} --amend-message {} {}\n",
                shell_quote(&executable),
                shell_quote(&repo_path),
                encode_message(message)
            ));
        } else {
            todo.push_str(&format!("{} {} {}\n", step.action, step.hash, subject));
        }
    }
    let file = std::env::temp_dir().join(format!(
        "gitferry-rebase-{}-{}.todo",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|error| error.to_string())?
            .as_nanos()
    ));
    let mut writer = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&file)
        .map_err(|error| error.to_string())?;
    writer
        .write_all(todo.as_bytes())
        .map_err(|error| error.to_string())?;
    drop(writer);
    let _cleanup = TodoFile(file.clone());
    let file = file.to_string_lossy().replace('\\', "/");
    let editor = format!(
        "{} --write-todo {}",
        shell_quote(&executable),
        shell_quote(&file)
    );
    let base = format!("refs/heads/{onto}");
    git_with_env(
        repo,
        &[
            "rebase",
            "--interactive",
            "--no-autostash",
            "--reapply-cherry-picks",
            &base,
        ],
        &[("GIT_SEQUENCE_EDITOR", &editor), ("GIT_EDITOR", "true")],
    )
}

pub fn write_rebase_todo(args: &[String]) -> Result<(), String> {
    if args.len() != 2 {
        return Err("Expected plan and Git todo paths".to_string());
    }
    let plan = std::fs::read(&args[0]).map_err(|error| error.to_string())?;
    if plan.len() > 1024 * 1024 || plan.is_empty() {
        return Err("Invalid rebase plan size".to_string());
    }
    std::fs::write(&args[1], plan).map_err(|error| error.to_string())
}

pub fn amend_rebase_message(args: &[String]) -> Result<(), String> {
    if args.len() != 2 || args[1].is_empty() || args[1].len() > 16 * 1024 || args[1].len() % 2 != 0
    {
        return Err("Expected a repository and encoded commit message".to_string());
    }
    let root = repo_root(&args[0])?;
    if operation(&root).as_deref() != Some("rebase") {
        return Err("No interactive rebase is in progress".to_string());
    }
    let message: Vec<u8> = args[1]
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let hex = std::str::from_utf8(pair).map_err(|error| error.to_string())?;
            u8::from_str_radix(hex, 16).map_err(|error| error.to_string())
        })
        .collect::<Result<_, _>>()?;
    if String::from_utf8_lossy(&message).trim().is_empty() || message.contains(&0) {
        return Err("Commit message cannot be empty".to_string());
    }
    let mut command = Command::new("git");
    hide_console(&mut command);
    let mut child = command
        .arg("-C")
        .arg(&root)
        .args(["commit", "--amend", "-F", "-"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("Cannot run Git: {error}"))?;
    child
        .stdin
        .take()
        .ok_or("Cannot write commit message")?
        .write_all(&message)
        .map_err(|error| error.to_string())?;
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&output.stderr).trim().to_string())
    }
}

pub fn action_with_progress(
    path: &str,
    action: RepoAction,
    cancel_token: Option<&str>,
    mut progress: impl FnMut(&str),
) -> Result<String, String> {
    let root = repo_root(path)?;
    let output = match action {
        RepoAction::AddWorktree { path, branch } => {
            if !Path::new(&path).is_absolute() {
                return Err("Enter an absolute path for the new worktree folder".into());
            }
            validate_branch(&root, &branch)?;
            git(&root, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])
                .map_err(|_| format!("Local branch {branch} does not exist"))?;
            git(&root, &["worktree", "add", "--no-guess-remote", "--", &path, &branch])?
        }
        RepoAction::ForgetWorktree { path, expected_head, branch, confirmed } =>
            return forget_worktree(&root, &path, expected_head.as_deref(), &branch, confirmed),
        RepoAction::RemoveWorktree { path, expected_head, branch, confirmed } =>
            remove_worktree(&root, &path, expected_head.as_deref(), &branch, confirmed)?,
        RepoAction::StageAll => git(&root, &["add", "-A"])?,
        RepoAction::StageFile { path } => {
            let path = literal_path(&path)?;
            git(&root, &["add", "--", &path])?
        }
        RepoAction::StageHunk {
            path,
            index,
            reverse,
            diff,
        } => apply_hunk(
            &root,
            &path,
            index,
            if reverse {
                HunkAction::Unstage
            } else {
                HunkAction::Stage
            },
            &diff,
        )?,
        RepoAction::DiscardHunk { path, index, diff } => {
            apply_hunk(&root, &path, index, HunkAction::Discard, &diff)?
        }
        RepoAction::StageLines { path, lines, diff } => {
            apply_lines(&root, &path, &lines, &diff, LineAction::Stage)?
        }
        RepoAction::UnstageLines { path, lines, diff } => {
            apply_lines(&root, &path, &lines, &diff, LineAction::Unstage)?
        }
        RepoAction::DiscardLines { path, lines, diff } => {
            apply_lines(&root, &path, &lines, &diff, LineAction::Discard)?
        }
        RepoAction::UnstageFile { path } => unstage_files(&root, &[path])?,
        RepoAction::DiscardFile { path } => {
            let path = literal_path(&path)?;
            git(&root, &["restore", "--worktree", "--", &path])?
        }
        RepoAction::StageFiles { paths } => git_for_paths(&root, &["add"], &paths)?,
        RepoAction::UnstageFiles { paths } => unstage_files(&root, &paths)?,
        RepoAction::DiscardFiles { paths } => {
            git_for_paths(&root, &["restore", "--worktree"], &paths)?
        }
        RepoAction::DeleteUntracked { paths } => delete_untracked(&root, &paths)?,
        RepoAction::Commit { message, amend } => {
            if message.trim().is_empty() {
                return Err("Commit message cannot be empty".to_string());
            }
            if amend && head(&root).is_none() {
                return Err("No commit to amend".to_string());
            }
            if amend && operation(&root).as_deref() == Some("rebase") && !rebase_edit_pause(&root) {
                return Err("Amend is available at an Edit pause".to_string());
            }
            let mut args = vec!["commit", "-m", message.as_str()];
            if amend {
                args.push("--amend");
            }
            git(&root, &args)?
        }
        RepoAction::RewordCommit { hash, message, branch, expected_head } => {
            return reword_commit(&root, &hash, &message, &branch, &expected_head);
        }
        RepoAction::Fetch => git_with_progress(
            &root,
            &["fetch", "--all", "--progress"],
            cancel_token,
            &mut progress,
        )?,
        RepoAction::Pull => git_with_progress(
            &root,
            &["pull", "--ff-only", "--progress"],
            cancel_token,
            &mut progress,
        )?,
        RepoAction::PullBranch { branch } => {
            pull_branch(&root, &branch, cancel_token, &mut progress)?
        }
        RepoAction::PullMerge => git_with_progress(
            &root,
            &["pull", "--no-rebase", "--no-edit", "--progress"],
            cancel_token,
            &mut progress,
        )?,
        RepoAction::PullRebase => git_with_progress(
            &root,
            &["pull", "--rebase", "--progress"],
            cancel_token,
            &mut progress,
        )?,
        RepoAction::Push => push(&root, cancel_token, &mut progress)?,
        RepoAction::ForcePushWithLease => {
            force_push_with_lease(&root, cancel_token, &mut progress)?
        }
        RepoAction::Checkout { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["switch", &branch])?
        }
        RepoAction::TrackRemoteBranch { remote, branch } => {
            validate_remote(&root, &remote)?;
            validate_branch(&root, &branch)?;
            if branch == "HEAD" {
                return Err("Choose a remote branch, not its HEAD alias".to_string());
            }
            let reference = format!("refs/remotes/{remote}/{branch}");
            git(&root, &["show-ref", "--verify", "--quiet", &reference])?;
            git(&root, &["switch", "--track", &format!("{remote}/{branch}")])?
        }
        RepoAction::CreateBranch { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["switch", "-c", &branch])?
        }
        RepoAction::DeleteBranch { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["branch", "-d", &branch])?
        }
        RepoAction::ForceDeleteBranch { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["branch", "-D", &branch])?
        }
        RepoAction::RenameBranch { branch, new_name } => {
            validate_branch(&root, &branch)?;
            validate_branch(&root, &new_name)?;
            git(&root, &["branch", "-m", &branch, &new_name])?
        }
        RepoAction::PushBranch { remote, branch } => {
            validate_remote(&root, &remote)?;
            validate_branch(&root, &branch)?;
            let reference = format!("refs/heads/{branch}");
            git(&root, &["show-ref", "--verify", "--quiet", &reference])?;
            git_with_progress(
                &root,
                &[
                    "push",
                    "--progress",
                    "--no-follow-tags",
                    &remote,
                    &format!("{reference}:{reference}"),
                ],
                cancel_token,
                &mut progress,
            )?
        }
        RepoAction::DeleteRemoteBranch { remote, branch } => {
            validate_remote(&root, &remote)?;
            validate_branch(&root, &branch)?;
            git_with_progress(
                &root,
                &[
                    "push",
                    "--progress",
                    "--delete",
                    &remote,
                    &format!("refs/heads/{branch}"),
                ],
                cancel_token,
                &mut progress,
            )?
        }
        RepoAction::Stash { message } => git(&root, &["stash", "push", "-u", "-m", &message])?,
        RepoAction::ApplyStash { hash } => restore_stash(&root, &hash, false)?,
        RepoAction::PopStash { hash } => restore_stash(&root, &hash, true)?,
        RepoAction::Merge { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["merge", "--no-edit", &branch])?
        }
        RepoAction::Rebase { branch } => {
            validate_branch(&root, &branch)?;
            git(&root, &["rebase", "--no-autostash", &branch])?
        }
        RepoAction::InteractiveRebase {
            branch,
            onto,
            steps,
        } => interactive_rebase(&root, &branch, &onto, &steps)?,
        RepoAction::AmendNoEdit => {
            if !rebase_edit_pause(&root) {
                return Err("Amend is available at an Edit pause".to_string());
            }
            git(&root, &["commit", "--amend", "--no-edit"])?
        }
        RepoAction::AbortOperation => match operation(&root).as_deref() {
            Some("merge") => git(&root, &["merge", "--abort"])?,
            Some("rebase") => git(&root, &["rebase", "--abort"])?,
            Some("cherry_pick") => git(&root, &["cherry-pick", "--abort"])?,
            Some("revert") => git(&root, &["revert", "--abort"])?,
            _ => return Err("No merge, rebase, cherry-pick, or revert is in progress".to_string()),
        },
        RepoAction::ContinueOperation => match operation(&root).as_deref() {
            Some("merge") => git(&root, &["-c", "core.editor=true", "merge", "--continue"])?,
            Some("rebase") => {
                git_with_env(&root, &["rebase", "--continue"], &[("GIT_EDITOR", "true")])?
            }
            Some("cherry_pick") => git(
                &root,
                &["-c", "core.editor=true", "cherry-pick", "--continue"],
            )?,
            Some("revert") => git(&root, &["-c", "core.editor=true", "revert", "--continue"])?,
            _ => return Err("No merge, rebase, cherry-pick, or revert is in progress".to_string()),
        },
        RepoAction::CherryPick { hash } => {
            if !valid_hash(&hash) {
                return Err("Invalid commit ID".to_string());
            }
            git(&root, &["cherry-pick", &hash])?
        }
        RepoAction::Revert { hash } => {
            if !valid_hash(&hash) {
                return Err("Invalid commit ID".to_string());
            }
            git(&root, &["revert", "--no-edit", &hash])?
        }
        RepoAction::Reset { hash, mode } => {
            if !valid_hash(&hash) {
                return Err("Invalid commit ID".to_string());
            }
            let option = match mode.as_str() {
                "soft" => "--soft",
                "mixed" => "--mixed",
                "hard" => "--hard",
                _ => return Err("Invalid reset mode".to_string()),
            };
            git(&root, &["reset", option, &hash])?
        }
        RepoAction::Detach { hash } => {
            if !valid_hash(&hash) {
                return Err("Invalid commit ID".to_string());
            }
            git(&root, &["switch", "--detach", &hash])?
        }
        RepoAction::CreateTag { name, hash } => {
            validate_tag(&root, &name)?;
            if !valid_hash(&hash) {
                return Err("Invalid commit ID".to_string());
            }
            git(&root, &["tag", &name, &hash])?
        }
        RepoAction::DeleteTag { name } => {
            validate_tag(&root, &name)?;
            git(&root, &["tag", "-d", &name])?
        }
        RepoAction::PushTag { remote, name } => {
            validate_remote(&root, &remote)?;
            validate_tag(&root, &name)?;
            let reference = format!("refs/tags/{name}");
            git(&root, &["show-ref", "--verify", "--quiet", &reference])?;
            git_with_progress(
                &root,
                &[
                    "push",
                    "--progress",
                    &remote,
                    &format!("{reference}:{reference}"),
                ],
                cancel_token,
                &mut progress,
            )?
        }
        RepoAction::DeleteRemoteTag { remote, name } => {
            validate_remote(&root, &remote)?;
            validate_tag(&root, &name)?;
            git_with_progress(
                &root,
                &[
                    "push",
                    "--progress",
                    "--delete",
                    &remote,
                    &format!("refs/tags/{name}"),
                ],
                cancel_token,
                &mut progress,
            )?
        }
        RepoAction::ResolveFile { path, side } => {
            let path = literal_path(&path)?;
            if git(&root, &["ls-files", "-u", "--", &path])?
                .stdout
                .is_empty()
            {
                return Err("This file has no unresolved merge entries".to_string());
            }
            let option = match side.as_str() {
                "ours" => "--ours",
                "theirs" => "--theirs",
                _ => return Err("Invalid conflict side".to_string()),
            };
            git(&root, &["checkout", option, "--", &path])?;
            git(&root, &["add", "--", &path])?
        }
    };
    let stdout = text(&output.stdout);
    let stderr = text(&output.stderr);
    Ok(format!("{}{}", stdout, stderr).trim().to_string())
}

enum HunkAction {
    Stage,
    Unstage,
    Discard,
}

fn apply_hunk(
    repo: &Path,
    file: &str,
    index: usize,
    action: HunkAction,
    expected_diff: &str,
) -> Result<Output, String> {
    let path = literal_path(file)?;
    let diff_args = match action {
        HunkAction::Unstage => vec![
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--",
            path.as_str(),
        ],
        _ => vec![
            "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--", path.as_str(),
        ],
    };
    let patch = git(repo, &diff_args)?.stdout;
    if patch.len() > MAX_DIFF_BYTES {
        return Err("Diff is too large for hunk actions".to_string());
    }
    let patch = text(&patch);
    if expected_diff != patch {
        return Err("Diff changed; reopen the file before applying this hunk".to_string());
    }
    let starts: Vec<usize> = patch
        .match_indices("\n@@")
        .map(|(position, _)| position + 1)
        .collect();
    let start = *starts
        .get(index)
        .ok_or("Hunk no longer exists; refresh the diff")?;
    let end = starts.get(index + 1).copied().unwrap_or(patch.len());
    let selected = format!("{}{}", &patch[..starts[0]], &patch[start..end]);
    let args: &[&str] = match action {
        HunkAction::Stage => &["apply", "--cached", "--unidiff-zero", "-"],
        HunkAction::Unstage => &["apply", "--cached", "--reverse", "--unidiff-zero", "-"],
        HunkAction::Discard => &["apply", "--reverse", "--unidiff-zero", "-"],
    };
    git_with_input(repo, args, selected.as_bytes())
}

#[derive(Clone, Copy)]
enum LineAction {
    Stage,
    Unstage,
    Discard,
}

fn apply_lines(
    repo: &Path,
    file: &str,
    selected: &[usize],
    expected_diff: &str,
    action: LineAction,
) -> Result<Output, String> {
    let path = literal_path(file)?;
    let diff_args = match action {
        LineAction::Unstage => vec![
            "diff",
            "--cached",
            "--no-ext-diff",
            "--no-textconv",
            "--no-color",
            "--",
            path.as_str(),
        ],
        _ => vec![
            "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--", path.as_str(),
        ],
    };
    let output = git(repo, &diff_args)?;
    if output.stdout.len() > MAX_DIFF_BYTES {
        return Err("Diff is too large for line actions".to_string());
    }
    let current_diff = text(&output.stdout);
    if current_diff != expected_diff {
        return Err("Diff changed; reopen the file before applying lines".to_string());
    }
    if current_diff.contains("\\ No newline at end of file") {
        return Err("Use the whole hunk when a file has no final newline".to_string());
    }
    let requested: HashSet<usize> = selected.iter().copied().collect();
    if requested.is_empty() {
        return Err("Select changed lines first".to_string());
    }
    let lines: Vec<&str> = current_diff.split('\n').collect();
    let hunks: Vec<usize> = lines
        .iter()
        .enumerate()
        .filter_map(|(index, line)| line.starts_with("@@ ").then_some(index))
        .collect();
    let first_hunk = *hunks.first().ok_or("This diff has no selectable lines")?;
    if lines[..first_hunk].iter().any(|line| {
        [
            "new file mode",
            "deleted file mode",
            "rename from",
            "rename to",
            "copy from",
            "copy to",
            "old mode",
            "new mode",
        ]
        .iter()
        .any(|prefix| line.starts_with(prefix))
    }) {
        return Err("Use the whole file for this kind of change".to_string());
    }
    let mut patch = lines[..first_hunk].join("\n");
    patch.push('\n');
    let mut used = HashSet::new();
    let reverse = !matches!(action, LineAction::Stage);
    for (number, &start) in hunks.iter().enumerate() {
        let end = hunks.get(number + 1).copied().unwrap_or(lines.len());
        let mut body = String::new();
        let mut has_selected = false;
        for index in start + 1..end {
            let line = lines[index];
            if line.is_empty() && index + 1 == lines.len() {
                continue;
            }
            match line.as_bytes().first() {
                Some(b'+') => {
                    if requested.contains(&index) {
                        body.push_str(line);
                        body.push('\n');
                        used.insert(index);
                        has_selected = true;
                    } else if reverse {
                        body.push(' ');
                        body.push_str(&line[1..]);
                        body.push('\n');
                    }
                }
                Some(b'-') => {
                    if requested.contains(&index) {
                        body.push_str(line);
                        used.insert(index);
                        has_selected = true;
                        body.push('\n');
                    } else if !reverse {
                        body.push(' ');
                        body.push_str(&line[1..]);
                        body.push('\n');
                    }
                }
                Some(b' ') => {
                    body.push_str(line);
                    body.push('\n');
                }
                _ => return Err("Cannot stage lines from this diff format".to_string()),
            }
        }
        if has_selected {
            patch.push_str(lines[start]);
            patch.push('\n');
            patch.push_str(&body);
        }
    }
    if used.len() != requested.len() {
        return Err("Select only added or deleted lines".to_string());
    }
    let apply_args: &[&str] = match action {
        LineAction::Stage => &["apply", "--cached", "--recount", "--unidiff-zero", "-"],
        LineAction::Unstage => &[
            "apply",
            "--cached",
            "--reverse",
            "--recount",
            "--unidiff-zero",
            "-",
        ],
        LineAction::Discard => &["apply", "--reverse", "--recount", "--unidiff-zero", "-"],
    };
    git_with_input(repo, apply_args, patch.as_bytes())
}

fn pull_branch(
    repo: &Path,
    branch_name: &str,
    cancel_token: Option<&str>,
    progress: &mut impl FnMut(&str),
) -> Result<Output, String> {
    validate_branch(repo, branch_name)?;
    let reference = format!("refs/heads/{branch_name}");
    git(repo, &["show-ref", "--verify", "--quiet", &reference])
        .map_err(|_| format!("Local branch {branch_name} no longer exists"))?;
    if branch(repo) == branch_name {
        return git_with_progress(
            repo,
            &["pull", "--ff-only", "--progress"],
            cancel_token,
            progress,
        );
    }
    let upstream_error = || format!("Set an upstream for {branch_name} before pulling it");
    let remote = git(
        repo,
        &["config", "--get", &format!("branch.{branch_name}.remote")],
    )
    .map(|output| text(&output.stdout).trim().to_string())
    .map_err(|_| upstream_error())?;
    if remote != "." {
        validate_remote(repo, &remote)?;
    }
    let upstream = git(
        repo,
        &[
            "config",
            "--get-all",
            &format!("branch.{branch_name}.merge"),
        ],
    )
    .map(|output| text(&output.stdout).trim().to_string())
    .map_err(|_| upstream_error())?;
    if upstream.lines().count() != 1 || !upstream.starts_with("refs/heads/") {
        return Err(format!("Choose one upstream branch for {branch_name}"));
    }
    git(repo, &["check-ref-format", &upstream])?;
    // No '+' or --update-head-ok: Git rejects divergence and branches checked out in any worktree.
    git_with_progress(
        repo,
        &[
            "fetch",
            "--progress",
            "--no-tags",
            &remote,
            &format!("{upstream}:{reference}"),
        ],
        cancel_token,
        progress,
    )
}

fn force_push_with_lease(
    repo: &Path,
    cancel_token: Option<&str>,
    progress: &mut impl FnMut(&str),
) -> Result<Output, String> {
    let branch = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map(|output| text(&output.stdout).trim().to_string())
        .map_err(|_| "Select a branch before pushing".to_string())?;
    let upstream_error = || "Set an upstream branch before force pushing with lease".to_string();
    let remote = git(
        repo,
        &["config", "--get", &format!("branch.{branch}.remote")],
    )
    .map(|output| text(&output.stdout).trim().to_string())
    .map_err(|_| upstream_error())?;
    let target = git(
        repo,
        &["config", "--get", &format!("branch.{branch}.merge")],
    )
    .map(|output| text(&output.stdout).trim().to_string())
    .map_err(|_| upstream_error())?;
    if remote.is_empty()
        || remote == "."
        || remote.starts_with('-')
        || !target.starts_with("refs/heads/")
        || target == "refs/heads/"
    {
        return Err(upstream_error());
    }
    git_with_progress(
        repo,
        &[
            "push",
            "--force-with-lease",
            "--no-follow-tags",
            "--progress",
            &remote,
            &format!("HEAD:{target}"),
        ],
        cancel_token,
        progress,
    )
}

fn push(
    repo: &Path,
    cancel_token: Option<&str>,
    progress: &mut impl FnMut(&str),
) -> Result<Output, String> {
    let branch = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .map(|output| text(&output.stdout).trim().to_string())
        .map_err(|_| "Select a branch before pushing".to_string())?;
    validate_branch(repo, &branch)?;
    let remotes = remote_names(repo)?;
    let configured = git(
        repo,
        &["config", "--get", &format!("branch.{branch}.remote")],
    )
    .ok()
    .map(|output| text(&output.stdout).trim().to_string())
    .unwrap_or_default();
    let remote = if remotes.iter().any(|name| name == &configured) {
        configured.as_str()
    } else if remotes.iter().any(|name| name == "origin") {
        "origin"
    } else if remotes.len() == 1 {
        remotes[0].as_str()
    } else {
        return Err("Choose one remote for this branch with 'git branch --set-upstream-to', or add an origin remote".to_string());
    };
    if remote.starts_with('-') {
        return Err("Invalid remote name".to_string());
    }
    let merge = git(
        repo,
        &["config", "--get", &format!("branch.{branch}.merge")],
    )
    .ok()
    .map(|output| text(&output.stdout).trim().to_string())
    .unwrap_or_default();
    let has_upstream = remote == configured
        && merge.starts_with("refs/heads/")
        && merge.len() > "refs/heads/".len();
    let target = if has_upstream {
        merge
    } else {
        format!("refs/heads/{branch}")
    };
    let refspec = format!("HEAD:{target}");
    if has_upstream {
        git_with_progress(
            repo,
            &["push", "--progress", "--no-follow-tags", remote, &refspec],
            cancel_token,
            progress,
        )
    } else {
        git_with_progress(
            repo,
            &[
                "push",
                "--set-upstream",
                "--progress",
                "--no-follow-tags",
                remote,
                &refspec,
            ],
            cancel_token,
            progress,
        )
    }
}

fn restore_stash(repo: &Path, hash: &str, pop: bool) -> Result<Output, String> {
    if !valid_hash(hash) {
        return Err("Invalid stash hash".to_string());
    }
    let list = git(repo, &["stash", "list", "--format=%gd%x00%H%x1e"])?;
    let stash = list
        .stdout
        .split(|byte| *byte == 0x1e)
        .find_map(|record| {
            let mut fields = record.trim_ascii().split(|byte| *byte == 0);
            let name = fields.next()?;
            let target = fields.next()?;
            (target == hash.as_bytes()).then(|| text(name))
        })
        .ok_or("Stash no longer exists; refresh the repository")?;
    git(repo, &["stash", if pop { "pop" } else { "apply" }, &stash])
}

fn git_with_input(repo: &Path, args: &[&str], input: &[u8]) -> Result<Output, String> {
    let mut command = Command::new("git");
    hide_console(&mut command);
    let mut child = command
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| error.to_string())?;
    child
        .stdin
        .take()
        .ok_or("Git stdin unavailable")?
        .write_all(input)
        .map_err(|error| error.to_string())?;
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        Ok(output)
    } else {
        Err(text(&output.stderr).trim().to_string())
    }
}

fn unstage_files(root: &Path, paths: &[String]) -> Result<Output, String> {
    if head(root).is_none() {
        return git_for_paths(root, &["rm", "--cached", "--quiet"], paths);
    }
    let mut expanded = paths.to_vec();
    // Status represents a staged rename by its destination; restore both index entries.
    for entry in status(root)? {
        if entry.index == "R" && paths.contains(&entry.path) {
            if let Some(original) = entry.original_path {
                if !expanded.contains(&original) {
                    expanded.push(original);
                }
            }
        }
    }
    git_for_paths(root, &["restore", "--staged"], &expanded)
}

/// Runs `git <args> -- <paths>` in chunks so long file lists stay under Windows' command-line limit.
fn git_for_paths(root: &Path, args: &[&str], paths: &[String]) -> Result<Output, String> {
    if paths.is_empty() {
        return Err("No files selected".to_string());
    }
    let literals = paths
        .iter()
        .map(|path| literal_path(path))
        .collect::<Result<Vec<_>, _>>()?;
    let mut last = None;
    for chunk in literals.chunks(100) {
        let mut command: Vec<&str> = args.to_vec();
        command.push("--");
        command.extend(chunk.iter().map(String::as_str));
        last = Some(git(root, &command)?);
    }
    last.ok_or_else(|| "No files selected".to_string())
}

/// Deletes the given files after Git confirms every one of them is untracked and inside the repository.
fn delete_untracked(root: &Path, paths: &[String]) -> Result<Output, String> {
    if paths.is_empty() {
        return Err("No files selected".to_string());
    }
    let mut untracked: HashSet<String> = HashSet::new();
    for chunk in paths.chunks(100) {
        let output = git_for_paths(
            root,
            &["ls-files", "--others", "--exclude-standard", "-z"],
            chunk,
        )?;
        untracked.extend(
            output
                .stdout
                .split(|byte| *byte == 0)
                .filter(|path| !path.is_empty())
                .map(text),
        );
    }
    for path in paths {
        if !untracked.contains(path) {
            return Err(format!("{path} is not an untracked file"));
        }
        let file = root.join(path);
        let parent = file
            .parent()
            .and_then(|parent| parent.canonicalize().ok())
            .ok_or("File is outside the repository")?;
        if !parent.starts_with(root) {
            return Err("File is outside the repository".to_string());
        }
        std::fs::remove_file(&file).map_err(|error| format!("Could not delete {path}: {error}"))?;
    }
    Ok(Output {
        status: std::process::ExitStatus::default(),
        stdout: format!(
            "Deleted {} untracked file{}",
            paths.len(),
            if paths.len() == 1 { "" } else { "s" }
        )
        .into_bytes(),
        stderr: Vec::new(),
    })
}

fn literal_path(path: &str) -> Result<String, String> {
    if path.is_empty()
        || !Path::new(path)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
    {
        return Err("Invalid file path".to_string());
    }
    Ok(format!(":(literal){path}"))
}

fn validate_branch(repo: &Path, branch: &str) -> Result<(), String> {
    if branch.is_empty() || branch.starts_with('-') {
        return Err("Invalid branch name".to_string());
    }
    git(repo, &["check-ref-format", "--branch", branch]).map(|_| ())
}

fn validate_tag(repo: &Path, name: &str) -> Result<(), String> {
    if name.is_empty() || name.starts_with('-') {
        return Err("Invalid tag name".to_string());
    }
    git(repo, &["check-ref-format", &format!("refs/tags/{name}")]).map(|_| ())
}

fn remote_names(repo: &Path) -> Result<Vec<String>, String> {
    Ok(text(&git(repo, &["remote"])?.stdout)
        .lines()
        .map(str::to_string)
        .collect())
}

fn validate_remote(repo: &Path, remote: &str) -> Result<(), String> {
    if remote.is_empty()
        || remote.starts_with('-')
        || !remote_names(repo)?.iter().any(|name| name == remote)
    {
        return Err("Choose a configured remote".to_string());
    }
    Ok(())
}

#[cfg(test)]
mod worktree_listing_tests {
    use super::{badge_scan, parse_worktrees};
    use std::sync::Arc;

    #[test]
    fn only_overlapping_startup_badge_scans_for_the_same_repository_and_base_are_shared() {
        let first = badge_scan("app/.git", "abc", true);
        let second = badge_scan("app/.git", "abc", true);
        assert!(Arc::ptr_eq(&first, &second));
        assert!(!Arc::ptr_eq(&first, &badge_scan("clone/.git", "abc", true)));
        assert!(!Arc::ptr_eq(&first, &badge_scan("app/.git", "def", true)));
        let refresh = badge_scan("app/.git", "abc", false);
        assert!(!Arc::ptr_eq(&first, &refresh));
        assert!(!Arc::ptr_eq(&refresh, &badge_scan("app/.git", "abc", false)));
        // The refresh sees a clean checkout after discard. The older scan finishes last.
        refresh.set([("topic".into(), "abc".into())].into()).unwrap();
        first.set(Default::default()).unwrap();
        assert_eq!(refresh.get().unwrap()["topic"], "abc");
        assert!(second.get().unwrap().is_empty());
        assert!(!Arc::ptr_eq(&first, &badge_scan("app/.git", "abc", true)));
    }

    #[test]
    fn legacy_paths_preserve_spaces_and_decode_git_quoting() {
        let rows = "worktree /missing/repo with spaces é\nHEAD abc\nbranch refs/heads/main\n\nworktree \"/missing/linked \\303\\251\\t\\n\"\nHEAD def\ndetached\nprunable old checkout\n\n";
        let trees = parse_worktrees(rows, '\n').unwrap();
        assert_eq!(trees.len(), 2);
        assert!(trees[0].path.ends_with("repo with spaces é"));
        assert!(trees[1].path.ends_with("linked é\t\n"));
        assert_eq!(trees[1].branch, "Detached HEAD");
        assert!(trees[1].prunable);
    }

    #[test]
    fn nul_paths_keep_embedded_newlines_without_unquoting() {
        let trees = parse_worktrees("worktree /missing/a\nb\0HEAD abc\0branch refs/heads/topic\0\0", '\0').unwrap();
        assert_eq!(trees.len(), 1);
        assert!(trees[0].path.ends_with("a\nb"));
        assert_eq!(trees[0].branch, "topic");
    }
}
