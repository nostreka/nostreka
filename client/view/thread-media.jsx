// SPDX-License-Identifier: MPL-2.0
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowLeft, ArrowRight, Copy, Crosshair, House, Keyboard, KeyRound, LockKeyhole, Minus, MousePointer2, PanelsTopLeft, Plus, Power, RotateCw, Trash, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { flash, noBrowserAccess, notice, report, request, run, t, withdraw } from "./ui.js";
import { bindInput, screenPoint } from "./thread-media-input.js";
import { geckoViewer } from "./gecko-viewer.js";
import {
  choose, comeBack, confirmed, did, exposed, helpHere, isOver, leave, markReturned, missed, once, privately, rearm, reopenedHelp, repeat, takesControl, waitingRequests,
} from "./page-request.js";
import { stream } from "./thread-media-stream.js";

const privateLogin = t("Private sign-in", "Prywatne logowanie");
const cancel = t("Cancel", "Anuluj");
const connecting = t("Connecting…", "Łączenie…");
const retryLabel = t("Reconnect", "Połącz ponownie");
const closeLabel = t("Close view", "Zamknij widok");
const notConfirmed = t("Control change was not confirmed.", "Nie udało się potwierdzić zmiany sterowania.");
const notSent = t("The page wasn’t handed back because your last input may not have arrived. Check it and try again.",
  "Strona nie została oddana, bo ostatnio wpisane dane mogły nie dotrzeć. Sprawdź ją i spróbuj ponownie.");
const notBack = t("The page wasn’t handed back. Try again.", "Strona nie została oddana. Spróbuj ponownie.");
const backUnknown = t("The connection broke while the page was going back. Open the page to see whether it did.",
  "Połączenie zerwało się przy oddawaniu strony. Otwórz stronę, żeby sprawdzić, czy została oddana.");

// Start the write in the trusted key/button gesture. The selection only
// arrives after a network round trip, possibly after activation has expired.
function clipboardWrite() {
  if (navigator.clipboard?.write && typeof ClipboardItem === "function") {
    const data = Promise.withResolvers();
    data.promise.catch(() => {});
    try {
      const item = new ClipboardItem({ "text/plain": data.promise });
      const result = navigator.clipboard.write([item]).then(() => true, () => false);
      return {
        cancel: () => data.reject(new DOMException("Cancelled", "AbortError")),
        finish(text) {
          data.resolve(new Blob([text], { type: "text/plain" }));
          return result;
        },
      };
    } catch {}
  }
  return { async finish(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch { return false; }
  } };
}

function BrowserBar({ url, navigation, send, enabled }) {
  const [address, edit] = useState(null);
  const placeholder = t("Enter web address", "Wpisz adres strony");
  return <form className="media-bar row" onSubmit={event => {
    event.preventDefault();
    const url = event.currentTarget.elements.address.value.trim();
    if (enabled && url) {
      send({ type: "navigate", url });
      edit(null);
      event.currentTarget.elements.address.blur();
    }
  }}>
    <Tool icon={ArrowLeft} label={t("Back", "Wstecz")} disabled={!enabled || navigation?.canGoBack === false}
      action={() => send({ type: "history", delta: -1 })} />
    <Tool icon={ArrowRight} label={t("Forward", "Dalej")} disabled={!enabled || navigation?.canGoForward === false}
      action={() => send({ type: "history", delta: 1 })} />
    <Tool icon={RotateCw} label={t("Reload", "Odśwież")} disabled={!enabled} action={() => send({ type: "reload" })} />
    <input className="grow" name="address" inputMode="url" autoCapitalize="none" autoComplete="off" spellCheck={false}
      aria-label={placeholder} placeholder={placeholder}
      value={address ?? url ?? ""} readOnly={!enabled}
      onFocus={event => event.currentTarget.select()} onBlur={() => edit(null)}
      onChange={event => edit(event.target.value)}
      onKeyDown={event => { if (event.key === "Escape") { edit(null); event.currentTarget.blur(); } }} />
  </form>;
}

function DeviceBar({ tab, enabled, send, native }) {
  const button = (name, Icon, text) => <Tool icon={Icon} label={text} disabled={!enabled}
    action={() => send({ type: "button", button: name })} />;
  return <div className="media-bar row">
    <strong className="grow truncate" title={tab.title}>{native ? tab.title : tab.platform === "ios" ? "iOS" : "Android"} · {tab.hostId}</strong>
    {tab.platform === "android" && button("back", ArrowLeft, t("Back", "Wstecz"))}
    {button("home", House, t("Home screen", "Ekran główny"))}
    {button("recents", PanelsTopLeft, t("Recent apps", "Ostatnie aplikacje"))}
    {button("power", Power, t("Lock or wake", "Zablokuj lub wybudź"))}
  </div>;
}

function BrowserPrompt({ dialog, send, locked, privateAvailable }) {
  const auth = dialog.type === "auth";
  const answer = (accept, values) => send({ type: "dialog", accept, authChallengeId: dialog.authChallengeId, ...values });
  return <form className="media-dialog stack" role="dialog" aria-label={dialog.type} autoComplete="off" onSubmit={event => {
    event.preventDefault();
    if (auth && !locked) return;
    answer(true, Object.fromEntries(new FormData(event.currentTarget)));
    event.currentTarget.reset();
  }}>
    <p>{dialog.message}</p>
    {auth && (locked ? <>
      <input name="username" required aria-label={t("Username", "Nazwa użytkownika")} placeholder={t("Username", "Nazwa użytkownika")} />
      <input name="password" type="password" aria-label={t("Password", "Hasło")} placeholder={t("Password", "Hasło")} /></> :
      <small>{privateAvailable ? t("Choose Private sign-in above to enter your credentials.", "Aby podać dane, wybierz wyżej Prywatne logowanie.") :
        t("Sign-in requires an update on the computer.", "Logowanie wymaga aktualizacji na komputerze.")}</small>)}
    {dialog.type === "prompt" && <input name="promptText" defaultValue={dialog.defaultValue} aria-label={dialog.message} />}
    <div className="row end">
      <button type="button" onClick={() => answer(false)}>{cancel}</button>
      {(!auth || locked) && <button className="primary">{auth ? t("Sign in", "Zaloguj się") : "OK"}</button>}
    </div>
  </form>;
}

