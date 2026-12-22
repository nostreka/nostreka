// SPDX-License-Identifier: MPL-2.0
// Copied unchanged from assets/tet/tet.mjs in nostreka/brand.
// Tet R3, the living avatar. Products copy this file and tet.css from nostreka/brand unchanged.
//
//   const tet = new Tet(host, { small: false });   // size follows the font-size of `host`
//   tet.follow({ working: true, topic: "🧠" });     // say what is true, Tet picks the expression
//   tet.destroy();

const BODY = "M24.9 12.25C29.25 8 34.75 8 39.1 12.25L51.15 24.3C55.05 28.2 55.35 33.65 51.05 38.05L40.4 48.7C35.4 53.7 28.6 53.7 23.6 48.7L12.95 38.05C8.65 33.65 8.95 28.2 12.85 24.3Z";
const REST = { x: 0, y: 0, r: 0, s: 1, gx: 0, gy: 0, lid: 1, wide: 1, brow: 0 };

// The resting pose of each expression: eyes, mouth, then offsets from REST in units of the 64 px drawing.
const POSES = {
  idle: ["open", "smile"],
  dozing: ["shut", "tiny", { r: 5, y: 1 }],
  looking: ["open", "smile", { gx: 1.9, gy: 1.7, r: 5, wide: 1.05 }],
  thinking: ["open", "flat", { gx: 1.8, gy: -2.3, r: -5 }],
  working: ["open", "flat", { gx: -1.9, gy: 1.5, lid: .9 }],
  asking: ["open", "o", { r: 9, gx: .5, gy: -1.5, brow: 1 }],
  message: ["open", "grin", { wide: 1.05 }],
  done: ["happy", "grin"],
  trouble: ["open", "worry", { gx: -1.3, gy: 1.8, r: -6, lid: .8, y: 1.5 }],
  offline: ["shut", "flat", { y: 1.5 }],
};
export const expressions = Object.keys(POSES);

const stops = list => list.map(([at, color, opacity]) =>
  `<stop offset="${at}" stop-color="${color}"${opacity === undefined ? "" : ` stop-opacity="${opacity}"`}/>`).join("");
const defs = (id, small) => `<defs><radialGradient id="${id}blue" cx=".33" cy=".08" r=".92">${stops([[0, "#6ad9ff"], [.2, "#38bffa"],
  [.4, "#168ff3"], [.6, "#0c61df"], [.8, "#1941b7"], [1, "#162b7d"]])}</radialGradient>` + (small ? "" :
  `<linearGradient id="${id}uplight" x1=".55" y1=".09" x2=".62" y2="1">${stops([[0, "#3bcfff", 0], [.5, "#36ccff", 0], [1, "#35edff", .37]])}</linearGradient>` +
  `<linearGradient id="${id}edge" x1=".42" y1="0" x2=".58" y2="1">${stops([[0, "#ecffff", .87], [.333, "#b1f6ff", .12], [.667, "#0e68f5", .01], [1, "#b4fbff", .45]])}</linearGradient>` +
  `<linearGradient id="${id}haze" x1="0" y1="0" x2="1" y2=".6">${stops([[0, "#e0ffff", .76], [1, "#bdfcff", .1]])}</linearGradient>` +
  `<linearGradient id="${id}white" x1=".48" y1=".15" x2=".55" y2="1">${stops([[0, "#feffff"], [.5, "#ffffff"], [1, "#e0f2ff"]])}</linearGradient>` +
  `<linearGradient id="${id}ink" x1=".35" y1=".18" x2=".6" y2="1">${stops([[0, "#0a1c39"], [.5, "#09204b"], [1, "#114880"]])}</linearGradient>` +
  `<clipPath id="${id}clip"><path d="${BODY}"/></clipPath>`) + "</defs>";

