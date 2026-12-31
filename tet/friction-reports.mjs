// SPDX-License-Identifier: MPL-2.0
// Durable friction reports per Space (Stage A): quiet capture, idempotent retries,
// resumption collapsing, obvious-repeat grouping within an access scope, read-only
// linking to existing tasks, and live visibility checks on every operation.
// An agent takes the oldest unassessed reports in one batch and saves one result for each. No model runs here.
// The person can hand a confirmed problem to a project as one task, which then answers every report of that problem.
// Where the caretaker may, small ones become such a task by themselves, and the person can have that repair undone.
import { createHash, randomUUID } from "node:crypto";
import { fail, liveRef } from "../shared/seszat.mjs";
import { heldProjects, sees } from "../shared/spaces.mjs";
import { MADE_FROM } from "./kata.mjs";

const MAX_SYMPTOM = 300;
const MAX_IMPACT = 300;
const MAX_LOCATION = 240;
const MAX_CONCLUSION = 600;
const MAX_PROPOSAL = 1000;
const BATCH = 5;
const EARLIER = 8;
// What agents may repair without being told to. The first kinds are open from the start. `other` joins them after PROVEN
// repairs since the last one that the person undid.
const FIRST_KINDS = ["link", "instruction", "tool"];
const KINDS = [...FIRST_KINDS, "other"];
const PROVEN = 10;
// Longer than making a task can take.
const UNSETTLED = 120_000;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{8,128}$/;
const TASK_UID_RE = /^[a-z0-9]{26}$/i;
const TASK_REF_RE = /^[a-z0-9]+$/i;
const ALLOWED_RECORD_KEYS = new Set([
  "symptom", "impact", "location", "space", "task", "requestId",
  // Authenticated host/caller context fields forwarded by the bridge.
  "environmentId", "threadId", "parentThreadId", "hostName",
]);

// What an assessment must say for each verdict. `serious` marks a risk that is still there.
const VERDICTS = {
  confirmed: { needs: ["evidence", "proposal"], serious: true },
  handled: { needs: ["task"], serious: true },
  unproven: { needs: ["missing"], serious: true },
  gone: { needs: ["evidence"] },
  expected: { needs: ["evidence"] },
};
const ASSESSMENT_KEYS = new Set([
  "report", "verdict", "conclusion", "evidence", "missing", "proposal", "task", "same", "serious", "repair", "project",
  "environmentId", "threadId", "parentThreadId", "hostName",
]);

function shortText(value, field, max, required) {
  if (value === undefined || value === null) {
    if (required) fail(400, `Enter a short ${field}.`);
    return null;
  }
  if (typeof value !== "string" || value.includes("\0")) fail(400, `Invalid ${field}.`);
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) {
    if (required) fail(400, `Enter a short ${field}.`);
    return null;
  }
  if (trimmed.length > max) fail(400, `Keep ${field} under ${max} characters.`);
  return trimmed;
}

// Preserve meaningful technical operators (<, >, =, !=, prefix !, +, -, *, /, %, &, |, ^, ~, ≤, ≥, ≠)
// while stripping only sentence/clause punctuation and sentence-ending exclamation/question marks.
const fold = text => text
  .normalize("NFD")
  .toLowerCase()
  .replace(/\p{M}/gu, "")
  .replaceAll("ł", "l")
  .replace(/[.,;:'"„”«»()[\]{}?]+/gu, " ")
  .replace(/(?<![=<>!])!(?![=\p{L}\p{N}_])/gu, " ")
  .replace(/\s+/g, " ")
  .trim();

const normalizeLocation = loc => (loc
  ? loc.trim().toLowerCase().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+|\/+$/g, "")
  : "");

// Different words for the same problem often share only their stems.
const stems = row => new Set(fold([row.symptom, row.impact, row.location ?? ""].join(" ")).split(/[^\p{L}\p{N}]+/u)
  .filter(word => word.length > 3).map(word => word.slice(0, 5)));
function likeness(a, b) {
  const left = stems(a), right = stems(b);
  const shared = left.intersection(right).size / Math.max(1, Math.min(left.size, right.size));
  return shared + (a.location && normalizeLocation(a.location) === normalizeLocation(b.location) ? 1 : 0);
}

const polish = texts => texts.some(text => /[ąćęłńśźż]/i.test(text ?? ""));

// What the task of a repair says when no person writes it. `tries` are the tasks that did not settle the same problem.
function repairDraft(row, { conclusion, evidence, proposal, serious }, tries) {
  const t = polish([row.symptom, row.impact, conclusion, proposal]) ? (en, pl) => pl : en => en;
  return { title: row.symptom.slice(0, 240), ...(serious && { priority: 1 }), body: [
    row.symptom,
    t("Effect: ", "Skutek: ") + row.impact,
    row.location && t("Location: ", "Gdzie: ") + row.location,
    serious && t("Marked as a serious risk.", "Oznaczone jako poważne ryzyko."),
    t("What was found out:", "Co ustalono:") + "\n" + [conclusion, evidence].filter(Boolean).join("\n"),
    t("What to repair and how to check it:", "Co naprawić i jak to sprawdzić:") + "\n" + proposal,
    tries.length && t("Earlier tries that did not settle it:", "Wcześniejsze próby, które tego nie załatwiły:") + "\n" +
      tries.map(({ task, undone }) => `- [${task.project}#${task.ref}: ${task.title}](${task.link})` + (undone ? t(" (the person undid it)", " (cofnięta przez człowieka)") : "")).join("\n") + "\n" +
      t("Read what they did and why it was not enough. Go about it in another way.", "Przeczytaj, co w nich zrobiono i dlaczego to nie wystarczyło. Podejdź do tego inaczej."),
    t("The caretaker made this task from a report that an agent checked. The rules of such a repair:", "Zadanie założył Opiekun ze zgłoszenia, które sprawdził agent. Zasady takiej naprawy:") + "\n" + [
      t("Repair only this. Note other difficulties with `report_friction` and create no tasks.", "Napraw tylko to. Inne trudności zapisz przez `report_friction` i nie twórz zadań."),
      t("Read the current version right before you change it, and confirm the target by what it says. A matching file name is not enough.", "Tuż przed zmianą przeczytaj aktualną wersję i potwierdź cel po jego treści. Zgodna nazwa pliku nie wystarcza."),
      t("Leave ideas, concepts, research, history and the meaning of decisions untouched.", "Pomysły, koncepcje, badania, historię i sens decyzji zostaw nietknięte."),
      t("If it turns out to need a choice of the person, change nothing and close the task as `wontfix` with the reason. The report stays.", "Gdy okaże się, że potrzebny jest wybór człowieka, nic nie zmieniaj i zamknij zadanie jako `wontfix` z powodem. Zgłoszenie zostaje."),
      t("Name in the closing message exactly what changed, so that it can be undone: the pull request, or the document with its revision before and after.", "W wiadomości zamykającej podaj dokładnie, co się zmieniło, żeby dało się to cofnąć: PR albo dokument z wersją przed zmianą i po niej."),
    ].map(line => "- " + line).join("\n"),
    row.sourceKind === "thread" && `[${t("The conversation where it was noticed", "Rozmowa, w której to zauważono")}](t3-thread://v1/${row.sourceThreadId})`,
  ].filter(Boolean).join("\n\n") };
}

function undoDraft(row, task) {
  const t = polish([row.symptom, row.impact, task.title]) ? (en, pl) => pl : en => en;
  return { title: (t("Undo a repair: ", "Cofnięcie naprawy: ") + task.title).slice(0, 240), body: [
    t("The person chose “Undo the repair” in Nostreka: ", "Człowiek wybrał w Nostrece „Cofnij naprawę”: ") + `[${task.project}#${task.ref}: ${task.title}](${task.link})`,
    t("Remove only what that repair changed. Its closing message names the pull request or the revisions of the document.", "Usuń tylko to, co zmieniła ta naprawa. Jej wiadomość zamykająca podaje PR albo wersje dokumentu."),
    t("Keep every later edit. Where one touches the same passage, leave the current text and show the difference in the closing message.", "Zachowaj wszystkie późniejsze edycje. Gdy któraś dotyka tego samego fragmentu, zostaw obecny tekst i pokaż różnicę w wiadomości zamykającej."),
    t("The reported problem may come back. That is intended, so do not repair it again and create no tasks.", "Zgłoszony problem może wrócić. Tak ma być, więc nie naprawiaj go ponownie i nie twórz zadań."),
  ].join("\n\n") };
}

const hash = value => createHash("sha256").update(JSON.stringify(value)).digest("base64url");

// Two reports can only group when they share the same access boundary.
function accessBoundary(space) {
  const holderId = space.parentId ?? space.id;
  if (space.seesOthers && space.visibleToOthers) return `open:${holderId}`;
  return `restricted:${holderId}:${Number(Boolean(space.seesOthers))}:${Number(Boolean(space.visibleToOthers))}`;
}

function groupIdOf(spaceId, projectId, boundary, fingerprint) {
  return "grp-" + hash([spaceId, projectId ?? "", boundary, fingerprint]).slice(0, 16);
}

function parseTaskInput(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (TASK_UID_RE.test(trimmed)) return { uid: trimmed };
    const at = trimmed.lastIndexOf("#");
    if (at > 0 && TASK_REF_RE.test(trimmed.slice(at + 1))) {
      return { project: trimmed.slice(0, at), ref: trimmed.slice(at + 1) };
    }
    fail(400, "Invalid task reference.");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) fail(400, "Invalid task reference.");
  if (typeof raw.uid === "string" && TASK_UID_RE.test(raw.uid.trim())) return { uid: raw.uid.trim() };
  if (typeof raw.project === "string" && raw.project.trim() && typeof raw.ref === "string" && TASK_REF_RE.test(raw.ref.trim())) {
    return { project: raw.project.trim(), ref: raw.ref.trim() };
  }
  fail(400, "Invalid task reference.");
}

