// SPDX-License-Identifier: MPL-2.0
// Host-local Git repository source manager: shallow-fetches tracked branches into an
// isolated bare cache (`<home>/sources/<id>`), validates only `rules/*.md` and
// `skills/*/SKILL.md` (+ sibling text files), keeps last-good entries live on error,
// and publishes synced sources to Tet home over a scoped `import` guidance route.
import { execFile as execFileCb } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  LibraryValidationError,
  normalizeSubpath,
  parseGitCommitTree,
} from "./library-parser.mjs";
import { DEFAULT_SPACE } from "./library-store.mjs";
import { fail } from "./seszat.mjs";

const execFile = promisify(execFileCb);

export const DEFAULT_POLL_INTERVAL_MS = 5 * 60 * 1000;
const GIT_TIMEOUT_MS = 30_000;
const MAX_GIT_SOURCES = 16;
const SCP_SSH_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/@~+-]+$/;

export function validateRepoUrl(raw, { allowFileUrls = false } = {}) {
  if (typeof raw !== "string") fail(400, "Enter a Git repository URL.");
  const url = raw.trim();
  if (!url || url.length > 1024 || /[\s\0\r\n]/.test(url)) {
    fail(400, "Enter a valid Git repository URL.");
  }
  if (url.startsWith("-")) {
    fail(400, "Git repository URL cannot start with '-'.");
  }
  if (/^(ext|fd|git)::/i.test(url)) {
    fail(400, "Unsupported Git transport protocol.");
  }
  if (url.includes("://")) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      fail(400, "Enter a valid Git repository URL.");
    }
    if (parsed.protocol === "https:") {
      if (parsed.username || parsed.password) {
        fail(400, "Remove username or password from the Git URL. Use your local Git credentials instead.");
      }
      if (parsed.search || parsed.hash) {
        fail(400, "Remove query parameters or fragments from the Git URL.");
      }
      if (!parsed.hostname) fail(400, "Enter a valid HTTPS Git repository URL.");
      return url;
    }
    if (parsed.protocol === "ssh:") {
      if (parsed.password) {
        fail(400, "Remove password from the SSH Git URL.");
      }
      if (parsed.search || parsed.hash) {
        fail(400, "Remove query parameters or fragments from the SSH Git URL.");
      }
      if (!parsed.hostname) fail(400, "Enter a valid SSH Git repository URL.");
      return url;
    }
    if (allowFileUrls && parsed.protocol === "file:") {
      if (!parsed.pathname || parsed.pathname === "/") {
        fail(400, "Enter a valid file:// Git repository URL.");
      }
      return url;
    }
    fail(400, "Only HTTPS and SSH Git repository URLs are supported.");
  }
  if (SCP_SSH_RE.test(url)) {
    return url;
  }
  fail(400, "Only HTTPS (https://...) and SSH (git@host:org/repo.git or ssh://...) Git URLs are supported.");
}

export function validateBranch(raw) {
  const branch = raw === undefined || raw === null || raw === "" ? "main" : String(raw).trim();
  if (
    !branch ||
    branch.length > 256 ||
    branch.startsWith("-") ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.endsWith(".lock") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    /[\s~^:?*[\]\\\0\x00-\x1f\x7f]/.test(branch)
  ) {
    fail(400, "Enter a valid Git branch name.");
  }
  return branch;
}

function gitEnv({ allowFileUrls = false } = {}) {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: allowFileUrls ? "https:ssh:file" : "https:ssh",
  };
}

function gitProtocolConfigArgs({ allowFileUrls = false } = {}) {
  const args = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never",
    "-c", "protocol.https.allow=always",
    "-c", "protocol.ssh.allow=always",
  ];
  if (allowFileUrls) {
    args.push("-c", "protocol.file.allow=always");
  }
  return args;
}

