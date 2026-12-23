// SPDX-License-Identifier: MPL-2.0
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { LoaderCircle, Mic, RotateCcw, Square, X } from "lucide-react";
import { Tool } from "./controls.jsx";
import { dictationSetup, flowHint, serviceName } from "./dictation-setup.js";
import { record } from "./recorder.js";
import { request, t } from "./ui.js";

const limit = 5 * 60;

function explain(problem, engine) {
  const name = serviceName(engine) ?? t("The service", "Usługa");
  return {
    setup: t("Dictation isn’t set up on this computer.", "Dyktowanie nie jest skonfigurowane na tym komputerze."),
    "missing-key": t("Dictation has no API key. Add one in Settings.", "Dyktowanie nie ma klucza API. Dodaj go w Ustawieniach."),
    "unreadable-key": t("The saved API key can’t be read. Enter it again in Settings.", "Nie da się odczytać zapisanego klucza API. Wpisz go ponownie w Ustawieniach."),
    "key-changed": t("The API key has just changed. Try again.", "Klucz API właśnie się zmienił. Spróbuj ponownie."),
    "rejected-key": name + t(" rejected the API key.", ": klucz API został odrzucony."),
    "rate-limit": name + t(" reached its usage limit.", ": osiągnięto limit użycia."),
    "model-unavailable": name + t(" can’t transcribe right now.", ": transkrypcja jest teraz niedostępna."),
    busy: t("This computer is transcribing something else.", "Ten komputer przetwarza inne nagranie."),
    empty: t("Didn’t catch any speech. Check the microphone.", "Nie słychać mowy. Sprawdź mikrofon."),
  }[problem] ?? t("Couldn’t transcribe the recording.", "Nie udało się przetworzyć nagrania.");
}

function microphoneError({ name }) {
  if (name === "NotAllowedError") return t("The microphone is blocked. Allow it for this page and try again.",
    "Mikrofon jest zablokowany. Zezwól na niego na tej stronie i spróbuj ponownie.");
  if (name === "NotFoundError") return t("No microphone found.", "Nie znaleziono mikrofonu.");
  if (name === "NotReadableError") return t("Another app is using the microphone.", "Mikrofonu używa inna aplikacja.");
  return t("Couldn’t start dictation. Try again.", "Nie udało się rozpocząć dyktowania. Spróbuj ponownie.");
}

