// SPDX-License-Identifier: MPL-2.0
import { PlacesUtils } from "resource://gre/modules/PlacesUtils.sys.mjs";
import { destination, order } from "./NostrekaSharing.sys.mjs";

const { bookmarks, history } = PlacesUtils;
const roots = [bookmarks.toolbarGuid, bookmarks.menuGuid, bookmarks.unfiledGuid, bookmarks.mobileGuid];
const folder = bookmarks.TYPE_FOLDER;
const link = bookmarks.TYPE_BOOKMARK;
const separator = bookmarks.TYPE_SEPARATOR;
const transitions = [1, 2, 3, 5, 6, 9];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const validId = id => typeof id === "string" && /^[\w-]{12}$/.test(id);
const validTitle = value => typeof value === "string" && value.length <= 4096;

export function observePlaces(changed) {
  const events = ["bookmark-added", "bookmark-removed", "bookmark-moved", "bookmark-guid-changed",
    "bookmark-title-changed", "bookmark-url-changed", "page-visited", "page-removed", "history-cleared"];
  const listener = entries => {
    for (const name of new Set(entries.map(e => e.type.startsWith("bookmark-") ? "bookmarks" : "history"))) {
      changed(name);
    }
  };
  PlacesUtils.observers.addListener(events, listener);
  return () => PlacesUtils.observers.removeListener(events, listener);
}

async function collectBookmarks(db, excluded) {
  const children = new Map();
  await db.executeCached(`SELECT b.guid, b.type, b.title, p.url, parent.guid AS parentGuid
    FROM moz_bookmarks b JOIN moz_bookmarks parent ON parent.id = b.parent
    LEFT JOIN moz_places p ON b.fk = p.id ORDER BY b.parent, b.position`, null, row => {
    const parentGuid = row.getResultByName("parentGuid");
    const guid = row.getResultByName("guid");
    const type = row.getResultByName("type");
    if (!validId(guid) || ![folder, link, separator].includes(type)) return;
    const item = { parentGuid, type };
    if (type !== separator) item.title = (row.getResultByName("title") || "").slice(0, 4096);
    if (type === link) {
      item.url = destination(row.getResultByName("url"), false, excluded);
      if (!item.url) return;
    }
    if (!children.has(parentGuid)) children.set(parentGuid, []);
    children.get(parentGuid).push([guid, item]);
  });
  const result = {};
  const pending = [...roots];
  for (const root of roots) result[root] = { type: folder };
  for (const parent of pending) {
    const list = result[parent].children = [];
    for (const [id, item] of children.get(parent) ?? []) {
      if (result[id]) continue;
      result[id] = item;
      list.push(id);
      if (item.type === folder) pending.push(id);
    }
  }
  return result;
}

async function collectHistory(db, excluded) {
  const pages = {};
  const now = Date.now();
  // Match the history importer. No downloads, embedded frames or referrers.
  let previous, page;
  await db.executeCached(`SELECT p.id, p.url, p.title, v.visit_date, v.visit_type
    FROM moz_places p JOIN moz_historyvisits v ON p.id = v.place_id
    WHERE v.visit_type IN (${transitions.join(",")}) AND p.hidden = 0
    ORDER BY p.id, v.visit_date, v.visit_type`, null, row => {
    const time = Math.floor(row.getResultByName("visit_date") / 1000);
    if (!(time > 0) || time > now) return;
    const id = row.getResultByName("id");
    if (id !== previous) {
      previous = id;
      const url = destination(row.getResultByName("url"), false, excluded);
      page = url && (pages[url] ??= { title: (row.getResultByName("title") || "").slice(0, 4096), visits: [] });
    }
    if (!page) return;
    const transition = row.getResultByName("visit_type");
    // Microsecond order can interleave transitions within a millisecond.
    // Keep that small group sorted and unique for the shared baseline.
    const visits = page.visits;
    let i = visits.length;
    while (i && visits[i - 1][0] === time && visits[i - 1][1] > transition) i--;
    if (i && visits[i - 1][0] === time && visits[i - 1][1] === transition) return;
    if (i === visits.length) visits.push([time, transition]);
    else visits.splice(i, 0, [time, transition]);
  });
  return pages;
}

