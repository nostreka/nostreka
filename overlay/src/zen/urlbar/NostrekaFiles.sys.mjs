// SPDX-License-Identifier: MPL-2.0
import { AsyncShutdown } from "resource://gre/modules/AsyncShutdown.sys.mjs";
import { Downloads } from "resource://gre/modules/Downloads.sys.mjs";

// An agent works on another computer or in another folder, so its files travel through the
// thread's own connection. The page gets them from here for as long as its tab lives.
const root = PathUtils.join(PathUtils.profileDir, "nostreka-agent-files");
const maxBytes = 2 * 1024 ** 3;
const reserve = 1024 ** 3;
const maxDownload = 1024 ** 3;
const chunk = 512 * 1024;
const remove = path => IOUtils.remove(path, { recursive: true, ignoreAbsent: true }).catch(() => {});
const emptied = remove(root);
AsyncShutdown.profileBeforeChange.addBlocker("Nostreka: remove files that agents uploaded", () => remove(root));
const uuid = () => Services.uuid.generateUUID().toString().slice(1, -1);

const contract = "@mozilla.org/filepicker;1";
const classID = Components.ID("{0f0a6cd5-7f43-4a55-8bc4-3f8f3f0f9d11}");
const registrar = Components.manager.QueryInterface(Ci.nsIComponentRegistrar);
const { modeOpen, modeOpenMultiple, returnOK, returnCancel } = Ci.nsIFilePicker;
const requests = new Map();
const uploads = new Map();
let serial = 0, native = null, operated = () => null;

const live = ({ context, inner }) => !context.isDiscarded && context.currentWindowGlobal?.innerWindowId === inner;
function settle(browser, files) {
  const request = requests.get(browser);
  requests.delete(browser);
  if (!request || !live(request)) return false;
  request.files = files;
  request.callback.done(files.length ? returnOK : returnCancel);
  return true;
}

const register = () => registrar.registerFactory(classID, "Nostreka file picker", contract, factory);
function restore() {
  registrar.unregisterFactory(classID, factory);
  registrar.registerFactory(Components.ID(native), "", contract, null);
}
// Scripts cannot name a replaced component, so the original steps back in for a moment.
function realPicker() {
  // The agent may have finished since this picker was made.
  if (native === null) return Cc[contract].createInstance(Ci.nsIFilePicker);
  restore();
  try { return Cc[contract].createInstance(Ci.nsIFilePicker); }
  finally { register(); }
}

// Firefox would show its own window in front of the person. A page that an agent operates waits
// for the agent instead. Every other request goes to the real picker untouched.
const settings = { defaultString: "", defaultExtension: "", filterIndex: 0, displayDirectory: null,
  displaySpecialDirectory: "", addToRecentDocs: false, okButtonLabel: "", capture: 0 };