function parts(id, small) {
  const eyes = small ? [24.32, 39.68] : [24.6, 39.4];
  const pen = (d, width) => `<path d="${d}" stroke="#051e44" stroke-width="${small ? width * 1.37 : width}" stroke-linecap="round" fill="none"/>`;
  const arcs = d => `<g fill="none" stroke="#fff" stroke-width="${small ? 3.2 : 2.3}" stroke-linecap="round">${eyes.map(x =>
    `<path d="${d(x)}"/>`).join("")}</g>`;
  return {
    body: `<path d="${BODY}" fill="url(#${id}blue)"/>` + (small ? "" : `<path d="${BODY}" fill="url(#${id}uplight)"/>` +
      `<path d="${BODY}" stroke="url(#${id}edge)" stroke-width="1.25" fill="none" clip-path="url(#${id}clip)"/>` +
      `<path d="M19.6 20.25L25.6 14.1Q29.4 10.45 33.2 11.55Q29.75 12.05 27 15.5L21.9 21.25Q19.4 23.2 19.6 20.25" fill="url(#${id}haze)"/>` +
      `<path d="M51.8 29.8C52.2 32.8 51.25 34.15 49.9 35.8L39.9 46Q36.4 49.55 32.7 49.1Q35.75 48.4 38.7 45.3L48.9 34.65Q51 32.6 51.8 29.8Z" fill="#78e4ff" opacity=".2"/>`),
    looks: {
      open: eyes.map(x => `<g data-part="eye">${small ? `<ellipse cx="${x}" cy="28.65" rx="6.5" ry="7.25" fill="#fff"/>` :
        `<ellipse cx="${x}" cy="29.19" rx="6.32" ry="7.29" fill="#072085" opacity=".15"/><ellipse cx="${x}" cy="28.65" rx="6" ry="6.85" fill="url(#${id}white)"/>`}</g>`).join("") +
        eyes.map((x, i) => {
          const cx = +(x + (i ? -.16 : .16)).toFixed(2);
          return `<g data-part="pupil">${small ? `<circle cx="${cx}" cy="29" r="4.15" fill="#0b1c3c"/>` :
            `<circle cx="${cx}" cy="29" r="3.8" fill="url(#${id}ink)"/><circle cx="${cx}" cy="29" r="2.85" fill="#09162e"/><circle cx="${(cx - .91).toFixed(2)}" cy="27.78" r=".94" fill="#fff"/>`}</g>`;
        }).join(""),
      happy: arcs(x => `M${(x - 4.6).toFixed(2)} 30.5Q${x} 23.6 ${(x + 4.6).toFixed(2)} 30.5`),
      shut: arcs(x => `M${(x - 4.6).toFixed(2)} 28.5Q${x} 33 ${(x + 4.6).toFixed(2)} 28.5`),
    },
    mouths: {
      smile: pen("M-3.35 -.74C-1.6 1.55 1.6 1.55 3.35 -.74", 1.86),
      flat: pen("M-2.35 0Q0 .74 2.35 0", 1.72),
      worry: pen("M-3 .9C-1.5 -1 1.5 -1 3 .9", 1.86),
      o: '<ellipse cy=".1" rx="1.95" ry="2.7" fill="#051e44"/>',
      tiny: '<ellipse rx="1.15" ry=".95" fill="#051e44"/>',
      grin: '<path d="M-4.3 -2.35Q0 -1.94 4.3 -2.35C5.98 -2.5 4.32 3.36 0 3.36C-4.32 3.36 -5.98 -2.5 -4.3 -2.35Z" fill="#051e44"/>',
    },
  };
}

const f = value => +value.toFixed(3);
/** Turns the nine motion channels into the transforms of the drawing. Mobile uses the same numbers. */
export function transforms({ x, y, r, s, gx, gy, lid, wide, brow }) {
  const tall = Math.max(.6, s), open = Math.max(.07, lid);
  const eye = (cx, up) => `translate(${cx} ${f(28.65 - up)}) scale(${f(wide)} ${f(open * wide * (1 + up * .07))}) translate(${-cx} -28.65)`;
  const pupil = up => `translate(${f(gx)} ${f(gy - up)}) translate(0 28.65) scale(1 ${f(open)}) translate(0 -28.65)`;
  return {
    root: `translate(${f(x)} ${f(y)}) rotate(${f(r)} 32 48) translate(32 51) scale(${f(1 / Math.sqrt(tall))} ${f(tall)}) translate(-32 -51)`,
    face: `translate(${f(gx * .45)} ${f(gy * .38)})`,
    eyes: [eye(24.6, 0), eye(39.4, brow)],
    pupils: [pupil(0), pupil(brow)],
  };
}

