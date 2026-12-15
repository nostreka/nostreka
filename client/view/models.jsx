// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ChevronLeft, ChevronRight, Cpu, Lock, RotateCcw, Search, Settings2, SlidersHorizontal, Star, Zap, Equal, Target } from "lucide-react";
import { prepareModelSearch, rankModelPickerSearch } from "../t3/modelSearch";
import { modelShortName } from "../t3/modelShortName";
import { AnthropicIcon, AntigravityIcon, ClaudeAI, OllamaIcon, OpenAI, OpenRouterIcon } from "../t3/modelIcons.jsx";
import { date, report, request, t } from "./ui.js";

const icons = { codex: OpenAI, openai: OpenAI, claudeAgent: ClaudeAI, antigravity: AntigravityIcon,
  ollama: OllamaIcon, anthropic: AnthropicIcon, openrouter: OpenRouterIcon };
const families = { codex: ["GPT-", "GPT "], claudeAgent: ["Claude "], antigravity: ["Gemini "] };
const modes = { "approval-required": t("Supervised", "Z nadzorem"), "auto-accept-edits": t("Auto-accept edits", "Akceptuj zmiany"),
  auto: "Auto", "full-access": t("Full access", "Pełny dostęp") };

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
  if (!row.available) return t("Unavailable", "Niedostępny");
  if (!row.limited) return "";
  return t("Reported limit", "Zgłoszony limit") +
    (row.resetsAt ? t(" · Resets ", " · Odnowienie ") + date(row.resetsAt) : "");
}

function ModelRow({ row, selected, pick, favorite, star, provider }) {
  const hint = limit(row) || (provider && row.provider);
  const label = (favorite ? t("Remove from favorites", "Usuń z ulubionych") : t("Add to favorites", "Dodaj do ulubionych")) + " · " + row.model;
  return <div className="model-item row">
    <button className="model-row" disabled={!row.available} aria-pressed={selected}
      title={[row.label, limit(row)].filter(Boolean).join(" · ")} onClick={() => pick(row)}>
      <Brand row={row} />
      <span className="truncate">{row.model}{hint && <small className={row.available ? "" : "warning"}>{hint}</small>}</span>
      {row.badge === "new" && <span className="new-model">{t("New", "Nowy")}</span>}
      {selected && <Check />}
    </button>
    {star && <button className="star" aria-label={label} title={label} aria-pressed={favorite}
      onClick={() => star(row.id, !favorite)}><Star /></button>}
  </div>;
}

// Keep the stored host mapping keys independent of the labels in the UI.
const labels = { Fast: t("Fast", "Szybko"), Normal: t("Normal", "Normalnie"), Pro: t("Thorough", "Dokładnie") };

function description(current) {
  return current && [short(current), current.effortLabel || current.effort].filter(Boolean).join(" · ");
}

function ChatModes({ state, choose, more }) {
  return <div className="model-rows" data-nav="">
    {state.running && <small>{t("From the next message", "Od następnej wiadomości")}</small>}
    {state.chatModes.map(({ name, available }) => {
      const Icon = { Fast: Zap, Normal: Equal, Pro: Target }[name];
      return <button key={name} className="model-row" disabled={!available} aria-pressed={state.chatMode === name}
        onClick={() => choose({ mode: name })}>
        <Icon />{labels[name]}{!available ? <small>{t("Unavailable", "Niedostępny")}</small> : state.chatMode === name && <Check />}
      </button>;
    })}
    <button className="model-row more-models" onClick={more}>
      <SlidersHorizontal /><span>{t("Model and reasoning", "Model i rozumowanie")}
        <small className="truncate">{description(state.currentModel)}</small></span><ChevronRight />
    </button>
  </div>;
}

