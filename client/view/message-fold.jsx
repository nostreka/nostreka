// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { t } from "./ui.js";

const plural = new Intl.PluralRules("pl");

export function useMessageFold(text, links, { peer = false, focus = false } = {}) {
  const content = useRef(null);
  const [preview, setPreview] = useState(0);
  const [expanded, setExpanded] = useState(focus);
  useLayoutEffect(() => { if (focus) setExpanded(true); }, [focus]);
  const words = useMemo(() => text?.match(/\S+/gu)?.length ?? 0, [text]);
  useLayoutEffect(() => {
    const node = content.current;
    if (!node) return;
    // Measure rendered blocks, never split Markdown (in particular fences, links or tables).
    const measure = () => {
      const line = parseFloat(getComputedStyle(node).lineHeight);
      const first = node.querySelector(".chat-markdown > :first-child");
      const limit = line * (peer ? 3 : 4);
      const height = first?.matches("p") ? Math.min(first.offsetHeight, limit) : limit;
      setPreview(node.offsetHeight > line * (peer ? 5 : 10) + 1 ? height : 0);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    measure();
    return () => observer.disconnect();
  }, [text, peer]);
  const collapsed = !!preview && !expanded;
  const toggle = () => links.resizeMessage(content.current, () => setExpanded(!expanded));
  const less = peer ? t("Show less", "Pokaż mniej") : t("Collapse answer", "Zwiń odpowiedź");
  const more = peer ? t("Show full message", "Pokaż całość") : t("Read more", "Czytaj dalej");
  const unit = t(words === 1 ? "word" : "words", { one: "słowo", few: "słowa", many: "słów" }[plural.select(words)]);
  return {
    close: !!preview && expanded && <button className="fold-message compact" aria-label={less} title={less}
      onClick={toggle} aria-expanded="true"><ChevronUp /><span>{t("Collapse", "Zwiń")}</span></button>,
    body: children => <>
      <div className={collapsed ? "message-preview collapsed" : "message-preview"} style={collapsed ? { maxHeight: preview } : undefined}
        onFocusCapture={() => { if (collapsed) setExpanded(true); }}>
        <div ref={content}>{children}</div>
      </div>
      {!!preview && <button className="fold-message" aria-expanded={expanded} onClick={toggle}>
        {expanded ? <><ChevronUp />{less}</> : <><ChevronDown />{more}
          {!!words && <span>· {words} {unit}</span>}</>}
      </button>}
    </>,
  };
}