function SelectMenu({ menu, choose }) {
  const [index, set] = useState(menu.selectedIndex);
  return <form className="media-dialog stack" onSubmit={event => { event.preventDefault(); choose(index); }}>
    <select aria-label={t("Choose an option", "Wybierz opcję")} size={Math.min(8, Math.max(menu.options.length, 2))}
      value={index} onChange={event => set(Number(event.target.value))}>
      {menu.options.map(({ label, disabled }, i) => <option key={i} value={i} disabled={disabled}>{label}</option>)}
    </select>
    <div className="row end">
      <button type="button" onClick={() => choose(-1)}>{cancel}</button>
      <button className="primary" disabled={index < 0}>OK</button>
    </div>
  </form>;
}

function KeyboardInput({ send, locked, device }) {
  const label = t("Type text", "Wpisz tekst");
  return <form className="media-bar row" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    const field = event.currentTarget.elements.message;
    if (field.value) send({ type: "text", text: field.value });
    field.value = "";
  }}>
    <input className="grow" name="message" aria-label={label} placeholder={label} type={locked ? "password" : "text"}
      spellCheck={false} autoComplete="off" maxLength={device ? 4000 : 10000} />
    <button className="accent">{t("Insert", "Wstaw")}</button>
  </form>;
}

function ownerLabel(control, device) {
  if (!control) return connecting;
  if ((device || control.interactive) && !control.canOperate) return device ?
    t("Input unavailable", "Sterowanie niedostępne") : t("View only", "Tylko podgląd");
  if (control.controller === "another-viewer") return t("Another viewer controls this tab", "Kartą steruje inna osoba");
  if (control.controller === "agent") return t("Agent in control", "Steruje agent");
  if (control.controller === "you") return device ? t("Input enabled", "Sterowanie włączone") :
    control.private ? privateLogin : t("You have control", "Ty sterujesz");
  return t("Watching", "Podgląd");
}

// The page in the viewer names the link and the file. Open only web links and
// let the browser treat the file like any other download.
function menuItem({ type, url, name, kind, bytes }) {
  if (type === "openLink") {
    if (typeof url === "string" && url.startsWith("https://")) request("openLink", { url }).catch(report);
    return;
  }
  if (!(bytes instanceof ArrayBuffer) || typeof name !== "string" || !/^image\/[a-z0-9.+-]+$/i.test(kind)) return;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([bytes], { type: kind }));
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

// What the agent asked for stays above the page until the person hands it back.
// The viewer has its own address bar. Without a page, `site` names the one the agent asked about.
function HelpBar({ help, site, changed, children }) {
  const bar = useRef(), text = useId();
  useLayoutEffect(() => {
    if (once(help, "focus")) bar.current.focus({ preventScroll: true });
  }, [help]);
  return <section ref={bar} tabIndex={-1} className="media-help" aria-describedby={text}
    aria-label={t("An agent needs your help on this page", "Agent potrzebuje Twojej pomocy na tej stronie")}>
    <div>
      <strong role="status">{changed && t("This page has changed", "Ta strona się zmieniła")}</strong>
      <p id={text} dir="auto">{help.instruction}</p>
      {site && help.page.origin && <small><bdi>{help.page.origin}</bdi></small>}
    </div>
    {children}
  </section>;
}

function GeckoFrame({ session, epoch, interactive, uploads, title, inert, fields, seeking, seek, retry }) {
  const bound = useRef(false);
  // A request can arrive while the person already has the page.
  useEffect(() => { if (bound.current && seeking) seek(); }, [seeking]);
  useLayoutEffect(() => session.viewer.detach, [session]);
  return <iframe className="media-gecko" title={title} src={`./gecko.html#lang=${t("en", "pl")}`} sandbox="allow-scripts"
    referrerPolicy="no-referrer" inert={inert} onLoad={event => {
      // It loaded again and lost what it still held. Only a new view shows what reached the page.
      if (bound.current) return retry();
      bound.current = true;
      session.viewer.attach(event.currentTarget.contentWindow, epoch, interactive, uploads, fields);
      if (seeking) seek();
    }} />;
}

