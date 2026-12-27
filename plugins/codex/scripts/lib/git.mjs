// Modified from openai/codex-plugin-cc for codex-plugin-claude.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { formatCommandFailure, runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_TOTAL_UNTRACKED_INLINE_FILES = 20;
const MAX_TOTAL_UNTRACKED_INLINE_BYTES = 128 * 1024;
const DEFAULT_INLINE_DIFF_MAX_FILES = 2;
const DEFAULT_INLINE_DIFF_MAX_BYTES = 256 * 1024;
const UNTRUSTED_GIT_CONFIG_FLAGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "log.showSignature=false",
  "-c",
  "diff.external="
];
const DEFAULT_GIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const FILTER_CONFIG_NAME_PATTERN = /^filter\.(.+)\.(?:clean|smudge|process)$/i;
const FILTER_DRIVER_FORBIDDEN_CHARS = /[\0\r\n]/;

/** Builds env GIT_CONFIG_* overrides disabling repo-local filter drivers while keeping trusted global/system filters. */
function buildGitFilterDisableEnv(cwd, baseEnv) {
  const effectiveEnv = baseEnv ?? process.env;
  let hasScope = true;
  let result = runCommand(
    "git",
    ["config", "--show-scope", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
    { cwd, env: effectiveEnv, maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES, shell: false }
  );
  if (result.status !== 0 && /unknown option|usage:/i.test(result.stderr ?? "")) {
    hasScope = false;
    result = runCommand(
      "git",
      ["config", "--local", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"],
      { cwd, env: effectiveEnv, maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES, shell: false }
    );
  }
  if (result.error || result.status !== 0 || !result.stdout) {
    return baseEnv;
  }

  const drivers = new Set();
  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    let keyName = trimmed;
    if (hasScope) {
      const scopeMatch = /^(\S+)\s+(.+)$/.exec(trimmed);
      if (!scopeMatch) {
        continue;
      }
      const scope = scopeMatch[1].toLowerCase();
      if (scope === "global" || scope === "system") {
        continue;
      }
      keyName = scopeMatch[2].trim();
    }
    const match = FILTER_CONFIG_NAME_PATTERN.exec(keyName);
    const driver = match?.[1] ?? "";
    if (!driver) {
      continue;
    }
    if (FILTER_DRIVER_FORBIDDEN_CHARS.test(driver)) {
      throw new Error("Refusing to run Git with unsupported local filter driver name.");
    }
    drivers.add(driver);
  }

  if (drivers.size === 0) {
    return baseEnv;
  }

  const env = { ...effectiveEnv };
  const rawCount = env.GIT_CONFIG_COUNT;
  let count = 0;
  if (rawCount !== undefined && String(rawCount).trim() !== "") {
    const parsedCount = Number.parseInt(String(rawCount).trim(), 10);
    if (!Number.isInteger(parsedCount) || parsedCount < 0) {
      throw new Error(`Invalid GIT_CONFIG_COUNT value: ${rawCount}`);
    }
    count = parsedCount;
  }

  for (const driver of drivers) {
    const entries = [
      [`filter.${driver}.clean`, ""],
      [`filter.${driver}.smudge`, ""],
      [`filter.${driver}.process`, ""],
      [`filter.${driver}.required`, "false"]
    ];
    for (const [key, value] of entries) {
      env[`GIT_CONFIG_KEY_${count}`] = key;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count += 1;
    }
  }
  env.GIT_CONFIG_COUNT = String(count);
  return env;
}

/** Resolves hardened Git CLI flags and environment overrides for the requested subcommand. */
function buildGitInvocation(cwd, args, options = {}) {
  const subcommand = args[0];
  const needsFilterHardening = subcommand === "diff" || subcommand === "status";
  const env = needsFilterHardening ? buildGitFilterDisableEnv(cwd, options.env) : options.env;
  return {
    args: [...UNTRUSTED_GIT_CONFIG_FLAGS, ...args],
    options: {
      cwd,
      maxBuffer: DEFAULT_GIT_MAX_BUFFER_BYTES,
      ...options,
      ...(env !== undefined ? { env } : {}),
      shell: false
    }
  };
}

/** Runs Git via trusted executable resolution without repo-local fsmonitor, untrackedCache, signatures, or local filters. */
function git(cwd, args, options = {}) {
  const invocation = buildGitInvocation(cwd, args, options);
  return runCommand("git", invocation.args, invocation.options);
}

/** Runs Git via trusted executable resolution and throws on spawn errors or non-zero exit status. */
function gitChecked(cwd, args, options = {}) {
  const invocation = buildGitInvocation(cwd, args, options);
  return runCommandChecked("git", invocation.args, invocation.options);
}

function listUniqueFiles(...groups) {
  return [...new Set(groups.flat().filter(Boolean))].sort();
}

function normalizeMaxInlineFiles(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_FILES;
  }
  return Math.floor(parsed);
}

