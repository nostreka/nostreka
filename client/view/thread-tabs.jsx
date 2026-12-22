// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, Columns2, FileDiff, FileText, GitBranch, Globe, Pin, Smartphone, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { request, run, t } from "./ui.js";
import { Counts } from "./work.jsx";

export const tabsLabel = t("Thread tabs", "Karty wątku");
export const changesLabel = t("Changes", "Zmiany");
export const tabTitle = tab => tab.kind === "changes" && tab.title === "Changes" ? changesLabel : tab.title;

export function fileTab(position) {
  return { kind: "file", position, title: position.path.split(/[\\/]/).at(-1) };
}

// Keep only file locations while navigating between web threads. Reopening
// a file always goes through the host with the current read permission.
const webFiles = new Map();
export function clearFileTabs() { webFiles.clear(); }

export function useFileTabs(state) {
  const key = state.platform === "web" && state.threadId && state.mode === "thread" ?
    JSON.stringify([state.draftScope, state.environmentId, state.spaceId, state.threadId, state.accessRevision]) : null;
  const [scope, setScope] = useState(key);
  const [files, setFiles] = useState(() => webFiles.get(key) || []);
  if (key !== scope) {
    setScope(key);
    setFiles(webFiles.get(key) || []);
  }
  useLayoutEffect(() => {
    if (!key) return;
    if (files.length) webFiles.set(key, files);
    else webFiles.delete(key);
  }, [files, key]);
  return [files, setFiles];
}

// A new path replaces only the temporary preview. Following another link
// into a pinned file updates its position without unpinning it.
export function openFileTab(files, tab, pinned) {
  const found = files.find(item => item.position.path === tab.position.path);
  if (found) return files.map(item => item === found ? { ...tab, pinned: pinned || found.pinned } : item);
  return [...files.filter(item => pinned || item.pinned), { ...tab, pinned }];
}

export function DevicePicker({ threadId, open, disabled }) {
  const [devices, setDevices] = useState();
  const [starting, setStarting] = useState(false);
  const picker = useRef(null);
  useLayoutEffect(() => { if (devices) picker.current.showModal(); }, [devices]);
  const title = t("Open a device", "Otwórz urządzenie");
  async function start(hostId, deviceId) {
    const dialog = picker.current;
    setStarting(true);
    try {
      const { tab } = await request("threadDeviceOpen", { threadId, hostId, deviceId });
      if (!dialog.open || !dialog.isConnected) return;
      dialog.close();
      await open(tab);
    } finally { setStarting(false); }
  }
  return <>
    <Tool icon={Smartphone} label={title} disabled={disabled || starting}
      action={async () => setDevices((await request("threadDeviceOpen", { threadId })).devices)} />
    {devices && <dialog ref={picker} className="device-picker" aria-label={title} onClose={() => setDevices(null)}>
      <header className="row"><h2 className="grow">{title}</h2>
        <Tool icon={X} label={t("Close", "Zamknij")} action={() => picker.current.close()} /></header>
      {!devices.length && <small>{t("No devices available.", "Brak dostępnych urządzeń.")}</small>}
      {devices.map(({ hostId, deviceId, title, platform }) =>
        <button key={JSON.stringify([hostId, deviceId])} disabled={starting || disabled}
          onClick={event => run(event.currentTarget, () => start(hostId, deviceId))}>
          <Smartphone /><span className="grow truncate" title={title}>{title}</span>
          <small>{platform === "ios" ? "iOS" : platform === "android" ? "Android" : platform}</small>
        </button>)}
      <p className="warning" role="alert" />
    </dialog>}
  </>;
}

const icons = { changes: FileDiff, preview: Globe, file: FileText, device: Smartphone, agent: GitBranch };

function tabKey(tab) {
  return JSON.stringify([tab.kind, tab.hostId, tab.deviceId, tab.tabId, tab.childId || tab.id, tab.position?.path]);
}

// The full roster also owns pending answers, finished agents, the plan and host tools.
export function PanelTabs({ tabs, active, open }) {
  const selected = useRef(null);
  useLayoutEffect(() => {
    const button = selected.current;
    const observer = new ResizeObserver(() => button.scrollIntoView({ block: "nearest", inline: "nearest" }));
    observer.observe(button.parentElement);
    return () => observer.disconnect();
  }, [active, tabs.length]);
  const activeKey = tabKey(active);
  const tools = tabs.filter(tab => tab.kind !== "agent");
  if (!tools.some(tab => tabKey(tab) === activeKey)) tools.unshift(active);
  return <div className="panel-tabs row grow" role="group" aria-label={tabsLabel}>
    {tools.map(tab => {
      const current = tabKey(tab) === activeKey;
      const Icon = icons[tab.kind];
      const title = tabTitle(tab);
      return <button key={tabKey(tab)} ref={current ? selected : null} aria-pressed={current}
        title={tab.position?.path || title} onClick={() => { if (!current) open(tab); }}>
        <Icon /><span className="truncate">{title}</span>
        {tab.attention && <span className="tab-attention" aria-label={t("Needs attention", "Wymaga uwagi")} />}
      </button>;
    })}
  </div>;
}

function TabRow({ tab, native, open, remove, status }) {
  const Icon = icons[tab.kind];
  const title = tabTitle(tab);
  const [Status, label, style] = tab.kind === "agent" ? status(tab) : [];
  return <div className="tab-row row">
    <button className="grow" title={tab.position?.path || (label ? title + " · " + label : title)} aria-description={label}
      onClick={event => run(event.currentTarget, () => open(tab))}>
      <Icon /><span className="truncate grow" style={tab.unread ? { fontWeight: 680 } : undefined}>{title}</span>
      {tab.pinned && <Pin aria-label={t("Pinned", "Przypięta")} />}
      {tab.kind === "changes" && <Counts item={{ additions: tab.plus, deletions: tab.minus }} />}
      {Status && <span className="agent-state"><Status className={style} aria-label={label} />
        {tab.unread && <span className="tab-attention" aria-label={t("Unread", "Nieprzeczytane")} />}</span>}
      {tab.attention && <span className="tab-attention" aria-label={t("Needs attention", "Wymaga uwagi")} />}
    </button>
    {native && !tab.job && (tab.kind !== "agent" || tab.childId) &&
      <Tool icon={Columns2} label={t("Open beside thread", "Otwórz obok wątku")} action={() => open(tab, { beside: true })} />}
    {tab.kind === "file" && <Tool icon={X} label={t("Close file", "Zamknij plik")} action={() => remove(tab)} />}
  </div>;
}

export function ThreadTabs({ state, tabs, open, remove, status }) {
  const agents = tabs.filter(tab => tab.kind === "agent");
  const finished = agents.filter(tab => !tab.live);
  const row = tab => <TabRow key={tabKey(tab)}
    tab={tab} open={open} remove={remove} status={status} native={state.nativeTabs === true && !!state.threadTabs} />;
  return <>
    {state.platform === "web" && agents.length ? <>
      {tabs.filter(tab => tab.kind !== "agent").map(row)}
      <h3>{t("Subagents", "Subagenci")} · {agents.length}</h3>
      {agents.filter(tab => tab.live).map(row)}
    </> : tabs.filter(tab => tab.kind !== "agent" || tab.live).map(row)}
    {!!finished.length && <details><summary>{t("Finished", "Zakończone")} · {finished.length}<ChevronDown /></summary>
      {finished.map(row)}</details>}
  </>;
}