export function createFrictionReports(db, { lib, sourceThread, kata = null, findSpace, contact = () => null, now = Date.now, projectsReady = () => undefined }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tet_friction_reports (
      id TEXT PRIMARY KEY,
      spaceId TEXT NOT NULL,
      projectId TEXT,
      scopeKey TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      symptom TEXT NOT NULL,
      impact TEXT NOT NULL,
      location TEXT,
      sourceKind TEXT NOT NULL,
      sourceSpaceId TEXT NOT NULL,
      sourceEnvId TEXT,
      sourceThreadId TEXT,
      sourceRootThreadId TEXT,
      workKey TEXT NOT NULL,
      taskUid TEXT,
      taskProjectId TEXT,
      taskRef TEXT,
      createdAt TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      seenCount INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS tet_friction_requests (
      sourceKey TEXT NOT NULL,
      requestId TEXT NOT NULL,
      reportId TEXT NOT NULL,
      payloadHash TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (sourceKey, requestId)
    );
    CREATE TABLE IF NOT EXISTS tet_friction_work_keys (
      reportId TEXT NOT NULL,
      workKey TEXT NOT NULL,
      PRIMARY KEY (reportId, workKey)
    );
    CREATE TABLE IF NOT EXISTS tet_friction_assessments (
      reportId TEXT PRIMARY KEY,
      verdict TEXT NOT NULL,
      conclusion TEXT NOT NULL,
      evidence TEXT,
      missing TEXT,
      proposal TEXT,
      serious INTEGER NOT NULL DEFAULT 0,
      taskUid TEXT,
      sourceTaskUid TEXT,
      same TEXT NOT NULL,
      payloadHash TEXT NOT NULL,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tet_friction_repairs (
      reportId TEXT PRIMARY KEY,
      attempt TEXT NOT NULL,
      assessment TEXT NOT NULL,
      projectId TEXT NOT NULL,
      draft TEXT,
      taskUid TEXT,
      at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS tet_friction_tries (
      attempt TEXT PRIMARY KEY,
      reports TEXT NOT NULL,
      kind TEXT,
      taskUid TEXT,
      at TEXT NOT NULL,
      undone TEXT,
      undoUid TEXT
    );
    CREATE INDEX IF NOT EXISTS tet_friction_reports_space ON tet_friction_reports (spaceId);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_project ON tet_friction_reports (projectId);
    CREATE INDEX IF NOT EXISTS tet_friction_reports_fp ON tet_friction_reports (spaceId, fingerprint);
    CREATE INDEX IF NOT EXISTS tet_friction_requests_report ON tet_friction_requests (reportId);
    CREATE INDEX IF NOT EXISTS tet_friction_work_keys_key ON tet_friction_work_keys (workKey);
  `);
  const sql = db.createTagStore();
  if (!sql.get`SELECT 1 FROM pragma_table_info('tet_friction_requests') WHERE name='deleted'`) {
    db.exec("ALTER TABLE tet_friction_requests ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
  }

  if (!sql.get`SELECT 1 FROM pragma_table_info('tet_friction_assessments') WHERE name='kind'`) {
    db.exec("ALTER TABLE tet_friction_assessments ADD COLUMN kind TEXT; ALTER TABLE tet_friction_assessments ADD COLUMN repairIn TEXT");
  }

  function atomic(fn) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  function resolveSourceSpace(row, spaceMap) {
    if (row.sourceKind === "thread") {
      if (!row.sourceEnvId || !row.sourceThreadId) return null;
      const currentSpaceId = lib.spaceOf(liveRef(row.sourceEnvId, row.sourceThreadId));
      if (!currentSpaceId) return null;
      return spaceMap.get(currentSpaceId) ?? null;
    }
    if (row.sourceEnvId && row.sourceThreadId) {
      // If the Tet contact thread was explicitly removed, hide the report.
      const current = lib.spaceOf(liveRef(row.sourceEnvId, row.sourceThreadId));
      if (!current) return null;
    }
    return spaceMap.get(row.sourceSpaceId) ?? null;
  }

  function formatSource(row) {
    if (row.sourceKind === "thread") {
      return {
        kind: "thread",
        environmentId: row.sourceEnvId,
        threadId: row.sourceThreadId,
        ...(row.sourceRootThreadId && row.sourceRootThreadId !== row.sourceThreadId && { rootThreadId: row.sourceRootThreadId }),
        link: "t3-thread://v1/" + row.sourceThreadId,
      };
    }
    return {
      kind: "tet",
      spaceId: row.sourceSpaceId,
      ...(row.sourceThreadId && { threadId: row.sourceThreadId }),
    };
  }

  function formatTask(inspected, projectSpace) {
    return {
      uid: inspected.uid,
      project: projectSpace.kataProject,
      projectId: projectSpace.id,
      ref: inspected.ref,
      title: inspected.title,
      link: "nostreka://task/" + inspected.uid,
      stage: inspected.stage,
      ...(inspected.paused && { paused: true }),
      ...(inspected.together && { onlyWithPerson: true }),
    };
  }

  async function resolveVisibleTask(uid, viewerA, viewerB, signal) {
    if (!uid || !kata) return null;
    const inspected = await kata.inspectIssue(uid, signal).catch(() => null);
    signal?.throwIfAborted();
    if (!inspected) return null;
    const projectSpace = lib.spaces().find(row => row.id === inspected.spaceId && row.kataProject);
    if (!projectSpace || !sees(viewerA, projectSpace) || !sees(viewerB, projectSpace)) return null;
    return formatTask(inspected, projectSpace);
  }

  async function inspectNamed(caller, parsed, signal) {
    if (!kata) fail(503, "Tasks are unavailable.");
    const query = parsed.uid
      ? parsed.uid
      : { space: findSpace(caller, parsed.project, row => Boolean(row.kataProject)), ref: parsed.ref };
    const inspected = await kata.inspectIssue(query, signal);
    signal?.throwIfAborted();
    if (!inspected) fail(404, "Task unavailable.");
    return inspected;
  }

  // Record a friction report from an authenticated call context.
  // Never creates or modifies Tasks, never wakes threads, never triggers notifications or models.
  async function record(caller, params = {}, context, signal) {
    if (!params || typeof params !== "object" || Array.isArray(params)) fail(400, "Invalid report.");
    for (const key of Object.keys(params)) {
      if (!ALLOWED_RECORD_KEYS.has(key)) fail(400, `Unsupported report field: ${key}.`);
    }
    const symptom = shortText(params.symptom, "symptom", MAX_SYMPTOM, true);
    const impact = shortText(params.impact, "impact", MAX_IMPACT, true);
    const location = shortText(params.location, "location", MAX_LOCATION, false);
    const requestId = params.requestId === undefined || params.requestId === null ? null : params.requestId;
    if (requestId !== null && (typeof requestId !== "string" || !REQUEST_ID_RE.test(requestId))) {
      fail(400, "Invalid requestId.");
    }

    const target = params.space === undefined || params.space === null || params.space === ""
      ? caller
      : findSpace(caller, params.space);
    if (!sees(caller, target)) fail(403, "Space is not visible from this conversation.");

    const callerHolderId = caller.parentId ?? caller.id;
    const holderId = target.parentId ?? target.id;
    const projectId = target.kataProject ? target.id : null;
    // A report inherits its source's visibility restrictions; a hidden Space cannot write into another Space.
    if (callerHolderId !== holderId && !caller.visibleToOthers) {
      fail(403, "Cannot record a report from a hidden Space into another Space.");
    }

    // Build trusted source identity strictly from the authenticated call context.
    let sourceKind, sourceEnvId = null, sourceThreadId = null, sourceRootThreadId = null, threadWorkKey;
    if (context?.kind === "thread") {
      sourceKind = "thread";
      sourceEnvId = context.environmentId;
      sourceThreadId = context.threadId;
      const ref = liveRef(sourceEnvId, sourceThreadId);
      const currentSpace = lib.spaceOf(ref);
      if (!currentSpace) fail(403, "Conversation unavailable.");
      const root = sourceThread(ref);
      const sourceRootEnvId = root?.environmentId ?? sourceEnvId;
      sourceRootThreadId = root?.threadId ?? context.parentThreadId ?? sourceThreadId;
      threadWorkKey = `thread:${sourceRootEnvId}:${sourceRootThreadId}`;
    } else {
      sourceKind = "tet";
      const contactRef = contact();
      sourceEnvId = contactRef?.environmentId ?? null;
      sourceThreadId = contactRef?.threadId ?? null;
      sourceRootThreadId = sourceThreadId;
      threadWorkKey = `tet:${callerHolderId}:${sourceThreadId ?? "home"}`;
    }

    // For project-scoped targets, key identity on the stable projectId (not holderId) so moving
    // a project between open Spaces preserves retry and resumption identity.
    const targetKey = projectId ? `project:${projectId}` : `space:${holderId}`;
    const parsedTask = parseTaskInput(params.task);
    const explicitTaskKey = parsedTask
      ? (parsedTask.uid ? `uid:${parsedTask.uid}` : `ref:${parsedTask.project.toLowerCase()}#${parsedTask.ref.toLowerCase()}`)
      : "";
    const payloadHash = hash([targetKey, symptom, impact, location ?? "", explicitTaskKey]);
    const sourceKey = JSON.stringify([sourceKind, sourceEnvId ?? "", sourceThreadId ?? "", targetKey]);
    const fingerprint = hash([normalizeLocation(location), fold(symptom)]).slice(0, 32);

    // Check recorded requestId BEFORE requiring explicit task resolution, so a retry after the
    // referenced task/project moved or the report was deleted still resolves as retry/deleted
    // instead of failing with 403.
    if (requestId) {
      const prior = sql.get`SELECT reportId, payloadHash, deleted FROM tet_friction_requests
        WHERE sourceKey=${sourceKey} AND requestId=${requestId}`;
      if (prior) {
        if (prior.payloadHash !== payloadHash) {
          fail(409, "Request ID was already used for a different report.");
        }
        const initialBoundary = accessBoundary(caller);
        const initialGroupId = groupIdOf(holderId, projectId, initialBoundary, fingerprint);
        if (prior.deleted) {
          return {
            id: prior.reportId,
            groupId: initialGroupId,
            spaceId: holderId,
            ...(projectId && { projectId }),
            deduplication: "retry",
            deleted: true,
          };
        }
        const priorRow = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
        const retryTaskInfo = priorRow?.taskUid
          ? await resolveVisibleTask(priorRow.taskUid, caller, target, signal)
          : null;
        const liveSpaces = new Map(lib.spaces().map(row => [row.id, row]));
        const liveCaller = liveSpaces.get(caller.id);
        const liveTarget = liveSpaces.get(target.id);
        if (!liveCaller || !liveTarget || !sees(liveCaller, liveTarget)) {
          fail(403, "Space is not visible from this conversation.");
        }
        const liveHolderId = liveTarget.parentId ?? liveTarget.id;
        const liveBoundary = accessBoundary(liveCaller);
        const liveRow = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
        const rowSrc = liveRow && resolveSourceSpace(liveRow, liveSpaces);
        const rowProjOk = liveRow && (!liveRow.projectId || (liveSpaces.get(liveRow.projectId) && sees(liveCaller, liveSpaces.get(liveRow.projectId)) && sees(liveTarget, liveSpaces.get(liveRow.projectId))));
        if (!liveRow || !rowProjOk || !rowSrc || !sees(liveCaller, rowSrc) || !sees(liveTarget, rowSrc) || accessBoundary(rowSrc) !== liveBoundary) {
          return {
            spaceId: liveHolderId,
            ...(projectId && { projectId }),
            deduplication: "retry",
            unavailable: true,
          };
        }
        const taskOut = retryTaskInfo && liveSpaces.get(retryTaskInfo.projectId)?.kataProject &&
          sees(liveCaller, liveSpaces.get(retryTaskInfo.projectId)) && sees(liveTarget, liveSpaces.get(retryTaskInfo.projectId))
          ? retryTaskInfo
          : null;
        return {
          id: liveRow.id,
          groupId: groupIdOf(liveHolderId, projectId, liveBoundary, fingerprint),
          spaceId: liveHolderId,
          ...(projectId && { projectId }),
          deduplication: "retry",
          seenCount: liveRow.seenCount,
          task: liveRow.taskUid ? taskOut : null,
        };
      }
    }

    // Optional read-only task linking for new requests (explicit or unambiguous open thread task).
    let linkedTask = null;
    let linkedTaskInfo = null;
    if (parsedTask) {
      const inspected = await inspectNamed(caller, parsedTask, signal);
      const projectSpace = lib.spaces().find(row => row.id === inspected.spaceId && row.kataProject);
      if (!projectSpace || !sees(caller, projectSpace) || !sees(target, projectSpace)) {
        fail(403, "Task is not visible from this conversation.");
      }
      linkedTask = { uid: inspected.uid, projectId: projectSpace.id, ref: inspected.ref };
      linkedTaskInfo = formatTask(inspected, projectSpace);
    } else if (kata && sourceKind === "thread") {
      const visibleProjects = new Set(
        lib.spaces()
          .filter(row => row.kataProject && sees(caller, row) && sees(target, row))
          .map(row => row.id),
      );
      if (visibleProjects.size) {
        const found = await kata.findTaskForThread([sourceThreadId, sourceRootThreadId], visibleProjects, signal).catch(() => null);
        signal?.throwIfAborted();
        if (found) {
          const info = await resolveVisibleTask(found.uid, caller, target, signal);
          if (info) {
            linkedTask = { uid: info.uid, projectId: info.projectId, ref: info.ref };
            linkedTaskInfo = info;
          }
        }
      }
    }

    // Re-check visibility after async task lookups in case a Space or thread moved meanwhile.
    const liveSpaces = new Map(lib.spaces().map(row => [row.id, row]));
    const liveCaller = liveSpaces.get(caller.id);
    const liveTarget = liveSpaces.get(target.id);
    if (!liveCaller || !liveTarget || !sees(liveCaller, liveTarget)) {
      fail(403, "Space is not visible from this conversation.");
    }
    const liveHolderId = liveTarget.parentId ?? liveTarget.id;
    if (sourceKind === "thread") {
      const liveThreadSpaceId = lib.spaceOf(liveRef(sourceEnvId, sourceThreadId));
      const liveThreadSpace = liveThreadSpaceId && liveSpaces.get(liveThreadSpaceId);
      if (!liveThreadSpace || !sees(liveThreadSpace, liveTarget) || ((liveThreadSpace.parentId ?? liveThreadSpace.id) !== liveHolderId && !liveThreadSpace.visibleToOthers)) {
        fail(403, "Space is not visible from this conversation.");
      }
    }

    const boundary = accessBoundary(liveCaller);
    const scopeKey = JSON.stringify([targetKey, boundary]);
    const groupId = groupIdOf(liveHolderId, projectId, boundary, fingerprint);
    const ts = new Date(now()).toISOString();

    const isRowVisibleInScope = row => {
      if (!row) return false;
      if (row.projectId) {
        const proj = liveSpaces.get(row.projectId);
        if (!proj || !sees(liveCaller, proj) || !sees(liveTarget, proj)) return false;
      }
      const rowSrc = resolveSourceSpace(row, liveSpaces);
      if (!rowSrc || !sees(liveCaller, rowSrc) || !sees(liveTarget, rowSrc)) return false;
      return accessBoundary(rowSrc) === boundary;
    };

    const verifyTaskStillVisible = taskInfo => {
      if (!taskInfo) return null;
      const proj = liveSpaces.get(taskInfo.projectId);
      return proj && proj.kataProject && sees(liveCaller, proj) && sees(liveTarget, proj) ? taskInfo : null;
    };

    const outcome = atomic(() => {
      // 1. Concurrent retry race check inside the transaction.
      if (requestId) {
        const prior = sql.get`SELECT reportId, payloadHash, deleted FROM tet_friction_requests
          WHERE sourceKey=${sourceKey} AND requestId=${requestId}`;
        if (prior) {
          if (prior.payloadHash !== payloadHash) {
            fail(409, "Request ID was already used for a different report.");
          }
          if (prior.deleted) {
            return {
              result: {
                id: prior.reportId,
                groupId,
                spaceId: liveHolderId,
                ...(projectId && { projectId }),
                deduplication: "retry",
                deleted: true,
              },
            };
          }
          const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${prior.reportId}`;
          if (!isRowVisibleInScope(row)) {
            return {
              result: {
                spaceId: liveHolderId,
                ...(projectId && { projectId }),
                deduplication: "retry",
                unavailable: true,
              },
            };
          }
          return {
            result: {
              id: row.id,
              groupId,
              spaceId: liveHolderId,
              ...(projectId && { projectId }),
              deduplication: "retry",
              seenCount: row.seenCount,
              task: row.taskUid && linkedTaskInfo?.uid === row.taskUid ? verifyTaskStillVisible(linkedTaskInfo) : null,
            },
            storedTaskUid: row.taskUid && linkedTaskInfo?.uid !== row.taskUid ? row.taskUid : null,
          };
        }
      }

      // 2. Resumption of the same work: match by any recorded thread root workKey OR same linked taskUid,
      //    only among rows whose live source and access scope remain visible to this caller,
      //    and never collapse two different explicitly/distinctly linked tasks into one entry.
      const candidates = projectId
        ? sql.all`SELECT * FROM tet_friction_reports
            WHERE projectId=${projectId} AND fingerprint=${fingerprint}
            ORDER BY createdAt DESC`
        : sql.all`SELECT * FROM tet_friction_reports
            WHERE spaceId=${liveHolderId} AND projectId IS NULL AND fingerprint=${fingerprint}
            ORDER BY createdAt DESC`;
      const resumed = candidates.find(row => {
        if (linkedTask && row.taskUid && row.taskUid !== linkedTask.uid) return false;
        const sameWork = row.workKey === threadWorkKey ||
          Boolean(sql.get`SELECT 1 FROM tet_friction_work_keys WHERE reportId=${row.id} AND workKey=${threadWorkKey}`) ||
          Boolean(linkedTask && row.taskUid === linkedTask.uid);
        return sameWork && isRowVisibleInScope(row);
      });
      if (resumed) {
        const nextSeen = resumed.seenCount + 1;
        const nextTaskUid = resumed.taskUid ?? linkedTask?.uid ?? null;
        const nextTaskProjectId = resumed.taskProjectId ?? linkedTask?.projectId ?? null;
        const nextTaskRef = resumed.taskRef ?? linkedTask?.ref ?? null;
        sql.run`UPDATE tet_friction_reports
          SET spaceId=${liveHolderId}, updatedAt=${ts}, seenCount=${nextSeen}, taskUid=${nextTaskUid}, taskProjectId=${nextTaskProjectId}, taskRef=${nextTaskRef}
          WHERE id=${resumed.id}`;
        sql.run`INSERT OR IGNORE INTO tet_friction_work_keys (reportId, workKey) VALUES (${resumed.id}, ${threadWorkKey})`;
        if (requestId) {
          sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash, deleted)
            VALUES (${sourceKey}, ${requestId}, ${resumed.id}, ${payloadHash}, 0)`;
        }
        return {
          result: {
            id: resumed.id,
            groupId,
            spaceId: liveHolderId,
            ...(projectId && { projectId }),
            deduplication: "resumed",
            seenCount: nextSeen,
            task: nextTaskUid && linkedTaskInfo?.uid === nextTaskUid ? verifyTaskStillVisible(linkedTaskInfo) : null,
          },
          storedTaskUid: nextTaskUid && linkedTaskInfo?.uid !== nextTaskUid ? nextTaskUid : null,
        };
      }

      // 3. New independent observation.
      const id = "fr-" + randomUUID();
      sql.run`INSERT INTO tet_friction_reports (
        id, spaceId, projectId, scopeKey, fingerprint, symptom, impact, location,
        sourceKind, sourceSpaceId, sourceEnvId, sourceThreadId, sourceRootThreadId,
        workKey, taskUid, taskProjectId, taskRef, createdAt, updatedAt, seenCount
      ) VALUES (
        ${id}, ${liveHolderId}, ${projectId}, ${scopeKey}, ${fingerprint}, ${symptom}, ${impact}, ${location},
        ${sourceKind}, ${callerHolderId}, ${sourceEnvId}, ${sourceThreadId}, ${sourceRootThreadId},
        ${threadWorkKey}, ${linkedTask?.uid ?? null}, ${linkedTask?.projectId ?? null}, ${linkedTask?.ref ?? null},
        ${ts}, ${ts}, 1
      )`;
      sql.run`INSERT OR IGNORE INTO tet_friction_work_keys (reportId, workKey) VALUES (${id}, ${threadWorkKey})`;
      if (requestId) {
        sql.run`INSERT INTO tet_friction_requests (sourceKey, requestId, reportId, payloadHash, deleted)
          VALUES (${sourceKey}, ${requestId}, ${id}, ${payloadHash}, 0)`;
      }
      return {
        result: {
          id,
          groupId,
          spaceId: liveHolderId,
          ...(projectId && { projectId }),
          deduplication: "new",
          seenCount: 1,
          task: verifyTaskStillVisible(linkedTaskInfo),
        },
      };
    });

    if (outcome.storedTaskUid) {
      outcome.result.task = await resolveVisibleTask(outcome.storedTaskUid, liveCaller, liveTarget, signal);
    }
    return outcome.result;
  }

  function candidateRowsFor(readerSpace, allSpaces) {
    if (readerSpace.kataProject) {
      return sql.all`SELECT * FROM tet_friction_reports WHERE projectId=${readerSpace.id} ORDER BY updatedAt DESC, id ASC`;
    }
    const projects = heldProjects(allSpaces, readerSpace.id, Boolean(readerSpace.archived))
      .filter(p => sees(readerSpace, p))
      .map(p => p.id);
    const direct = sql.all`SELECT * FROM tet_friction_reports
      WHERE spaceId=${readerSpace.id} AND projectId IS NULL
      ORDER BY updatedAt DESC, id ASC`;
    if (!projects.length) return direct;
    const placeholders = projects.map(() => "?").join(",");
    const fromProjects = db.prepare(
      `SELECT * FROM tet_friction_reports WHERE projectId IN (${placeholders}) ORDER BY updatedAt DESC, id ASC`,
    ).all(...projects);
    return [...direct, ...fromProjects];
  }

  // The reports `readerSpace` may see right now. Catches moved threads, hidden Spaces, excluded from Tet and removed threads.
  function visibleNow(readerSpace) {
    const allSpaces = lib.spaces();
    const spaces = new Map(allSpaces.map(row => [row.id, row]));
    const reader = spaces.get(readerSpace.id);
    if (!reader) fail(404, "Space not found.");
    const rows = candidateRowsFor(reader, allSpaces).flatMap(row => {
      const proj = row.projectId && spaces.get(row.projectId);
      if (row.projectId && (!proj || !sees(reader, proj))) return [];
      const srcSpace = resolveSourceSpace(row, spaces);
      return srcSpace && sees(reader, srcSpace) ? [{ row, srcSpace }] : [];
    });
    return { reader, spaces, rows };
  }

  // The visible reports with the tasks that they and their assessments name. Visibility is read again after the wait for
  // Tasks. `tasks` leaves out what could not be read, and has null for a task that is gone.
  async function load(readerSpace, signal) {
    // Just after a start the home knows no projects yet, and every task would look hidden.
    if (kata) await projectsReady();
    const before = visibleNow(readerSpace).rows;
    const known = new Set(before.map(({ row }) => row.id));
    const uids = new Set(before.flatMap(({ row }) => [row.taskUid, savedAssessment(row.id)?.taskUid, savedRepair(row.id)?.taskUid,
      ...triesOf([row.id]).flatMap(made => [made.taskUid, made.undoUid])]).filter(Boolean));
    const tasks = new Map();
    await Promise.all([...uids].map(async uid => {
      try {
        if (kata) tasks.set(uid, await kata.inspectIssue(uid, signal));
      } catch {
        signal?.throwIfAborted();
      }
    }));
    signal?.throwIfAborted();
    const { reader, spaces, rows } = visibleNow(readerSpace);
    return { reader, spaces, rows: rows.filter(({ row }) => known.has(row.id)), tasks, tasksUnavailable: tasks.size < uids.size };
  }

  function visibleTask(uid, { reader, spaces, tasks }) {
    const inspected = uid && tasks.get(uid);
    const project = inspected && spaces.get(inspected.spaceId);
    return project?.kataProject && sees(reader, project) ? formatTask(inspected, project) : null;
  }

  const savedAssessment = id => sql.get`SELECT * FROM tet_friction_assessments WHERE reportId=${id}`;
  // The task the person made from a report. It has a `draft` and no `taskUid` until Tasks confirms it.
  const savedRepair = id => sql.get`SELECT * FROM tet_friction_repairs WHERE reportId=${id}`;

  // Every task made for these reports, the newest first. It outlives the repair, so that a problem that comes back shows what was tried.
  // `kind` is set when no person asked for it, and `undone` once the person had it undone, by the task `undoUid`.
  const triesOf = ids => sql.all`SELECT * FROM tet_friction_tries WHERE taskUid IS NOT NULL AND EXISTS
    (SELECT 1 FROM json_each(reports) WHERE value IN (SELECT value FROM json_each(${JSON.stringify(ids)}))) ORDER BY at DESC`;
  function settle(attempt, uid) {
    sql.run`UPDATE tet_friction_repairs SET taskUid=${uid}, draft=NULL WHERE attempt=${attempt}`;
    sql.run`UPDATE tet_friction_tries SET taskUid=${uid} WHERE attempt=${attempt}`;
  }

  // The assessments that still hold for this reader, by report. One that rests on a report or task that is gone or hidden
  // could repeat what it said, so it counts as never made. While Tasks is away it is kept back as `unknown`.
  function assessed(state) {
    const visible = new Set(state.rows.map(({ row }) => row.id));
    const found = new Map();
    for (const id of visible) {
      const saved = savedAssessment(id);
      if (!saved) continue;
      const same = JSON.parse(saved.same);
      if (!same.every(other => visible.has(other))) continue;
      // Also the task where the problem was noticed, if the agent could read it.
      const named = [saved.taskUid, saved.sourceTaskUid].filter(Boolean);
      if (named.some(uid => state.tasks.has(uid) && !visibleTask(uid, state))) continue;
      const task = visibleTask(saved.taskUid, state), unknown = named.some(uid => !state.tasks.has(uid));
      found.set(id, { saved, same, task, unknown });
    }
    return found;
  }

  // A later report of the same problem brings new evidence, so its result also answers the earlier ones it names.
  // `latest` is the report whose result holds, and `ids` are all that are known to share the cause.
  function matterOf(id, found) {
    if (!found.has(id)) return null;
    let latest = id;
    const seen = new Set([id]);
    for (const known of seen) {
      for (const [other, { same }] of found) if (same.includes(known)) seen.add(other);
      if (found.get(known).saved.at > found.get(latest).saved.at) latest = known;
    }
    for (const known of seen) {
      for (const other of found.get(known)?.same ?? []) seen.add(other);
      for (const [other, { same }] of found) if (same.includes(known)) seen.add(other);
    }
    return found.get(latest).unknown ? null : { ids: [...seen], latest, ...found.get(latest) };
  }

  // The task the person made for this problem, unless it was deleted. `task` is null while it cannot be shown.
  function repairOf({ ids }, state) {
    const [made] = ids.map(savedRepair)
      .filter(row => row?.taskUid && !(state.tasks.has(row.taskUid) && !state.tasks.get(row.taskUid)))
      .sort((a, b) => b.at.localeCompare(a.at));
    return made && { task: visibleTask(made.taskUid, state), unread: !state.tasks.has(made.taskUid) };
  }

  // The task shown as the repair of this problem: the one the result names, or the one made from it.
  const repairTask = (matter, state) => matter.task ?? (matter.saved.verdict === "confirmed" ? repairOf(matter, state)?.task : null) ?? null;
  // The repair without the person's word that they can have undone, once it is finished.
  function undoable(matter, state) {
    const task = repairTask(matter, state);
    return task && state.tasks.get(task.uid).closedAs === "done" ? triesOf(matter.ids).find(made => made.kind && made.taskUid === task.uid && !made.undone) : undefined;
  }

  // Names the result a person reads. It changes with the report that gave it and with what it says.
  const resultId = ({ latest, saved }) => hash([latest, saved.payloadHash, saved.at]).slice(0, 22);

  function currentAssessment(id, found, state) {
    const matter = matterOf(id, found);
    if (!matter) return null;
    const { latest, saved, same } = matter;
    const shown = repairTask(matter, state), tries = triesOf(matter.ids);
    const undone = visibleTask((shown ? tries.find(made => made.taskUid === shown.uid) : saved.verdict === "confirmed" ? tries[0] : null)?.undoUid, state);
    // A result that named the repair no longer holds once it is undone. The problem is there again.
    const task = undone ? null : shown;
    return {
      id: resultId(matter),
      verdict: undone ? "confirmed" : saved.verdict,
      conclusion: saved.conclusion,
      ...(saved.evidence && { evidence: saved.evidence }),
      ...(saved.missing && { missing: saved.missing }),
      ...(saved.proposal && { proposal: saved.proposal }),
      ...(saved.serious && { serious: true }),
      ...(task && { task }),
      ...(undone && { undone }),
      ...(!state.reader.archived && undoable(matter, state) && { undo: true }),
      ...(same.length && { same }),
      ...(latest !== id && { from: latest }),
      at: saved.at,
    };
  }

  // Whether a project may get what this report and its result say: it has to see everything they rest on.
  function mayGet({ row, srcSpace }, matter, { reader, spaces, rows, tasks }) {
    const sources = rows.filter(({ row: { id } }) => id === matter.latest || matter.same.includes(id));
    const needed = [srcSpace, ...sources.map(item => item.srcSpace), ...[row, ...sources.map(item => item.row)].map(({ projectId }) => projectId && spaces.get(projectId)),
      matter.saved.sourceTaskUid && spaces.get(tasks.get(matter.saved.sourceTaskUid).spaceId)].filter(Boolean);
    return project => !!project && sees(reader, project) && needed.every(space => sees(project, space));
  }

  // The projects offered for a task about this report. Empty unless the problem is confirmed and nobody repairs it.
  function repairProjects(item, found, state) {
    const matter = matterOf(item.row.id, found), { reader, spaces } = state;
    if (!kata || !matter || matter.saved.verdict !== "confirmed" || repairOf(matter, state)) return [];
    const projects = reader.archived ? [] : reader.kataProject ? [reader] : heldProjects([...spaces.values()], reader.id);
    return projects.filter(mayGet(item, matter, state)).map(({ id }) => id);
  }

  // The person paused the work a report comes from, or keeps it to themselves. Unread counts as held.
  const held = (row, tasks) => !!row.taskUid && (!tasks.has(row.taskUid) || !!(tasks.get(row.taskUid)?.paused || tasks.get(row.taskUid)?.together));

  const scopeOf = ({ row, srcSpace }) => JSON.stringify([row.projectId ?? row.spaceId, accessBoundary(srcSpace)]);

  const described = ({ row }, state) => ({
    id: row.id,
    symptom: row.symptom,
    impact: row.impact,
    location: row.location ?? null,
    seenCount: row.seenCount,
    createdAt: row.createdAt,
    source: formatSource(row),
    task: visibleTask(row.taskUid, state),
  });

  // The oldest reports without an assessment, from one project or from the Space itself and with one access boundary.
  // Nothing is reserved: after an interruption the same call returns what is still left.
  async function nextBatch(readerSpace, signal) {
    const state = await load(readerSpace, signal);
    const found = assessed(state);
    const open = state.rows.filter(({ row }) => !found.has(row.id) && !held(row, state.tasks))
      .sort((a, b) => a.row.createdAt.localeCompare(b.row.createdAt) || a.row.id.localeCompare(b.row.id));
    const scope = open.length && scopeOf(open[0]);
    const batch = open.filter(item => scopeOf(item) === scope).slice(0, BATCH);
    const earlier = state.rows
      .flatMap(item => {
        const assessment = scopeOf(item) === scope && currentAssessment(item.row.id, found, state);
        return assessment ? [{ item, assessment, like: Math.max(...batch.map(({ row }) => likeness(row, item.row))) }] : [];
      })
      .sort((a, b) => b.like - a.like || b.item.row.createdAt.localeCompare(a.item.row.createdAt))
      .slice(0, EARLIER);
    const project = batch[0]?.row.projectId && state.spaces.get(batch[0].row.projectId);
    return {
      spaceId: state.reader.id,
      ...(project && { project: project.kataProject }),
      reports: batch.map(item => described(item, state)),
      earlier: earlier.map(({ item, assessment }) => ({ ...described(item, state), assessment })),
      ...(state.tasksUnavailable && { tasksUnavailable: true }),
    };
  }

  // Saves what an agent found out about one report. Changes neither the report nor any task.
  async function assess(readerSpace, params, signal) {
    for (const key of Object.keys(params)) if (!ASSESSMENT_KEYS.has(key)) fail(400, `Unsupported assessment field: ${key}.`);
    const { report: id, verdict, serious = false, same: named = [], repair: kind } = params;
    if (typeof id !== "string" || !id) fail(400, "Name the report.");
    const rule = Object.hasOwn(VERDICTS, verdict ?? "") ? VERDICTS[verdict] : fail(400, `Choose a verdict: ${Object.keys(VERDICTS).join(", ")}.`);
    const text = {
      conclusion: shortText(params.conclusion, "conclusion", MAX_CONCLUSION, true),
      evidence: shortText(params.evidence, "evidence", MAX_CONCLUSION, rule.needs.includes("evidence")),
      missing: shortText(params.missing, "missing", MAX_CONCLUSION, rule.needs.includes("missing")),
      proposal: shortText(params.proposal, "proposal", MAX_PROPOSAL, rule.needs.includes("proposal")),
    };
    if (text.proposal && verdict !== "confirmed") fail(400, "Only a confirmed problem takes a proposal.");
    if (typeof serious !== "boolean" || (serious && !rule.serious)) fail(400, "Only a risk that is still there can be serious.");
    if (!Array.isArray(named) || named.length > BATCH + EARLIER || named.some(other => typeof other !== "string" || other === id)) fail(400, "Invalid list of reports with the same cause.");
    const same = [...new Set(named)].sort();
    const parsed = parseTaskInput(params.task);
    if (!!parsed !== rule.needs.includes("task")) fail(400, "Name the task that repairs the problem with the verdict handled, and only there.");
    if (kind !== undefined && (verdict !== "confirmed" || !KINDS.includes(kind))) fail(400, `Only a confirmed problem takes a kind of repair: ${KINDS.join(", ")}.`);
    if ((kind === undefined) !== (params.project === undefined)) fail(400, "Name the kind of repair together with the project that gets it.");
    if (kind && (typeof params.project !== "string" || !params.project.trim())) fail(400, "Invalid project.");
    const target = kind ? findSpace(readerSpace, params.project, row => Boolean(row.kataProject)).id : null;
    const repair = parsed && await inspectNamed(readerSpace, parsed, signal);

    const state = await load(readerSpace, signal);
    const item = state.rows.find(({ row }) => row.id === id);
    if (!item) fail(404, "Report not found.");
    const payloadHash = hash([verdict, text, serious, repair?.uid ?? "", same, ...(kind ? [kind, target] : [])]);
    const saved = assessed(state).get(id)?.saved;
    if (saved?.payloadHash === payloadHash) return { saved: true, report: id };
    if (saved) fail(409, "This report already has an assessment. New evidence comes with a new report that names this one as the same problem.");
    if (item.row.taskUid && !state.tasks.has(item.row.taskUid)) fail(503, "Tasks are unavailable.");
    if (held(item.row, state.tasks)) fail(409, "The person paused the task of this report or keeps it to themselves. Leave the report alone.");
    const scope = scopeOf(item);
    if (!same.every(other => state.rows.some(item => item.row.id === other && scopeOf(item) === scope))) {
      fail(409, "A report you named is no longer available here. Fetch the batch again.");
    }
    if (repair) {
      state.tasks.set(repair.uid, repair);
      if (!visibleTask(repair.uid, state)) fail(403, "Task is not visible from this conversation.");
      if (repair.stage === "done") fail(409, "That task is closed. Check whether the problem is gone or still there.");
    }
    sql.run`INSERT OR REPLACE INTO tet_friction_assessments
      (reportId, verdict, conclusion, evidence, missing, proposal, serious, taskUid, sourceTaskUid, same, payloadHash, at, kind, repairIn)
      VALUES (${id}, ${verdict}, ${text.conclusion}, ${text.evidence}, ${text.missing}, ${text.proposal}, ${Number(serious)},
        ${repair?.uid ?? null}, ${visibleTask(item.row.taskUid, state)?.uid ?? null}, ${JSON.stringify(same)}, ${payloadHash}, ${new Date(now()).toISOString()}, ${kind ?? null}, ${target})`;
    // Confirmed again after its repair was closed, the problem needs another one.
    if (verdict === "confirmed") for (const other of matterOf(id, assessed(state))?.ids ?? []) {
      const uid = savedRepair(other)?.taskUid;
      if (uid && state.tasks.get(uid)?.stage === "done") sql.run`DELETE FROM tet_friction_repairs WHERE reportId=${other}`;
    }
    return { saved: true, report: id };
  }

  // Makes one task from a confirmed problem, in the person's name and with their words, or in an agent's name for a `kind` of
  // repair that needs no word of theirs. A second try, on any client, from
  // any view and from any report of the same problem, gets the task that is there. `assessment` is the result the person
  // read, because their words repeat it: once another result holds, they must not reach a task.
  async function repair(readerSpace, params, signal, looked = new Set()) {
    const { report: id, assessment, project: projectId, kind = null, ...draft } = params;
    const state = await load(readerSpace, signal);
    const item = state.rows.find(({ row }) => row.id === id);
    if (!item) fail(404, "Report not found.");
    const found = assessed(state), matter = matterOf(id, found), ids = matter?.ids ?? [id];
    const made = matter?.task ? { task: matter.task } : repairOf({ ids }, state);
    if (made?.task) return { project: made.task.projectId, ref: made.task.ref };
    // Every task known at the start was read, so another request has made this one since.
    if (made?.unread && !state.tasksUnavailable) return repair(readerSpace, params, signal, looked);
    if (made?.unread || found.get(id)?.unknown) fail(503, "Tasks are unavailable.");
    // Tasks may have the task of a try whose answer got lost. Its mark tells, whatever this view can see or offer.
    const open = () => ids.map(savedRepair).filter(row => row?.draft);
    const lost = open().find(row => !looked.has(row.attempt))?.attempt;
    if (lost) {
      const uid = await kata.findMade(lost, signal);
      if (uid) settle(lost, uid);
      // Access can have changed during the wait, so everything is read again.
      return repair(readerSpace, params, signal, looked.add(lost));
    }
    const allowed = repairProjects(item, found, state);
    if (!allowed.length || assessment !== resultId(matter)) fail(409, "What was found out about this problem has changed. Refresh the reports.");
    if (!allowed.includes(projectId)) fail(404, "Project unavailable.");
    const fits = mayGet(item, matter, state);
    const attempt = atomic(() => {
      // Another request finished while this one looked.
      if (ids.map(savedRepair).some(row => row?.taskUid && !state.tasks.has(row.taskUid))) return null;
      // A try that may still be under way is joined when it says the same, and otherwise has to end first.
      const recent = open().filter(row => now() - Date.parse(row.at) < UNSETTLED);
      const same = recent.find(row => row.assessment === assessment && fits(state.spaces.get(row.projectId)));
      if (recent.length && !same) fail(503, "An earlier try is not settled yet. Try again in two minutes.");
      const next = same ?? { attempt: randomUUID(), projectId, draft: JSON.stringify(draft) };
      for (const reportId of ids) sql.run`INSERT OR REPLACE INTO tet_friction_repairs (reportId, attempt, assessment, projectId, draft, taskUid, at)
        VALUES (${reportId}, ${next.attempt}, ${assessment}, ${next.projectId}, ${next.draft}, NULL, ${new Date(now()).toISOString()})`;
      sql.run`INSERT OR IGNORE INTO tet_friction_tries (attempt, reports, kind, at) VALUES (${next.attempt}, ${JSON.stringify(ids)}, ${kind}, ${new Date(now()).toISOString()})`;
      return next;
    });
    if (!attempt) return repair(readerSpace, params, signal, looked);
    const project = state.spaces.get(attempt.projectId);
    const ref = await kata.create(project, { actor: "owner", ...JSON.parse(attempt.draft), metadata: { [MADE_FROM]: attempt.attempt, "nostreka.involve": "trust" }, once: "report:" + attempt.attempt }, signal);
    const issue = await kata.inspectIssue({ space: project, ref }, signal);
    if (!issue) fail(502, "Could not confirm the task. Try again.");
    settle(attempt.attempt, issue.uid);
    return { project: project.id, ref };
  }

  // Whether enough repairs of the first kinds were finished since the person last had one undone.
  async function proven(signal) {
    const { undone } = sql.get`SELECT max(undone) AS undone FROM tet_friction_tries`;
    let done = 0;
    for (const { taskUid, kind } of sql.all`SELECT taskUid, kind FROM tet_friction_tries WHERE taskUid IS NOT NULL AND at>${undone ?? ""} ORDER BY at DESC`) {
      if (FIRST_KINDS.includes(kind) && (await kata.inspectIssue(taskUid, signal))?.closedAs === "done" && ++done === PROVEN) return true;
    }
    return false;
  }

  // Makes the tasks for confirmed problems that agents may repair by themselves, and tells how many. The caretaker calls it where
  // the person lets it. What was tried before needs a newer result, and what the person undid a newer report.
  async function repairAlone(readerSpace, signal) {
    if (!kata || !sql.get`SELECT 1 FROM tet_friction_assessments a WHERE kind IS NOT NULL AND NOT EXISTS
      (SELECT 1 FROM tet_friction_repairs r WHERE r.reportId=a.reportId AND r.taskUid IS NOT NULL)`) return 0;
    const state = await load(readerSpace, signal);
    if (state.tasksUnavailable) return 0;
    const found = assessed(state), rows = new Map(state.rows.map(({ row }) => [row.id, row]));
    let made = 0, open;
    for (const item of state.rows) {
      const { row } = item, matter = matterOf(row.id, found), saved = matter?.saved;
      if (matter?.latest !== row.id || !saved.kind || !repairProjects(item, found, state).includes(saved.repairIn)) continue;
      if (matter.ids.some(id => held(rows.get(id), state.tasks))) continue;
      const tries = triesOf(matter.ids);
      if (tries.some(({ at, undone }) => saved.at <= at || row.createdAt <= (undone ?? ""))) continue;
      if (!FIRST_KINDS.includes(saved.kind) && !(open ??= await proven(signal))) continue;
      const project = state.spaces.get(saved.repairIn);
      const shown = tries.map(({ taskUid, undone }) => ({ task: visibleTask(taskUid, state), undone })).filter(({ task }) => task && sees(project, state.spaces.get(task.projectId)));
      try {
        await repair(readerSpace, { report: row.id, assessment: resultId(matter), project: project.id, kind: saved.kind, actor: "agent", ...repairDraft(row, saved, shown) }, signal);
        made++;
      } catch (error) {
        signal?.throwIfAborted();
        // The result or the access has changed meanwhile, or an earlier try is not settled. The next round looks again.
        if (![404, 409, 503].includes(error.status)) throw error;
      }
    }
    return made;
  }

  // The person has a repair undone that they never asked for. An agent does it, because only what the repair changed may go.
  // `uid` is the repair they saw, because
  // another one can have followed since. The problem counts as unrepaired again. A second click, on any client, gets the same task.
  async function undo(readerSpace, id, uid, signal) {
    if (typeof uid !== "string" || !TASK_UID_RE.test(uid)) fail(400, "Name the repair to undo.");
    const state = await load(readerSpace, signal);
    const item = state.rows.find(({ row }) => row.id === id);
    if (!item || state.reader.archived) fail(404, "Report not found.");
    const matter = matterOf(id, assessed(state)), made = matter && undoable(matter, state);
    if (made?.taskUid !== uid) {
      const undone = matter && visibleTask(triesOf(matter.ids).find(row => row.taskUid === uid)?.undoUid, state);
      if (undone) return { project: undone.projectId, ref: undone.ref };
      if (state.tasksUnavailable) fail(503, "Tasks are unavailable.");
      fail(409, "This repair can no longer be undone here. Refresh the reports.");
    }
    const task = visibleTask(made.taskUid, state), project = state.spaces.get(task.projectId);
    const ref = await kata.create(project, { ...undoDraft(item.row, task), actor: "owner", metadata: { "nostreka.involve": "trust", "nostreka.go": true }, once: "undo:" + made.attempt }, signal);
    const issue = await kata.inspectIssue({ space: project, ref }, signal);
    if (!issue) fail(502, "Could not confirm the task. Try again.");
    atomic(() => {
      sql.run`UPDATE tet_friction_tries SET undone=${new Date(now()).toISOString()}, undoUid=${issue.uid} WHERE attempt=${made.attempt} AND undone IS NULL`;
      sql.run`DELETE FROM tet_friction_repairs WHERE attempt=${made.attempt}`;
    });
    return { project: project.id, ref };
  }

  // Whether one of these tasks repairs a report without the person's word, or undoes such a repair. It leads to no further tasks.
  const endsHere = uids => uids.some(uid => sql.get`SELECT 1 FROM tet_friction_tries WHERE (taskUid=${uid} AND kind IS NOT NULL) OR undoUid=${uid}`);

  // List visible grouped friction reports for `readerSpace`, checking source and task visibility live.
  async function list(readerSpace, signal) {
    const state = await load(readerSpace, signal);
    const { reader: latestReader, spaces: latestSpaces, tasksUnavailable } = state;
    const found = assessed(state);

    const groupsMap = new Map();
    let totalReports = 0;

    for (const { row, srcSpace } of state.rows) {
      const task = visibleTask(row.taskUid, state);
      const assessment = currentAssessment(row.id, found, state);
      const repairIn = repairProjects({ row, srcSpace }, found, state);

      const effectiveSpaceId = row.projectId
        ? (latestSpaces.get(row.projectId)?.parentId ?? row.spaceId)
        : row.spaceId;
      const boundary = accessBoundary(srcSpace);
      const groupKey = JSON.stringify([effectiveSpaceId, row.projectId ?? "", boundary, row.fingerprint]);
      const groupId = groupIdOf(effectiveSpaceId, row.projectId, boundary, row.fingerprint);

      let group = groupsMap.get(groupKey);
      if (!group) {
        group = {
          id: groupId,
          spaceId: effectiveSpaceId,
          ...(row.projectId && { projectId: row.projectId }),
          symptom: row.symptom,
          impact: row.impact,
          location: row.location ?? null,
          count: 0,
          totalSeen: 0,
          firstSeenAt: row.createdAt,
          lastSeenAt: row.updatedAt,
          tasks: [],
          entries: [],
          _taskUids: new Set(),
        };
        groupsMap.set(groupKey, group);
      }

      totalReports++;
      group.count++;
      group.totalSeen += row.seenCount;
      if (row.createdAt < group.firstSeenAt) group.firstSeenAt = row.createdAt;
      if (row.updatedAt > group.lastSeenAt) {
        group.lastSeenAt = row.updatedAt;
        group.symptom = row.symptom;
        group.impact = row.impact;
        group.location = row.location ?? null;
      }
      if (task && !group._taskUids.has(task.uid)) {
        group._taskUids.add(task.uid);
        group.tasks.push(task);
      }
      group.entries.push({
        id: row.id,
        symptom: row.symptom,
        impact: row.impact,
        location: row.location ?? null,
        source: formatSource(row),
        task,
        ...(assessment && { assessment: { ...assessment, ...(repairIn.length && { repairIn }) } }),
        seenCount: row.seenCount,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      });
    }

    const groups = [...groupsMap.values()]
      .map(({ _taskUids, ...group }) => {
        group.entries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
        return group;
      })
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.id.localeCompare(b.id));

    return {
      spaceId: latestReader.id,
      groups,
      totalReports,
      ...(tasksUnavailable && { tasksUnavailable: true }),
    };
  }

  // Delete a single report entry owned by the person: purge its content and work keys from SQLite,
  // keeping only the minimal request tombstone so late retries do not resurrect it.
  function remove(readerSpace, reportId) {
    if (typeof reportId !== "string" || !reportId.trim()) fail(400, "Invalid report ID.");
    const id = reportId.trim();
    const allSpaces = lib.spaces();
    const spaceMap = new Map(allSpaces.map(row => [row.id, row]));
    const reader = spaceMap.get(readerSpace.id);
    if (!reader) fail(404, "Space not found.");

    const row = sql.get`SELECT * FROM tet_friction_reports WHERE id=${id}`;
    if (!row) fail(404, "Report not found.");

    // Verify the report belongs to `readerSpace` and its source is visible (never leak invisible IDs).
    let belongs = false;
    if (reader.kataProject) {
      belongs = row.projectId === reader.id;
    } else if (row.projectId) {
      const proj = spaceMap.get(row.projectId);
      belongs = Boolean(proj && proj.parentId === reader.id && sees(reader, proj));
    } else {
      belongs = row.spaceId === reader.id;
    }
    const srcSpace = resolveSourceSpace(row, spaceMap);
    if (!belongs || !srcSpace || !sees(reader, srcSpace)) fail(404, "Report not found.");

    atomic(() => {
      sql.run`UPDATE tet_friction_requests SET deleted=1 WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_work_keys WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_assessments WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_repairs WHERE reportId=${id}`;
      sql.run`DELETE FROM tet_friction_reports WHERE id=${id}`;
    });
    return { removed: id };
  }

  function purgeSpace(spaceId) {
    atomic(() => {
      const ids = sql.all`SELECT id FROM tet_friction_reports
        WHERE (projectId IS NULL AND spaceId=${spaceId}) OR projectId=${spaceId}`.map(r => r.id);
      if (!ids.length) return;
      const placeholders = ids.map(() => "?").join(",");
      db.prepare(`DELETE FROM tet_friction_requests WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_work_keys WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_assessments WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_repairs WHERE reportId IN (${placeholders})`).run(...ids);
      db.prepare(`DELETE FROM tet_friction_reports WHERE id IN (${placeholders})`).run(...ids);
    });
  }

  // Serious risks assessed in `[since, until)` that both `readerSpace` and `viewer` may see, deduplicated per matter.
  async function serious(readerSpace, { viewer = readerSpace, since, until }, signal) {
    const state = await load(readerSpace, signal);
    const seenBy = state.spaces.get(viewer.id);
    if (!seenBy || !sees(seenBy, state.reader)) return { reports: [], partial: false };
    const found = assessed(state);
    const seen = new Set();
    const reports = [];
    for (const { row, srcSpace } of state.rows) {
      if (!sees(seenBy, srcSpace)) continue;
      const proj = row.projectId ? state.spaces.get(row.projectId) : null;
      if (row.projectId && (!proj || !sees(seenBy, proj))) continue;
      const assessment = currentAssessment(row.id, found, state);
      if (!assessment?.serious || assessment.from) continue;
      const at = Date.parse(assessment.at);
      if (!(at >= since && at < until)) continue;
      if (seen.has(assessment.id)) continue;
      seen.add(assessment.id);
      const taskVisible = task => task && sees(seenBy, state.spaces.get(task.projectId));
      const assessedTask = taskVisible(assessment.task) ? assessment.task : null;
      const sourceTask = visibleTask(row.taskUid, state);
      const linkedTask = assessedTask ?? (taskVisible(sourceTask) ? sourceTask : null);
      const source = formatSource(row);
      const link = linkedTask?.link
        ?? source.link
        ?? (source.threadId
          ? "t3-thread://v1/" + source.threadId
          : "nostreka://space/" + encodeURIComponent(state.reader.id) + "/reports");
      reports.push({
        id: assessment.id,
        space: state.reader.name,
        ...(proj?.kataProject && { project: proj.kataProject }),
        symptom: row.symptom,
        impact: row.impact,
        ...(row.location && { location: row.location }),
        verdict: assessment.verdict,
        conclusion: assessment.conclusion,
        ...(assessment.evidence && { evidence: assessment.evidence }),
        ...(assessment.missing && { missing: assessment.missing }),
        ...(assessment.proposal && { proposal: assessment.proposal }),
        serious: true,
        ...(linkedTask && { task: { uid: linkedTask.uid, ref: `${linkedTask.project}#${linkedTask.ref}`, title: linkedTask.title, stage: linkedTask.stage, link: linkedTask.link } }),
        ...(link && { link }),
        at: assessment.at,
      });
    }
    return { reports, partial: state.tasksUnavailable };
  }

  return { record, list, nextBatch, assess, repair, repairAlone, undo, endsHere, remove, purgeSpace, serious };
}
