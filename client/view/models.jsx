// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronLeft, ChevronRight, Cpu, Lock, RotateCcw, Search, Settings2, SlidersHorizontal, Sparkles, Star, Zap, Equal, Target } from "lucide-react";
import { adjacentModelPickerProvider, focusEffort, ModelPickerSidebar, moveBetweenRows, stripLeadingQualifier } from "../t3/ModelPicker.jsx";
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
  const name = row.shortName || modelShortName(row.model, families[row.driver] || []) || row.model;
  return stripLeadingQualifier(name, row.subProvider);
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

function ModelRow({ loading, row, selected, pick, favorite, star, provider, highlight, highlighted, id }) {
  const hint = limit(row) || (provider && row.provider);
  const label = (favorite ? t("Remove from favorites", "Usuń z ulubionych") : t("Add to favorites", "Dodaj do ulubionych")) + " · " + row.model;
  return <div className="model-item row" data-highlighted={highlighted || undefined} onPointerMove={highlight}>
    <button className="model-row" id={id} role="option" aria-selected={selected} disabled={loading || !row.available}
      tabIndex={-1} onPointerDown={event => event.preventDefault()}
      title={[row.label, limit(row)].filter(Boolean).join(" · ")} onClick={() => pick(row)}>
      <Brand row={row} />
      <span className="truncate">{provider ? row.model : stripLeadingQualifier(row.model, row.subProvider)}{hint && <small className={row.available ? "" : "warning"}>{hint}</small>}</span>
      {row.badge === "new" && <span className="new-model">{t("New", "Nowy")}</span>}
      {selected && <Check />}
    </button>
    {star && <button className="star" tabIndex={highlighted || (!row.available && favorite) ? 0 : -1}
      aria-label={label} title={label} aria-pressed={favorite}
      onClick={() => star(row.id, !favorite)}><Star /></button>}
  </div>;
}

// Keep the stored host mapping keys independent of the labels in the UI.
const labels = { Fast: t("Fast", "Szybko"), Normal: t("Normal", "Normalnie"), Pro: t("Thorough", "Dokładnie") };

function description(current) {
  return current && [short(current), current.effortLabel || current.effort].filter(Boolean).join(" · ");
}

const tierLabels = { standard: "Standard", complex: "Complex", all_in: "All in" };