function normalizeMaxInlineDiffBytes(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_INLINE_DIFF_MAX_BYTES;
  }
  return Math.floor(parsed);
}

function measureGitOutputBytes(cwd, args, maxBytes) {
  const result = git(cwd, args, { maxBuffer: maxBytes + 1 });
  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOBUFS") {
    return maxBytes + 1;
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(result));
  }
  return Buffer.byteLength(result.stdout, "utf8");
}

function measureCombinedGitOutputBytes(cwd, argSets, maxBytes) {
  let totalBytes = 0;
  for (const args of argSets) {
    const remainingBytes = maxBytes - totalBytes;
    if (remainingBytes < 0) {
      return maxBytes + 1;
    }
    totalBytes += measureGitOutputBytes(cwd, args, remainingBytes);
    if (totalBytes > maxBytes) {
      return totalBytes;
    }
  }
  return totalBytes;
}

function buildBranchComparison(cwd, baseRef) {
  if (typeof baseRef !== "string" || !baseRef.trim() || baseRef.trim().startsWith("-")) {
    throw new Error(`Invalid Git base reference: ${String(baseRef)}`);
  }
  const trimmedBase = baseRef.trim();
  const resolvedBase = gitChecked(cwd, ["rev-parse", "--verify", "--end-of-options", `${trimmedBase}^{commit}`]).stdout.trim();
  const mergeBase = gitChecked(cwd, ["merge-base", "HEAD", resolvedBase]).stdout.trim();
  return {
    mergeBase,
    commitRange: `${mergeBase}..HEAD`,
    reviewRange: `${trimmedBase}...HEAD`
  };
}

