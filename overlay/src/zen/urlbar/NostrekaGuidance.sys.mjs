// SPDX-License-Identifier: MPL-2.0
import { catalog, managed, host } from "./NostrekaHost.sys.mjs";
import { sync } from "./NostrekaSync.sys.mjs";

const t = (en, pl) => /^pl\b/i.test(Services.locale.requestedLocale) ? pl : en;
const denied = () => { throw Object.assign(new Error(t("Editing access ended.", "Dostęp do edycji wygasł.")),
  { status: 403, userSafe: true }); };
const label = text => String(text).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
const computer = device => label(device.name) + " · " + device.id.slice(0, 12);

function scope(view, allowOffline = false) {
  const work = !view.mode && !view.parentThreadId && !view.threadTab && !view.attachmentId;
  const environmentId = work ? catalog?.homeEnvironmentId : view.environmentId;
  // A thread follows the Rules & Skills of Personal, whichever open Space it is in.
  const spaceId = work ? "personal" : view.spaceId ?? "personal";
  const fleet = sync.fleet;
  if (!fleet || managed || (!work && view.mode !== "tet") || (view.originRef && !(work && view.threadId)) || !catalog || (!allowOffline && !catalog.available) ||
      catalog.homeEnvironmentId !== environmentId) return;
  const space = catalog.spaces.find(s => s.id === spaceId && !s.archived);
  if (!space || (work && !catalog.spaces.find(s => s.id === (view.spaceId ?? "personal"))?.open)) return;
  if (catalog.remote) {
    const editor = sync.tetEditor(environmentId, spaceId);
    if (!editor) return;
    const { home, route, grant } = editor;
    // Tet access is enough for a current home. An older one needs a separate grant for each Space.
    const direct = !!catalog.guidance;
    return { fleet, space, home, direct, grant: direct ? route : grant };
  } else if (host.ready && host.environmentId === environmentId) return { fleet, space };
}

export function guidanceAccess(view) {
  const current = scope(view, true);
  if (current) return { host: current.home?.name ?? host.name, grant: current.grant, direct: current.direct,
    sharing: view.mode === "tet" && (!!current.grant || !current.home) };
}