export async function collectPlaces(name, excluded) {
  const db = await PlacesUtils.promiseDBConnection();
  return name === "bookmarks" ? collectBookmarks(db, excluded) : collectHistory(db, excluded);
}

function check(condition) {
  if (!condition) throw new Error("Invalid Places data");
}

// Validate before making any privileged Places call. Walk from the four
// bookmark roots so an incoming GUID can't address tags or other local trees.
function treeOrder(items) {
  if (!Object.keys(items).length) return [];
  const queue = [...roots], seen = new Set(roots);
  for (const id of queue) {
    const row = items[id];
    check(row && (roots.includes(id) ? row.type === folder && !row.parentGuid : validId(row.parentGuid)));
    if (row.type !== folder) continue;
    check(Array.isArray(row.children));
    for (const child of row.children) {
      check(validId(child) && !seen.has(child) && items[child]?.parentGuid === id);
      seen.add(child);
      queue.push(child);
    }
  }
  check(seen.size === Object.keys(items).length);
  return queue;
}

function mergeBookmarks(base, local, remote) {
  treeOrder(remote);
  const merged = structuredClone(remote);
  // A move out of a folder can race the deletion of that folder and its subtree.
  function movedOut(id, kept, removed) {
    for (let parent = id; kept[parent]?.parentGuid; parent = kept[parent].parentGuid) {
      const old = base[parent]?.parentGuid;
      if (old && old !== kept[parent].parentGuid && !removed[old]) return true;
    }
    return false;
  }
  for (const guid of new Set([...Object.keys(base), ...Object.keys(local)])) {
    const before = base[guid], current = local[guid], next = merged[guid];
    if (!current) {
      if (!movedOut(guid, remote, local)) delete merged[guid];
      continue;
    }
    if (!next) {
      if (!before || movedOut(guid, local, remote)) merged[guid] = structuredClone(current);
      continue;
    }
    check(next.type === current.type);
    for (const [key, value] of Object.entries(current)) {
      if (same(before?.[key], value)) continue;
      next[key] = key === "children" ? order(before?.children, value, next.children) : value;
    }
  }
  // An offline move can lose its destination to a simultaneous folder
  // deletion, or form a cycle with another move. Keep the bookmark reachable.
  for (const [id, item] of Object.entries(merged)) {
    if (roots.includes(id)) continue;
    const seen = new Set([id]);
    for (let parent = item.parentGuid; !roots.includes(parent); parent = merged[parent].parentGuid) {
      if (seen.has(parent) || merged[parent]?.type !== folder) {
        item.parentGuid = bookmarks.unfiledGuid;
        break;
      }
      seen.add(parent);
    }
  }
  const placed = new Set(roots);
  for (const [id, item] of Object.entries(merged)) {
    if (item.type !== folder) continue;
    item.children = item.children.filter(child => merged[child]?.parentGuid === id && !placed.has(child) && placed.add(child));
  }
  for (const [id, item] of Object.entries(merged)) {
    if (!placed.has(id)) merged[item.parentGuid].children.push(id);
  }
  return merged;
}

// Visits are identified by URL, millisecond and transition. A clear only
// removes visits that this device had seen before it went offline.
function visitKey([time, transition]) {
  // The accepted Date range extends beyond safe integer packing.
  return time < 2 ** 49 ? time * 16 + transition : BigInt(time) * 16n + BigInt(transition);
}

function difference(visits, previous) {
  const seen = new Set(previous?.map(visitKey));
  return visits.filter(visit => !seen.has(visitKey(visit)));
}

