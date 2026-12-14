// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, icon, notice, request, tool } from "./ui.js";
import { oldReactions, originalReply, records } from "./history.js";

// Preserve original text and code. Only explicitly clicked web addresses go to chrome.
function passage(text, allowLinks) {
  const block = el("div", "passage");
  for (const token of text.split(/(\x60{3}[\s\S]*?\x60{3}|\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|https?:\/\/[^\s<>"\x60]+)/gi)) {
    if (token.startsWith("\x60\x60\x60") && token.endsWith("\x60\x60\x60") && token.length >= 6) {
      block.append(el("pre", "", token.slice(3, -3)));
    } else if (token.startsWith("\x60") && token.endsWith("\x60") && token.length > 2) {
      block.append(el("code", "", token.slice(1, -1)));
    } else if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      block.append(el("strong", "", token.slice(2, -2)));
    } else if (/^https?:\/\//i.test(token)) {
      const url = token.replace(/[.,!?)\]}:;]+$/, "");
      if (allowLinks && URL.canParse(url)) {
        block.append(button(url, () => request("openLink", { url }), "link"), token.slice(url.length));
      } else block.append(token);
    } else block.append(token);
  }
  return block;
}

export function saved(item) {
  const open = button("Open", () => request("openSaved", { id: item.id }));
  const undo = button("Undo", async () => {
    await request("undoSave", { id: item.id, revisionId: item.revisionId });
    notice("Save undone");
  });
  notice("Saved “" + item.title + "”", open, undo);
}

export function note(text = "", ref) {
  const title = field("Note title");
  const content = field("Note", true, text);
  content.rows = 7;
  confirm("Save a note", [title, content], "Save note", async () => {
    if (!title.value.trim() || !content.value.trim()) throw new Error("Enter a title and a note.");
    saved(await request("saveNote", { title: title.value.trim(), text: content.value, ref }));
  });
}

export function fileLabel(file) {
  return file.name + (file.version != null ? " · v" + file.version : "");
}

function saveVersion(file, ref, messages) {
  const statements = messages.filter(m => m.role === "user" && m.text).reverse();
  const select = el("select");
  select.ariaLabel = "Keep a message with this version";
  select.add(new Option("File only"));
  for (const message of statements) {
    select.add(new Option(date(message.createdAt) + " · " + message.text.slice(0, 80)));
  }
  const selected = () => statements[select.selectedIndex - 1];
  const quote = el("blockquote");
  quote.hidden = true;
  select.addEventListener("change", () => {
    quote.hidden = !selected();
    quote.textContent = selected()?.text || "";
  });
  const fields = [el("p", "", fileLabel(file))];
  if (statements.length) fields.push(el("label", "stack", select.ariaLabel, select), quote);
  confirm("Save this version to Files", fields, "Save", async () => {
    saved(await request("saveFile", { ref, statement: selected()?.ref }));
  });
}

function files(items, parent, getMessages) {
  return (items || []).map(file => {
    const ref = file.ref || { ...parent, fileId: file.id };
    const open = button(fileLabel(file), () => request("openFile", { ref }), "file grow", "file");
    open.disabled = !!file.missing;
    if (file.missing) open.append(" · Unavailable");
    else open.append(icon("open"));
    const save = getMessages && !file.missing && tool("Save this version to Files", "bookmark",
      () => saveVersion(file, ref, getMessages()));
    return el("div", "row attachment", open, save);
  });
}

export function result(hit) {
  const open = button("", () => request("openRef", { ref: hit.ref }), "result");
  open.append(el("strong", "", hit.title), el("span", "snippet", hit.text),
    el("small", "", [hit.author, date(hit.createdAt), hit.sourceLabel].filter(Boolean).join(" · ")));
  return el("div", "source", open, ...files(hit.files, hit.ref));
}

const reactions = [
  ["👍", "I agree. This works for me."],
  ["👎", "Let's skip this direction."],
  ["❤️", "I love this idea."],
  ["👀", "I've seen this and I'm looking into it."],
  ["🤔", "I have doubts."],
  ["😂", "That made me laugh."],
];

function react(message) {
  const choices = reactions.map(([emoji, meaning]) => {
    const selected = message.reaction === emoji;
    const choice = button(meaning, async () => {
      await request("react", { ref: message.ref, reaction: selected ? null : emoji });
      box.close();
    }, "choice");
    choice.prepend(el("span", "emoji", emoji));
    choice.ariaPressed = String(selected);
    return choice;
  });
  const box = dialog("React to this message", el("div", "choices", ...choices),
    el("small", "", "Reactions give feedback. Approvals require a separate reply."));
}