// The page can request a change, but cannot supply the scope, recipients or
// labels used for confirmation. Resolve these again from the unlocked devices.
export async function manageGuidance({ view, win }, method, params, call, valid, change) {
  const current = scope(view);
  if (!current || current.space.id !== params.spaceId) denied();
  const { space, home, fleet, grant, direct } = current;
  const homeEnvironmentId = catalog.homeEnvironmentId;
  const spaceId = space.id;
  function check() {
    const next = scope(view);
    if (!valid() || win.document.hidden || !next || next.fleet !== fleet || next.grant !== grant ||
        next.home?.id !== home?.id || next.space.id !== spaceId || next.space.name !== space.name ||
        catalog.homeEnvironmentId !== homeEnvironmentId) denied();
  }
  function confirm(title, details) {
    check();
    const accepted = Services.prompt.confirm(win, title, details);
    check();
    return accepted;
  }
  // `change` may first ask for the passphrase. The person has already confirmed this exact change.
  const apply = async action => await change(() => { check(); return action(); }) !== false;
  check();
  if (method === "allowGuidance" || method === "revokeGuidance") {
    if (!home || direct || grant !== params.grant || !!grant !== (method === "revokeGuidance")) denied();
    const question = grant ? t("End editing on this browser? You can still talk to Tet.",
      "Cofnąć edycję w tej przeglądarce? Nadal możesz rozmawiać z Tetem.") :
      t("Allow this browser to read and change Rules & Skills until you revoke access?",
        "Zezwolić tej przeglądarce na czytanie i zmianę zasad i umiejętności do czasu cofnięcia dostępu?");
    if (!confirm(t("Tet · Editing", "Tet · Edycja"), [computer(home), label(space.name), "", question].join("\n"))) return false;
    return apply(() => grant ? sync.revokeGuidance(fleet, { id: grant, host: home.id, device: fleet.recipient })
      : sync.allowFleet({ recipient: fleet.recipient, edit: { host: home.id, access: "edit", homeEnvironmentId, spaceId } }));
  }
  if (home && !grant) denied();
  const { sharing, entries, revision } = await call("getGuidance", { environmentId: homeEnvironmentId, spaceId, sharing: true });
  check();
  const source = fleet.hosts.find(h => h.id === sharing?.host && h.services.includes("tet"));
  if (!source || (home && source.id !== home.id)) denied();
  if (params.revision !== revision) throw Object.assign(new Error(t("Entries changed. Reopen this list.",
    "Lista wpisów się zmieniła. Otwórz ją ponownie.")), { userSafe: true, status: 409 });
  const target = row => {
    const device = fleet.hosts.find(h => h.id === row.device && h.services.includes("tools"));
    if (!device || !["codex", "claudeAgent"].includes(row.driver)) return;
    const name = row.driver === "codex" ? "Codex" : "Claude Code";
    return { ...row, label: [computer(device), name, label(row.instanceId)].join(" · ") };
  };
  const recipients = sharing.recipients.map(target).filter(Boolean);
  const grants = sharing.grants.map(target).filter(Boolean);
  const syncTarget = row => {
    const device = fleet.hosts.find(h => h.id === row.device && h.services.includes("tools"));
    if (!device) return;
    return { ...row, label: computer(device) };
  };
  const syncGrants = (sharing.syncGrants ?? []).map(syncTarget).filter(Boolean);
  const importGrants = (sharing.importGrants ?? []).map(syncTarget).filter(Boolean);
  // Gate Rules & Skills sync minting strictly on hosts advertising guidanceSync: true.
  // Older listeners reject access: "sync" with 403 and exit their directory loop.
  const syncHosts = (sharing.syncHosts ?? []).map(syncTarget).filter(Boolean);
  if (method === "guidanceOptions") return { recipients, grants, syncGrants, importGrants, syncHosts };
  if (method === "importGuidance" || method === "revokeImportGuidance") {
    const revoking = method === "revokeImportGuidance";
    const row = revoking
      ? importGrants.find(g => g.id === params.id || (params.sourceId && g.sourceId === params.sourceId))
      : syncHosts.find(h => h.device === params.target?.device && h.environmentId === params.target?.environmentId);
    const sourceId = revoking ? row?.sourceId : params.sourceId;
    if (!row || typeof sourceId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(sourceId)) {
      denied();
    }
    if (!revoking && importGrants.some(g => g.device === row.device && g.environmentId === row.environmentId && g.sourceId === sourceId)) {
      return true;
    }
    const repoLabel = label(params.repoUrl || sourceId);
    const message = revoking
      ? t("Stop syncing this Git repository across your computers? Other computers will remove its entries on reconnect.",
          "Zatrzymać synchronizację tego repozytorium Git między komputerami? Pozostałe komputery usuną jego wpisy po połączeniu.")
      : t("Allow this computer to publish validated rules and skills from this Git repository to your home and sync them to all your computers?",
          "Zezwolić temu komputerowi na publikację zwalidowanych zasad i umiejętności z tego repozytorium Git do domu i synchronizację na wszystkie Twoje komputery?");
    if (!confirm(t("Rules & Skills · Git source", "Zasady i umiejętności · Źródło Git"),
      [message, "", repoLabel, row.label + " → " + computer(source)].join("\n"))) return false;
    return apply(() => revoking ? sync.revokeGuidance(fleet, { host: source.id, device: row.device, id: row.id })
      : sync.importGuidance({ fleet, host: source.id, recipient: row.device, guidance: {
        access: "import", homeEnvironmentId, spaceId: "personal", environmentId: row.environmentId, sourceId,
      } }));
  }
  if (method === "syncGuidance" || method === "unsyncGuidance") {
    const unsync = method === "unsyncGuidance";
    const row = unsync
      ? syncGrants.find(g => g.id === params.id)
      : syncHosts.find(h => h.device === params.target?.device && h.environmentId === params.target?.environmentId);
    if (!row || (!unsync && syncGrants.some(g => g.device === row.device && g.environmentId === row.environmentId))) {
      denied();
    }
    const cache = params.cache === true;
    const message = unsync
      ? t("Stop syncing Rules, Skills and Tasks with Tet home? The cached Rules and Skills will be cleared on reconnect.",
          "Zatrzymać synchronizację Zasad, Umiejętności i Zadań z domem Teta? Lokalna kopia Zasad i Umiejętności zostanie usunięta po połączeniu.")
      : cache
        ? t("Sync Rules, Skills and Tasks with Tet home and keep a dated offline copy of Rules and Skills?",
            "Synchronizować Zasady, Umiejętności i Zadania z domem Teta i zachować datowaną kopię offline Zasad i Umiejętności?")
        : t("Sync Rules, Skills and Tasks with Tet home while it’s online?",
            "Synchronizować Zasady, Umiejętności i Zadania z domem Teta, gdy jest online?");
    if (!confirm(t("Sync with Tet home", "Synchronizacja z domem Teta"),
      [message, "", computer(source) + " → " + row.label].join("\n"))) return false;
    return apply(() => unsync ? sync.revokeGuidance(fleet, { host: source.id, device: row.device, id: row.id })
      : sync.syncGuidance({ fleet, host: source.id, recipient: row.device, guidance: {
        access: "sync", homeEnvironmentId, spaceId: "personal", environmentId: row.environmentId, cache,
      } }));
  }
  const removing = method === "unshareGuidance";
  const row = removing ? grants.find(g => g.id === params.id) :
    recipients.find(r => ["device", "environmentId", "driver", "instanceId"].every(key => params.target?.[key] === r[key]));
  if (!row || (!removing && grants.some(g => g.device === row.device && g.environmentId === row.environmentId &&
      g.driver === row.driver && g.instanceId === row.instanceId))) denied();
  const entryIds = removing ? row.entryIds : params.entryIds;
  if (!Array.isArray(entryIds) || !entryIds.length || entryIds.length > 80 || new Set(entryIds).size !== entryIds.length) denied();
  const names = entryIds.map(id => {
    const entry = entries.find(e => e.id === id);
    if (!entry && !removing) denied();
    if (!removing && entry?.sourceKind === "repo" && entry.repoScope === "local" &&
        entry.sourceHostEnvironmentId !== row.environmentId) {
      denied();
    }
    return entry ? (entry.kind === "skill" ? "Skill · " : t("Instruction · ", "Instrukcja · ")) + label(entry.name) :
      t("Removed entry", "Usunięty wpis");
  });
  const message = removing ? t("Stop sharing for future tasks? Content already delivered may remain with the provider.",
    "Zakończyć udostępnianie dla kolejnych zadań? Dostawca może zachować wcześniej przekazaną treść.") :
    t("Share the current and future versions of these entries when Tet sends this agent a task from this Space?",
      "Udostępnić obecne i przyszłe wersje tych wpisów, gdy Tet przekaże temu agentowi zadanie z tego Space?");
  if (!confirm(t("Rules & Skills", "Zasady i umiejętności"),
    [message, "", computer(source) + " · " + label(space.name), "→ " + row.label, "", ...names].join("\n"))) return false;
  return apply(() => removing ? sync.revokeGuidance(fleet, { host: source.id, device: row.device, id: row.id })
    : sync.shareGuidance({ fleet, host: source.id, recipient: row.device, guidance: {
      access: "use", homeEnvironmentId, spaceId, environmentId: row.environmentId,
      driver: row.driver, instanceId: row.instanceId, entryIds } }));
}