function ModeSettings({ state, choose }) {
  const rows = state.modelOptions;
  return <div className="mode-settings">
    {state.chatModes.map(({ name, id, effort, custom }) => {
      const model = rows.find(row => row.id === id);
      const options = model?.efforts;
      function assign(nextId, level) {
        return choose({ setMode: name, id: nextId, effort: level });
      }
      function changeModel(event) {
        const next = rows.find(row => row.id === event.target.value);
        const levels = next.efforts;
        assign(next.id, levels?.find(o => o.id === effort)?.id ?? levels?.find(o => o.isDefault)?.id ?? levels?.[0]?.id);
      }
      return <div className="mode-assignment" key={name}>
        <span>{labels[name]}</span>
        <select aria-label={labels[name] + t(" model", " · Model")} value={model?.id ?? ""} onChange={changeModel}>
          {!model && <option value="" disabled>{t("Unavailable", "Niedostępny")}</option>}
          {rows.map(row => <option key={row.id} disabled={!row.available} value={row.id}>{row.label}</option>)}
        </select>
        <select aria-label={labels[name] + t(" effort", " · Poziom rozumowania")} disabled={!model?.available || !options?.length}
          value={effort ?? ""} onChange={e => assign(id, e.target.value)}>
          {!options?.some(o => o.id === effort) && <option value={effort ?? ""} disabled>
            {effort ? t("Unavailable", "Niedostępny") : t("Default", "Domyślny")}</option>}
          {options?.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
        <button aria-label={t("Reset ", "Przywróć ") + name} title={t("Reset ", "Przywróć ") + name} disabled={!custom}
          onClick={() => assign("")}><RotateCcw /></button>
      </div>;
    })}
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
        {reasoning.value === o.id ? <Check /> : o.isDefault && <small>{t("Default", "Domyślny")}</small>}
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
            <span className="truncate">{options.find(o => o.id === value)?.label || t("Default", "Domyślny")}</span></span>
          <ChevronRight />
          <select aria-label={label} value={value ?? ""} disabled={!current.available}
            onChange={event => set(id, event.target.value)}>
            {!value && <option value="" disabled>{t("Default", "Domyślny")}</option>}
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
  const { currentModel: current, modelOptions } = state;
  const rows = useMemo(() => modelOptions.map(row => ({ ...row, search: prepareModelSearch({
    name: row.model, shortName: short(row), driverKind: row.driver || "", providerDisplayName: row.provider,
    subProvider: row.subProvider,
  }) })), [modelOptions]);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState(current?.providerId);
  const [more, setMore] = useState(!!current?.isLegacy);
  const [favorites, setFavorites] = useState(new Set());
  const input = useRef(null);
  const providers = [...Map.groupBy(rows, r => r.providerId).values()].map(group => group[0]);
  const all = provider === "favorites";
  const active = all || providers.some(p => p.providerId === provider) ? provider : providers[0]?.providerId;
  const searching = !!query.trim();
  const matches = searching ? rankModelPickerSearch(rows, query, favorites) :
    rows.filter(row => all ? favorites.has(row.id) : row.providerId === active);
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
    {!searching && <div className="provider-rail" role="group" aria-label={t("Providers", "Dostawcy")} data-nav="">
      <button aria-pressed={all} aria-label={t("Favorites", "Ulubione")} title={t("Favorites", "Ulubione")} onClick={() => show("favorites")}><Star /></button>
      {providers.map(row => <button aria-pressed={row.providerId === active} key={row.providerId}
        aria-label={row.provider} title={row.provider} onClick={() => show(row.providerId)}><Brand row={row} /></button>)}
    </div>}
    <div className="model-catalog" data-nav="">
      <label className="model-query row">
        <Search /><input type="search" autoComplete="off" ref={input} aria-label={t("Search models", "Szukaj modeli")} placeholder={t("Search models…", "Szukaj modeli…")}
          value={query} onChange={e => setQuery(e.target.value)} />
      </label>
      <div className="model-rows" key={active}>
        {!searching && !all && providers.length > 1 && <small className="truncate">{providers.find(p => p.providerId === active)?.provider}</small>}
        {visible.map(row => <ModelRow key={row.id} row={row} selected={current?.id === row.id}
          provider={all || searching} pick={pick} favorite={favorites.has(row.id)} star={star} />)}
        {matches.some(legacy) && <button className="legacy" aria-expanded={more} onClick={() => setMore(!more)}>
          {more ? t("Show fewer", "Pokaż mniej") : t("Show more", "Pokaż więcej")}</button>}
        {!matches.length && <small role="status">{searching ? t("No matching models", "Brak pasujących modeli") :
          all ? t("Star a model to add it here.", "Oznacz model gwiazdką, żeby go tu dodać.") : t("No models available", "Brak dostępnych modeli")}</small>}
      </div>
    </div>
    <Settings current={current} choose={choose} />
  </div>;
}

function Picker({ state, start, choose, dismiss }) {
  const [details, setDetails] = useState(start === "effort");
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const box = useRef(null);
  const [settings, setSettings] = useState(false);
  async function pick(id, option) {
    if (loading) return false;
    setLoading(true);
    try {
      const options = preview?.choice?.id === id ? preview.choice.options : undefined;
      const next = await request("chooseModel", { id, options, option, preview: true });
      setPreview(next);
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally { setLoading(false); }
  }
  const offered = preview ? { ...state, currentModel: preview.currentModel } : state;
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
    const composer = popup.closest(".composer");
    function fit() {
      const rect = composer.getBoundingClientRect();
      popup.style.maxHeight = Math.max(100, rect.top - (window.visualViewport?.offsetTop ?? 0) - 14) + "px";
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(composer);
    observer.observe(composer.closest(".conversation"));
    window.addEventListener("resize", fit);
    if (start !== "effort" || !focusEffort()) {
      (popup.querySelector("input[type=search], select:enabled") || popup.querySelector(".model-row[aria-pressed=true]:enabled") ||
        popup.querySelector("button:enabled") || popup).focus();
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
  }, [start, details, settings]);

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
  return <section className={"model-list " + (details ? "full" : "quick")} role="dialog" tabIndex={-1}
    aria-label={!details ? t("Choose mode", "Wybierz tryb") : settings ? t("Chat modes", "Tryby czatu") : t("Choose model", "Wybierz model")} ref={box} onKeyDown={keydown}>
    {!details ? <ChatModes state={state} choose={choose} more={() => setDetails(true)} /> : settings ? <ModeSettings state={state} choose={choose} /> :
      <FullModels state={offered} choose={pick} focusEffort={focusEffort} />}
    {details && <div className="model-bar row">
      <button onClick={() => setSettings(!settings)}>
        {settings ? <><ChevronLeft />{t("Models", "Modele")}</> : <><Settings2 />{t("Chat modes", "Tryby czatu")}</>}</button>
      {!settings && <>
        <Speed current={offered.currentModel} choose={pick} />
        {state.modelId && <button className="reset-model" onClick={() => pick("")}>
          {state.threadId ? t("Use thread model", "Użyj modelu wątku") : t("Reset selection", "Cofnij wybór")}</button>}
        {mode && <span className="runtime row"><Lock />{mode}</span>}
      </>}
    </div>}
    {details && !settings && <div className="model-commit row">
      <button onClick={() => { setDetails(false); setPreview(null); }}><ChevronLeft />{t("Modes", "Tryby")}</button>
      <button onClick={() => dismiss(true)}>{t("Cancel", "Anuluj")}</button>
      <button className="primary" disabled={loading || !preview || !offered.currentModel?.available}
        onClick={() => choose(preview.choice || { id: "" })}>{t("Apply", "Zastosuj")}</button>
    </div>}
  </section>;
}

export function Models({ state, disabled, choosing, focus }) {
  const [open, setOpen] = useState("");
  const pending = useRef(false);
  const current = state.currentModel;
  const hidden = !state.modelOptions || state.modelLocked;
  const available = !disabled && !hidden;
  useEffect(() => {
    if (!available) { setOpen(""); return; }
    function shortcut(event) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.defaultPrevented ||
          event.isComposing || document.querySelector("dialog[open], footer .answering, .overlay-panel, .pro-panel :focus")) return;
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
  const name = labels[state.chatMode] || description(current) || t("Choose model", "Wybierz model");
  const speed = current?.controls?.find(c => c.speed);
  const tier = speed?.type === "boolean" ? speed.value ? "Fast" : "Standard" :
    speed?.options.find(o => o.id === speed.value)?.label;
  const title = [t("Choose mode", "Wybierz tryb"), labels[state.chatMode], description(current), tier,
    current && limit(current)].filter(Boolean).join(" · ");
  function dismiss(back) {
    setOpen("");
    if (back) focus();
  }
  async function choose(params) {
    if (pending.current) return false;
    pending.current = true;
    choosing(true);
    try {
      await request("chooseModel", params);
      if (!params.setMode) dismiss(true);
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally { pending.current = false; choosing(false); }
  }
  return <div className="models">
    <button className={"model-trigger" + (current && !current.available ? " warning" : "")}
      disabled={disabled} title={title} aria-label={title} aria-haspopup="dialog"
      aria-expanded={!!open} aria-keyshortcuts="Control+Shift+M Meta+Shift+M Control+Shift+E Meta+Shift+E"
      onClick={() => setOpen(open ? "" : "model")}>
      <span className="mode-name truncate">{name}</span><ChevronDown aria-hidden="true" />
    </button>
    {open && available && <Picker state={state} start={open} choose={choose} dismiss={dismiss} />}
  </div>;
}