function Surface({ threadId, tab, host, close, openRow, retry, expired, desktop, readOnly, native, separate, comment,
  help, waiting, follow, returned, turn, again, changed, setChanged, handedBack, unsure, setUnsure }) {
  const device = tab.kind === "device" && tab.platform;
  const canvas = useRef(), stage = useRef(), viewport = useRef(), session = useRef(), pointer = useRef();
  const [control, setControl] = useState();
  const [pending, setPending] = useState("");
  const [painted, setPainted] = useState(false);
  const [origin, setOrigin] = useState();
  const [navigation, setNavigation] = useState();
  const [delayed, setDelayed] = useState(false);
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState();
  const [menu, setMenu] = useState();
  const [keyboard, setKeyboard] = useState(false);
  const [gesture, setGesture] = useState();
  const [stayed, setStayed] = useState();
  const staying = useRef();
  const [direct, setDirect] = useState(false);
  const [reply, setReply] = useState();
  // A question belongs to the control period and the request for which it was asked.
  const confirm = confirming && confirming.epoch === control?.epoch && confirming.help === help?.id ? confirming.kind : "";
  const setConfirm = kind => setConfirming(kind && { kind, epoch: control?.epoch, help: help?.id });
  const gecko = control?.renderer === "gecko-v1";
  const held = control?.controller === "you" && control.canOperate && (device || control.interactive);
  // Another window can share a page meant to be private, or a newer request can ask for that. Nothing is typed here until
  // the person takes it over.
  const elsewhere = !!help && held && exposed(help, control);
  const mine = held && !elsewhere;
  const locked = mine && control.private === true;
  const granted = device ? control?.canOperate : !control?.interactive || control.canOperate;
  const available = !!control && !error && !readOnly && granted && (control.remoteBrowser || control.controller !== "another-viewer");
  // Until it is clear whether a hand-back happened, the person can neither type here nor hand it back again.
  const unsettled = !!unsure && unsure.tabId === tab.tabId;
  const enabled = available && !pending && !unsettled;
  const act = enabled && mine;
  const input = !gecko && act && painted && !confirm && !menu && !control.dialog;
  const shared = input && !device && control.private === false && Number.isSafeInteger(control.generation);
  const picking = gesture?.type === "element";
  const [pickerEpoch, setPickerEpoch] = useState();
  // The sign-in fields and the passkey request of the remote page.
  const [asked, setAsked] = useState(null);
  const [visible, setVisible] = useState(!document.hidden);
  const canPoint = gecko && act && control.describe && control.private === false &&
    pickerEpoch === control.epoch && !!comment && !confirm;
  const [pointing, setPointing] = useState(false);
  useLayoutEffect(() => {
    if (!canPoint) setPointing(false);
    return () => session.current?.viewer?.pick(null);
  }, [canPoint, control?.epoch]);

  function pointInFirefox() {
    setPointing(true);
    session.current.viewer.pick(item => {
      setPointing(false);
      if (!item || document.hidden) return;
      const { url, frames, selector, tag, text, x, y, scroll, width, height, selection, thumbnail } = item;
      const path = [...frames, selector].join(" → ");
      const label = selection ? t("Selection", "Zaznaczenie") : tag;
      const target = label + (text ? " “" + text + "”" : "");
      const scope = t("One-time copy", "Jednorazowa kopia");
      const note = thumbnail ? "" : t(" · Thumbnail omitted to protect sensitive data.",
        " · Pominięto miniaturę, żeby chronić poufne dane.");
      comment("Preview " + tab.tabId + " · " + url, target + " · " + path + " · (" + x + ", " + y +
        ") · " + width + "×" + height + " · scrollY " + scroll + " · " + scope + note, { thumbnail });
    });
  }
  const canTake = enabled && !mine;
  const wantsPrivate = !!help && privately(help);
  const arrived = !!help && mine;
  const privateAvailable = typeof control?.private === "boolean";
  // The control period on screen when the person took the page or handed it back.
  const since = useRef();
  function send(data) {
    if (shared && data.type === "key" && data.action === "down" && /^[cx]$/i.test(data.key) &&
        [2, 4].includes(data.modifiers & 7)) {
      setGesture({ type: "clipboard", generation: control.generation, origin, url: navigation?.url, write: clipboardWrite() });
    }
    session.current.send(data);
  }

  useLayoutEffect(() => {
    let hide;
    const cursor = pointer.current;
    session.current = stream(threadId, tab, canvas.current, {
      viewer: device ? undefined : send => geckoViewer(send, setPickerEpoch, setAsked, menuItem), expired, desktop,
      stage: stage.current, viewport, ready: setPainted, waiting: () => setDelayed(true), retry, menu: setMenu, reply: setReply,
      // Paint the address and canvas together, including redirects during sign-in.
      origin: value => flushSync(() => setOrigin(value)),
      // The page opened a tab. One it opened in the background only gets a row.
      opened({ tabId, front }) {
        request("threadTabOpened", { id: session.current.id, tabId })
          .then(({ tab: opened }) => front && opened && openRow(opened)).catch(() => {});
      },
      finished: openRow,
      navigation: setNavigation,
      error(message) { setPending(""); setError(message); },
      control(next) {
        // Unmount the old document and close its port before another reply
        // can be delivered, including when a private grant is revoked.
        if (next.renderer === "gecko-v1") flushSync(() => {
          returned(next.returned);
          setControl(next);
        });
        else setControl(next);
        if (next.private) setNavigation(null);
        if (next.controller !== "you") {
          setStayed(null);
          setDirect(false);
          setMenu(null);
          setKeyboard(false);
        }
        setPending(before => {
          if (before === "release") return next.controller === "you" && next.epoch === since.current ? before : "";
          // An unrelated update can arrive while the page still reopens.
          if (before === "stay" && next.epoch === staying.current && next.loginScope !== "shared") return before;
          if (next.controller === "another-viewer" || (device || next.interactive) && !next.canOperate) return "";
          if (next.controller !== "you" || before === "private" && !next.private) return before;
          return "";
        });
      },
      pointer({ x, y, phase }) {
        const size = viewport.current;
        if (!size) return;
        cursor.style.left = 100 * x / size.width + "%";
        cursor.style.top = 100 * y / size.height + "%";
        cursor.classList.toggle("click", phase === "click");
        cursor.hidden = false;
        clearTimeout(hide);
        hide = setTimeout(() => { cursor.hidden = true; }, 1200);
      },
    });
    return () => { clearTimeout(hide); session.current.close(); };
  }, []);

  useEffect(() => {
    // Giving up on a hand-back that was already sent would not stop it. It always ends with an answer or with the connection.
    if (!pending || pending === "release" && control?.remoteBrowser) return;
    const timer = setTimeout(() => {
      session.current.close();
      setPending("");
      setError(pending === "private" ? t("Private sign-in was not confirmed.", "Nie udało się potwierdzić prywatnego logowania.") :
        notConfirmed);
    }, 12000);
    return () => clearTimeout(timer);
  }, [pending]);

  useLayoutEffect(() => {
    if (input && !picking) return bindInput(canvas.current, device, viewport, send);
  }, [input, picking, shared, device, origin, navigation?.url, control?.generation]);

  const wanted = gecko && act && asked?.epoch === control.epoch ? asked : null;
  // A login made before the choice stays in this thread. Do not cover the
  // choice with the sign-in page until the person makes it or goes on without.
  const undecided = control?.canStay && control.loginScope !== "shared" && !direct;
  function signIn(open) {
    return request("remoteSignIn", { id: session.current.id, epoch: control.epoch, host, open, visible,
      login: open || !undecided ? wanted?.login : undefined, passkey: wanted?.passkey, kept: stayed === "first" });
  }
  useEffect(() => {
    if (!native || device) return;
    const changed = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, []);
  // The window opens a page that this device can sign in on, and closes it
  // when the remote page moves on. Before the first report nothing is known.
  useEffect(() => {
    if (native && gecko && control.signIn && (wanted || !act)) signIn(false).catch(() => {});
  }, [wanted, visible, act, gecko && control?.epoch]);
  useEffect(() => () => {
    const { id } = session.current;
    if (native && !device) request("remoteSignIn", { id, ended: true, hidden: document.hidden }).catch(() => {});
  }, []);

  useLayoutEffect(() => gesture?.write?.cancel, [gesture]);

  // Replies belong to one explicit gesture on the displayed page. Never
  // turn a stream message by itself into a draft or an OS clipboard write.
  useLayoutEffect(() => {
    if (reply) setReply(null);
    if (!gesture) return;
    const changed = t("The page or control changed. Try again.", "Strona lub sterowanie się zmieniły. Spróbuj ponownie.");
    if (!shared || document.hidden || gesture.generation !== control.generation || gesture.origin !== origin ||
        !picking && gesture.url !== navigation?.url) {
      setGesture(null);
      if (picking) flash(changed);
      return;
    }
    if (reply?.type !== gesture.type || gesture.text || picking && gesture.x === undefined) return;
    if (!picking) {
      if (!document.hasFocus() || typeof reply.text !== "string" || !reply.text) return setGesture(null);
      gesture.write.finish(reply.text).then(ok => {
        // A browser may require another gesture. Retain the manual action
        // only for that case, while the same page still has control.
        setGesture(current => current !== gesture ? current : ok ? null : { ...gesture, text: reply.text });
      });
      return;
    }
    setGesture(null);
    const { x, y, width, height, selector, errors } = reply;
    if (!comment || reply.generation !== gesture.generation || reply.origin !== origin ||
        x !== gesture.x || y !== gesture.y || width !== gesture.width || height !== gesture.height ||
        viewport.current?.width !== width || viewport.current?.height !== height || !Number.isSafeInteger(errors) || errors < 0)
      return flash(changed);
    if (!selector || typeof selector !== "string" || /[\r\n]/.test(selector))
      return flash(t("No element found. Try another point.", "Nie znaleziono elementu. Wskaż inne miejsce."));
    comment("Preview " + tab.tabId + " · " + origin, selector + " · (" + x + ", " + y + ") · " +
      width + "×" + height + " · " + t("Console errors ", "Błędy konsoli ") + errors);
  }, [gesture, reply, shared, origin, navigation?.url, control?.generation]);

  useEffect(() => {
    if (!gesture || picking && gesture.x === undefined) return;
    const timer = setTimeout(() => {
      setGesture(null);
      if (!gesture.text) flash(picking ? t("No element response. Try again.", "Brak odpowiedzi. Wskaż element ponownie.") :
        t("No text received. Select text first.", "Nie odebrano tekstu. Najpierw go zaznacz."));
    }, gesture.text ? 15000 : 5000);
    return () => clearTimeout(timer);
  }, [gesture]);

  function pick(event) {
    if (!shared || gesture.x !== undefined) return;
    if (!viewport.current) {
      setGesture(null);
      return flash(t("Waiting for the viewport. Try again.", "Czekam na wymiary strony. Spróbuj ponownie."));
    }
    const point = screenPoint(canvas.current, event, viewport.current);
    const x = Math.floor(point.x), y = Math.floor(point.y);
    const { width, height } = viewport.current;
    setGesture({ ...gesture, x, y, width, height });
    send({ type: "describeElement", x, y });
  }

  useLayoutEffect(() => {
    if (!act || device || gecko) return;
    let timer;
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      clearTimeout(timer);
      if (width >= 100 && height >= 100) timer = setTimeout(() =>
        send({ type: "resize", width: Math.round(width), height: Math.round(height) }), 90);
    });
    observer.observe(stage.current);
    return () => { clearTimeout(timer); observer.disconnect(); };
  }, [act, device, gecko]);

  // Only Browser's reply says whether the page changed hands. It belongs to the request on screen when the
  // person asked, whatever they follow or close until then.
  async function change(kind, next, { done, late }) {
    const { epoch } = control;
    since.current = epoch;
    setPending(kind);
    if (!next.take) withdraw(notSent, notBack, backUnknown);
    // Nothing can be told apart here now. Reconnecting looks again.
    function unclear() {
      session.current.close();
      setPending("");
      setError(notConfirmed);
    }
    try {
      const { changed, unsent, kept } = await session.current.change({ ...next, epoch });
      if (changed) {
        if (next.take) confirmed.changed(tab.tabId, next);
        return done?.();
      }
      if (unsent) notice(notSent);
      else if (kept) {
        if (unsettled) return unclear();
        if (next.take) flash(notConfirmed);
        else notice(notBack);
      } else {
        // Somebody else changed who has the page first.
        late?.(epoch);
      }
    } catch {
      if (next.take && unsettled) return session.current.stopped || unclear();
      if (next.take) flash(notConfirmed);
      // Only the page itself can tell now. A view that is still open looks again.
      else if (!setUnsure({ tabId: tab.tabId, epoch, done })) notice(backUnknown);
      else if (!session.current.stopped) return retry();
    }
    if (next.take) return setPending(before => before === kind ? "" : before);
    flushSync(() => setPending(before => before === kind ? "" : before));
    // The page went inert for the hand-back and lost the focus, as did the button. Let the person go on typing, unless
    // they are busy elsewhere by now.
    const { current } = stage, at = document.activeElement;
    if (at === document.body || current?.closest(".thread-media").contains(at)) current?.querySelector(".media-gecko")?.focus();
  }
  // The reply to a hand-back got lost with the connection. If the person still has the page, taking it again
  // starts a new control period, so that the old hand-back can no longer happen after they were told. The page
  // takes no input until then, because that hand-back would drop it.
  const fenced = useRef();
  useEffect(() => {
    if (!unsettled || !control || pending || error || fenced.current === control.epoch) return;
    if (control.controller === "you" && control.epoch === unsure.epoch) {
      fenced.current = control.epoch;
      return void change("take", { take: true, private: control.private }, { done() {
        setUnsure(null);
        notice(notBack);
      } });
    }
    setUnsure(null);
    if (control.controller === "agent") unsure.done();
    else if (control.controller === "you" && control.epoch === unsure.epoch + 1) notice(notBack);
  }, [unsure, control, pending, error]);
  function take(privateMode, late) {
    // Whoever takes over a page that an agent asked about follows that request, in the mode it asks for.
    const target = waiting ? follow() : help;
    privateMode ||= !!waiting && privately(target);
    if (target) choose(target, privateMode);
    const kind = privateMode ? "private" : "take";
    if (control.remoteBrowser) return change(kind, { take: true, private: privateMode }, { late });
    setPending(kind);
    send({ type: "takeControl", private: privateMode });
  }
  useEffect(() => {
    if (!help || !control || pending || error || readOnly || control.epoch !== undefined && control.epoch === missed(help)) return;
    if (!takesControl(help, control, enabled)) return;
    // Following a request asked for the page, not for the moment that was on screen.
    take(privately(help), epoch => rearm(help, epoch) && again());
  }, [help, control, pending, error, enabled, turn]);
  // The request arrived while the person already has the page.
  useEffect(() => {
    if (waiting && held && !pending && !unsettled && !readOnly) follow(true);
  }, [waiting?.key, held, pending, unsettled]);
  function seek() {
    session.current.viewer.reveal(help.page.field, found => {
      once(help, "field");
      setChanged(!found);
    });
  }
  function stay() {
    if (help) repeat(help, "field");
    // Turning the shared session on is the one moment to say who can use it.
    setStayed(control.newTabScope === "shared" ? "again" : "first");
    staying.current = control.epoch;
    setPending("stay");
    send({ type: "stay" });
  }
  function release() {
    setConfirm("");
    // The request whose instruction is on screen.
    if (control.remoteBrowser) return change("release", { take: false, request: help?.request }, { done() {
      confirmed.changed(tab.tabId, { request: help?.request });
      if (!help) return;
      handedBack(help);
      if (help.passive) return;
      if (help.request && control.returns) flash(t("The page is back and the agent goes on.", "Strona oddana. Agent pracuje dalej."));
      else notice(t("The page is back. Now tell the agent in the conversation.", "Strona oddana. Teraz napisz o tym agentowi w rozmowie."));
    } });
    // Another host has no such reply, and its questions name no page.
    setPending("release");
    send({ type: "releaseControl" });
    if (help) handedBack(help);
  }
  const arriving = !!help && !mine && (!control || pending === "take" || pending === "private");
  const sessionLabel = device ? t("End device session", "Zakończ sesję urządzenia") :
    t("Close browser tab", "Zamknij kartę przeglądarki");
  const releaseLabel = device ? t("Disable input", "Wyłącz sterowanie") :
    locked || arriving && wantsPrivate ? t("Share again", "Udostępnij ponownie") : t("Hand back", "Oddaj stronę");
  const action = mine || arriving ? releaseLabel : device ? t("Enable input", "Włącz sterowanie") : t("Take over", "Przejmij sterowanie");
  const screenLabel = device ? t("Device screen", "Ekran urządzenia") : t("Browser page", "Strona przeglądarki");
  const keyboardLabel = t("Text input", "Wprowadzanie tekstu");
  const watching = elsewhere ? t("Still shared. Take over to go on in private.", "Strona jest udostępniona. Przejmij sterowanie, żeby działać prywatnie.") : ownerLabel(control, device);
  // The catalog intentionally freezes during private sign-in. Only the
  // origin attached to the displayed frame belongs in the privacy strip.
  const address = !painted || locked || pending === "private" ? undefined : origin === undefined ? tab.origin : origin;
  const page = address && navigation?.origin === address ? navigation : undefined;
  const pendingLabel = pending === "release" || unsettled ? t("Handing back…", "Oddawanie strony…") :
    pending === "take" ? t("Taking over…", "Przejmowanie sterowania…") :
    pending === "stay" ? t("Reopening the page…", "Otwieranie strony na nowo…") : connecting;
  const reconnect = error || delayed && !painted;
  const awaiting = tab.remoteBrowser && !control ? t("Connecting to Browser…", "Łączenie z usługą Browser…") :
    !device && canTake && (control.controller === "unclaimed" || delayed) ?
    t("If this tab is private, take control to see it.", "Jeśli karta jest prywatna, przejmij sterowanie, żeby ją zobaczyć.") :
    elsewhere || control?.controller === "another-viewer" ? watching : t("Waiting for the screen…", "Czekam na obraz…");
  const place = separate ? t("Return to thread", "Przenieś do wątku") :
    t("Keep as separate tab", "Zachowaj jako osobną kartę");
  // While the page goes back, its viewer stays to send what the person typed last.
  const parting = pending === "release" && mine && !readOnly;
  const framed = gecko && !error && (!pending && !unsettled || parting) && (!control.private || locked && !readOnly);
  // One button gives the page back, or takes it over from somebody else in the mode asked for.
  const actionButton = !readOnly && <button className={help ? "primary" : mine ? "secondary" : "accent"} disabled={!enabled}
    onClick={() => !mine ? take(wantsPrivate) : device || control.private === false ? release() : setConfirm("release")}>{action}</button>;
  return <>
    {help && <HelpBar help={help} site={gecko && !framed && (error || !pending)} changed={changed}>{!error && actionButton}</HelpBar>}
    {device ? <DeviceBar tab={tab} enabled={act} send={send} native={native} /> :
      !gecko && <BrowserBar key={String(locked)} url={page?.url ?? address} navigation={page} send={send} enabled={act} />}
    <div className="media-bar row wrap">
      <small className={"grow" + (locked ? " accent" : "")} role="status">
        {!device && host && <bdi>{host}</bdi>}{!device && host && !error && " · "}{pending || unsettled && control && !error ? pendingLabel : !error && watching}
      </small>
      {control?.canStay && mine && !readOnly && !error && (control.loginScope === "shared" ?
        <button className="secondary" title={t("See kept sites and sign out", "Zobacz zapamiętane strony i wyloguj się")}
          onClick={event => run(event.currentTarget, () => request("openIntegrationSettings"))}>
          {t("Kept sign-ins", "Zapamiętane logowania")}</button> :
        <button className="secondary" disabled={!act || !!confirm} onClick={stay}
          title={t("The page will reopen. Sign in after that.", "Strona otworzy się na nowo. Zaloguj się dopiero wtedy.")}>
          {t("Stay signed in here", "Zostań tu zalogowany")}</button>)}
      {native && wanted?.login && <button className="secondary" onClick={event => {
        setDirect(true);
        run(event.currentTarget, () => signIn(true));
      }}>
        <KeyRound />{t("Sign in from this computer", "Zaloguj z tego komputera")}</button>}
      {native && locked && <button className="secondary" disabled={!act} onClick={event => run(event.currentTarget, () =>
        request("separateThreadTab", { id: session.current.id, separate: !separate }))}>{place}</button>}
      {!device && !locked && !readOnly && (!help || help.passive || mine) && <button className="secondary" disabled={!enabled || !privateAvailable}
        title={privateAvailable ? t("Hide this tab from agents and other viewers", "Ukryj kartę przed agentami i innymi osobami") :
          t("Private sign-in requires an update on the computer", "Prywatne logowanie wymaga aktualizacji na komputerze")}
        onClick={() => take(true)}><LockKeyhole />{privateLogin}</button>}
      {device && control && !control.canOperate ? <button className="accent" onClick={retry}>{retryLabel}</button> :
        !help && actionButton}
    </div>
    {locked && !error && <small className="media-privacy"><LockKeyhole /><span>
      {!gecko && <strong><bdi>{origin || t("Page origin unavailable", "Adres strony niedostępny")}</bdi></strong>}
      {t("Hidden from agents and other viewers until you share again.",
        "Karta pozostanie ukryta przed agentami i innymi osobami, dopóki jej ponownie nie udostępnisz.")}
    </span></small>}
    {stayed && control.loginScope === "shared" && mine && !error && <small className="media-privacy" role="status"><KeyRound /><span>
      {t("Once you sign in here, you’ll stay signed in.", "Gdy się tu zalogujesz, logowanie zostanie zapamiętane.")}
      {stayed === "first" && " " + t("All of Tet’s helpers can use logins kept here.",
        "Z zapamiętanych tu logowań mogą korzystać wszyscy pomocnicy Teta.")}
    </span></small>}
    {gecko && !error && asked?.passkey && !asked.passkey.conditional && (!act || !native) && <div className="media-bar row wrap">
      <small className="grow" role="status">{act ?
        t("This page asks for a passkey or a security key. Only the Nostreka browser on a computer can answer.",
          "Strona prosi o passkey lub klucz bezpieczeństwa. Odpowiedzieć może tylko przeglądarka Nostreka na komputerze.") :
        t("This page asks for a passkey or a security key. Take over to use yours.",
          "Strona prosi o passkey lub klucz bezpieczeństwa. Przejmij sterowanie, żeby użyć swojego.")}</small>
      {act && <button onClick={() => session.current.viewer.refusePasskey(control.epoch, asked.passkey.id)}>{cancel}</button>}
    </div>}
    {keyboard && input && <KeyboardInput key={String(locked)} send={send} locked={locked} device={device} />}
    <div ref={stage} className="media-stage">
      <div className={"media-display" + (!painted ? " waiting" : "")} hidden={gecko || !!error}>
        <canvas ref={canvas} aria-label={screenLabel} tabIndex={input ? 0 : -1}
          className={picking ? "pick" : input ? "active" : ""}
          onClick={event => {
            if (picking && event.isTrusted && !event.button) return pick(event);
          }}
          onKeyDown={event => {
            if (picking && event.key === "Escape") setGesture(null);
          }} />
        <span ref={pointer} hidden className="media-pointer"><MousePointer2 /></span>
      </div>
      {framed ?
        <GeckoFrame key={`${control.epoch}:${!!act || parting}`} session={session.current} epoch={control.epoch}
          interactive={!!act || parting} uploads={control.uploads} title={screenLabel} inert={!!confirm || parting}
          fields={control.keptFields} seek={seek} retry={retry}
          seeking={arrived && help.page.field && !did(help, "field") ? help.id : null} /> :
      (error || !painted) && <div className="preview-message" role="status">
        <p>{error || awaiting}</p>
        {reconnect && <button className="secondary" onClick={retry}>{retryLabel}</button>}
      </div>}
      {act && !confirm && control.dialog && <BrowserPrompt key={control.dialog.authChallengeId || control.dialog.message}
        dialog={control.dialog} locked={locked} send={send} privateAvailable={privateAvailable} />}
      {act && !confirm && !control.dialog && menu && <SelectMenu key={menu.id} menu={menu} choose={index => {
        setMenu(null);
        send({ type: "selectMenu", id: menu.id, index });
      }} />}
      {confirm && <div className="media-dialog stack" role="alertdialog">
        <p>{confirm === "release" ? t("Let agents and other viewers see this page again, including anything still on screen?",
          "Pozwolić agentom i innym osobom znów widzieć tę stronę wraz z tym, co jest na ekranie?") : device ?
          t("End the device session for this thread? The device will stay on.", "Zakończyć sesję w tym wątku? Urządzenie pozostanie włączone.") :
          t("Close this tab for everyone in the thread?", "Zamknąć tę kartę dla wszystkich w wątku?")}</p>
        <div className="row wrap end">
          <button onClick={() => setConfirm("")}>{cancel}</button>
          {confirm === "release" ? <button className="primary" disabled={!act} onClick={release}>{releaseLabel}</button> :
            <button className="danger" onClick={event => run(event.currentTarget, async () => {
              await request("threadSessionClose", { threadId, tab });
              await close();
            })}>{sessionLabel}</button>}
        </div>
      </div>}
    </div>
    {canPoint && pointing ? <div className="media-bar row">
      <small className="grow" role="status">{t("Click an element or drag across text to add it to your draft.",
        "Kliknij element lub zaznacz tekst, żeby dodać go do szkicu.")}</small>
      <button onClick={() => { session.current.viewer.pick(null); setPointing(false); }}>{cancel}</button>
    </div> : shared && (picking || gesture?.text) ? <div className="media-bar row">
      {gesture.text ? <button className="accent grow" onClick={event => run(event.currentTarget, async () => {
        await navigator.clipboard.writeText(gesture.text);
        setGesture(null);
        flash(t("Copied", "Skopiowano"));
      })}><Copy />{t("Copy to clipboard", "Kopiuj do schowka")}</button> :
        <small className="grow" role="status">{gesture.x === undefined ?
          t("Click the element to quote", "Kliknij element do zacytowania") : t("Finding element…", "Szukam elementu…")}</small>}
      <button onClick={() => setGesture(null)}>{cancel}</button>
    </div> : <div className="media-bar row wrap">
      {canPoint && <Tool icon={Crosshair} label={t("Point out a change", "Wskaż zmianę")} action={pointInFirefox} />}
      {shared && comment && origin && <Tool icon={Crosshair} label={t("Point out a change", "Wskaż zmianę")}
        action={() => setGesture({ type: "element", generation: control.generation, origin })} />}
      {shared && <Tool icon={Copy} disabled={!!gesture} label={t("Copy selected text", "Kopiuj zaznaczony tekst")} onClick={event => {
        if (!event.isTrusted) return;
        const key = { type: "key", key: "c", code: "KeyC", modifiers: 2, keyCode: 67 };
        send({ ...key, action: "down" });
        send({ ...key, action: "up" });
      }} />}
      {device !== "ios" && input && <Tool icon={Keyboard} label={keyboardLabel} aria-pressed={keyboard}
        action={() => setKeyboard(!keyboard)} />}
      {input && page && <div className="media-zoom row">
        <Tool icon={Minus} label={t("Zoom out", "Pomniejsz")} disabled={!page.canZoomOut} action={() => send({ type: "zoom", step: -1 })} />
        <button title={t("Reset zoom", "Przywróć powiększenie")} onClick={() => send({ type: "zoom", step: 0 })}>
          {Math.round(page.zoomFactor * 100)}%
        </button>
        <Tool icon={Plus} label={t("Zoom in", "Powiększ")} disabled={!page.canZoomIn} action={() => send({ type: "zoom", step: 1 })} />
      </div>}
      <span className="grow" />
      {!readOnly && <button className="media-end danger" title={sessionLabel} aria-label={sessionLabel}
        disabled={!device && !granted} onClick={() => setConfirm("end")}><Trash /><span>{sessionLabel}</span></button>}
      {native && <Tool icon={X} label={closeLabel} action={close} />}
    </div>}
  </>;
}