function addWatch(state, message) {
  const feed = el("select");
  feed.ariaLabel = "Release feed";
  for (const source of state.feeds) feed.add(new Option(source.name, source.id));
  const reminder = field("Reminder text", true);
  reminder.rows = 4;
  const details = el("small", "", "Tet checks recent GitHub releases. It may miss older drafts or prereleases that become stable outside that list.");
  function fill() {
    const source = state.feeds[feed.selectedIndex];
    details.hidden = !source.github;
    const kind = source.github ? "stable GitHub release" : "public release";
    reminder.value = `Bring me back to this message when the next ${kind} of ${source.name} ships.`;
  }
  feed.addEventListener("change", fill);
  fill();
  confirm("Watch the next release", [
    el("p", "snippet", message.text), feed, reminder, details,
    el("p", "", "Tet will remind you in " + state.spaceName + " with a link to this message. If the home host sleeps, checks resume when it wakes."),
  ], "Start watching", async () => {
    if (!reminder.value.trim()) throw new Error("Enter the reminder text.");
    const watch = await request("watch", { ref: message.ref, feedId: feed.value, agreement: reminder.value, confirmed: true });
    notice("Watching for the next release. " + watch.timing,
      button("Watches", () => request("openSpaces", { spaceId: state.spaceId, section: "watches" })));
  });
}

export function messageRow(message, state, getMessages) {
  const history = message.historical === true;
  const group = history && state.recordKind === "group-chat";
  const isDocument = state.recordKind === "page" || state.recordKind === "library";
  const article = el("article", isDocument ? "document-part" : group ? "participant" : message.role);
  article.tabIndex = -1;
  const body = el("div", "body");
  if (group) body.append(el("strong", "speaker", message.author, message.ambiguousAuthor && " · Author uncertain"));
  if (history && message.replyTo?.messageId) body.append(originalReply(message));
  if (message.quote) body.append(el("blockquote", "", message.quote));
  if (message.text?.trim()) body.append(passage(message.text, !history && !isDocument));
  const writable = !state.readOnly && !state.offline && !message.streaming;
  const library = state.libraryAvailable && !state.offline && !message.streaming;
  const remaining = new Set(message.files);
  if (history) records(body, message, (parent, image) => {
    if (!image?.artifactId) return;
    const file = message.files?.find(f => (f.ref?.fileId ?? f.id) === image.artifactId);
    if (image.alt) parent.append(el("small", "", image.alt));
    if (!file) parent.append(el("small", "", "Image unavailable"));
    else if (remaining.delete(file)) parent.append(...files([file], message.ref, library && getMessages));
  });
  body.append(...files([...remaining], message.ref, library && getMessages));
  if (message.memory && !history) {
    const { answer, gaps } = message.memory;
    if (answer) body.append(el("details", "memory", el("summary", "", "Memory answer"), passage(answer, false)));
    for (const gap of gaps) body.append(el("small", "warning", gap));
  }
  for (const hit of message.citations || []) body.append(result(hit));
  if (history && !message.text?.trim() && !message.files?.length && !message.presentation &&
      !message.historicalApproval && !message.historicalQuestion && !message.cardAnswer && !message.historicalCardAnswer) {
    body.append(el("small", "no-content", "Empty message"));
  }
  if (message.streaming) body.classList.add("streaming");
  const actions = el("div", "row meta", el("small", "",
    [!group && message.author, date(message.createdAt), history && !isDocument && "History"].filter(Boolean).join(" · ")));
  if (history) actions.append(...oldReactions(message));
  if (writable && !message.historical && message.role === "assistant" && message.canReact !== false) {
    const reaction = tool("React to message", "smile", () => react(message));
    if (message.reaction) {
      reaction.replaceChildren(message.reaction);
      reaction.classList.add("selected");
      reaction.title = reaction.ariaLabel = "Change or remove reaction " + message.reaction;
    }
    actions.append(reaction);
  } else if (message.reaction && !message.reactions?.length) actions.append(el("span", "selected", message.reaction));
  if (library && message.text) actions.append(tool("Save as note", "bookmark", () => note(message.text, message.ref)));
  if (library && writable && !message.historical && state.feeds?.length) {
    actions.append(tool("Ask Tet to watch a release", "watch", () => addWatch(state, message)));
  }
  article.append(body, actions);
  return article;
}
