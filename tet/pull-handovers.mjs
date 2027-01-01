// SPDX-License-Identifier: MPL-2.0
// The home owns reviews. A delivery tool named by an older handover still owns delivery and callbacks.
import { isDeepStrictEqual } from "node:util";
import { fail } from "../shared/seszat.mjs";
import { sees } from "../shared/spaces.mjs";
import { handedNow, handing, headOf, held, judging, pullLink, pullsOf, settled } from "./pull-reviews.mjs";

const keyOf = ({ repository, number }) => `${repository}#${number}`;
const linkOf = ({ project, ref, uid }) => ({ project, ref, uid });
const depKinds = new Set(["merged", "published", "installed", "deployed"]);
const backStages = new Set(["merged", "published", "installed", "deployed", "live"]);
const matches = (entry, pull) => entry?.head === pull.head && entry.review?.verdict === pull.review?.verdict &&
  entry.review?.at === pull.review?.at && entry.review?.text === pull.review?.text;
const goOn = "Continue any work already requested in this thread that can proceed without the result, even within the same task. End your turn when no such work remains.";
const elsewhere = { review: false, status: "already-handed-over", next: "This pull request already has an owner. Don't arrange another review or merge it. " + goOn };
const manual = { review: false, next: "Nobody reviews pull requests here by itself. Where the change deserves it " +
  "or the project asks for it, have a fresh subagent review it first. Then go on with this project's own way of delivery." };

