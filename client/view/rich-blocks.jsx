// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { t } from "./ui.js";

// Most conversations have no formula or diagram, so neither library is part of the page.
const libraries = {};
function useLibrary(name, load) {
  const [library, setLibrary] = useState(libraries[name]);
  useEffect(() => {
    if (library) return;
    let active = true;
    load().then(value => {
      libraries[name] = value;
      if (active) setLibrary(value);
    }, () => { /* The source stays readable without the renderer. */ });
    return () => { active = false; };
  }, [library]);
  return library;
}
const loadKatex = () => import("katex").then(module => module.default);
const loadPele = () => import("pele/lazy");

// Links, images and custom HTML in a formula. Showing the source beats dropping what they said.
function blocked() { throw new Error("Unsupported command"); }

export function Formula({ tex, source, display }) {
  const katex = useLibrary("katex", loadKatex);
  const node = useRef(null);
  const [failed, setFailed] = useState(false);
  useLayoutEffect(() => {
    if (!katex) return;
    try {
      // KaTeX builds nodes here. Its HTML strings carry style attributes, which the page policy blocks.
      katex.render(tex, node.current, { displayMode: display, throwOnError: true, trust: blocked,
        strict: "ignore", maxSize: 20, maxExpand: 1000 });
      setFailed(false);
    } catch {
      node.current.textContent = source;
      setFailed(true);
    }
  }, [katex, tex, source, display]);
  return <span ref={node} dir="ltr" data-source={source}
    className={(display ? "formula display" : "formula") + (katex && !failed ? "" : " tex")}>{source}</span>;
}

// An SVG shown as an image cannot run scripts, follow links or load anything, whatever the message put in it.
// It cannot inherit the page's colors either, so it carries them, once for each theme.
const themes = {
  light: { bg: "#f3f6fb", fg: "#171c24", muted: "#5c697d", line: "#5c697d", surface: "#fff", "surface-alt": "#e4edff",
    border: "#a9b5c7", accent: "#245aea", critical: "#ad253d" },
  dark: { bg: "#202837", fg: "#f1f5fc", muted: "#aab8cf", line: "#aab8cf", surface: "#12151b", "surface-alt": "#1c3259",
    border: "#5b6980", accent: "#90b3ff", critical: "#ff94a0" },
};
function image(svg, theme) {
  const colors = Object.entries(themes[theme]).map(([name, value]) => "--pele-" + name + ":" + value).join(";");
  return "data:image/svg+xml," + encodeURIComponent(svg.replace(' style="', () => ' style="' + colors + ";"));
}

export function useDiagram(source) {
  const pele = useLibrary("pele", loadPele);
  const [diagram, setDiagram] = useState(null);
  useEffect(() => {
    if (!pele || !source.trim()) return;
    let active = true;
    (async () => {
      const type = pele.detectType(source);
      if (!type) return null;
      await pele.load(type);
      const { svg, width, height } = pele.render(source, { links: false, images: false, autoDirection: false });
      return { source, width, height, light: image(svg, "light"), dark: image(svg, "dark") };
    })().catch(() => null).then(value => { if (active) setDiagram(value); });
    return () => { active = false; };
  }, [pele, source]);
  return diagram?.source === source ? diagram : null;
}

export function Diagram({ diagram: { width, height, light, dark } }) {
  return <div className="diagram" tabIndex={0} role="region" aria-label={t("Diagram", "Diagram")}>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcSet={dark} />
      {/* Shrink a wide diagram only while its text stays readable, then scroll. */}
      <img src={light} width={width} height={height} alt={t("Diagram", "Diagram")} style={{ minWidth: Math.round(width * .6) }} />
    </picture>
  </div>;
}