// The Browser keeps the address of a lost page. The page comes back as a new
// tab in the same thread and storage.
function Expired({ threadId, tab, openRow, close, help }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function reopen() {
    setBusy(true);
    setError("");
    try {
      const { tab: opened } = await request("threadSessionReopen", { threadId, tab });
      if (opened) return await openRow(opened, true, help && reopenedHelp(help, opened));
      // Only with a host that does not look for the new tab yet.
      flash(t("The page is open again. It will appear in the thread when the agent next uses the browser.",
        "Strona jest znów otwarta. Pojawi się w wątku, gdy agent następnym razem użyje przeglądarki."));
    } catch (error) {
      setError(error.status === 404 ? t("Couldn’t open this page again. Ask the agent to open it.",
        "Nie udało się ponownie otworzyć tej strony. Poproś o to agenta.") :
        t("Couldn’t confirm that the page opened. Try again.", "Nie udało się potwierdzić otwarcia strony. Spróbuj ponownie."));
    }
    setBusy(false);
  }
  return <div className="preview-message">
    <p>{t("This remote tab has expired. Unsaved changes are gone.", "Ta zdalna karta wygasła. Niezapisane zmiany przepadły.")}</p>
    <div className="row wrap">
      <button className="primary" disabled={busy} onClick={reopen}>{busy ? connecting : t("Open again", "Otwórz ponownie")}</button>
      <button className="secondary" onClick={close}>{closeLabel}</button>
    </div>
    <p role="status">{error}</p>
  </div>;
}

