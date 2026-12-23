// SPDX-License-Identifier: MPL-2.0
import { button, confirm, date, dialog, el, field, icon, notice, request, tool } from "./ui.js";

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

export function saveVersion(file, ref, messages) {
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

export function files(items, parent, getMessages) {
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

export function react(message) {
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

export function addWatch(state, message) {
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
    el("p", "", "You’ll get a reminder in your conversation with Tet, with a link to this message. If Tet’s computer sleeps, checks resume when it wakes."),
  ], "Start watching", async () => {
    if (!reminder.value.trim()) throw new Error("Enter the reminder text.");
    const watch = await request("watch", { ref: message.ref, feedId: feed.value, agreement: reminder.value, confirmed: true });
    notice("Watching for the next release. " + watch.timing,
      button("Watches", () => request("openSpaces", { spaceId: state.spaceId, section: "watches" })));
  });
}