/** One still expression as an SVG document. */
export function still(name, { small = false } = {}) {
  const [look, mouth, offsets] = POSES[name];
  const { body, looks, mouths } = parts("", small);
  const t = transforms({ ...REST, ...offsets });
  let eye = 0, pupil = 0;
  const eyes = looks[look].replace(/data-part="(eye|pupil)"/g, (all, part) =>
    `${all} transform="${part === "eye" ? t.eyes[eye++] : t.pupils[pupil++]}"`);
  const grey = name === "offline";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${small ? "5 4 54 54" : "0 0 64 64"}">${defs("", small)}` +
    (grey ? '<filter id="grey"><feColorMatrix type="saturate" values=".18"/></filter>' : "") +
    `<g data-part="body" transform="${t.root}"${grey ? ' filter="url(#grey)" opacity=".72"' : ""}>${body}<g transform="${t.face}">${eyes}` +
    `<g data-part="mouth" transform="translate(32 40.5)">${mouths[mouth]}</g></g></g></svg>\n`;
}

// Stiffness and damping per channel. Every move is a spring, so a new expression can interrupt the last one.
const SPRINGS = { x: [190, 15], y: [230, 13], r: [150, 11], s: [260, 11], gx: [210, 24], gy: [210, 24], lid: [1100, 58], wide: [260, 18], brow: [200, 18] };
const HTML = "http://www.w3.org/1999/xhtml";
const busy = new Set(["working", "thinking"]);
const rand = (a, b) => a + Math.random() * (b - a);
let instances = 0;

export class Tet {
  #win; #el; #root; #face; #eyes; #pupils; #looks; #mouths; #bubble; #badge; #calm; #observer;
  #now = { ...REST }; #to = { ...REST }; #speed = Object.fromEntries(Object.keys(REST).map(key => [key, 0]));
  #timers = new Set(); #blink; #doze; #settle; #frame = 0; #last = 0;
  #visible = true; #near = false; #lid = 1; #look; #said; #status = {}; #name; #since = 0; #began = 0; #job = false; #seen;