// `help` is the request the person followed here, see page-request.js. `handedBack` gets it once
// Browser has confirmed that the page is back with the agent.
export function ThreadMedia({ tab, state, open, close, comment, help: followed, handedBack }) {
  // The request the person follows here. They can also have come another way and taken its page over, or a newer request
  // took the place of the one they followed.
  const [own, setOwn] = useState();
  const [turn, setTurn] = useState(0);
  const again = () => setTurn(value => value + 1);
  const shown = own?.under === followed ? own?.help ?? followed : followed;
  const help = shown && shown.page.tabId === tab.tabId && !isOver(shown) ? shown : null;
  const waits = waitingRequests(tab, state);
  const asked = help && !help.passive && waits.some(row => row.key === help.key);
  // This view's list can be a moment older than the request that was followed. Only what appears later is surely newer.
  const begun = useRef(), [sure, setSure] = useState();
  if (begun.current?.followed !== followed) begun.current = { followed, before: new Set(waits.map(row => row.key)) };
  const newer = help && !asked ? waits.findLast(row => !begun.current.before.has(row.key)) ?? (sure === help ? waits.at(-1) : undefined) : undefined;
  function follow(quiet) {
    const next = helpHere(waits.at(-1), quiet);
    setOwn({ under: followed, help: next });
    return next;
  }
  const listed = useRef(), upToDate = !state.offline && !state.loading;
  if (asked) listed.current = help;
  useLayoutEffect(() => {
    if (newer) {
      once(help, "over");
      setOwn({ under: followed, help: helpHere(newer, true) });
    } else if (help && !asked && upToDate && (waits.length || listed.current === help)) {
      const timer = setTimeout(() => {
        if (waits.length) return setSure(help);
        // Somebody answered it in words or the agent took it back, so its instruction says nothing any more.
        once(help, "over");
        again();
      }, 3000);
      return () => clearTimeout(timer);
    }
  }, [help, asked, newer?.key, waits.length, upToDate]);
  // The last request whose field was missing.
  const [changed, setChanged] = useState(null);
  const rows = useRef();
  rows.current = state.threadTabs;
  // Show another tab of the thread. A finished window gives the ID of the tab
  // that opened it and closes itself.
  async function openRow(next, replace = typeof next === "string", help) {
    const back = typeof next === "string";
    // The web shows its tabs in one panel, which switches as soon as the thread lists the tab.
    if (state.platform === "web") return open({ ...tab, next: back ? next : next.tabId }, { help });
    const row = back ? rows.current?.find(t => t.kind === "preview" && t.tabId === next) : next;
    if (row) await request("openThreadTab", { tab: row, help });
    if (replace) await close();
  }
  const container = useRef();
  const [visible, show] = useState(false);
  const [attempt, retry] = useState(0);
  const [expired, setExpired] = useState(false);
  // Another set of Browser routes is a reason to try again.
  const [refused, setRefused] = useState();
  const desktop = refused?.access === state.browserAccess && refused?.reason;
  // A hand-back whose reply got lost. Its view is gone by then, and the next one finds out.
  const [unsure, keepUnsure] = useState(null);
  const mounted = useRef();
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  function setUnsure(back) {
    keepUnsure(back);
    return mounted.current;
  }
  const followedNow = useRef({});
  useLayoutEffect(() => {
    followedNow.current = { help, since: Date.now() };
    return () => { if (help) leave(help); };
  }, [help]);
  useLayoutEffect(() => {
    let onScreen = false, left;
    const visibility = () => {
      if (onScreen && !document.hidden) {
        // The tab may have been in the background long before the person followed a request to it.
        const { help, since } = followedNow.current;
        if (left && help) comeBack(help, Date.now() - Math.max(left, since));
        left = null;
        show(true);
      } else {
        left ??= Date.now();
        flushSync(() => show(false));
      }
    };
    const observer = new IntersectionObserver(([entry]) => {
      onScreen = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0;
      visibility();
    });
    observer.observe(container.current);
    document.addEventListener("visibilitychange", visibility);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
    };
  }, []);
  const current = state.threadTabs?.find(row => row.kind === tab.kind &&
    (tab.kind === "preview" ? row.tabId === tab.tabId : row.deviceId === tab.deviceId && row.hostId === tab.hostId));
  // The web learns this when it opens the tab, after it checked its access to Browser.
  const gone = expired || state.nativeTabs && current?.remoteBrowserState === "expired";
  const away = gone || desktop || !current || state.offline;
  return <section ref={container} className="thread-media" aria-label={tab.title} tabIndex={-1}>
    {visible && help && away && <HelpBar help={help} site />}
    {visible && (gone && current && !state.offline && !state.readOnly && !state.archived ?
      <Expired threadId={state.threadId} tab={current} openRow={openRow} close={close}
        // Whether an unanswered hand-back happened can't be told any more. Taking the page over follows it again if not.
        help={unsure ? null : help} /> :
      away ? <div className="preview-message" role="status">
      <p>{state.offline ? "Offline" : gone ? t("This remote tab has expired.", "Ta zdalna karta wygasła.") :
        desktop === "access" ? noBrowserAccess :
        desktop ? t("This tab opens in Nostreka on a computer.", "Tę kartę otworzysz w Nostrece na komputerze.") :
        t("Session unavailable.", "Sesja niedostępna.")}</p>
      <button className="secondary" onClick={close}>{closeLabel}</button>
    </div> : <Surface key={JSON.stringify([state.threadId, current.tabId, current.hostId, current.deviceId,
      current.openedAt, current.sessionThreadId, attempt])}
      threadId={state.threadId} tab={current} host={state.host} readOnly={state.readOnly || state.archived} native={!!state.threadTab}
      expired={() => setExpired(true)} desktop={reason => setRefused({ reason, access: state.browserAccess })}
      close={close} openRow={openRow} separate={state.separateThreadTab === true} comment={comment} retry={() => retry(value => value + 1)}
      unsure={unsure} setUnsure={setUnsure}
      waiting={!help || help.passive ? waits.at(-1) : undefined} follow={follow} turn={turn} again={again}
      returned={id => { if (markReturned(id)) again(); }}
      help={help} changed={!!help && changed === help.id} setChanged={missing => setChanged(missing ? help.id : null)}
      handedBack={done => {
        // The button that had the focus goes away with the request, unless the person has followed another one.
        if (followedNow.current.help === done) container.current?.focus({ preventScroll: true });
        once(done, "over");
        markReturned(done.key);
        again();
        handedBack?.(done);
      }} />)}
  </section>;
}