function AutoModels({ state, tier, selectTier, choose, more, dismiss }) {
  const { currentModel, autoRouting, threadId } = state;
  const { winner, alternatives } = tier;
  const candidates = winner ? [winner, ...alternatives.filter(row => row.id !== winner.id)] : alternatives;
  function curate() {
    request("curateModels", { language: t("en", "pl") }).catch(report);
    dismiss();
  }
  return <div className="model-rows auto-models" data-nav="">
    <div className="auto-tiers" role="group" aria-label={t("Auto tier", "Poziom Auto")}>
      {autoRouting.tiers.map(({ id, enabled }) => <button key={id} disabled={!enabled}
        aria-pressed={tier.id === id} onClick={() => selectTier(id)}>{tierLabels[id]}</button>)}
    </div>
    {!winner?.available && <small role="status">{tier.reason || t("No model available", "Brak dostępnego modelu")}</small>}
    {candidates.map(row => {
      const autoWinner = row === winner && !threadId;
      const selected = row.available && currentModel?.id === row.id && currentModel.effort === row.effort;
      const hint = row.limited || !row.available
        ? (row.limited ? t("Limit reached", "Wyczerpany limit") : t("Unavailable", "Niedostępny")) +
          (row.resetsAt ? t(" · Resets ", " · Odnowienie ") + date(row.resetsAt) : "")
        : row.reserve && t("Session limit nearly reached", "Kończy się limit sesji");
      return <button key={row.id} className="model-row" disabled={!row.available} aria-pressed={selected}
        title={row.label} onClick={() => {
          if (autoWinner && autoRouting.active) return dismiss(true);
          choose(autoWinner ? { autoTier: tier.id } : { id: row.id, options: row.options });
        }}>
        <Brand row={row} />
        <span>
          <span className="row"><span className="truncate">{short(row)}</span>
            <small>{row.effortLabel || row.effort}</small>
            {autoWinner && autoRouting.active && <span className="auto-badge">Auto</span>}
          </span>
          {hint && <small>{hint}</small>}
        </span>
        {selected && <Check />}
      </button>;
    })}
    <button className="model-row more-models" onClick={more}>
      <SlidersHorizontal />{t("All models & options", "Wszystkie modele i opcje")}<ChevronRight />
    </button>
    {state.canCurateModels && <button className="model-row curate-models" onClick={curate}>
      <Sparkles />{t("Update models with Tet", "Zaktualizuj modele z Tetem")}
    </button>}
  </div>;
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

function Settings({ current, choose, loading }) {
  const controls = current?.controls?.filter(c => !c.speed && (c.type === "boolean" || c.options?.length)) || [];
  const reasoning = controls.find(c => c.reasoning);
  const set = (id, value) => choose(current.id, { id, value });
  if (!controls.length) return null;
  return <div className="model-settings" data-model-picker-effort="" onKeyDown={event => {
    if (event.target.tagName !== "SELECT") moveBetweenRows(event);
  }}>
    <div className="model-caption row"><span className="truncate">{reasoning?.label || "Options"}</span>
      <small className="truncate" title={current.model}>{short(current)}</small></div>
    {reasoning && <div className="model-effort" role="radiogroup" aria-label={reasoning.label || "Reasoning"}>
      {reasoning.options.map((o, index) => <button key={o.id} role="radio" aria-checked={reasoning.value === o.id}
        tabIndex={(reasoning.value === o.id || (!reasoning.value && index === 0)) ? 0 : -1}
        data-effort-row="" data-effort-level={o.label} disabled={loading || !current.available} onClick={() => set(reasoning.id, o.id)}>
        <span className="truncate">{o.label}</span>
        {reasoning.value === o.id ? <Check /> : o.isDefault && <small>{t("Default", "Domyślny")}</small>}
      </button>)}
    </div>}
    {controls.filter(c => c !== reasoning).map(({ type, id, label, options, value }) =>
      <label className="more-option row" key={id}>
        {type === "boolean" ? <>
          <span className="grow">{label}</span>
          <input type="checkbox" data-effort-row="" checked={!!value} disabled={loading || !current.available}
            onChange={event => set(id, event.target.checked)} />
        </> : <>
          <span className="grow"><small className="truncate">{label}</small>
            <span className="truncate">{options.find(o => o.id === value)?.label || t("Default", "Domyślny")}</span></span>
          <ChevronRight />
          <select data-effort-row="" aria-label={label} value={value ?? ""} disabled={loading || !current.available}
            onChange={event => set(id, event.target.value)}>
            {!value && <option value="" disabled>{t("Default", "Domyślny")}</option>}
            {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        </>}
      </label>)}
  </div>;
}

function Speed({ current, choose, loading }) {
  const control = current?.controls?.find(c => c.speed);
  if (!control) return null;
  const options = control.type === "boolean" ? [{ id: false, label: "Standard" }, { id: true, label: "Fast" }] : control.options;
  if (options.length < 2) return null;
  return <div className="speed row" role="group" aria-label={control.label}>
    {options.map(o => <button key={o.id} disabled={loading || !current.available} aria-pressed={control.value === o.id}
      onClick={() => choose(current.id, { id: control.id, value: o.id })}>
      {(o.id === true || o.id === "priority" || o.id === "fast") && <Zap />}{o.label}
    </button>)}
  </div>;
}

function ModelPickerContent({ state, choose, box, loading }) {
  const { currentModel: current, modelOptions } = state;
  const rows = useMemo(() => modelOptions.map(row => ({ ...row, search: prepareModelSearch({
    name: row.model, shortName: short(row), driverKind: row.driver || "", providerDisplayName: row.provider,
    subProvider: row.subProvider,
  }) })), [modelOptions]);
  const providers = useMemo(() => [...Map.groupBy(rows, r => r.providerId).values()].map(group => group[0]), [rows]);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState(current?.providerId);
  const [expanded, setExpanded] = useState(() => new Set([
    ...(current?.isLegacy ? [current.providerId] : []),
    ...(current?.subProvider ? [current.providerId + "/" + current.subProvider] : []),
  ]));
  const [favorites, setFavorites] = useState(new Set());
  const [highlighted, setHighlighted] = useState(null);
  const input = useRef(null);
  const id = useId();
  const all = provider === "favorites";
  const active = all || providers.some(p => p.providerId === provider) ? provider : providers[0]?.providerId;
  const searching = !!query.trim();
  const matches = searching ? rankModelPickerSearch(rows, query, favorites) :
    rows.filter(row => all ? favorites.has(row.id) : row.providerId === active);
  const items = [];
  if (searching || all) {
    items.push(...matches);
  } else {
    const groups = Map.groupBy(matches, row => row.subProvider || undefined);
    const ungrouped = groups.get(undefined) || [];
    const legacy = row => row.isLegacy && !favorites.has(row.id);
    items.push(...ungrouped.filter(row => !legacy(row)));
    if (ungrouped.some(legacy)) {
      items.push({ section: true, id: active, label: expanded.has(active) ? t("Show less", "Pokaż mniej") : t("Show more", "Pokaż więcej") });
      if (expanded.has(active)) items.push(...ungrouped.filter(legacy));
    }
    for (const [name, group] of groups) {
      if (!name) continue;
      const key = active + "/" + name;
      items.push({ section: true, id: key, label: name, group: true });
      if (expanded.has(key)) items.push(...group);
    }
  }
  const enabled = items.filter(item => item.section || item.available);
  const selected = enabled.find(item => item.id === (highlighted ?? (!searching && current?.id))) || enabled[0];
  const optionId = item => id + "-" + item.id;

  useEffect(() => {
    let live = true;
    request("modelFavorites").then(ids => { if (live) setFavorites(new Set(ids)); }, report);
    return () => { live = false; };
  }, []);
  useLayoutEffect(() => {
    if (selected) document.getElementById(optionId(selected))?.scrollIntoView({ block: "nearest" });
  }, [selected?.id, active, query]);
  function star(id, favorite) {
    request("modelFavorites", { id, favorite }).then(ids => setFavorites(new Set(ids)), report);
  }
  function focusSearch() {
    input.current?.focus({ preventScroll: true });
  }
  function show(id) {
    setProvider(id);
    setQuery("");
    setHighlighted(null);
    if (!matchMedia("(pointer: coarse)").matches) focusSearch();
  }
  async function pick(row) {
    if (!row) return;
    if (row.section) {
      setExpanded(previous => {
        const next = new Set(previous);
        if (next.has(row.id)) next.delete(row.id);
        else next.add(row.id);
        return next;
      });
      return;
    }
    if (loading || !row.available || !await choose(row.id)) return;
    if (searching) {
      if (row.isLegacy || row.subProvider) setExpanded(prev =>
        new Set([...prev, row.subProvider ? row.providerId + "/" + row.subProvider : row.providerId]));
      show(row.providerId);
    }
    requestAnimationFrame(() => focusEffort(box.current));
  }
  function keydown(event) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) return;
    const { key, ctrlKey, metaKey, altKey, shiftKey } = event;
    if ((ctrlKey || metaKey) && !altKey) {
      if (shiftKey && (key === "ArrowDown" || key === "ArrowUp")) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) show(adjacentModelPickerProvider({ entries: providers, selectedInstanceId: active,
          direction: key === "ArrowDown" ? 1 : -1 }));
      } else if (!shiftKey && state.platform !== "web" && /^[1-9]$/.test(key)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) pick(enabled.filter(row => !row.section)[Number(key) - 1]);
      }
      return;
    }
    if (altKey || event.target.tagName === "SELECT") return;
    if (event.target.closest("[data-model-picker-effort]") && key === "ArrowLeft") {
      event.preventDefault();
      event.stopPropagation();
      focusSearch();
      return;
    }
    if (event.target !== input.current) return;
    if (event.key === "Escape") return;
    event.stopPropagation();
    if (!searching && ((key === "ArrowLeft" && !shiftKey && !query) || (key === "Tab" && shiftKey))) {
      const rail = event.currentTarget.querySelector("[data-model-picker-sidebar]");
      const button = rail?.querySelector('button[aria-pressed="true"]') ?? rail?.querySelector("button");
      if (button) { event.preventDefault(); button.focus(); }
    } else if (!shiftKey && (key === "ArrowDown" || key === "ArrowUp") && enabled.length) {
      event.preventDefault();
      const direction = key === "ArrowDown" ? 1 : -1;
      setHighlighted(enabled[(enabled.indexOf(selected) + direction + enabled.length) % enabled.length].id);
    } else if (key === "ArrowRight" && !shiftKey && input.current.selectionStart === query.length) {
      event.preventDefault();
      if (selected && !selected.section && selected.id !== current?.id) pick(selected);
      else focusEffort(box.current, "any");
    } else if (key === "Enter") {
      event.preventDefault();
      if (!event.repeat) pick(selected);
    }
  }
  return <div className="model-panel" data-model-picker-content="true" onKeyDown={keydown}>
    {!searching && <ModelPickerSidebar entries={providers} selectedInstanceId={active} Brand={Brand}
      onSelectInstance={show} onFocusSearch={focusSearch} />}
    <div className="model-catalog">
      <label className="model-query row">
        <Search /><input type="search" autoComplete="off" ref={input} role="combobox" aria-expanded="true"
          aria-controls={id} aria-activedescendant={selected && optionId(selected)} aria-autocomplete="list"
          aria-label={t("Search models", "Szukaj modeli")} placeholder={t("Search models…", "Szukaj modeli…")}
          value={query} onChange={event => { setQuery(event.target.value); setHighlighted(null); }} />
      </label>
      <div className="model-rows" id={id} role="listbox" aria-label={t("Models", "Modele")} key={active}>
        {items.map(row => row.section ?
          <button key={row.id} className="legacy" id={optionId(row)} aria-expanded={expanded.has(row.id)}
            onPointerMove={() => setHighlighted(row.id)} data-highlighted={selected === row || undefined}
            onPointerDown={event => event.preventDefault()} onClick={() => pick(row)}>
            {row.group && <ChevronRight />}{row.label}</button> :
          <ModelRow loading={loading} key={row.id} row={row} selected={current?.id === row.id} id={optionId(row)}
            highlight={() => setHighlighted(row.id)} highlighted={selected === row}
            provider={all || searching} pick={pick} favorite={favorites.has(row.id)} star={star} />)}
        {!items.length && <small role="status">{searching ? t("No matching models", "Brak pasujących modeli") :
          all ? t("Star a model to add it here.", "Oznacz model gwiazdką, żeby go tu dodać.") : t("No models available", "Brak dostępnych modeli")}</small>}
      </div>
    </div>
    <Settings loading={loading} current={current} choose={choose} />
  </div>;
}