function mergeHistory(base, local, remote) {
  const pages = { ...remote };
  const now = Date.now();
  for (const url of new Set([...Object.keys(base), ...Object.keys(local)])) {
    const old = base[url], current = local[url], latest = remote[url];
    if (same(current, old)) continue;
    // Places can't store a visit from a device whose clock runs ahead yet.
    const removed = difference(old?.visits ?? [], current?.visits).filter(([time]) => time <= now);
    const visits = difference(latest?.visits ?? [], removed).concat(
      difference(difference(current?.visits ?? [], old?.visits), latest?.visits));
    if (visits.length) {
      const title = current && current.title !== old?.title ? current.title : latest?.title ?? "";
      pages[url] = { ...latest, title, visits: visits.sort(([a, x], [b, y]) => a - b || x - y) };
    } else delete pages[url];
  }
  return pages;
}

export function mergePlaces(name, base, current, received, excluded) {
  check(received && typeof received === "object" && !Array.isArray(received));
  if (name === "bookmarks") {
    for (const [id, row] of Object.entries(received)) {
      check(validId(id) && row && [folder, link, separator].includes(row.type));
      if (row.type === link) check(row.url && destination(row.url, false, excluded) === row.url);
      if (!roots.includes(id) && row.type !== separator) check(validTitle(row.title));
    }
    return mergeBookmarks(base, current, received);
  }
  for (const [url, page] of Object.entries(received)) {
    check(url && destination(url, false, excluded) === url && validTitle(page?.title) && Array.isArray(page.visits));
    for (const visit of page.visits) {
      check(Array.isArray(visit) && visit.length === 2 && Number.isSafeInteger(visit[0]) &&
        visit[0] > 0 && visit[0] < 8640000000000000 && transitions.includes(visit[1]));
    }
  }
  return mergeHistory(base, current, received);
}

async function applyBookmarks(local, next) {
  const queue = treeOrder(next);
  // A GUID outside the collected tree can belong to a local entry that isn't
  // synced, such as a bookmark changed to file:// or a tag. Leave it and
  // anything placed inside it alone. The next merge drops it from the shared tree.
  const db = await PlacesUtils.promiseDBConnection();
  const existing = new Set((await db.executeCached("SELECT guid FROM moz_bookmarks")).map(r => r.getResultByName("guid")));
  const foreign = new Set();
  for (const guid of queue) {
    if (roots.includes(guid)) continue;
    const row = next[guid], previous = local[guid];
    const { parentGuid, type, title, url } = row;
    if (!previous) {
      if (existing.has(guid) || foreign.has(parentGuid)) {
        foreign.add(guid);
        continue;
      }
      const info = { guid, parentGuid, type };
      if (type !== separator) info.title = title;
      if (type === link) info.url = url;
      await bookmarks.insert(info);
    } else {
      const changes = { guid };
      if (parentGuid !== previous.parentGuid && !foreign.has(parentGuid)) {
        changes.parentGuid = parentGuid;
        changes.index = bookmarks.DEFAULT_INDEX;
      }
      if (type !== separator && title !== previous.title) changes.title = title;
      if (type === link && url !== previous.url) changes.url = url;
      if (Object.keys(changes).length > 1) await bookmarks.update(changes);
    }
  }
  for (const guid of treeOrder(local).reverse()) {
    if (next[guid] || roots.includes(guid)) continue;
    if (local[guid].type === folder && await bookmarks.fetch({ parentGuid: guid, index: 0 })) continue;
    await bookmarks.remove(guid, { preventRemovalOfNonEmptyFolders: true });
  }
  for (const guid of queue) {
    const children = next[guid].children?.filter(id => !foreign.has(id));
    if (foreign.has(guid) || !children?.length || same(children, local[guid]?.children)) continue;
    // Places moves unspecified children to the end. Leave local-only bookmarks
    // in their slots when the shared siblings change order.
    const rows = await db.executeCached(`SELECT guid FROM moz_bookmarks
      WHERE parent = (SELECT id FROM moz_bookmarks WHERE guid = :guid) ORDER BY position`, { guid });
    const live = rows.map(r => r.getResultByName("guid"));
    const shared = new Set(children);
    if (live.filter(id => shared.has(id)).length !== children.length) continue;
    let i = 0;
    const sorted = live.map(id => shared.has(id) ? children[i++] : id);
    if (!same(live, sorted)) await bookmarks.reorder(guid, sorted);
  }
}

