// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight, Cpu, Lock, Search, Star, Zap } from "lucide-react";
import { rankModelPickerSearch } from "../t3/modelSearch";
import { modelShortName } from "../t3/modelShortName";
import { AnthropicIcon, AntigravityIcon, ClaudeAI, OllamaIcon, OpenAI, OpenRouterIcon } from "../t3/modelIcons.jsx";
import { date, report, request } from "./ui.js";

const icons = { codex: OpenAI, openai: OpenAI, claudeAgent: ClaudeAI, antigravity: AntigravityIcon,
  ollama: OllamaIcon, anthropic: AnthropicIcon, openrouter: OpenRouterIcon };
const families = { codex: ["GPT-", "GPT "], claudeAgent: ["Claude "], antigravity: ["Gemini "] };
const modes = { "approval-required": "Supervised", "auto-accept-edits": "Auto-accept edits",
  auto: "Auto", "full-access": "Full access" };

function short(row) {
  return row.shortName || modelShortName(row.model, families[row.driver] || []) || row.model;
}

function Brand({ row }) {
  if (!row?.provider) return <Cpu aria-hidden="true" />;
  const Icon = icons[row.driver];
  return <span className={"provider-logo " + (row.driver || "")} aria-hidden="true">
    {Icon ? <Icon /> : row.provider.trim().slice(0, 2).toUpperCase()}
  </span>;
}

function limit(row) {
  if (row.limited) return row.resetsAt ? "Limit resets " + date(row.resetsAt) : "Usage limit reached";
  return row.available ? "" : "Unavailable";
}

function ModelRow({ row, selected, pick, favorite, star, provider }) {
  const hint = !row.available ? limit(row) : provider && row.provider;
  const label = (favorite ? "Remove from favorites" : "Add to favorites") + " · " + row.model;
  return <div className="model-item row">
    <button className="model-row" disabled={!row.available} aria-pressed={selected}
      title={[row.label, limit(row)].filter(Boolean).join(" · ")} onClick={() => pick(row)}>
      <Brand row={row} />
      <span className="truncate">{row.model}{hint && <small className={row.available ? "" : "warning"}>{hint}</small>}</span>
      {row.badge === "new" && <span className="new-model">New</span>}
      {selected && <Check />}
    </button>
    {star && <button className="star" aria-label={label} title={label} aria-pressed={favorite}
      onClick={() => star(row.id, !favorite)}><Star /></button>}
  </div>;
}

function QuickModels({ state, choose }) {
  const current = state.currentModel;
  const rows = state.modelOptions.filter(row => row.quick >= 0).sort((a, b) => a.quick - b.quick);
  return <div className="model-rows quick-models" data-nav="">
    {current && !rows.some(row => row.id === current.id) &&
      <small>Selected in Details · {current.model} {current.effortLabel}</small>}
    {rows.map(row => {
      const selected = row.id === current?.id;
      const control = row.quickEffort;
      return <div key={row.id}>
        <ModelRow row={row} selected={selected} pick={() => choose(row.id)} />
        {!!control?.options?.length && <div role="group" aria-label="Reasoning effort" className="quick-effort row">
          {control.options.map(option => <button key={option.id} disabled={!row.available} data-effort=""
            aria-pressed={selected && option.id === current.effort}
            onClick={() => choose(row.id, { id: control.id, value: option.id })}>{option.label}</button>)}
        </div>}
      </div>;
    })}
    {!rows.length && <small>No models available</small>}
  </div>;
}