  constructor(host, { small = false } = {}) {
    const doc = host.ownerDocument;
    this.#win = doc.defaultView;
    this.#calm = this.#win.matchMedia("(prefers-reduced-motion: reduce)");
    const node = (tag, name) => Object.assign(doc.createElementNS(HTML, tag), { className: name });
    this.#el = node("span", "nk-tet");
    this.#el.setAttribute("aria-hidden", "true");
    const id = "tet" + ++instances + "-";
    const { body, looks, mouths } = parts(id, small);
    const group = (part, all) => Object.entries(all).map(([name, art]) => `<g data-${part}="${name}">${art}</g>`).join("");
    const art = new this.#win.DOMParser().parseFromString(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 5.5 48 48">${defs(id, small)}` +
      `<g data-part="body">${body}<g data-part="face">${group("look", looks)}<g transform="translate(32 40.5)">${group("mouth", mouths)}</g></g></g></svg>`,
    "image/svg+xml").documentElement;
    const svg = doc.importNode(art, true);
    this.#bubble = node("span", "nk-tet-bubble");
    this.#badge = node("span", "nk-tet-badge");
    this.#el.append(svg, this.#bubble, this.#badge);
    host.append(this.#el);
    const all = selector => [...svg.querySelectorAll(selector)];
    [this.#root] = all("[data-part=body]");
    [this.#face] = all("[data-part=face]");
    this.#eyes = all("[data-part=eye]");
    this.#pupils = all("[data-part=pupil]");
    this.#looks = all("[data-look]");
    this.#mouths = all("[data-mouth]");
    this.#observer = new this.#win.IntersectionObserver(entries => { this.#visible = entries.at(-1).isIntersecting; });
    this.#observer.observe(this.#el);
    this.show("idle");
    this.#blinks();
  }

  get expression() { return this.#name; }

  /**
   * Say what is true: offline, waiting (for the person), working, topic (one emoji), job (longer work), failed
   * (an ID of the failure), unread (a count) and looking (the person is with Tet).
   */
  follow(status) {
    this.#status = status;
    const { waiting, unread, looking, failed } = status;
    if (looking) this.#seen = failed;
    this.#mark(waiting ? "?" : unread ? unread > 9 ? "9+" : String(unread) : "", waiting ? "asking" : "message");
    this.#update();
  }

  #update() {
    const { offline, waiting, working, topic, job, failed, unread, looking } = this.#status;
    const next = offline ? "offline" : waiting ? "asking" : working ? topic ? "working" : "thinking" :
      failed && failed !== this.#seen ? "trouble" : unread ? "message" : looking ? "looking" : "idle";
    this.#win.clearTimeout(this.#settle);
    const at = this.#win.performance.now(), before = this.#name;
    if (busy.has(next)) {
      if (!busy.has(before)) { this.#began = at; this.#job = false; }
      // Tools can finish within a blink. Let each topic be read before the next one.
      else if ((before !== next || topic !== this.#said) && at - this.#since < 1200) return this.#later(1200 - (at - this.#since));
      this.#job ||= !!job;
    } else if (["idle", "looking", "message"].includes(next)) {
      // A quick answer needs no celebration. Work the person waited for does.
      if (busy.has(before) && (this.#job || at - this.#began > 15000)) {
        this.show("done");
        return this.#later(2600);
      }
      if (before === "done" && at - this.#since < 2500) return this.#later(2600 - (at - this.#since));
      if (before === "dozing" && next === "idle") return;
    }
    this.show(next, topic);
  }
  #later(ms) { this.#settle = this.#win.setTimeout(() => this.#update(), ms); }

  /** Shows one expression directly. Products normally use follow(). */
  show(name, topic) {
    const said = { thinking: "…", working: topic || "🛠️", dozing: "💤", trouble: "⚠️", done: "✅" }[name];
    if (name === this.#name) {
      if (said !== this.#said) {
        this.#since = this.#win.performance.now();
        this.#say(said);
        this.#kick({ y: -22, r: 12 });
      }
      return;
    }
    for (const timer of this.#timers) this.#win.clearTimeout(timer);
    this.#timers.clear();
    this.#win.clearTimeout(this.#doze);
    this.#name = name;
    this.#since = this.#win.performance.now();
    this.#near = false;
    this.#el.dataset.expression = name;
    this.#say(said);
    this.#rest();
    this[`_${name}`]();
  }

  /** The pointer, in viewport coordinates. Tet watches it when nothing else needs its attention. */
  point(x, y) {
    if (!["idle", "dozing", "message"].includes(this.#name) || this.#calm.matches) return;
    const box = this.#el.getBoundingClientRect();
    if (!box.width) return;
    const dx = x - box.x - box.width / 2, dy = y - box.y - box.height / 2, distance = Math.hypot(dx, dy);
    if (this.#name === "dozing") {
      if (distance < box.width * .8) this.#wake();
      return;
    }
    const near = distance < Math.max(150, box.width * 1.7);
    if (!near && !this.#near) return;
    this.#near = near;
    const wide = this.#name === "message" ? 1.05 : 1;
    this.#aim(near ? { gx: dx / (distance + 30) * 2.7, gy: dy / (distance + 30) * 2.7, wide: distance < box.width * .6 ? 1.09 : wide } :
      { gx: 0, gy: 0, wide });
  }

  /** A friendly reaction to a click. */
  poke() {
    if (this.#name === "offline") return;
    if (this.#name === "dozing") return this.#wake();
    this.#kick({ s: -6, r: rand(-60, 60) });
    if (this.#name === "idle") this.#beam(800);
  }

  destroy() {
    for (const timer of [...this.#timers, this.#blink, this.#doze, this.#settle]) this.#win.clearTimeout(timer);
    this.#win.cancelAnimationFrame(this.#frame);
    this.#observer.disconnect();
    this.#el.remove();
  }

  #wake() { this.show("idle"); this.#hop(1); }
  #beam(ms) {
    this.#set("happy", "grin");
    this.#after(ms, () => this.#set("open", "smile"));
  }
  #set(look, mouth) {
    this.#look = look;
    for (const g of this.#looks) g.style.display = g.dataset.look === look ? "" : "none";
    for (const g of this.#mouths) g.style.display = g.dataset.mouth === mouth ? "" : "none";
  }
  #rest() {
    const [look, mouth, offsets] = POSES[this.#name];
    this.#set(look, mouth);
    this.#lid = offsets?.lid ?? 1;
    this.#aim({ ...REST, ...offsets });
  }

  // Motion runs only while a spring is moving. A settled Tet costs nothing between gestures.
  #aim(to) {
    Object.assign(this.#to, to);
    if (this.#calm.matches || !this.#visible) {
      Object.assign(this.#now, this.#to);
      for (const key in REST) this.#speed[key] = 0;
      return this.#draw();
    }
    if (this.#frame) return;
    this.#last = this.#win.performance.now();
    this.#frame = this.#win.requestAnimationFrame(at => this.#step(at));
  }
  #step(at) {
    const dt = Math.min(.032, Math.max(0, at - this.#last) / 1000);
    this.#last = at;
    // The blink spring is stiff. A single step longer than 27 ms would fling the lid away instead of closing it.
    const steps = Math.ceil(dt / .02);
    let moving = false;
    for (const key in REST) {
      const [stiffness, damping] = key === "s" && this.#name === "dozing" ? [9, 5] : SPRINGS[key];
      for (let i = 0; i < steps; i++) {
        this.#speed[key] += (stiffness * (this.#to[key] - this.#now[key]) - damping * this.#speed[key]) * dt / steps;
        this.#now[key] += this.#speed[key] * dt / steps;
      }
      if (Math.abs(this.#speed[key]) > .02 || Math.abs(this.#to[key] - this.#now[key]) > .004) moving = true;
      else { this.#now[key] = this.#to[key]; this.#speed[key] = 0; }
    }
    this.#draw();
    this.#frame = moving ? this.#win.requestAnimationFrame(next => this.#step(next)) : 0;
  }
  #draw() {
    const { root, face, eyes, pupils } = transforms(this.#now);
    this.#root.setAttribute("transform", root);
    this.#face.setAttribute("transform", face);
    this.#eyes.forEach((g, i) => g.setAttribute("transform", eyes[i]));
    this.#pupils.forEach((g, i) => g.setAttribute("transform", pupils[i]));
  }
  get #still() { return this.#calm.matches || !this.#visible || this.#win.document.hidden; }
  #kick(speed) {
    if (this.#still) return;
    for (const key in speed) this.#speed[key] += speed[key];
    this.#aim({});
  }
  #hop(power) {
    this.#kick({ s: -3.2 * power });
    this.#after(90, () => this.#kick({ y: -78 * power, s: 4.5 * power }));
  }
  #after(ms, run) {
    const timer = this.#win.setTimeout(() => { this.#timers.delete(timer); run(); }, ms);
    this.#timers.add(timer);
  }
  // Repeats a gesture. `calmer` stretches the pause each time, so a state that lasts for hours stops asking for attention.
  #every(min, max, run, calmer = 1) {
    this.#after(rand(min, max), () => {
      if (!this.#still) run();
      this.#every(Math.min(min * calmer, 90000), Math.min(max * calmer, 120000), run, calmer);
    });
  }
  #blinks() {
    const shut = again => {
      this.#aim({ lid: .05 });
      this.#after(95, () => {
        this.#aim({ lid: this.#lid });
        if (again) this.#after(130, () => shut(false));
      });
    };
    this.#blink = this.#win.setTimeout(() => {
      if (this.#look === "open" && !this.#still) shut(Math.random() < .22);
      this.#blinks();
    }, rand(2200, 5600));
  }

  #pop(el, on) {
    const was = el.dataset.on === "true";
    el.dataset.on = String(on);
    if (this.#still || (!on && !was)) return;
    el.animate(on ? { scale: was ? [.72, 1.14, 1] : [0, 1.18, .94, 1] } : { scale: [1, 0] }, { duration: on ? 360 : 140, easing: "ease-out" });
  }
  #say(what) {
    if (what === this.#said) return;
    this.#said = what;
    if (what === "…") {
      this.#bubble.replaceChildren(...[0, 1, 2].map(() => this.#win.document.createElementNS(HTML, "i")));
    } else if (what) {
      const emoji = this.#win.document.createElementNS(HTML, "b");
      emoji.textContent = what;
      this.#bubble.replaceChildren(emoji);
    }
    this.#pop(this.#bubble, !!what);
  }
  #mark(text, tone) {
    if ((this.#badge.dataset.on === "true" ? this.#badge.textContent : "") === text) return;
    if (text) {
      this.#badge.textContent = text;
      this.#badge.dataset.tone = tone;
    }
    this.#pop(this.#badge, !!text);
  }
  #sparks() {
    if (this.#still) return;
    ["#ffd35c", "#6ad9ff", "#ff8fa8", "#7fe3b4", "#ffd35c", "#9bb8ff"].forEach((color, i) => {
      const dot = this.#win.document.createElementNS(HTML, "i");
      dot.className = "nk-tet-spark";
      dot.style.background = color;
      this.#el.append(dot);
      const angle = -Math.PI * (.06 + i * .176), reach = rand(.62, .8);
      const at = (k, drop = 0) => `${(Math.cos(angle) * reach * k).toFixed(3)}em ${(Math.sin(angle) * reach * k + drop).toFixed(3)}em`;
      dot.animate([{ translate: "0 0", opacity: 1, scale: .4 }, { translate: at(1), opacity: 1, scale: 1.1, offset: .55 },
        { translate: at(1.1, .16), opacity: 0, scale: .5 }], { duration: 850, easing: "cubic-bezier(.2,.7,.4,1)" }).onfinish = () => dot.remove();
    });
  }

  _idle() {
    this.#doze = this.#win.setTimeout(() => this.show("dozing"), 600000);
    this.#every(2600, 5200, () => {
      if (this.#near) return;
      this.#aim({ gx: rand(-2, 2), gy: rand(-1.3, 1) });
      this.#after(rand(700, 1500), () => { if (!this.#near) this.#aim({ gx: 0, gy: 0 }); });
    });
    this.#every(8000, 15000, () => {
      if (Math.random() < .5) {
        this.#aim({ r: Math.random() < .5 ? -7 : 7 });
        this.#after(1100, () => this.#aim({ r: 0 }));
      } else {
        this.#beam(900);
        this.#hop(.45);
      }
    });
  }
  _dozing() {
    const breath = () => {
      this.#aim({ s: 1.045 });
      this.#after(1700, () => this.#aim({ s: 1 }));
    };
    this.#every(3400, 3400, breath, 1.15);
  }
  _looking() { this.#every(1800, 3200, () => this.#kick({ y: 18, r: 12 }), 1.3); }
  _thinking() {
    let side = 1;
    this.#every(1300, 1900, () => { side = -side; this.#aim({ gx: 1.8 * side, r: -5 * side }); }, 1.04);
  }
  _working() {
    this.#kick({ y: -30 });
    // Reads a line in short jumps like real eyes, then rests.
    const line = () => {
      for (let i = 1; i <= 5; i++) this.#after(i * 280, () => this.#aim({ gx: -1.9 + i * .76, gy: 1.5 }));
      this.#after(1750, () => { this.#aim({ gx: -1.9, gy: 1.5 }); this.#kick({ y: 14, r: rand(-14, 14) }); });
    };
    this.#every(2100, 2500, line, 1.06);
  }
  _asking() {
    let side = 1;
    this.#hop(.8);
    this.#every(3600, 5000, () => { side = -side; this.#aim({ r: 9 * side }); this.#hop(.55); }, 1.6);
  }
  _message() {
    this.#hop(1.25);
    this.#every(4200, 6000, () => { this.#hop(.8); this.#kick({ r: 90 }); }, 1.7);
  }
  _done() {
    this.#hop(1.5);
    this.#after(170, () => this.#sparks());
    this.#after(620, () => this.#hop(.7));
  }
  _trouble() {
    this.#every(2300, 3400, () => {
      this.#aim({ gx: .4, gy: -1 });
      this.#after(800, () => this.#aim({ gx: -1.3, gy: 1.8 }));
    }, 1.3);
  }
  _offline() {}
}
