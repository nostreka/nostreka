// SPDX-License-Identifier: MPL-2.0
import { html, nothing, repeat } from "chrome://global/content/vendor/lit.all.mjs";
import { ZenLibrarySearchSection } from "moz-src:///zen/library/sections/ZenLibrarySearchSection.mjs";

const { t } = ChromeUtils.importESModule("resource:///modules/NostrekaLanguage.sys.mjs");

export class NostrekaFiles extends ZenLibrarySearchSection {
  static id = "files";
  static label = "library-files-section-title";
  static properties = {
    allFiles: { state: true },
    expanded: { state: true },
  };

  static render(library) {
    return html`<nostreka-files
      class="zen-library-section"
      data-section="files"
      .library=${library}
    ></nostreka-files>`;
  }

  get searchPlaceholderL10nId() {
    return "library-files-search";
  }

  #refresh = () => this.requestUpdate();
  connectedCallback() {
    super.connectedCallback();
    window.addEventListener("NostrekaFilesChanged", this.#refresh);
    window.addEventListener("ZenWorkspaceDataChanged", this.#refresh);
  }

  disconnectedCallback() {
    super.disconnectedCallback();
    window.removeEventListener("NostrekaFilesChanged", this.#refresh);
    window.removeEventListener("ZenWorkspaceDataChanged", this.#refresh);
  }

  onLibraryOpened() {
    this.allFiles = false;
    this.expanded = null;
    this.searchQuery = "";
    const input = this.querySelector("input");
    if (input) input.value = "";
    this.requestUpdate();
    return super.onLibraryOpened();
  }

  onEscape() {
    if (!this.expanded) return false;
    this.querySelector('[aria-expanded="true"]')?.focus();
    this.expanded = null;
    return true;
  }

  #open(action) {
    this.library.constructor.close();
    action();
  }

  #links(file) {
    const versions = Array.from({ length: file.versions }, (_, i) => file.versions - i);
    return html`<div class="nostreka-file-links">
      ${
        file.conversation
          ? html`
              <button
                ?disabled=${file.offline}
                @click=${() => this.#open(file.openThread)}
                title=${file.conversation}
              >
                ${t("Open thread", "Otwórz wątek")}
              </button>
            `
          : nothing
      }
      ${versions.map(
        (version) => html`
          <button ?disabled=${file.offline} @click=${() => this.#open(() => file.open(version))}>
            ${t("Version", "Wersja")} ${version}${version === file.versions ? t(" · Latest", " · Najnowsza") : ""}
          </button>
        `
      )}
    </div>`;
  }

  #row(file) {
    const expanded = this.expanded === file.key;
    const context = file.offline
      ? `${file.host} · Offline`
      : [file.host, t("Version ", "Wersja ") + file.versions, file.conversation].filter(Boolean).join(" · ");
    return html`
      <div class="nostreka-file">
        <button
          class="nostreka-file-open"
          ?disabled=${file.offline}
          @click=${() => this.#open(file.open)}
        >
          <img alt="" src="chrome://browser/skin/zen-icons/selectable/code.svg" />
          <span>
            <strong title=${file.title}>${file.title}</strong>
            <small title=${context}>${context}</small>
          </span>
        </button>
        <button
          class="nostreka-file-more"
          title=${t("Versions and thread", "Wersje i wątek")}
          aria-label=${t("Versions and thread for ", "Wersje i wątek: ") + file.title}
          aria-expanded=${String(expanded)}
          @click=${() => {
            this.expanded = expanded ? null : file.key;
          }}
        >
          <img alt="" src="chrome://global/skin/icons/more.svg" />
        </button>
      </div>
      ${expanded ? this.#links(file) : nothing}
    `;
  }

  #scope(all) {
    const selected = !!this.allFiles === all;
    return html`<button
      class="zen-library-filter-chip"
      ?active=${selected}
      aria-pressed=${String(selected)}
      @click=${() => {
          this.allFiles = all;
          this.expanded = null;
        }}
    >
      ${all ? t("All files", "Wszystkie pliki") : t("This sidebar", "Ten pasek boczny")}
    </button>`;
  }

  renderItems() {
    const query = this.searchQuery.toLowerCase();
    const items = window.Nostreka.libraryFiles(window, this.allFiles).filter((file) =>
      [file.title, file.host, file.conversation].some((value) =>
        value?.toLowerCase().includes(query)
      )
    );
    return html`
      <div class="zen-library-filter-options" role="group" aria-label=${t("Show files in", "Pokaż pliki z")}>
        ${this.#scope(false)} ${this.#scope(true)}
      </div>
      ${
        items.length
          ? repeat(
              items,
              (file) => file.key,
              (file) => this.#row(file)
            )
          : html`
              <div class="zen-library-empty">
                ${query ? t("No files found", "Nie znaleziono plików") : this.allFiles ? t("Saved results will appear here", "Tu pojawią się zapisane wyniki")
                  : t("No files in this sidebar yet", "Ten pasek boczny nie ma jeszcze plików")}
              </div>
            `
      }
    `;
  }
}

customElements.define("nostreka-files", NostrekaFiles);