/** Validates that the workspace directory exists inside a Git repository and returns its top-level root. */
export function ensureGitRepository(cwd) {
  if (!cwd || typeof cwd !== "string") {
    throw new Error("Workspace directory path must be a non-empty string.");
  }
  try {
    if (!fs.statSync(cwd).isDirectory()) {
      throw new Error(`Workspace directory does not exist: ${cwd}`);
    }
  } catch (error) {
    const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code && code !== "ENOENT" && code !== "ENOTDIR") {
      throw error;
    }
    throw new Error(`Workspace directory does not exist: ${cwd}`);
  }

  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  const errorCode = result.error && "code" in result.error ? result.error.code : null;
  if (errorCode === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

export function getRepoRoot(cwd) {
  return gitChecked(cwd, ["rev-parse", "--show-toplevel"]).stdout.trim();
}

export function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      const candidateBranch = remoteHead.replace("refs/remotes/origin/", "");
      const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidateBranch}`]);
      if (local.status === 0) {
        return candidateBranch;
      }
      const remote = git(cwd, ["show-ref", "--verify", "--quiet", remoteHead]);
      if (remote.status === 0) {
        return `origin/${candidateBranch}`;
      }
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

export function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

const INDEX_CHUNK_BYTES = 64 * 1024;

/** Retry oversized index listings through a private file, preserving NUL records across reads. */
function* indexEntries(cwd, env) {
  const args = ["ls-files", "--stage", "-z"];
  const result = git(cwd, args, { env });
  if (/** @type {NodeJS.ErrnoException | undefined} */ (result.error)?.code !== "ENOBUFS") {
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(formatCommandFailure(result));
    yield* result.stdout.split("\0");
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-index-"));
  const file = path.join(dir, "entries");
  try {
    const fd = fs.openSync(file, "wx+", 0o600);
    try {
      gitChecked(cwd, args, { env, stdio: ["ignore", fd, "pipe"] });
      const chunk = Buffer.allocUnsafe(INDEX_CHUNK_BYTES);
      let position = 0;
      let pending = Buffer.alloc(0);
      while (true) {
        const size = fs.readSync(fd, chunk, 0, chunk.length, position);
        if (!size) break;
        position += size;
        const bytes = Buffer.concat([pending, chunk.subarray(0, size)]);
        const end = bytes.lastIndexOf(0);
        if (end >= 0) yield* bytes.toString("utf8", 0, end).split("\0");
        pending = bytes.subarray(end + 1);
      }
      if (pending.length) throw new Error("Incomplete Git index listing.");
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Inspect each initialized gitlink separately so its own local filters are disabled.
function dirtySubmodules(root) {
  const dirty = [];
  const pending = [fs.realpathSync(root)];
  const canonicalRoot = pending[0];
  const childEnv = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) {
    delete childEnv[key];
  }

  while (pending.length) {
    const cwd = pending.pop();
    const env = cwd === canonicalRoot ? process.env : childEnv;
    for (const entry of indexEntries(cwd, env)) {
      const match = /^160000 [a-f0-9]+ 0\t([\s\S]+)$/.exec(entry);
      if (!match) continue;
      const child = path.resolve(cwd, match[1]);
      if (!fs.existsSync(path.join(child, ".git")) || fs.realpathSync(child) !== child) continue;
      const status = gitChecked(child, [
        "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=dirty"
      ], { env: childEnv });
      if (status.stdout) dirty.push(path.relative(canonicalRoot, child).split(path.sep).join("/"));
      pending.push(child);
    }
  }
  return dirty;
}

export function getWorkingTreeState(cwd) {
  const staged = gitChecked(cwd, ["diff", "--cached", "--name-only", "--no-textconv", "-z"]).stdout.split("\0").filter(Boolean);
  const submodules = dirtySubmodules(cwd);
  const unstagedPaths = gitChecked(cwd, ["diff", "--name-only", "--no-textconv", "--ignore-submodules=dirty", "-z"]).stdout.split("\0").filter(Boolean);
  const unstaged = listUniqueFiles(unstagedPaths, submodules);
  const untracked = gitChecked(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).stdout.split("\0").filter(Boolean);

  return {
    staged,
    submodules,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

/** Resolves the repository root and selects the working-tree or branch review target. */
export function resolveReviewTarget(cwd, options = {}) {
  const repoRoot = ensureGitRepository(cwd);

  const requestedScope = options.scope ?? "auto";
  const rawBase = options.base ?? null;
  if (rawBase !== null && (typeof rawBase !== "string" || !rawBase.trim() || rawBase.trim().startsWith("-"))) {
    throw new Error(`Invalid Git base reference: ${String(rawBase)}`);
  }
  const baseRef = rawBase === null ? null : rawBase.trim();
  const supportedScopes = new Set(["auto", "working-tree", "branch"]);

  if (baseRef) {
    return {
      mode: "branch",
      label: `branch diff against ${baseRef}`,
      baseRef,
      explicit: true
    };
  }

  if (requestedScope === "working-tree") {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: true
    };
  }

  if (!supportedScopes.has(requestedScope)) {
    throw new Error(
      `Unsupported review scope "${requestedScope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  if (requestedScope === "branch") {
    const detectedBase = detectDefaultBranch(repoRoot);
    return {
      mode: "branch",
      label: `branch diff against ${detectedBase}`,
      baseRef: detectedBase,
      explicit: true
    };
  }

  const state = getWorkingTreeState(repoRoot);
  if (state.isDirty) {
    return {
      mode: "working-tree",
      label: "working tree diff",
      explicit: false
    };
  }

  const detectedBase = detectDefaultBranch(repoRoot);
  return {
    mode: "branch",
    label: `branch diff against ${detectedBase}`,
    baseRef: detectedBase,
    explicit: false
  };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trim() ? body.trim() : "(none)", ""].join("\n");
}

