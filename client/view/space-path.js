// SPDX-License-Identifier: MPL-2.0
export const parentPath = path => path.split("/").slice(0, -1).join("/");
export const childPath = (folder, name) => folder ? folder + "/" + name : name;

// Resolve once, segment by segment. An encoded separator cannot introduce
// another level, and ".." at the Space root is never a valid link.
export function documentLink(href, from = "") {
  const [path, hash] = href.split("#");
  const parts = from.split("/").slice(0, -1);
  try {
    const segments = path.split("?")[0].split("/");
    for (const raw of segments) {
      const name = decodeURIComponent(raw);
      if (!name || /[/\\:\p{Cc}]/u.test(name)) return;
      if (name === "..") {
        if (!parts.length) return;
        parts.pop();
      } else if (name !== ".") parts.push(name);
    }
    if (!parts.length || [".", ".."].includes(decodeURIComponent(segments.at(-1)))) return;
    return { name: parts.join("/"), anchor: hash && decodeURIComponent(hash) };
  } catch { return; }
}

export function documentImage(src, from) {
  const position = documentLink(src, from);
  if (position && /\.(png|jpe?g|svg|gif|webp|avif|bmp|ico)$/i.test(position.name)) return position;
}
