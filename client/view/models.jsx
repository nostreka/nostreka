// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronDown, Cpu, Search } from "lucide-react";
import { date, report, request } from "./ui.js";

function limit(row) {
  if (row.limited) return row.resetsAt ? "Limit resets " + date(row.resetsAt) : "Usage limit reached";
  return row.available ? "" : "Unavailable";
}

function Effort({ model, control, choose, selected }) {
  if (!control?.options?.length) return null;
  return <div role="group" aria-label="Reasoning effort" className="reasoning row wrap">
    {control.options.map(option => <button key={option.id} disabled={!model.available}
      aria-pressed={selected && option.id === model.effort}
      onClick={() => choose(model.id, { id: control.id, value: option.id })}>{option.label}</button>)}
  </div>;
}

function Options({ current, choose }) {
  if (!current?.controls?.length) return null;
  return <div className="model-settings">
    <strong>{current.model}</strong>
    {current.controls.map(control => {
      const { id, label, value, options, reasoning, type } = control;
      if (reasoning) return <Effort key={id} model={current} control={control} choose={choose} selected />;
      if (type === "select" && options.length < 2) return null;
      return <label className="row" key={id}>
        <span className="grow">{label}</span>
        {type === "boolean" ? <input type="checkbox" checked={!!value} disabled={!current.available}
          onChange={event => choose(current.id, { id, value: event.target.checked })} /> :
          <select value={value ?? ""} disabled={!current.available}
            onChange={event => choose(current.id, { id, value: event.target.value })}>
            {!value && <option value="" disabled>Default</option>}
            {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>}
      </label>;
    })}
  </div>;
}

function ModelList({ state, details, choose, dismiss }) {
  const box = useRef(null);
  const [query, setQuery] = useState("");
  const current = state.currentModel;
  const rows = details
    ? state.modelOptions.filter(row => row.label.toLowerCase().includes(query.trim().toLowerCase()))
    : state.modelOptions.filter(row => row.quick >= 0).sort((a, b) => a.quick - b.quick);

  useLayoutEffect(() => {
    const popup = box.current;
    const composer = popup.closest(".composer");
    function fit() {
      const top = composer.getBoundingClientRect().top;
      popup.style.maxHeight = Math.min(484, top - 18) + "px";
    }
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(composer);
    window.addEventListener("resize", fit);
    if (!details) (popup.querySelector("button[aria-pressed=true]") || popup.querySelector("button:enabled"))?.focus();
    return () => {
      window.removeEventListener("resize", fit);
      observer.disconnect();
    };
  }, [details]);
  useEffect(() => {
    const popup = box.current;
    const outside = e => { if (!popup.parentElement?.contains(e.target)) dismiss(); };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, []);

  function keydown(event) {
    if (event.key === "Escape") {
      event.preventDefault();
      dismiss(true);
    }
    if (event.target.tagName === "SELECT" || event.nativeEvent.isComposing) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      const items = [...box.current.querySelectorAll("input:enabled, button:enabled")];
      const index = items.indexOf(event.target);
      event.preventDefault();
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }
    if (event.key === "Enter" && event.target.type === "search") {
      event.preventDefault();
      box.current.querySelector(".model-row:enabled")?.click();
    }
  }

  const outsideList = !details && current && !rows.some(row => row.id === current.id);
  return <section className="model-list" role="dialog" aria-label="Choose model" ref={box} onKeyDown={keydown}>
    {details && <div className="model-query row">
      <Search /><input type="search" autoFocus aria-label="Find a model" placeholder="Find a model or provider"
        value={query} onChange={e => setQuery(e.target.value)} />
    </div>}
    <div className="model-rows">
      {details && !query && <Options current={current} choose={choose} />}
      {outsideList && <small className="active-model">Selected in Details · {current.model} {current.effortLabel}</small>}
      {!rows.length && <small className="no-match">{query ? "No matching models" : "No models available"}</small>}
      {[...Map.groupBy(rows, row => row.provider)].map(([provider, models]) => <div key={provider}>
        {details && <small>{provider}</small>}
        {models.map(row => {
          const selected = row.id === current?.id;
          return <div key={row.id}>
            <button className="model-row" disabled={!row.available} aria-pressed={selected}
              onClick={() => choose(row.id)}>
              <span className="grow">{row.model}{!row.available && <small className="warning">{limit(row)}</small>}</span>
              {!details && <small>{provider}</small>}
              {selected && <Check />}
            </button>
            {!details && <Effort model={selected ? current : row} control={row.quickEffort} selected={selected} choose={choose} />}
          </div>;
        })}
      </div>)}
      {!query && state.modelId && <button className="reset-model" onClick={() => choose("")}>
        {state.threadId ? "Use thread model" : "Reset selection"}</button>}
    </div>
  </section>;
}

export function Models({ state, details, disabled, choosing, focus }) {
  const [open, setOpen] = useState(false);
  const current = state.currentModel;
  if (!state.modelOptions || state.modelLocked) return null;
  const effort = current?.effortLabel || current?.effort;
  const name = current?.model || "Choose model";
  const title = [current?.label || name, effort, current && limit(current)].filter(Boolean).join(" · ");
  async function choose(id, option) {
    setOpen(false);
    choosing(true);
    try { await request("chooseModel", { id, option }); }
    catch (error) { report(error); }
    finally { choosing(false); focus(); }
  }
  return <div className="models">
    <button className={"model-trigger" + (current && !current.available ? " warning" : "")}
      disabled={disabled} title={title} aria-label={current ? "Choose model · " + title : name} aria-haspopup="dialog"
      aria-expanded={open} onClick={() => setOpen(!open)}>
      <Cpu /><span className="truncate">{name}</span>{effort && <span className="effort">{effort}</span>}<ChevronDown />
    </button>
    {open && !disabled && <ModelList state={state} details={details} choose={choose}
      dismiss={back => { setOpen(false); if (back) focus(); }} />}
  </div>;
}