async function applyHistory(local, next) {
  const additions = [];
  const removals = Object.entries(local).filter(([url, page]) => difference(page.visits, next[url]?.visits).length);
  let cleared = removals.filter(([url]) => !next[url]?.visits.length).map(([url]) => url);
  if (cleared.length) {
    // A page that loses every synced visit goes in one batch, unless Places
    // also keeps downloads, embeds or undated visits for it.
    const db = await PlacesUtils.promiseDBConnection();
    const other = new Set();
    const limit = Date.now() * 1000 + 999;
    for (let i = 0; i < cleared.length; i += 500) {
      const urls = cleared.slice(i, i + 500);
      await db.executeCached(`SELECT DISTINCT p.url FROM moz_places p
        JOIN moz_historyvisits v ON v.place_id = p.id
        WHERE p.url_hash IN (SELECT hash(value) FROM carray(:urls)) AND p.url IN carray(:urls)
          AND (v.visit_type NOT IN (${transitions.join(",")}) OR v.visit_date < 1000 OR v.visit_date > :limit)`,
        { urls, limit }, row => other.add(row.getResultByName("url")));
    }
    cleared = cleared.filter(url => !other.has(url));
    for (let i = 0; i < cleared.length; i += 500) await history.remove(cleared.slice(i, i + 500));
  }
  const batch = new Set(cleared);
  for (const [url, page] of removals) {
    if (batch.has(url)) continue;
    const kept = new Set(next[url]?.visits.map(visitKey));
    // One call per run of removed visits of one transition with no kept visit between them.
    const runs = [], open = new Map();
    for (const visit of [...page.visits].sort(([a, x], [b, y]) => a - b || x - y)) {
      const [time, transition] = visit;
      if (kept.has(visitKey(visit))) open.delete(transition);
      else if (open.has(transition)) open.get(transition)[1] = time;
      else {
        const run = [time, time, transition];
        runs.push(run);
        open.set(transition, run);
      }
    }
    let adjacent = false;
    for (const [begin, end, transition] of runs) {
      // Places stores microseconds and accepts only inclusive Date bounds.
      // An exact visit at the next millisecond may need to be put back.
      adjacent ||= kept.has(visitKey([end + 1, transition]));
      await history.removeVisitsByFilter({ url, transition, beginDate: new Date(begin), endDate: new Date(end + 1) });
    }
    if (adjacent) {
      const live = await history.fetch(url, { includeVisits: true });
      page.visits = live?.visits.map(v => [v.date.getTime(), v.transition]) ?? [];
    }
  }
  const now = Date.now();
  const baseline = { ...next };
  for (const [url, page] of Object.entries(next)) {
    // A future visit never reached Places. Leaving it in the local baseline
    // would turn its absence into a deletion once this clock catches up.
    const due = page.visits.filter(([time]) => time <= now);
    if (due.length !== page.visits.length) {
      if (due.length) baseline[url] = { ...page, visits: due };
      else delete baseline[url];
    }
    const visits = difference(due, local[url]?.visits);
    if (visits.length) additions.push({
      url, title: page.title, visits: visits.map(([time, transition]) => ({ date: new Date(time), transition })),
    });
    // Places takes a title only together with a visit. The baseline keeps the
    // local one, or the next sync would send it back as an edit made here.
    else if (baseline[url] && local[url] && page.title !== local[url].title) {
      baseline[url] = { ...baseline[url], title: local[url].title };
    }
  }
  for (let i = 0; i < additions.length; i += 250) await history.insertMany(additions.slice(i, i + 250));
  return baseline;
}

export function applyPlaces(name, local, next) {
  return name === "bookmarks" ? applyBookmarks(local, next) : applyHistory(local, next);
}