function Settings({ current, choose }) {
  const controls = current?.controls?.filter(c => !c.speed && (c.type === "boolean" || c.options?.length)) || [];
  const reasoning = controls.find(c => c.reasoning);
  const set = (id, value) => choose(current.id, { id, value });
  if (!controls.length) return null;
  return <div className="model-settings" data-nav="">
    <div className="model-caption row"><span className="truncate">{reasoning?.label || "Options"}</span>
      <small className="truncate" title={current.model}>{short(current)}</small></div>
    {reasoning && <div className="model-effort" role="group" aria-label={reasoning.label || "Reasoning"}>
      {reasoning.options.map(o => <button key={o.id} aria-pressed={reasoning.value === o.id}
        data-effort="" disabled={!current.available} onClick={() => set(reasoning.id, o.id)}>
        <span className="truncate">{o.label}</span>
        {reasoning.value === o.id ? <Check /> : o.isDefault && <small>Default</small>}
      </button>)}
    </div>}
    {controls.filter(c => c !== reasoning).map(({ type, id, label, options, value }) =>
      <label className="more-option row" key={id}>
        {type === "boolean" ? <>
          <span className="grow">{label}</span>
          <input type="checkbox" checked={!!value} disabled={!current.available}
            onChange={event => set(id, event.target.checked)} />
        </> : <>
          <span className="grow"><small className="truncate">{label}</small>
            <span className="truncate">{options.find(o => o.id === value)?.label || "Default"}</span></span>
          <ChevronRight />
          <select aria-label={label} value={value ?? ""} disabled={!current.available}
            onChange={event => set(id, event.target.value)}>
            {!value && <option value="" disabled>Default</option>}
            {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </>}
      </label>)}
  </div>;
}

function Speed({ current, choose }) {
  const control = current?.controls?.find(c => c.speed);
  if (!control) return null;
  const options = control.type === "boolean" ? [{ id: false, label: "Standard" }, { id: true, label: "Fast" }] : control.options;
  if (options.length < 2) return null;
  return <div className="speed row" role="group" aria-label={control.label}>
    {options.map(o => <button key={o.id} disabled={!current.available} aria-pressed={control.value === o.id}
      onClick={() => choose(current.id, { id: control.id, value: o.id })}>
      {(o.id === true || o.id === "priority" || o.id === "fast") && <Zap />}{o.label}
    </button>)}
  </div>;
}

function FullModels({ state, choose, focusEffort }) {
  const { currentModel: current, modelOptions: rows } = state;
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState(current?.providerId);
  const [more, setMore] = useState(!!current?.isLegacy);
  const [favorites, setFavorites] = useState(new Set());
  const input = useRef(null);
  const providers = [...Map.groupBy(rows, r => r.providerId).values()].map(group => group[0]);
  const all = provider === "favorites";
  const active = all || providers.some(p => p.providerId === provider) ? provider : providers[0]?.providerId;
  const searching = !!query.trim();
  const matches = searching ? rankModelPickerSearch(rows, query, row => ({
    name: row.model, shortName: short(row), driverKind: row.driver || "", providerDisplayName: row.provider,
    subProvider: row.subProvider, isFavorite: favorites.has(row.id),
  })) : rows.filter(row => all ? favorites.has(row.id) : row.providerId === active);
  const legacy = row => !searching && !all && row.isLegacy && !favorites.has(row.id);
  const visible = matches.filter(row => !legacy(row));
  if (more) visible.push(...matches.filter(legacy));
  useEffect(() => {
    let live = true;
    request("modelFavorites").then(ids => { if (live) setFavorites(new Set(ids)); }, report);
    return () => { live = false; };
  }, []);
  function star(id, favorite) {
    request("modelFavorites", { id, favorite }).then(ids => setFavorites(new Set(ids)), report);
  }
  function show(id) {
    setMore(id === current?.providerId && current.isLegacy);
    setProvider(id);
    input.current.focus();
  }
  async function pick(row) {
    if (await choose(row.id)) {
      if (searching) {
        setQuery("");
        setProvider(row.providerId);
        setMore(!!row.isLegacy);
      }
      requestAnimationFrame(focusEffort);
    }
  }
  return <div className="model-panel">
    {!searching && <div className="provider-rail" role="group" aria-label="Providers" data-nav="">
      <button aria-pressed={all} aria-label="Favorites" title="Favorites" onClick={() => show("favorites")}><Star /></button>
      {providers.map(row => <button aria-pressed={row.providerId === active} key={row.providerId}
        aria-label={row.provider} title={row.provider} onClick={() => show(row.providerId)}><Brand row={row} /></button>)}
    </div>}
    <div className="model-catalog" data-nav="">
      <label className="model-query row">
        <Search /><input type="search" autoComplete="off" ref={input} aria-label="Search models" placeholder="Search models…"
          value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      <div className="model-rows" key={searching ? query : active}>
        {visible.map(row => <ModelRow key={row.id} row={row} selected={current?.id === row.id}
          provider={all || searching} pick={pick} favorite={favorites.has(row.id)} star={star} />)}
        {matches.some(legacy) && <button className="legacy" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? "Show fewer" : "Show more"}</button>}
        {!matches.length && <small role="status">{searching ? "No matching models" :
          all ? "Star a model to add it here." : "No models available"}</small>}
      </div>
    </div>
    <Settings current={current} choose={choose} />
  </div>;
}