function Setup({ close, ready }) {
  const box = useRef(null), body = useRef(null);
  const [phase, setPhase] = useState("loading");
  const failed = phase === "failed";
  useLayoutEffect(() => {
    const stop = new AbortController(), { signal } = stop;
    let first = true;
    const view = dictationSetup(body.current, { signal, call: (method, input) => request("dictationManage", { method, input }),
      changed({ engine, keys, model }) {
        const done = engine === "local" ? model.state === "installed" : keys[engine];
        if (done && !first) ready();
        first = false;
      } });
    view.load().then(() => {
      if (signal.aborted) return;
      setPhase("ready");
      box.current.querySelector("input:checked, input")?.focus();
    }, () => { if (!signal.aborted) setPhase("failed"); });
    return () => { stop.abort(); request("dictationManage", { close: true }).catch(() => {}); };
  }, []);
  useEffect(() => {
    const outside = event => { if (!box.current.contains(event.target)) close(); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  return <div ref={box} className="compose-menu dictation-panel" role="dialog" aria-label={t("Set up dictation", "Skonfiguruj dyktowanie")}
    onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <div className="row"><strong className="grow">{t("How should dictation work on this computer?", "Jak ma działać dyktowanie na tym komputerze?")}</strong>
      <Tool icon={X} label={t("Close", "Zamknij")} action={close} /></div>
    {phase === "loading" && <p role="status">{t("Checking…", "Sprawdzam…")}</p>}
    <div ref={body} hidden={failed} />
    {failed && <p>{t("Choose it in Settings, where you can also allow managing this computer.",
      "Wybierz to w Ustawieniach. Tam też pozwolisz zarządzać tym komputerem.")}</p>}
    {failed && <button type="button" className="primary" onClick={() => { request("openDictationSettings").catch(() => {}); close(); }}>
      {t("Open Settings", "Otwórz Ustawienia")}</button>}
    <small>{flowHint()}</small>
  </div>;
}

const clock = seconds => Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");

/** One recording at a time: idle, starting, listening, transcribing or failed. Text goes to the caret and is never sent. */
export function useDictation({ state, disabled, insert, focus }) {
  const [phase, setPhase] = useState({ name: "idle" });
  const [seconds, setSeconds] = useState(0);
  const [setup, setSetup] = useState(false);
  const [voice, setVoice] = useState(null);
  const session = useRef(null);
  const live = useRef(null);
  live.current = { insert, focus };
  const web = state.platform === "web";
  const available = !!state.dictation;

  function end(next = { name: "idle" }) {
    session.current?.stop.abort();
    session.current = null;
    setPhase(next);
  }
  function cancel() {
    if (phase.name === "transcribing") request("dictate", { cancel: true }).catch(() => {});
    end();
    focus();
  }
  // Another conversation or lost access must let go of the microphone at once.
  useEffect(() => () => session.current?.stop.abort(), []);
  useEffect(() => { if (!available) { end(); setSetup(false); } }, [available]);
  useEffect(() => {
    if (phase.name !== "listening") return;
    const started = Date.now();
    const timer = setInterval(() => {
      const passed = Math.floor((Date.now() - started) / 1000);
      setSeconds(passed);
      if (passed >= limit) finish();
    }, 500);
    return () => clearInterval(timer);
  }, [phase.name]);
  // Long enough to read once the text is in the draft.
  useEffect(() => {
    if (!voice || phase.name !== "idle") return;
    const timer = setTimeout(() => setVoice(null), 10_000);
    return () => clearTimeout(timer);
  }, [voice, phase.name]);
  const active = ["starting", "listening", "transcribing"].includes(phase.name);
  useEffect(() => {
    if (!active) return;
    const escape = event => {
      if (event.key !== "Escape" || event.isComposing || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [active, phase.name]);

  async function start() {
    const mine = session.current = { stop: new AbortController() };
    const current = () => session.current === mine;
    setPhase({ name: "starting" });
    setSeconds(0);
    setVoice(null);
    try {
      const { engine, ready, downloaded, size, microphone, computer, environmentId, told } = await request("dictation");
      if (!current()) return;
      mine.engine = engine;
      if (!ready) {
        if (state.computerSettings && !computer) {
          end();
          return void request("openDictationSettings");
        }
        if (!web && !computer) {
          end();
          return setSetup(true);
        }
        return end({ name: "notice", text: downloaded !== undefined ?
          t("The dictation model is still downloading: ", "Model do dyktowania jeszcze się pobiera: ") + Math.floor(downloaded / size * 100) + "%" :
          t("Dictation isn’t set up on ", "Dyktowanie nie jest skonfigurowane na ") + (computer ?? state.host) +
          t(". Choose how it works in Nostreka on a computer, under Settings → Dictation.",
            ". Wybierz sposób działania w Nostrece na komputerze: Ustawienia → Dyktowanie.") });
      }
      if (computer && !told) setVoice(mine.voice = { computer, environmentId, engine });
      const samples = await record(microphone, mine.stop.signal, () => { if (current()) finish(); });
      if (!current()) return;
      mine.samples = samples;
      setPhase({ name: "listening" });
    } catch (error) {
      if (current()) end({ name: "notice", text: microphoneError(error) });
    }
  }
  async function finish() {
    const mine = session.current;
    if (!mine?.samples || mine.busy) return;
    mine.busy = true;
    if (mine.voice) request("dictationTold", mine.voice).catch(() => {});
    setPhase({ name: "transcribing" });
    try {
      mine.audio ??= await mine.samples();
      // Shorter than a word. Most likely a double press.
      if (mine.audio.length < 4000) { if (session.current === mine) cancel(); return; }
      const file = new File([mine.audio], "dictation.pcm", { type: "application/octet-stream" });
      const { text, problem } = await request("dictate", { files: [file] });
      if (session.current !== mine) return;
      if (problem) throw Object.assign(new Error(), { problem });
      if (!text.trim()) throw Object.assign(new Error(), { problem: "empty" });
      if (!live.current.insert(text.trim())) throw new Error();
      end();
    } catch (error) {
      if (session.current !== mine) return;
      setPhase({ name: "failed", text: explain(error.problem, mine.engine) });
    } finally { mine.busy = false; }
  }

  const listening = phase.name === "listening";
  const label = listening ? t("Stop and insert the text", "Zakończ i wstaw tekst") : t("Dictate", "Dyktuj");
  const button = available && <button type="button" className={"tool dictate" + (listening ? " listening" : "")} title={label} aria-label={label}
    aria-pressed={listening} disabled={!listening && (disabled || phase.name === "starting" || phase.name === "transcribing")}
    onPointerDown={event => event.preventDefault()} onClick={() => {
      if (listening) return finish();
      if (setup) return setSetup(false);
      // Starting again while a failed recording waits would lose it.
      return phase.name === "failed" ? finish() : start();
    }}>{listening ? <Square aria-hidden="true" /> : <Mic aria-hidden="true" />}</button>;
  const strip = <>{phase.name !== "idle" && <div className={"row dictation-strip " + phase.name}>
    {listening ? <i aria-hidden="true" /> : active && <LoaderCircle aria-hidden="true" />}
    <span className="grow" role={phase.name === "failed" || phase.name === "notice" ? "alert" : "status"}>{
      phase.name === "starting" ? t("Starting…", "Uruchamiam…") : listening ? t("Listening…", "Słucham…") :
      phase.name === "transcribing" ? t("Transcribing…", "Zamieniam na tekst…") : phase.text}</span>
    {listening && <time>{clock(seconds)}</time>}
    {phase.name === "failed" && <Tool icon={RotateCcw} label={t("Try again", "Spróbuj ponownie")} action={finish}>{t("Try again", "Spróbuj ponownie")}</Tool>}
    <Tool icon={X} label={phase.name === "notice" ? t("Dismiss", "Zamknij") : phase.name === "failed" ? t("Discard the recording", "Odrzuć nagranie") :
      t("Cancel dictation (Esc)", "Anuluj dyktowanie (Esc)")} action={cancel} />
  </div>}
    {voice && <div className="row dictation-strip" role="status">
      <span className="grow">{voice.computer + (serviceName(voice.engine) ?
        t(" transcribes this with ", " zamienia to na tekst przez ") + serviceName(voice.engine) :
        t(" transcribes this with its local model", " zamienia to na tekst lokalnym modelem")) +
        t(". Change it in Settings → Dictation.", ". Zmienisz to w Ustawieniach → Dyktowanie.")}</span>
      <Tool icon={X} label={t("Dismiss", "Zamknij")} action={() => setVoice(null)} />
    </div>}</>;
  const panel = setup && <Setup close={() => { setSetup(false); focus(); }}
    ready={() => { setSetup(false); setPhase({ name: "notice", text: t("Dictation is ready. Press the microphone and speak.",
      "Dyktowanie gotowe. Naciśnij mikrofon i mów.") }); }} />;
  return { button, strip, panel };
}