async function runGit(args, { cwd, signal, timeout = GIT_TIMEOUT_MS, allowFileUrls = false } = {}) {
  try {
    return await execFile("git", args, {
      cwd,
      env: gitEnv({ allowFileUrls }),
      timeout,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    const detail = String(error?.stderr || error?.message || "Git command failed.").trim();
    throw Object.assign(new Error(detail.slice(0, 512)), { status: 400 });
  }
}

export function createGitSourceManager({
  home,
  store,
  environmentId,
  hostName = "",
  isHome = false,
  allowFileUrls = false,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  onChanged = () => {},
}) {
  const sourcesDir = join(home, "sources");
  const importRoutes = new Map(); // sourceId -> { routeId, grant }
  const sourceLocks = new Map(); // sourceId -> tail Promise serializing all per-source mutations
  const pendingPush = new Map(); // sourceId -> { commitSha, entries, fetchedAt }
  let timer = null;
  let closed = false;

  // Strictly serialize every operation on a given sourceId so a concurrent refresh can never
  // interleave with setScope/detach (including while removeFromHome is awaiting Tet home).
  function withSourceLock(sourceId, fn) {
    const prev = sourceLocks.get(sourceId) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    const tail = run.then(() => {}, () => {}).finally(() => {
      if (sourceLocks.get(sourceId) === tail) {
        sourceLocks.delete(sourceId);
      }
    });
    sourceLocks.set(sourceId, tail);
    return run;
  }

  function cacheDir(sourceId) {
    return join(sourcesDir, sourceId);
  }

  function removeCacheDir(sourceId) {
    try {
      rmSync(cacheDir(sourceId), { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on already-removed directories.
    }
  }

  function ownedByThisHost(source) {
    return !source.hostEnvironmentId || source.hostEnvironmentId === environmentId;
  }

  async function ensureBareRepo(sourceId, signal) {
    mkdirSync(sourcesDir, { recursive: true, mode: 0o700 });
    const dir = cacheDir(sourceId);
    if (!existsSync(join(dir, "HEAD"))) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      await runGit(["init", "--bare", "--quiet"], { cwd: dir, signal, allowFileUrls });
    }
    return dir;
  }

  async function fetchAndParse(source, { force = false, signal } = {}) {
    validateRepoUrl(source.repoUrl, { allowFileUrls });
    const dir = await ensureBareRepo(source.sourceId, signal);
    const refspec = `+refs/heads/${source.branch}:refs/heads/tracked`;
    await runGit(
      [...gitProtocolConfigArgs({ allowFileUrls }), "fetch", "--depth", "1", "--no-tags", "--", source.repoUrl, refspec],
      { cwd: dir, signal, allowFileUrls },
    );
    const { stdout } = await runGit(["rev-parse", "--verify", "refs/heads/tracked"], { cwd: dir, signal, allowFileUrls });
    const commitSha = stdout.trim();
    if (!commitSha) {
      throw new LibraryValidationError(`Could not resolve branch '${source.branch}'.`, { filePath: "." });
    }
    if (!force && source.commitSha === commitSha && !source.lastError && !pendingPush.has(source.sourceId)) {
      return { unchanged: true, commitSha };
    }
    const entries = await parseGitCommitTree(dir, {
      commitSha,
      subpath: source.subpath,
      sourceId: source.sourceId,
      signal,
    });
    return { unchanged: false, commitSha, entries };
  }

  async function pushToHome(source, { commitSha, entries, fetchedAt }, signal) {
    const route = importRoutes.get(source.sourceId);
    if (!route) {
      pendingPush.set(source.sourceId, { commitSha, entries, fetchedAt });
      return { deferred: true };
    }
    const response = await route.grant.request(
      {
        method: "importRepoSource",
        spaceId: DEFAULT_SPACE,
        params: {
          sourceId: source.sourceId,
          environmentId,
          hostName,
          repoUrl: source.repoUrl,
          branch: source.branch,
          subpath: source.subpath,
          commitSha,
          entries,
          fetchedAt,
        },
      },
      signal,
    );
    if (response.status !== 200) {
      throw Object.assign(
        new Error(response.data?.error || "Failed to publish Git repository to Tet home."),
        { status: response.status || 503, commitSha },
      );
    }
    pendingPush.delete(source.sourceId);
    return { deferred: false, value: response.data?.value };
  }

  async function removeFromHome(sourceId, signal, { requireSuccess = false } = {}) {
    const route = importRoutes.get(sourceId);
    if (!route) return false;
    try {
      const response = await route.grant.request(
        {
          method: "removeRepoSource",
          spaceId: DEFAULT_SPACE,
          params: { sourceId, environmentId },
        },
        signal,
      );
      // 403/404 means the import grant was already revoked or the source is already absent on home.
      if (response.status === 200 || response.status === 403 || response.status === 404) {
        return true;
      }
      if (requireSuccess) {
        fail(response.status || 503, response.data?.error || "Failed to remove synced Git source from Tet home.");
      }
      return false;
    } catch (error) {
      if (requireSuccess) {
        if (error?.status) throw error;
        fail(503, error?.message || "Tet home is unreachable; could not remove synced Git source.");
      }
      return false;
    }
  }

  async function refreshLocked(sourceId, { force = true, signal } = {}) {
    const source = store.getRepoSource(sourceId);
    if (!source || !ownedByThisHost(source)) fail(404, "Git repository source not found on this computer.");
    const fetchedAt = Date.now();
    let attemptedSha = null;
    try {
      const result = await fetchAndParse(source, { force, signal });
      attemptedSha = result.commitSha;
      if (result.unchanged) {
        store.upsertRepoSource({ ...source });
        return { source: store.getRepoSource(sourceId), unchanged: true, commitSha: result.commitSha };
      }
      if (source.scope === "sync" && !isHome) {
        // On a paired host, publish synced repos to Tet home over the scoped `import` route.
        // Keep local entries active until Tet home confirms receipt so there is no gap.
        const pushed = await pushToHome(source, { commitSha: result.commitSha, entries: result.entries, fetchedAt }, signal);
        store.reconcileRepoSource(sourceId, {
          ...source,
          hostEnvironmentId: environmentId,
          hostName,
          commitSha: result.commitSha,
          entries: pushed.deferred ? result.entries : [],
          fetchedAt,
        });
        onChanged();
        return {
          source: store.getRepoSource(sourceId),
          commitSha: result.commitSha,
          entryCount: result.entries.length,
          deferred: pushed.deferred,
        };
      }
      const reconciled = store.reconcileRepoSource(sourceId, {
        ...source,
        hostEnvironmentId: environmentId,
        hostName,
        commitSha: result.commitSha,
        entries: result.entries,
        fetchedAt,
      });
      onChanged();
      return {
        source: reconciled.source,
        commitSha: result.commitSha,
        entryCount: reconciled.entryCount,
        revision: reconciled.revision,
      };
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      const commitSha = error?.commitSha ?? attemptedSha;
      const filePath = error?.filePath ?? null;
      store.recordRepoSourceError(sourceId, { error, commitSha, filePath, fetchedAt });
      onChanged();
      throw error;
    }
  }

  function refresh(sourceId, { force = true, signal } = {}) {
    return withSourceLock(sourceId, () => refreshLocked(sourceId, { force, signal }));
  }

  async function attach({ repoUrl, branch = "main", subpath = "", scope = "local", sourceId: providedId, signal } = {}) {
    const cleanUrl = validateRepoUrl(repoUrl, { allowFileUrls });
    const cleanBranch = validateBranch(branch);
    const cleanSubpath = normalizeSubpath(subpath);
    const cleanScope = scope === "sync" ? "sync" : "local";
    const ownedCount = store.listRepoSources(DEFAULT_SPACE).filter(ownedByThisHost).length;
    if (ownedCount >= MAX_GIT_SOURCES) {
      fail(409, `Maximum of ${MAX_GIT_SOURCES} Git sources reached on this computer.`);
    }
    const sourceId = providedId || randomBytes(16).toString("hex");
    if (store.getRepoSource(sourceId)) fail(409, "A Git source with this ID already exists.");

    const candidate = {
      sourceId,
      repoUrl: cleanUrl,
      branch: cleanBranch,
      subpath: cleanSubpath,
      scope: cleanScope,
      hostEnvironmentId: environmentId,
      hostName,
      commitSha: null,
      lastError: null,
    };
    const fetchedAt = Date.now();
    try {
      const parsed = await fetchAndParse(candidate, { force: true, signal });
      if (cleanScope === "sync" && !isHome) {
        const pushed = await pushToHome(
          candidate,
          { commitSha: parsed.commitSha, entries: parsed.entries, fetchedAt },
          signal,
        );
        store.reconcileRepoSource(sourceId, {
          ...candidate,
          commitSha: parsed.commitSha,
          entries: pushed.deferred ? parsed.entries : [],
          fetchedAt,
        });
        onChanged();
        return {
          source: store.getRepoSource(sourceId),
          commitSha: parsed.commitSha,
          entryCount: parsed.entries.length,
          deferred: pushed.deferred,
        };
      }
      const reconciled = store.reconcileRepoSource(sourceId, {
        ...candidate,
        commitSha: parsed.commitSha,
        entries: parsed.entries,
        fetchedAt,
      });
      onChanged();
      return {
        source: reconciled.source,
        commitSha: parsed.commitSha,
        entryCount: reconciled.entryCount,
        revision: reconciled.revision,
      };
    } catch (error) {
      removeCacheDir(sourceId);
      throw error;
    }
  }

  function setScope(sourceId, nextScope, { signal } = {}) {
    if (!["local", "sync"].includes(nextScope)) fail(400, "Invalid Git source scope.");
    return withSourceLock(sourceId, async () => {
      const source = store.getRepoSource(sourceId);
      if (!source || !ownedByThisHost(source)) fail(404, "Git repository source not found on this computer.");
      if (source.scope === nextScope) return { source };
      if (nextScope === "local") {
        // Downgrade from "sync" -> "local": remove from Tet home (if paired host),
        // keep local entries loaded strictly on this host.
        pendingPush.delete(sourceId);
        if (!isHome) {
          await removeFromHome(sourceId, signal, { requireSuccess: true });
          store.upsertRepoSource({ ...source, scope: "local" });
          await refreshLocked(sourceId, { force: true, signal });
        } else {
          store.upsertRepoSource({ ...source, scope: "local" });
        }
        onChanged();
        return { source: store.getRepoSource(sourceId) };
      }
      // Upgrade from "local" -> "sync"
      store.upsertRepoSource({ ...source, scope: "sync" });
      if (!isHome) {
        try {
          const result = await refreshLocked(sourceId, { force: true, signal });
          onChanged();
          return {
            source: store.getRepoSource(sourceId),
            ...(result?.deferred ? { deferred: true } : {}),
          };
        } catch (error) {
          // Revert to local scope if publishing to Tet home failed so state stays truthful.
          const current = store.getRepoSource(sourceId);
          if (current && current.scope === "sync") {
            store.upsertRepoSource({ ...current, scope: "local" });
          }
          onChanged();
          throw error;
        }
      }
      onChanged();
      return { source: store.getRepoSource(sourceId) };
    });
  }

  function detach(sourceId, { signal } = {}) {
    return withSourceLock(sourceId, async () => {
      const source = store.getRepoSource(sourceId);
      if (!source) fail(404, "Git repository source not found.");
      pendingPush.delete(sourceId);
      if (source.scope === "sync" && !isHome && ownedByThisHost(source)) {
        await removeFromHome(sourceId, signal, { requireSuccess: true });
      }
      const removed = store.removeRepoSource(sourceId, DEFAULT_SPACE);
      removeCacheDir(sourceId);
      onChanged();
      return removed;
    });
  }

  function setImportRoute(sourceId, routeId, grant) {
    if (!grant) {
      const existing = importRoutes.get(sourceId);
      if (existing && (!routeId || existing.routeId === routeId)) {
        importRoutes.delete(sourceId);
      }
      return;
    }
    importRoutes.set(sourceId, { routeId, grant });
    void withSourceLock(sourceId, async () => {
      const source = store.getRepoSource(sourceId);
      if (!source || source.scope !== "sync" || !ownedByThisHost(source)) return;
      const pending = pendingPush.get(sourceId);
      if (pending) {
        try {
          const pushed = await pushToHome(source, pending);
          const latest = store.getRepoSource(sourceId);
          if (!latest || latest.scope !== "sync") return;
          if (!pushed.deferred) {
            store.reconcileRepoSource(sourceId, {
              ...latest,
              hostEnvironmentId: environmentId,
              hostName,
              commitSha: pending.commitSha,
              entries: [],
              fetchedAt: pending.fetchedAt,
            });
            onChanged();
          }
        } catch (error) {
          store.recordRepoSourceError(sourceId, {
            error,
            commitSha: pending.commitSha,
            filePath: error?.filePath ?? null,
          });
          onChanged();
        }
      } else {
        await refreshLocked(sourceId, { force: true }).catch(() => {});
      }
    });
  }

  function reconcileImportRoutes(activeSourceIds) {
    const activeSet = new Set(Array.isArray(activeSourceIds) ? activeSourceIds : []);
    for (const sourceId of [...importRoutes.keys()]) {
      if (!activeSet.has(sourceId)) {
        importRoutes.delete(sourceId);
        pendingPush.delete(sourceId);
      }
    }
  }

  async function pollOnce() {
    if (closed) return;
    const sources = store.listRepoSources(DEFAULT_SPACE).filter(ownedByThisHost);
    for (const source of sources) {
      if (closed) break;
      await refresh(source.sourceId, { force: false }).catch(() => {});
    }
  }

  function start() {
    if (timer || closed || !pollIntervalMs || pollIntervalMs <= 0) return;
    timer = setInterval(() => {
      void pollOnce();
    }, pollIntervalMs);
    timer.unref?.();
  }

  function stop() {
    closed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    importRoutes.clear();
    pendingPush.clear();
  }

  return {
    list: () => store.listRepoSources(DEFAULT_SPACE),
    attach,
    refresh,
    setScope,
    detach,
    setImportRoute,
    reconcileImportRoutes,
    pollOnce,
    start,
    stop,
  };
}