function Picker({ state, details, start, choose, dismiss }) {
  const box = useRef(null);
  const mode = modes[state.workspace?.runtimeMode];
  function focusEffort() {
    const popup = box.current;
    const active = popup?.querySelector("[data-effort][aria-pressed=true]:enabled") ||
      popup?.querySelector("[data-effort]:enabled");
    active?.focus();
    return !!active;
  }
  useLayoutEffect(() => {
    const popup = box.current;
    const trigger = popup.previousElementSibling;
    function fit() {
      const rect = trigger.getBoundingClientRect();
      popup.style.maxHeight = Math.max(100, rect.top - 14) + "px";
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(popup.closest(".composer"));
    window.addEventListener("resize", fit);
    if (start !== "effort" || !focusEffort()) {
      (popup.querySelector("input[type=search]") || popup.querySelector(".model-row[aria-pressed=true]:enabled") ||
        popup.querySelector("button:enabled"))?.focus();
      popup.querySelector(".model-row[aria-pressed=true]")?.scrollIntoView({ block: "nearest" });
    }
    const outside = e => { if (!popup.parentElement?.contains(e.target)) dismiss(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      window.removeEventListener("resize", fit);
      observer.disconnect();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [start, details]);

  function keydown(event) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    const target = event.target;
    const input = box.current.querySelector("input[type=search]");
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss(true);
      return;
    }
    if (target.tagName === "SELECT" || event.ctrlKey || event.metaKey || event.altKey) return;
    if (target === input && event.key === "Enter") {
      event.preventDefault();
      box.current.querySelector(".model-row:enabled")?.click();
      return;
    }
    const panel = target.closest("[data-nav]");
    const dir = ["ArrowDown", "ArrowRight"].includes(event.key) ? 1 : -1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [...(panel || box.current).querySelectorAll("button:enabled:not(.star), input:enabled, select:enabled")];
      if (!items.length) return;
      event.preventDefault();
      items[(items.indexOf(target) + dir + items.length) % items.length].focus();
    } else if (panel && (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        (input !== target || !input.value)) {
      const next = dir === 1 ? panel.nextElementSibling : panel.previousElementSibling;
      if (!next?.hasAttribute("data-nav")) return;
      event.preventDefault();
      (next.querySelector("[aria-pressed=true]:enabled:not(.star)") || next.querySelector("button:enabled, input, select"))?.focus();
    } else if (input && target !== input && event.key.length === 1 && event.key !== " ") {
      input.focus();
    }
  }
  return <section className={"model-list " + (details ? "full" : "quick")} role="dialog" aria-label="Choose model"
    ref={box} onKeyDown={keydown}>
    {details ? <FullModels state={state} choose={choose} focusEffort={focusEffort} /> :
      <QuickModels state={state} choose={choose} />}
    <div className="model-bar row">
      {details && <Speed current={state.currentModel} choose={choose} />}
      {state.modelId && <button className="reset-model" onClick={() => choose("")}>
        {state.threadId ? "Use thread model" : "Reset selection"}</button>}
      {details && mode && <span className="runtime row"><Lock />{mode}</span>}
    </div>
  </section>;
}

export function Models({ state, details, disabled, choosing, focus }) {
  const [open, setOpen] = useState("");
  const pending = useRef(false);
  const current = state.currentModel;
  const hidden = !state.modelOptions || state.modelLocked;
  const available = !disabled && !hidden;
  useEffect(() => {
    if (!available) { setOpen(""); return; }
    function shortcut(event) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.defaultPrevented ||
          event.isComposing || document.querySelector("dialog[open]")) return;
      const key = event.key.toLowerCase();
      if (key !== "m" && key !== "e") return;
      event.preventDefault();
      const next = key === "e" ? "effort" : "model";
      if (open === next) dismiss(true);
      else setOpen(next);
    }
    document.addEventListener("keydown", shortcut);
    return () => document.removeEventListener("keydown", shortcut);
  }, [open, available, focus]);
  if (hidden) return null;
  const effort = current?.effortLabel || current?.effort;
  const name = current ? short(current) : "Choose model";
  const speed = current?.controls?.find(c => c.speed);
  const tier = speed?.type === "boolean" ? speed.value ? "Fast" : "Standard" :
    speed?.options.find(o => o.id === speed.value)?.label;
  const title = [current?.label || name, effort, details && tier, current && limit(current)].filter(Boolean).join(" · ");
  function dismiss(back) {
    setOpen("");
    if (back) focus();
  }
  async function choose(id, option) {
    if (pending.current) return false;
    pending.current = true;
    choosing(true);
    try {
      await request("chooseModel", { id, option });
      if (!details) dismiss(true);
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally { pending.current = false; choosing(false); }
  }
  return <div className="models">
    <button className={"model-trigger" + (current && !current.available ? " warning" : "")}
      disabled={disabled} title={title} aria-label={current ? "Choose model · " + title : name} aria-haspopup="dialog"
      aria-expanded={!!open} aria-keyshortcuts="Control+Shift+M Meta+Shift+M"
      onClick={() => setOpen(open ? "" : "model")}>
      <Brand row={current} /><span className="truncate">{name}</span>{effort && <span className="effort">{effort}</span>}
    </button>
    {open && available && <Picker state={state} details={details} start={open} choose={choose} dismiss={dismiss} />}
  </div>;
}