/** Safely reads an untracked regular text file without following symlinks, blocking on FIFOs, or exceeding MAX_UNTRACKED_BYTES. */
function formatUntrackedFile(cwd, relativePath) {
  const absolutePath = path.join(cwd, relativePath);
  const noFollowFlag = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlockFlag = fs.constants.O_NONBLOCK ?? 0;

  if (!noFollowFlag) {
    try {
      const lstat = fs.lstatSync(absolutePath);
      if (lstat.isSymbolicLink()) {
        return {
          entry: fs.existsSync(absolutePath)
            ? `### ${relativePath}\n(skipped: symlink not followed)`
            : `### ${relativePath}\n(skipped: broken symlink or unreadable file)`,
          inlined: false,
          bytes: 0
        };
      }
      if (lstat.isDirectory()) {
        return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
      }
      if (!lstat.isFile()) {
        return { entry: `### ${relativePath}\n(skipped: non-regular file)`, inlined: false, bytes: 0 };
      }
    } catch {
      return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
    }
  }

  let fd = null;
  try {
    fd = fs.openSync(absolutePath, fs.constants.O_RDONLY | noFollowFlag | nonBlockFlag);
  } catch (error) {
    const code = error && /** @type {NodeJS.ErrnoException} */ (error).code;
    if (code === "EISDIR") {
      return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
    }
    if (code === "ELOOP") {
      return {
        entry: fs.existsSync(absolutePath)
          ? `### ${relativePath}\n(skipped: symlink not followed)`
          : `### ${relativePath}\n(skipped: broken symlink or unreadable file)`,
        inlined: false,
        bytes: 0
      };
    }
    return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
  }

  let buffer;
  try {
    const stats = fs.fstatSync(fd);
    if (stats.isDirectory()) {
      return { entry: `### ${relativePath}\n(skipped: directory)`, inlined: false, bytes: 0 };
    }
    if (!stats.isFile()) {
      return { entry: `### ${relativePath}\n(skipped: non-regular file)`, inlined: false, bytes: 0 };
    }
    if (stats.size > MAX_UNTRACKED_BYTES) {
      return {
        entry: `### ${relativePath}\n(skipped: ${stats.size} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`,
        inlined: false,
        bytes: 0
      };
    }

    const readBuffer = Buffer.allocUnsafe(MAX_UNTRACKED_BYTES + 1);
    let totalRead = 0;
    while (totalRead < readBuffer.length) {
      const chunkRead = fs.readSync(fd, readBuffer, totalRead, readBuffer.length - totalRead, null);
      if (chunkRead === 0) {
        break;
      }
      totalRead += chunkRead;
    }
    if (totalRead > MAX_UNTRACKED_BYTES) {
      return {
        entry: `### ${relativePath}\n(skipped: ${totalRead} bytes exceeds ${MAX_UNTRACKED_BYTES} byte limit)`,
        inlined: false,
        bytes: 0
      };
    }
    buffer = readBuffer.subarray(0, totalRead);
  } catch {
    return { entry: `### ${relativePath}\n(skipped: broken symlink or unreadable file)`, inlined: false, bytes: 0 };
  } finally {
    fs.closeSync(fd);
  }

  if (!isProbablyText(buffer)) {
    return { entry: `### ${relativePath}\n(skipped: binary file)`, inlined: false, bytes: 0 };
  }

  return {
    entry: [`### ${relativePath}`, "```", buffer.toString("utf8").trimEnd(), "```"].join("\n"),
    inlined: true,
    bytes: buffer.length
  };
}

/** Formats untracked text files up to aggregate file-count and byte budgets. */
function formatUntrackedFilesSection(cwd, untrackedFiles) {
  const entries = [];
  let inlinedFiles = 0;
  let totalInlinedBytes = 0;

  for (const file of untrackedFiles) {
    if (inlinedFiles >= MAX_TOTAL_UNTRACKED_INLINE_FILES || totalInlinedBytes >= MAX_TOTAL_UNTRACKED_INLINE_BYTES) {
      entries.push(
        `### ${file}\n(skipped: omitted after reaching untracked inline limit (${MAX_TOTAL_UNTRACKED_INLINE_FILES} files / ${MAX_TOTAL_UNTRACKED_INLINE_BYTES} bytes))`
      );
      continue;
    }

    const formatted = formatUntrackedFile(cwd, file);
    if (formatted.inlined && totalInlinedBytes + formatted.bytes > MAX_TOTAL_UNTRACKED_INLINE_BYTES) {
      entries.push(
        `### ${file}\n(skipped: omitted because including ${formatted.bytes} bytes would exceed ${MAX_TOTAL_UNTRACKED_INLINE_BYTES} byte untracked limit)`
      );
      continue;
    }

    if (formatted.inlined) {
      inlinedFiles += 1;
      totalInlinedBytes += formatted.bytes;
    }
    entries.push(formatted.entry);
  }

  return entries.join("\n\n");
}

function collectWorkingTreeContext(cwd, state, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all", "--ignore-submodules=dirty"]).stdout.trim();
  const changedFiles = listUniqueFiles(state.staged, state.unstaged, state.untracked);
  const untrackedBody = formatUntrackedFilesSection(cwd, state.untracked);

  let parts;
  if (includeDiff) {
    const stagedDiff = gitChecked(cwd, [
      "diff",
      "--cached",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      "--ignore-submodules=dirty"
    ]).stdout;
    const unstagedDiff = gitChecked(cwd, [
      "diff",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
      "--submodule=short",
      "--ignore-submodules=dirty"
    ]).stdout;
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff", stagedDiff),
      formatSection("Unstaged Diff", unstagedDiff),
      formatSection("Untracked Files", untrackedBody)
    ];
  } else {
    const stagedStat = gitChecked(cwd, [
      "diff",
      "--shortstat",
      "--cached",
      "--no-textconv",
      "--ignore-submodules=dirty"
    ]).stdout.trim();
    const unstagedStat = gitChecked(cwd, [
      "diff",
      "--shortstat",
      "--no-textconv",
      "--ignore-submodules=dirty"
    ]).stdout.trim();
    parts = [
      formatSection("Git Status", status),
      formatSection("Staged Diff Stat", stagedStat),
      formatSection("Unstaged Diff Stat", unstagedStat),
      formatSection("Changed Files", changedFiles.join("\n")),
      formatSection("Untracked Files", untrackedBody)
    ];
  }

  if (state.submodules.length) {
    parts.push(formatSection("Dirty Submodules", state.submodules.map((name) => JSON.stringify(name)).join("\n")));
  }
  return {
    mode: "working-tree",
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: parts.join("\n"),
    changedFiles
  };
}