export function createPullHandovers(db, { kata, getSpace, findProject, discoverProjects, care, checkNewTask = () => {}, automatic = () => false, reported = () => false, enrolled = () => false, tool = () => false, now = Date.now }) {
  // What the author wrote on a task belongs to the task, however many pull requests it has.
  db.exec(`CREATE TABLE IF NOT EXISTS tet_pull_handovers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS tet_task_words (uid TEXT PRIMARY KEY, text TEXT, next TEXT)`);
  const sql = db.createTagStore();
  const read = id => JSON.parse(sql.get`SELECT data FROM tet_pull_handovers WHERE id=${id}`?.data ?? "null");
  const save = op => sql.run`INSERT INTO tet_pull_handovers VALUES (${op.id},${JSON.stringify(op)}) ON CONFLICT(id) DO UPDATE SET data=excluded.data`;
  const space = id => {
    try { return getSpace(id); } catch (error) {
      if (error.status !== 404) throw error;
    }
  };
  const holder = project => space(project)?.parentId ?? "personal";
  const current = (op, task) => holder(task.project) === op.spaceId && op.tasks.some(link => link.uid === task.uid && link.project === task.project);
  const at = () => new Date(now()).toISOString();
  const openTasks = op => op.tasks.filter(link => !link.closed && space(link.project));
  const wrote = (op, threadId, parentThreadId) => [op.pull.thread, op.pull.by].some(id => id && (id === threadId || id === parentThreadId));

  // Who takes this pull request further. The tasks, the commit and the verdict only for a caller who sees the project.
  function stands(op, caller) {
    const owner = op.external ?? "nostreka", first = space(op.tasks[0].project);
    if (!first || !sees(caller, first)) return { owner };
    const { head, review } = op.pull;
    return { owner, head, tasks: openTasks(op).map(link => `${space(link.project).kataProject}#${link.ref}`),
      ...(review && { verdict: review.verdict }),
      ...(op.after?.length && { after: op.after.map(({ url, place, kind }) => ({ pull: url, place, kind })) }),
      ...(op.back && { back: op.back }) };
  }
  const taken = (op, caller) => ({ ...elsewhere, ...stands(op, caller) });

  function normalizeAfter(after, id, caller) {
    if (!Array.isArray(after) || after.length > 20) fail(400, "Give up to 20 prerequisite pull requests.");
    const list = [], seen = new Set();
    for (const item of after) {
      if (!item || typeof item !== "object" || Array.isArray(item)) fail(400, "Each prerequisite must name a pull request.");
      const parsed = pullLink(item.pull), depId = keyOf(parsed);
      if (depId === id) fail(400, "A pull request cannot depend on itself.");
      const dep = read(depId), first = dep && space(dep.tasks[0]?.project);
      if (!dep || !first || !sees(caller, first)) fail(400, `Hand over ${parsed.url} first.`);
      if (dep.external) fail(409, `${parsed.url} is delivered by ${dep.external}, not Nostreka.`);
      if (!enrolled(dep.spaceId, pullLink(dep.pull.url).repository))
        fail(400, `${dep.pull.url} is not tracked by Nostreka delivery, so nothing can wait on it.`);
      const rawPlace = item.place === undefined ? undefined : typeof item.place === "string" && item.place.trim().length > 0 && item.place.trim().length <= 100 ? item.place.trim() : fail(400, "Invalid prerequisite place.");
      const rawKind = item.kind === undefined ? undefined : depKinds.has(item.kind) ? item.kind : fail(400, "Invalid prerequisite kind.");
      let place, kind;
      if (rawPlace === "merged" || (!rawPlace && rawKind === "merged")) {
        if (rawKind && rawKind !== "merged") fail(400, "A merged prerequisite cannot require a release kind.");
        place = "merged"; kind = "merged";
      } else if (rawPlace === "published" || rawPlace === "GitHub Releases" || (!rawPlace && rawKind === "published")) {
        if (rawKind && rawKind !== "published") fail(400, "Publication cannot satisfy a non-publication prerequisite.");
        place = "GitHub Releases"; kind = "published";
      } else if (rawPlace === "installed" || (!rawPlace && rawKind === "installed")) {
        if (rawKind && rawKind !== "installed") fail(400, "An installation prerequisite requires kind installed.");
        place = "installed"; kind = "installed";
      } else if (!rawPlace || rawPlace === "live" || rawPlace === "deployed") {
        place = "live"; kind = rawKind ?? "deployed";
      } else {
        place = rawPlace; kind = rawKind ?? "deployed";
      }
      // Walk existing dependency edges to refuse cycles before saving.
      const queue = [depId], visited = new Set([depId]);
      while (queue.length) {
        const currentId = queue.shift();
        if (currentId === id) fail(400, `Circular dependency through ${dep.pull.url}.`);
        for (const edge of read(currentId)?.after ?? []) {
          if (!visited.has(edge.id)) {
            visited.add(edge.id);
            queue.push(edge.id);
          }
        }
      }
      const key = `${depId}\0${place}\0${kind}`;
      if (!seen.has(key)) {
        seen.add(key);
        list.push({ id: depId, url: dep.pull.url, place, kind });
      }
    }
    return list;
  }

  function normalizeBack(back) {
    if (back === null) return null;
    if (!back || typeof back !== "object" || Array.isArray(back)) fail(400, "Invalid callback request.");
    const when = typeof back.when === "string" ? back.when.trim() : "";
    if (!backStages.has(when)) fail(400, "Callback when must be merged, published, installed, deployed or live.");
    const why = typeof back.why === "string" ? back.why.trim().slice(0, 1000) : "";
    if (!why) fail(400, "Say why this thread needs to come back.");
    let places;
    if (back.places !== undefined) {
      if (when === "merged") fail(400, "A merged callback cannot name release places.");
      if (!Array.isArray(back.places) || !back.places.length || back.places.length > 20 ||
          back.places.some(place => typeof place !== "string" || !place.trim() || place.trim().length > 100))
        fail(400, "Invalid callback places.");
      places = [...new Set(back.places.map(place => place.trim()))];
    }
    return { when, ...(places && { places }), why };
  }

  // An earlier version kept the words with each pull request, so they can differ. What stands on the task tells which ones are
  // current. When another pull request has already replaced them there, the last handover had the newest.
  function earlierWords(uid, before) {
    const found = sql.all`SELECT data->'$.words' AS words FROM tet_pull_handovers WHERE data->'$.words' IS NOT NULL ORDER BY data->>'$.pull.at' DESC`
      .map(row => JSON.parse(row.words)[uid]).filter(Boolean);
    const shown = found.filter(({ text }) => text && text === before?.text);
    return shown.find(({ next }) => next && before.next?.endsWith(next)) ?? shown[0] ?? found[0];
  }

  // Where a computer's own tool delivers, the author's words stay on the task and Nostreka adds one line of progress above what
  // the author wants checked. `before` is what stands there now.
  function dress(op, uid, before, next) {
    if (!next || !tool(op) || ["decide", "accept"].includes(next.state)) return next;
    // Another tool signs its own line on top of the author's words.
    if (before && before.by !== "nostreka") sql.run`INSERT OR REPLACE INTO tet_task_words VALUES (${uid},${before.text ?? null},
      ${(before.by ? before.next?.split("\n").slice(1).join("\n") : before.next) ?? null})`;
    let words = sql.get`SELECT text, next FROM tet_task_words WHERE uid=${uid}`;
    if (!words && (words = earlierWords(uid, before))) sql.run`INSERT INTO tet_task_words VALUES (${uid},${words.text ?? null},${words.next ?? null})`;
    const { text, next: check } = words ?? {};
    return { ...next, by: "nostreka", text: text || next.text, next: [text && next.text, check || next.next].filter(Boolean).join("\n") || undefined };
  }

  // One home serves the ledger. Keep a second request out between looking up a project and creating its first task,
  // and a late caretaker note out between a verdict and its projection. Never hold SQLite across a ledger request.
  let tail = Promise.resolve();
  function serial(action) {
    const run = tail.then(action);
    tail = run.catch(() => {});
    return run;
  }

  // Before the home kept receipts, the task was the only record. Look across all Spaces before filtering by caller.
  // An external tool continues to announce new heads through its own entries. Never write those entries back.
  function observe(id, rows) {
    const op = read(id);
    // Follow the project of the owning task, never an unrelated task naming the same pull request.
    const project = op && space(op.tasks[0].project);
    if (project && holder(project.id) !== op.spaceId) {
      op.spaceId = holder(project.id);
      delete op.caller;
      // What the person allows in the new Space is about changes handed over there.
      delete op.handedAt;
      save(op);
    }
    const candidates = rows.filter(({ task, pull }) => {
      if (!space(task.project)) return false;
      if (!op) return true;
      if (!op.external) return pull.merges && current(op, task);
      return pull.merges === op.external && holder(task.project) === op.spaceId;
    });
    if (!candidates.length) return op;
    candidates.sort((a, b) => Number(!!b.pull.merges) - Number(!!a.pull.merges) || Date.parse(b.pull.at) - Date.parse(a.pull.at));
    const { task, pull } = candidates[0];
    const spaceId = holder(task.project);
    const tasks = candidates.filter(row => row.pull.merges === pull.merges && row.pull.head === pull.head && holder(row.task.project) === spaceId)
      .map(row => linkOf(row.task));
    if (!op) {
      const first = { id, spaceId, tasks, external: pull.merges, pull, previous: [] };
      save(first);
      return first;
    }
    // A force-push can revisit a commit. An older announcement left on a different task cannot undo it.
    const elapsed = Date.parse(pull.at) - Date.parse(op.pull.at) || 0;
    const same = op.pull.head === pull.head;
    if (op.external && !same && (elapsed < 0 || (elapsed === 0 && op.previous.includes(pull.head)))) return op;
    if (!op.external || !same || elapsed > 0) {
      if (!same) op.previous.push(op.pull.head);
      // The tool names one thread. Keep the author and its parent when it is one of them, so that neither reviews the change.
      const { thread, by } = pull.thread && [op.pull.thread, op.pull.by].includes(pull.thread) ? op.pull : pull;
      op.pull = { ...pull, thread, by, review: same ? op.pull.review : undefined };
      op.external = pull.merges;
      op.tasks = tasks;
      save(op);
    } else if (!isDeepStrictEqual(tasks, op.tasks)) save(Object.assign(op, { tasks }));
    return op;
  }

  async function entries(signal) {
    const tasks = await kata.handed(signal);
    return Map.groupBy(tasks.filter(task => task.stage !== "done").flatMap(task => task.pulls.map(pull => ({ task, pull }))),
      ({ pull }) => keyOf(pullLink(pull.url)));
  }

  // Retry a lost projection on the next round, using the same revision checks as ordinary task writes.
  async function projectToTask(op, link, signal) {
    const { url, head, thread, by, at, review } = op.pull;
    const project = space(link.project);
    if (!project || holder(link.project) !== op.spaceId) return;
    // Only tries that failed by themselves are no question. A review the person stopped still is.
    const quiet = !!review?.spent && reported(link.project) && !await kata.alone(project, link.ref, signal);
    await kata.changePulls(project, link.ref, data => {
      const { issue, metadata, pulls } = data;
      if (issue.uid !== link.uid || issue.status !== "open") return;
      const found = pulls.find(item => keyOf(pullLink(item.url)) === op.id);
      if (found?.merges !== op.external || (op.external && found.head !== head))
        fail(409, "The handover changed. Check the current owner and commit before continuing.");
      const key = found?.url ?? url;
      const before = metadata["nostreka.now"];
      const said = patch => patch?.["nostreka.now"] ? { ...patch, "nostreka.now": dress(op, link.uid, before, patch["nostreka.now"]) } : patch;
      const patch = op.external ? undefined : said(handing(key, { head, thread, by, at })(data));
      if (!review) {
        // A task can contain a verdict copied from another handover. Only a home receipt settles this head.
        if (metadata["nostreka.reviews"]?.[key]?.head !== head) return patch;
        const other = { ...metadata["nostreka.reviews"] };
        delete other[key];
        return { ...patch, "nostreka.reviews": other };
      }
      const next = patch ? { ...metadata, ...patch } : metadata;
      const verdict = said(judging(key, review, automatic(op), quiet)({ issue, metadata: next, pulls: pullsOf(next) }));
      return patch ? { ...patch, ...verdict } : verdict;
    }, signal);
  }

  async function handed(signal) {
    const groups = await entries(signal);
    // A task can lose its entire metadata map. A closed task or a recorded merge is not a request for another review.
    for (const { id } of sql.all`SELECT id FROM tet_pull_handovers WHERE data->>'$.external' IS NULL`) {
      if (!groups.has(id)) groups.set(id, []);
    }
    const result = new Map();
    for (const [id, rows] of groups) {
      const op = observe(id, rows);
      if (!op) continue;
      for (const link of op.tasks) {
        if (!space(link.project) || holder(link.project) !== op.spaceId) continue;
        const row = rows.find(row => row.task.uid === link.uid && current(op, row.task));
        if (row?.pull.merges !== op.external || (op.external && row.pull.head !== op.pull.head)) continue;
        let task = row?.task;
        if (!task) {
          if (link.closed) continue;
          try { task = await kata.pullTask(space(link.project), link.ref, signal); } catch (error) {
            if (error.status === 404) continue;
            throw error;
          }
          if (task.uid !== link.uid || (task.stage === "done" && !tool(op)) || task.delivery?.pulls.some(p => p.url === op.pull.url && p.state !== "queued")) {
            link.closed = true;
            save(op);
            continue;
          }
        }
        if (!matches(row?.pull, op.pull)) await projectToTask(op, link, signal);
        if (!result.has(task.uid)) result.set(task.uid, { ...task, pulls: [] });
        result.get(task.uid).pulls.push(op.pull);
      }
    }
    return [...result.values()];
  }

  // The tool keeps its own queue and names the pull request on the task itself. Where the home already did that, the entry
  // passes to the tool at once, so that nobody else acts on it until then.
  async function claim(caller, op, { id, url, head, base, merges, thread, by, environmentId, project, ref, spaceId }, signal) {
    const target = await kata.pullTask(project, ref, signal);
    if (target.stage === "done") fail(409, "This task is closed. Name an open one.");
    if (op && !op.external && !wrote(op, by, thread) && !current(op, target)) return taken(op, caller);
    const same = op?.pull.head === head;
    // A parent can announce what its subagent wrote. Neither of them may review that commit.
    if (same && wrote(op, by, thread)) ({ thread, by } = op.pull);
    const links = op && !op.external ? openTasks(op) : [];
    const next = { ...op, id, spaceId, external: merges, base: base ?? (same ? op.base : undefined), environmentId, caller: caller.id,
      pull: { url: op?.pull.url ?? url, head, thread, by, merges, at: at(), ...(same && { review: op.pull.review }) },
      tasks: [linkOf(target), ...links.filter(link => link.uid !== target.uid)],
      previous: [...op?.previous ?? [], ...(op && !same ? [op.pull.head] : [])] };
    delete next.undelivered;
    save(next);
    for (const link of links) await kata.changePulls(space(link.project), link.ref, ({ issue, metadata, pulls }) => {
      const found = pulls.find(item => keyOf(pullLink(item.url)) === id);
      if (issue.uid === link.uid && issue.status === "open" && found && !found.merges)
        return { "nostreka.pulls": { ...metadata["nostreka.pulls"], [found.url]: { head, thread, by, at: next.pull.at, merges } } };
    }, signal);
    return { status: "handed-over", ...stands(next, caller) };
  }

  async function pullStatus(caller, { pull, threadId, parentThreadId }, signal) {
    const id = keyOf(pullLink(pull)), rows = (await entries(signal)).get(id) ?? [], op = observe(id, rows);
    if (!op) return { status: rows.length ? "already-handed-over" : "not-handed-over" };
    return { status: "handed-over", ...stands(op, caller), yours: wrote(op, threadId, parentThreadId) };
  }

  async function handOverPull(caller, { pull, head, base, task, title, merges, after, back, now: urgent, skipReview, computer, threadId, parentThreadId, environmentId }, signal) {
    const parsed = pullLink(pull), id = keyOf(parsed);
    headOf(head);
    if (base !== undefined) headOf(base);
    if (typeof threadId !== "string" || !threadId) fail(400, "Hand it over from the conversation that made the change.");
    if (merges !== undefined && (typeof merges !== "string" || !/^[\w.-]{1,40}$/.test(merges) || merges === "nostreka"))
      fail(400, "Give the name of the tool that merges.");
    if (merges && task === undefined) fail(400, "Name the task as project#ref.");
    if (merges && (after !== undefined || back !== undefined)) fail(400, "External delivery tools track their own dependencies and callbacks.");
    const nextAfter = after !== undefined ? normalizeAfter(after, id, caller) : undefined;
    const nextBack = back !== undefined ? normalizeBack(back) : undefined;
    for (const text of [urgent, skipReview, computer]) if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > 1000)) fail(400, "Give a short reason.");
    const rows = (await entries(signal)).get(id) ?? [];
    let op = observe(id, rows);
    if (!op && rows.length) return elsewhere;
    // Another agent goes on with work that a tool delivers by naming its task, as the rules of that computer say.
    const named = typeof task === "string" ? task.trim().toLowerCase() : "";
    const joins = !!op && !merges && !op.external && op.spaceId === holder(op.tasks[0].project) && tool(op) &&
      (op.cancelled || openTasks(op).some(link => `${space(link.project).kataProject}#${link.ref}`.toLowerCase() === named));
    let repair = false;
    if (op && merges) {
      const first = space(op.tasks[0].project);
      if ((op.external && op.external !== merges) || !first || !sees(caller, first)) return taken(op, caller);
    } else if (op) {
      const first = space(op.tasks[0].project);
      if (op.external || !first || !sees(caller, first) || holder(first.id) !== op.spaceId ||
          (op.environmentId && op.environmentId !== environmentId && !joins)) return taken(op, caller);
      repair = !wrote(op, threadId, parentThreadId) && !joins;
      if (repair) {
        if (!op.undelivered || op.pull.head === head ||
            (caller.parentId ?? caller.id) !== op.spaceId) return taken(op, caller);
      } else if (op.caller && op.caller !== caller.id && !joins) return taken(op, caller);
    }
    let project, ref;
    if (task !== undefined) {
      const [, name, short] = typeof task === "string" && /^([^#\s]+)#([0-9a-z]{4,26})$/i.exec(task.trim()) || [];
      if (!name) fail(400, "Name the task as project#ref.");
      project = findProject(caller, name);
      ref = short.toLowerCase();
    } else if (op) {
      project = space(op.tasks[0].project);
      ref = op.tasks[0].ref;
    } else {
      if (typeof title !== "string" || !title.trim()) fail(400, "Name the task, or give a title that says in one sentence what changes for people.");
      checkNewTask({ environmentId, threadId, parentThreadId });
      let projectId = await kata.projectOf(parsed.repository, signal);
      if (!projectId) {
        projectId = await kata.createProject(parsed.repository, signal);
        await discoverProjects();
      }
      project = space(projectId);
      if (!project || !sees(caller, project)) fail(404, "The project of this repository is unavailable here. Name a task as project#ref.");
    }
    const owner = space(holder(project.id));
    if (op && op.spaceId !== owner?.id) return taken(op, caller);
    // A tool that merges owns the delivery whether or not somebody reviews here. It learns that from the verdict.
    if (merges && owner) return claim(caller, op, { id, url: parsed.url, head, base, merges, thread: parentThreadId || threadId, by: threadId,
      environmentId, project, ref, spaceId: owner.id }, signal);
    if (op?.previous.includes(head)) fail(409, "A newer commit was handed over. Check the current head before continuing.");
    if (!owner || owner.archived) return manual;
    const { reviews, work } = care(owner);
    const tracking = enrolled(owner.id, parsed.repository);
    if (nextBack && !tracking) fail(400, "Delivery callbacks require merge or release tracking for this repository in Space settings.");
    if (nextAfter?.length && !tracking) fail(400, "Delivery dependencies require merge or release tracking for this repository in Space settings.");
    if (!reviews && !tracking) return manual;
    if (skipReview === undefined && op?.pull.head === head && !op.cancelled && ["unavailable", "skipped"].includes(op.pull.review?.verdict))
      return { review: false, ...(tool(op) && automatic(op) && { delivery: true }), next: "The automatic review could not run. Have a fresh subagent review this commit and record its verdict before merging." };
    const url = op?.pull.url ?? parsed.url;
    const entry = { head, thread: parentThreadId || threadId, by: threadId, at: at() };
    if (!ref) ref = await kata.create(project, { title: title.trim().slice(0, 200), body: url, once: "pull:" + url,
      metadata: { "nostreka.involve": "trust", "seszat.threads": [entry.thread], "nostreka.pulls": { [url]: entry }, "nostreka.now": handedNow(url, entry, title) } }, signal);
    const target = await kata.pullTask(project, ref, signal);
    if (target.stage === "done") fail(409, "This task is closed. Name an open one, or give a title for a new one.");
    if (target.pulls.some(item => item.merges && keyOf(pullLink(item.url)) === id)) return elsewhere;
    // Where the home merges or tracks a release, it also reports on the task. Two tools that report on one task would contradict each other.
    if (tracking) {
      const linked = op ? openTasks(op).filter(link => link.uid !== target.uid) : [];
      for (const row of [target, ...await Promise.all(linked.map(link => kata.pullTask(space(link.project), link.ref, signal)))]) {
        const other = row.delivery?.pulls.find(item => {
          const key = keyOf(pullLink(item.url)), known = read(key);
          return key !== id && ["queued", "stopped", "merged"].includes(item.state) && (!known || known.external);
        });
        if (other) fail(409, `${space(row.project).kataProject}#${row.ref} waits for ${other.url}, which another tool delivers. Name another task, or hand this over again once that one is out.`);
      }
    }
    if (repair) {
      // The caretaker can start the repair before the new thread appears on the task.
      const assigned = work.some(job => job.environmentId === environmentId && job.threadId === entry.thread &&
        !["pull", "review"].includes(job.reason) && job.tasks.some(item => item.project === project.id && item.ref === ref));
      if (!current(op, target) || !(assigned || target.threadIds?.includes(entry.thread))) return taken(op, caller);
      op.caller = caller.id;
    }
    if (!op) op = { id, spaceId: owner.id, pull: { url, ...entry }, tasks: [], previous: [] };
    const own = tool(op);
    if ((urgent !== undefined || skipReview !== undefined) && !own) fail(400, "Only a computer’s own delivery tool takes these options.");
    if (joins) {
      Object.assign(op, { caller: caller.id, environmentId });
      if (op.cancelled) op.tasks = [];
      op.pull = { ...op.pull, thread: entry.thread, by: entry.by };
    }
    delete op.cancelled;
    for (const [key, value] of Object.entries({ urgent, computer })) {
      if (value !== undefined) op[key] = value.trim();
      else delete op[key];
    }
    // The operator binds the host and the home database binds the person. A forge account needs a separate grant.
    op.caller ??= caller.id;
    op.environmentId ??= environmentId;
    op.base ??= base;
    // A consent of the person covers only what an agent handed over after it.
    op.handedAt = entry.at;
    if (op.pull.head !== head) {
      op.previous.push(op.pull.head);
      op.pull = { url, ...entry, before: op.pull.review };
      delete op.undelivered;
      op.base = base;
    }
    // The author says that a fresh agent has read this commit, or that it can't wait. It stands on the task like a verdict.
    if (skipReview !== undefined) op.pull.review = { head, verdict: "ok", text: `Without a review here. The author’s reason: ${skipReview.trim()}`, at: entry.at };
    if (nextAfter !== undefined) {
      if (nextAfter.length) op.after = nextAfter;
      else delete op.after;
    }
    if (nextBack !== undefined) {
      if (nextBack) op.back = nextBack;
      else delete op.back;
    }
    const linked = op.tasks.find(link => link.uid === target.uid);
    if (linked) Object.assign(linked, linkOf(target), { closed: undefined });
    else op.tasks.push(linkOf(target));
    save(op);
    for (const link of op.tasks) {
      const row = rows.find(row => row.task.uid === link.uid);
      if (!link.closed && !matches(row?.pull, op.pull)) await projectToTask(op, link, signal);
    }
    const delivery = own && automatic(op) ? { delivery: true } : undefined;
    if (skipReview !== undefined) return { review: false, ...delivery, task: `${project.kataProject}#${ref}`, next: "Nostreka merges it once the checks pass. Don't merge it yourself. " + goOn };
    if (!reviews && !automatic(op)) return { review: false, task: `${project.kataProject}#${ref}`,
      next: "Nostreka will follow the release after a manual merge on the configured branch. " + manual.next };
    if (!reviews) return { review: false, ...delivery, task: `${project.kataProject}#${ref}`, next: "Nostreka merges it once the checks pass and an independent review is recorded, " +
      "but nobody reviews here by itself. Have a fresh subagent review this commit and record its verdict with `record_review`. Don't merge it yourself. " + goOn };
    return { review: true, ...delivery, task: `${project.kataProject}#${ref}`, next: "A fresh agent reviews it. You get a message only if it finds a real fault. " +
      "Don't wait for the review or for CI, and don't merge. " + goOn };
  }

  async function recordReview(caller, { pull, head, verdict, text, threadId }, signal) {
    const id = keyOf(pullLink(pull));
    if (typeof threadId !== "string" || !threadId) fail(400, "Record the review from the conversation that read the change.");
    headOf(head);
    if (!["ok", "faults"].includes(verdict)) fail(400, "The verdict is ok or faults.");
    if (verdict === "faults" && !(typeof text === "string" && text.trim())) fail(400, "Tell the author what to repair.");
    const rows = (await entries(signal)).get(id) ?? [];
    const op = observe(id, rows);
    const mine = op && rows.filter(row => current(op, row.task) && row.pull.merges === op.external && space(row.task.project) && sees(caller, space(row.task.project)));
    if (!mine?.length) fail(404, "Nobody handed this pull request over, or it is already merged.");
    if ([op.pull, ...mine.map(row => row.pull)].some(item => [item.thread, item.by].includes(threadId))) fail(403, "The author can't review their own change.");
    if (op.pull.head !== head) fail(409, `The pull request was handed over again at commit ${op.pull.head}. Read what has changed since and record your verdict for that one.`);
    const note = text ? String(text).trim().slice(0, 8000) : undefined;
    if (op.pull.review?.verdict !== verdict || op.pull.review.text !== note)
      op.pull.review = { head, verdict, ...(note && { text: note }), at: at() };
    save(op);
    for (const { task, pull } of mine) if (!matches(pull, op.pull)) await projectToTask(op, task, signal);
    return { recorded: verdict, next: "Finish any other reviews assigned to this thread, then end your turn." };
  }

  return {
    automatic: pull => { const op = read(keyOf(pullLink(pull.url))); return !!op && automatic(op); },
    byId: id => read(id),
    // Every handover as of the last look at the tasks.
    current: () => sql.all`SELECT data FROM tet_pull_handovers`.map(row => JSON.parse(row.data)),
    // The home itself brought the base branch into the head. The author handed that over with the change.
    advance: (pull, head, signal) => serial(async () => {
      const op = read(keyOf(pullLink(pull.url)));
      if (!op || op.external || op.pull.head !== pull.head) return;
      op.previous.push(op.pull.head);
      op.pull = { url: op.pull.url, head, thread: op.pull.thread, by: op.pull.by, at: at(), before: op.pull.review };
      delete op.undelivered;
      delete op.base;
      save(op);
      for (const link of op.tasks) if (!link.closed) await projectToTask(op, link, signal);
    }),
    // Shows on every task how far the home has brought it. What the person or another tool wrote stays.
    deliver: (op, entry, spoken, signal, schedule) => serial(async () => {
      const { id, tasks, spaceId } = op, own = tool(op);
      const over = entry.state !== "queued" && entry.state !== "stopped";
      let busy = false;
      for (const link of tasks) {
        const project = space(link.project);
        if (!project || holder(link.project) !== spaceId) continue;
        await kata.changePulls(project, link.ref, ({ issue, metadata, pulls }) => {
          const found = pulls.find(item => keyOf(pullLink(item.url)) === id);
          if (issue.uid !== link.uid || issue.status !== "open" || found?.merges) return;
          const before = metadata["nostreka.delivery"] ?? {}, others = (Array.isArray(before.pulls) ? before.pulls : []).filter(item => item?.url !== entry.url);
          const patch = { "nostreka.delivery": { ...before, pulls: [...others, entry], ...(schedule && { schedule }) } };
          if (over && found) {
            const { [found.url]: _, ...rest } = metadata["nostreka.pulls"];
            patch["nostreka.pulls"] = rest;
          }
          // The task is over only with its last pull request.
          const more = spoken?.state === "check" && (pulls.some(item => item !== found) || others.some(item => ["queued", "stopped", "merged"].includes(item?.state)));
          // Only the unchanged question or manual-merge accept written by us belongs to us.
          // Human decisions, pauses and human acceptance stay untouched.
          const now = metadata["nostreka.now"];
          const ours = spoken?.questions?.[link.uid] && isDeepStrictEqual(now, spoken.questions[link.uid]) &&
            !metadata["nostreka.paused"] && !held({ ...issue, metadata: { ...metadata, "nostreka.now": undefined } });
          const ownAccept = now?.state === "accept" && ((spoken?.ownAccept?.[link.uid] && isDeepStrictEqual(now, spoken.ownAccept[link.uid])) ||
            ["Przejrzane i gotowe do scalenia.", "Reviewed and ready to merge."].includes(now.text));
          const accepted = now?.state === "accept" && !ownAccept;
          if (spoken && ((!held(issue) && !accepted) || ours)) {
            if (spoken.onlyFromWaiting && now?.state && now.state !== "waiting") return patch;
            // An agent that says it is still at the task ends that by itself, by handing over the rest or by waiting.
            if (own && now?.state === "working" && now.by !== "nostreka" && spoken.state !== "working") {
              busy = true;
              return patch;
            }
            if (!more || ours) patch["nostreka.now"] = dress(op, link.uid, now, { state: more ? "waiting" : spoken.state, at: entry.at, by: "nostreka", ...spoken.say(issue.title, now?.text) });
            if (spoken.state === "decide" && spoken.questions) spoken.questions[link.uid] = patch["nostreka.now"];
            if (spoken.state === "accept" && spoken.ownAccept) spoken.ownAccept[link.uid] = patch["nostreka.now"];
          }
          return patch;
        }, signal);
      }
      return { busy };
    }),
    // Takes a change back before it is merged. Its tasks keep everything else.
    cancel: (caller, { pull, threadId, parentThreadId, environmentId }, signal) => serial(async () => {
      const id = keyOf(pullLink(pull)), op = observe(id, (await entries(signal)).get(id) ?? []), first = op && space(op.tasks[0].project);
      if (!op || op.external || !op.handedAt || !first || !sees(caller, first)) fail(404, "Nostreka does not deliver this pull request.");
      for (const link of op.tasks) {
        const project = space(link.project);
        if (!project || link.closed) continue;
        await kata.changePulls(project, link.ref, ({ issue, metadata, pulls }) => {
          const found = pulls.find(item => keyOf(pullLink(item.url)) === id);
          if (issue.uid !== link.uid || issue.status !== "open" || !found || found.merges) return;
          const { [found.url]: _, ...rest } = metadata["nostreka.pulls"], before = metadata["nostreka.delivery"] ?? {};
          const others = (Array.isArray(before.pulls) ? before.pulls : []).filter(item => item?.url !== op.pull.url);
          return { "nostreka.pulls": rest, "nostreka.delivery": { ...before, pulls: [...others, { url: op.pull.url, state: "cancelled", at: at(), head: op.pull.head, reason: "cancelled" }] } };
        }, signal);
        link.closed = true;
      }
      delete op.handedAt;
      save(Object.assign(op, { cancelled: true }));
      return { cancelled: true };
    }),
    // It was merged after all, so it goes on where it was.
    restore: (id, handedAt) => serial(() => {
      const { cancelled, ...op } = read(id);
      save(Object.assign(op, { handedAt }));
      return op;
    }),
    // Who takes it further and in which Space as of now, also when a tool or a move changed that since the last round.
    receipt: (pull, signal) => serial(async () => {
      const id = keyOf(pullLink(pull));
      return observe(id, (await entries(signal)).get(id) ?? []);
    }),
    handed: signal => serial(() => handed(signal)),
    handOverPull: (...args) => serial(() => handOverPull(...args)),
    pullStatus: (...args) => serial(() => pullStatus(...args)),
    recordReview: (...args) => serial(() => recordReview(...args)),
    undelivered: pull => serial(() => {
      const op = read(keyOf(pullLink(pull.url)));
      if (op && !op.external && matches(op.pull, pull)) save({ ...op, undelivered: true });
    }),
    note: (pull, review, signal) => serial(async () => {
      const op = read(keyOf(pullLink(pull.url)));
      if (!op || op.pull.head !== review.head || settled(op.pull)) return;
      op.pull.review = review;
      save(op);
      for (const link of op.tasks) if (!link.closed) await projectToTask(op, link, signal);
    }),
  };
}