function Picker({ state, start, show, choose, dismiss }) {
  const { autoRouting, threadId } = state;
  const details = start !== "modes";
  const [tab, setTab] = useState(null);
  const tier = autoRouting?.tiers.find(t => threadId && t.enabled && t.id === tab)
    ?? autoRouting?.tiers.find(t => t.id === autoRouting.tier);
  function selectTier(id) {
    if (threadId) setTab(id);
    else choose({ autoTier: id }, true);
  }
  const [preview, setPreview] = useState(null);
  const [loading, setLoading] = useState(false);
  const box = useRef(null);
  const [settings, setSettings] = useState(false);
  async function pick(id, option) {
    if (loading) return false;
    setLoading(true);
    try {
      const options = preview?.choice?.id === id ? preview.choice.options :
        option && offered.currentModel?.auto ? tier?.winner?.options : undefined;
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
  useLayoutEffect(() => {
    const popup = box.current;
    const composer = popup.closest(".composer");
    function fit() {
      const rect = composer.getBoundingClientRect();
      const viewport = window.visualViewport;
      const top = viewport?.offsetTop ?? 0;
      const height = viewport?.height ?? window.innerHeight;
      popup.style.maxHeight = Math.max(100, height - 20) + "px";
      const available = rect.top - top - 18;
      const shift = Math.min(Math.max(0, popup.offsetHeight - available), Math.max(0, top + height - rect.top - 2));
      popup.style.bottom = "calc(100% + " + (8 - shift) + "px)";
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(composer);
    observer.observe(popup);
    observer.observe(composer.closest(".conversation"));
    window.addEventListener("resize", fit);
    window.visualViewport?.addEventListener("resize", fit);
    if (matchMedia("(pointer: coarse)").matches) popup.focus({ preventScroll: true });
    else if (start !== "effort" || !focusEffort(popup, "any")) {
      (popup.querySelector("input[type=search], select:enabled") || popup.querySelector("button[aria-pressed=true]:enabled") ||
        popup.querySelector("button:enabled") || popup).focus();
    }
    const outside = e => { if (!popup.parentElement?.contains(e.target)) dismiss(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      window.removeEventListener("resize", fit);
      window.visualViewport?.removeEventListener("resize", fit);
      observer.disconnect();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [start, settings]);

  function keydown(event) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
      return;
    }
    const horizontal = event.key === "ArrowLeft" || event.key === "ArrowRight";
    const panel = event.target.closest(horizontal ? ".auto-tiers" : "[data-nav]");
    if (panel && (horizontal || event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const items = [...panel.querySelectorAll("button:enabled")];
      if (!items.length) return;
      event.preventDefault();
      const direction = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1;
      items[(items.indexOf(event.target) + direction + items.length) % items.length].focus();
    }
  }
  return <section className={"model-list " + (details ? "full" : "quick")} role="dialog" tabIndex={-1}
    aria-label={!details ? t("Choose mode", "Wybierz tryb") : settings ? t("Chat modes", "Tryby czatu") : t("Choose model", "Wybierz model")} ref={box} onKeyDown={keydown}>
    {!details && tier ? <AutoModels state={state} tier={tier} selectTier={selectTier} choose={choose}
      more={() => show("model")} dismiss={dismiss} /> :
      !details ? <ChatModes state={state} choose={choose} more={() => show("model")} /> : settings ? <ModeSettings state={state} choose={choose} /> :
      <ModelPickerContent loading={loading} state={offered} choose={pick} box={box} />}
    {details && <div className="model-bar row">
      {!autoRouting && state.chatModes?.length > 0 && <button disabled={loading} onClick={() => setSettings(!settings)}>
        {settings ? <><ChevronLeft />{t("Models", "Modele")}</> : <><Settings2 />{t("Customize modes", "Dostosuj tryby")}</>}</button>}
      {!settings && <>
        <Speed loading={loading} current={offered.currentModel} choose={pick} />
        {state.modelId && <button className="reset-model" disabled={loading} onClick={() => pick("")}>
          {state.threadId ? t("Use thread model", "Użyj modelu wątku") : autoRouting ? t("Use Auto", "Użyj Auto") : t("Reset selection", "Cofnij wybór")}</button>}
        {mode && <span className="runtime row"><Lock />{mode}</span>}
      </>}
    </div>}
    {details && !settings && <div className="model-commit row">
      {(tier || state.chatModes?.length > 0) && <button disabled={loading} onClick={() => { show("modes"); setPreview(null); }}>
        <ChevronLeft />{tier ? "Auto · " + tierLabels[tier.id] : t("Modes", "Tryby") + (state.chatMode ? " · " + labels[state.chatMode] : "")}</button>}
      <button onClick={() => dismiss(true)}>{t("Cancel", "Anuluj")}</button>
      <button className="primary" disabled={loading || !preview || !offered.currentModel?.available}
        onClick={() => choose(preview.choice || { id: "" })}>{loading ? t("Loading…", "Wczytywanie…") : t("Apply", "Zastosuj")}</button>
    </div>}
  </section>;
}

export function Models({ ref, state, disabled, choosing, focus }) {
  const [open, setOpen] = useState("");
  const pending = useRef(false);
  const current = state.currentModel;
  const hidden = !state.modelOptions || state.modelLocked;
  const available = !disabled && !hidden;
  const quick = !!state.autoRouting || !!state.chatModes?.length;
  useImperativeHandle(ref, () => ({ open(panel = "model") { if (available) setOpen(panel); } }), [available]);
  useEffect(() => {
    if (!available) { setOpen(""); return; }
    function shortcut(event) {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.altKey || event.defaultPrevented ||
          event.repeat || event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open], footer .answering, .overlay-panel, .pro-panel :focus")) return;
      const key = event.key.toLowerCase();
      const next = key === "m" ? "model" : key === "e" ? "effort" : key === "a" && quick ? "modes" : null;
      if (!next) return;
      event.preventDefault();
      event.stopPropagation();
      if (open === next) dismiss(true);
      else setOpen(next);
    }
    // Run before the editor turns Ctrl+Shift+A into Select All.
    document.addEventListener("keydown", shortcut, true);
    return () => document.removeEventListener("keydown", shortcut, true);
  }, [open, available, focus, quick]);
  if (state.modelLocked) return <div className="models">
    <button type="button" className="model-trigger" disabled title={t("Delegated tasks keep their model.", "Model subagenta jest stały.")}>
      <Lock /><span className="mode-name truncate">{state.model}</span>
    </button>
  </div>;
  if (hidden) return null;
  const name = current ? short(current) : t("Choose model", "Wybierz model");
  const speed = current?.controls?.find(c => c.speed);
  const tier = speed?.type === "boolean" ? speed.value ? "Fast" : "Standard" :
    speed?.options.find(o => o.id === speed.value)?.label;
  const title = [t("Choose model", "Wybierz model"), current?.model, current?.effortLabel || current?.effort, tier, labels[state.chatMode],
    current?.auto && "Auto · " + tierLabels[current.autoTier], current && limit(current)].filter(Boolean).join(" · ");
  function dismiss(back) {
    setOpen("");
    if (back) focus();
  }
  async function choose(params, keepOpen = false) {
    if (pending.current) return false;
    pending.current = true;
    choosing(true);
    try {
      await request("chooseModel", params);
      if (!params.setMode && !keepOpen) dismiss(true);
      return true;
    } catch (error) {
      report(error);
      return false;
    } finally { pending.current = false; choosing(false); }
  }
  return <div className="models">
    <button type="button" data-chat-provider-model-picker="true" className={"model-trigger" + (current && !current.available ? " warning" : "")}
      disabled={disabled} title={title} aria-label={title} aria-haspopup="dialog"
      aria-expanded={!!open} aria-keyshortcuts={"Control+Shift+M Meta+Shift+M Control+Shift+E Meta+Shift+E" +
        (quick ? " Control+Shift+A Meta+Shift+A" : "")}
      onClick={() => setOpen(open ? "" : state.autoRouting ? "modes" : "model")}>
      <span data-chat-provider-model-picker-icon=""><Brand row={current} /></span>
      <span data-chat-provider-model-picker-label="true" className="mode-name truncate">{name}</span>
      {(current?.effortLabel || current?.effort) && <span className="model-detail truncate" data-composer-control-label="">
        {current.effortLabel || current.effort}</span>}
      {current?.auto && <span className="auto-badge">Auto</span>}
      {(tier === "Fast" || tier === "Ultrafast") && <span className="model-fast"><Zap aria-hidden="true" /></span>}
    </button>
    {open && available && <Picker key={!state.autoRouting && open === "modes"} state={state} start={open} show={setOpen} choose={choose} dismiss={dismiss} />}
  </div>;
}