function collectBranchContext(cwd, baseRef, options = {}) {
  const includeDiff = options.includeDiff !== false;
  const comparison = options.comparison ?? buildBranchComparison(cwd, baseRef);
  const currentBranch = getCurrentBranch(cwd);
  const changedFiles = gitChecked(cwd, ["diff", "--name-only", "--no-textconv", "-z", comparison.commitRange]).stdout.split("\0").filter(Boolean);
  const logOutput = gitChecked(cwd, ["log", "--no-show-signature", "--oneline", "--decorate", comparison.commitRange]).stdout.trim();
  const diffStat = gitChecked(cwd, ["diff", "--stat", "--no-textconv", comparison.commitRange]).stdout.trim();

  return {
    mode: "branch",
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${comparison.mergeBase}.`,
    content: includeDiff
      ? [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection(
            "Branch Diff",
            gitChecked(cwd, ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=diff", comparison.commitRange]).stdout
          )
        ].join("\n")
      : [
          formatSection("Commit Log", logOutput),
          formatSection("Diff Stat", diffStat),
          formatSection("Changed Files", changedFiles.join("\n"))
        ].join("\n"),
    changedFiles,
    comparison
  };
}

function buildAdversarialCollectionGuidance(options = {}) {
  if (options.includeDiff !== false) {
    return "Use the repository context below as primary evidence.";
  }

  return "The repository context below is a lightweight summary. Inspect the target diff yourself with read-only git commands before finalizing findings.";
}

export function collectReviewContext(cwd, target, options = {}) {
  const repoRoot = getRepoRoot(cwd);
  const currentBranch = getCurrentBranch(repoRoot);
  const maxInlineFiles = normalizeMaxInlineFiles(options.maxInlineFiles);
  const maxInlineDiffBytes = normalizeMaxInlineDiffBytes(options.maxInlineDiffBytes);
  let details;
  let includeDiff;
  let diffBytes;
  let submoduleGuidance = "";

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    if (state.submodules.length) {
      submoduleGuidance = " Inspect changes inside the listed dirty submodules with read-only Git commands. The parent diff only shows gitlinks.";
    }
    diffBytes = measureCombinedGitOutputBytes(
      repoRoot,
      [
        ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"],
        ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=short", "--ignore-submodules=dirty"]
      ],
      maxInlineDiffBytes
    );
    includeDiff =
      options.includeDiff ??
      (listUniqueFiles(state.staged, state.unstaged, state.untracked).length <= maxInlineFiles &&
        diffBytes <= maxInlineDiffBytes);
    details = collectWorkingTreeContext(repoRoot, state, { includeDiff });
    if (!includeDiff || /^[+-]Subproject commit [a-f0-9]+/m.test(details.content)) {
      submoduleGuidance += " For each changed gitlink, inspect the diff between the old and new submodule commits using read-only Git commands. If the commits are unavailable locally, report that limitation.";
    }
  } else {
    const comparison = buildBranchComparison(repoRoot, target.baseRef);
    const fileCount = gitChecked(repoRoot, ["diff", "--name-only", "--no-textconv", "-z", comparison.commitRange]).stdout.split("\0").filter(Boolean).length;
    diffBytes = measureGitOutputBytes(
      repoRoot,
      ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--submodule=diff", comparison.commitRange],
      maxInlineDiffBytes
    );
    includeDiff = options.includeDiff ?? (fileCount <= maxInlineFiles && diffBytes <= maxInlineDiffBytes);
    details = collectBranchContext(repoRoot, target.baseRef, { includeDiff, comparison });
  }

  return {
    cwd: repoRoot,
    repoRoot,
    branch: currentBranch,
    target,
    fileCount: details.changedFiles.length,
    diffBytes,
    inputMode: includeDiff ? "inline-diff" : "self-collect",
    collectionGuidance: buildAdversarialCollectionGuidance({ includeDiff }) + submoduleGuidance,
    ...details
  };
}
