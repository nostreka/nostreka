// SPDX-License-Identifier: MPL-2.0
"use strict";

window.addEventListener(
  "DOMContentLoaded",
  () => {
    const { name, local, projects, projectId, worktree, choose } = window.arguments[0];
    const get = (id) => document.getElementById(id);
    const list = get("projects");
    const browse = get("browse");
    const dialog = get("project");
    const status = get("status");
    const accept = dialog.getButton("accept");
    let saving = false;

    get("computer").textContent = name;
    browse.hidden = !local;

    function add(project) {
      const option = document.createElementNS("http://www.w3.org/1999/xhtml", "option");
      const duplicate = projects.some((p) => p !== project && p.title === project.title);
      option.textContent = duplicate
        ? project.title + " · " + project.workspaceRoot
        : project.title;
      option.selected = project.id === projectId;
      list.add(option);
    }

    function update() {
      const item = projects[list.selectedIndex];
      const current = item?.id === projectId;
      accept.disabled = !item;
      get("path").textContent = (current && worktree) || item?.workspaceRoot || "";
      get("worktree").hidden = !worktree || current;
      get("worktree").textContent = worktree
        ? "This leaves the current worktree in place at " + worktree + "."
        : "";
      status.textContent = "";
      window.resizeDialog?.();
    }

    projects.sort((a, b) => a.title.localeCompare(b.title));
    for (const project of projects) add(project);
    list.addEventListener("change", update);
    update();

    browse.addEventListener("click", async () => {
      const picker = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
      picker.init(window.browsingContext, "Choose project folder", Ci.nsIFilePicker.modeGetFolder);
      if ((await new Promise((resolve) => picker.open(resolve))) !== Ci.nsIFilePicker.returnOK)
        return;
      const file = picker.file;
      file.normalize();
      let index = projects.findIndex((p) => p.workspaceRoot === file.path);
      if (index === -1) {
        const project = { title: file.leafName || file.path, workspaceRoot: file.path };
        index = projects.push(project) - 1;
        add(project);
      }
      list.selectedIndex = index;
      update();
    });

    function setSaving(value) {
      saving = value;
      for (const control of [list, browse, accept, dialog.getButton("cancel")]) {
        control.disabled = value;
      }
    }

    document.addEventListener("dialogcancel", (event) => {
      if (saving) event.preventDefault();
    });
    document.addEventListener("dialogaccept", async (event) => {
      event.preventDefault();
      if (accept.disabled) return;
      setSaving(true);
      try {
        await choose(projects[list.selectedIndex]);
        window.close();
      } catch {
        setSaving(false);
        status.textContent =
          "Couldn’t switch projects. Check the folder and try again when the conversation is idle.";
        window.resizeDialog?.();
      }
    });
  },
  { once: true }
);