class Picker {
  QueryInterface = ChromeUtils.generateQI(["nsIFilePicker"]);
  #real = null;
  #browser = null;
  #request = { files: [], accept: new Set(), ...settings };
  get real() { return this.#real ??= realPicker(); }
  get held() { return this.#browser && this.#request; }

  init(context, title, mode) {
    const browser = context?.isContent && context.top.embedderElement;
    if (browser && [modeOpen, modeOpenMultiple].includes(mode) && operated(browser)) {
      this.#browser = browser;
      Object.assign(this.#request, { context, mode, inner: context.currentWindowGlobal?.innerWindowId });
    } else this.real.init(context, title, mode);
  }
  open(callback) {
    if (!this.held) return this.real.open(callback);
    settle(this.#browser, []);
    Object.assign(this.#request, { callback, id: ++serial });
    requests.set(this.#browser, this.#request);
  }
  isModeSupported(mode) { return this.real.isModeSupported(mode); }
  appendRawFilter(filter) {
    if (this.held) this.held.accept.add(filter);
    else this.real.appendRawFilter(filter);
  }
  appendFilters(mask) { if (!this.held) this.real.appendFilters(mask); }
  appendFilter(title, filter) { if (!this.held) this.real.appendFilter(title, filter); }
  close() { if (!this.held) this.real.close(); }
  get mode() { return (this.held ?? this.real).mode; }
  get file() { return this.held ? this.held.files[0] ?? null : this.real.file; }
  get files() { return this.held ? this.held.files.values() : this.real.files; }
  get fileURL() {
    if (!this.held) return this.real.fileURL;
    return this.file && Services.io.newFileURI(this.file);
  }
  get domFileOrDirectory() { return this.held ? null : this.real.domFileOrDirectory; }
  get domFileOrDirectoryEnumerator() { return this.held ? null : this.real.domFileOrDirectoryEnumerator; }
}
for (const name of Object.keys(settings)) Object.defineProperty(Picker.prototype, name, {
  get() { return (this.held ?? this.real)[name]; },
  set(value) { (this.held ?? this.real)[name] = value; },
});
const factory = { createInstance: iid => new Picker().QueryInterface(iid), QueryInterface: ChromeUtils.generateQI(["nsIFactory"]) };

// The person's own pickers never pass through here while no agent operates a tab.
export function holdPickers(find, needed) {
  operated = find;
  if (needed === (native !== null)) return;
  if (needed) {
    native = registrar.contractIDToCID(contract).toString();
    register();
  } else {
    for (const browser of [...requests.keys()]) settle(browser, []);
    restore();
    native = null;
  }
}

export function pagePicker(browser) {
  const request = requests.get(browser);
  if (!request) return undefined;
  if (!live(request)) {
    requests.delete(browser);
    return undefined;
  }
  return { id: request.id, multiple: request.mode === modeOpenMultiple, accept: [...request.accept].join(",").slice(0, 1024) };
}

export const cancelPicker = browser => { settle(browser, []); };

const position = ({ id, file, offset, received }) => ({ upload: id, file, offset, received });
function skipFinished(transfer) {
  while (transfer.file < transfer.files.length && transfer.offset === transfer.files[transfer.file].size) {
    transfer.file++;
    transfer.offset = 0;
  }
  return transfer;
}
// A folder for each file keeps two files with the same name apart.
const pathOf = (transfer, index) => PathUtils.join(transfer.folder, String(index), transfer.files[index].name);
const cleanName = name => {
  const clean = String(name).replace(/[/\\:*?"<>|\x00-\x1f\x7f]/g, "_").slice(0, 120);
  return /^\.*$/.test(clean) ? "_" : clean;
};

export async function uploadStep(browser, q) {
  const picker = pagePicker(browser);
  if (!picker || (q.picker !== undefined && q.picker !== picker.id)) return { refused: "picker" };
  if (q.step === "cancel") return settle(browser, []) ? {} : { refused: "picker" };
  if (q.step === "start") {
    const files = q.files.map(({ name, size, modified }) => ({ name: cleanName(name), size, modified }));
    if (!files.length || files.some(({ size }) => !Number.isSafeInteger(size) || size < 0)) return { refused: "size" };
    const total = files.reduce((sum, { size }) => sum + size, 0);
    if (total > maxBytes) return { refused: "size" };
    const open = uploads.get(browser);
    // The same files again go on where they stopped.
    if (open?.picker === picker.id && JSON.stringify(open.files) === JSON.stringify(files)) return position(open);
    if (open) remove(open.folder);
    await emptied;
    await IOUtils.makeDirectory(root, { permissions: 0o700 });
    if ((await IOUtils.getFile(root)).diskSpaceAvailable < total + reserve) return { refused: "space" };
    const id = uuid();
    const transfer = { id, picker: picker.id, files, folder: PathUtils.join(root, id), file: 0, offset: 0, received: 0 };
    uploads.set(browser, transfer);
    return position(skipFinished(transfer));
  }
  const transfer = uploads.get(browser);
  if (!transfer || transfer.id !== q.upload) return { refused: "upload" };
  if (q.step === "data") {
    if (q.file !== transfer.file || q.offset !== transfer.offset) return { refused: "offset" };
    const data = Uint8Array.fromBase64(q.data);
    if (!data.length || data.length > transfer.files[q.file].size - q.offset) return { refused: "size" };
    const path = pathOf(transfer, q.file);
    if (!q.offset) await IOUtils.makeDirectory(PathUtils.parent(path), { permissions: 0o700 });
    await IOUtils.write(path, data, { mode: q.offset ? "append" : "create" });
    transfer.offset += data.length;
    transfer.received += data.length;
    return position(skipFinished(transfer));
  }
  if (q.step !== "attach" || transfer.file < transfer.files.length) return { refused: "upload" };
  const files = [];
  for (const [index, { size, modified }] of transfer.files.entries()) {
    const path = pathOf(transfer, index);
    if (!size) {
      await IOUtils.makeDirectory(PathUtils.parent(path), { permissions: 0o700 });
      await IOUtils.write(path, new Uint8Array());
    }
    if (modified) await IOUtils.setModificationTime(path, modified);
    files.push(await IOUtils.getFile(path));
  }
  uploads.delete(browser);
  if (!settle(browser, files)) {
    remove(transfer.folder);
    return { refused: "picker" };
  }
  (attached.get(browser) ?? attached.set(browser, []).get(browser)).push(transfer.folder);
  return {};
}

const attached = new Map();
export function forgetFiles(browser) {
  cancelPicker(browser);
  const open = uploads.get(browser);
  for (const folder of [open?.folder, ...(attached.get(browser) ?? [])]) if (folder) remove(folder);
  uploads.delete(browser);
  attached.delete(browser);
}

// Files that a page saves while an agent operates it. The person keeps them in their own folder.
export async function watchDownloads(find) {
  const list = await Downloads.getList(Downloads.ALL);
  await list.addView({
    onDownloadAdded(download) {
      const browser = BrowsingContext.get(download.source.browsingContextId)?.top.embedderElement;
      const item = browser && find(browser);
      if (!item || download.startTime?.getTime() < item.since) return;
      const saved = item.group.downloads ??= [];
      saved.push({ id: uuid(), download });
      if (saved.length > 20) saved.shift();
    },
  });
}

export const finishedDownloads = ({ downloads = [] }) => downloads.flatMap(({ id, download }) => {
  const { succeeded, target, source, startTime, endTime } = download;
  if (!succeeded || !target.exists || target.size > maxDownload) return [];
  return [{ id, fileName: PathUtils.filename(target.path), sizeBytes: target.size,
    url: URL.parse(source.url)?.origin ?? "", completedAt: new Date(endTime || startTime).toISOString() }];
});

export async function downloadStep(group, q) {
  const entry = group.downloads?.find(({ id }) => id === q.download);
  if (!entry?.download.succeeded || !Number.isSafeInteger(q.offset) || q.offset < 0) return { refused: "download" };
  try {
    const data = await IOUtils.read(entry.download.target.path, { offset: q.offset, maxBytes: chunk });
    return { data: data.toBase64() };
  } catch {
    // The person has moved or deleted the file.
    group.downloads = group.downloads.filter(other => other !== entry);
    return { refused: "download" };
  }
}
