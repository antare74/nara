const $ = (id) => document.getElementById(id);
const port = chrome.runtime.connect({ name: "confirm" });
let current = null;

function denyCurrent() {
  if (!current) {
    window.close();
    return;
  }
  if (current.kind === "site") {
    port.postMessage({ type: "site", id: current.id, choice: "deny" });
  } else if (current.kind === "perm") {
    port.postMessage({ type: "perm", id: current.id, optionId: null });
  }
}

function render(prompt) {
  current = prompt || null;
  if (!current) {
    window.close();
    return;
  }

  const actions = $("actions");
  actions.replaceChildren();

  if (current.kind === "site") {
    $("title").textContent = `Allow Nara to act on ${current.host}?`;
    $("detail").textContent = current.action === "upload_file"
      ? `Nara wants to upload a local file to this site: ${current.detail}`
      : current.action === "javascript"
        ? "Nara wants to run JavaScript on this page."
        : "Nara wants to click, type, or scroll on this page. Switch to ⚡ Auto mode in the panel to stop asking.";

    const choices = [
      { label: "Allow this action", choice: "once", primary: true },
      ...(current.action === "upload_file" ? [] : [{ label: "Always allow on this site", choice: "always" }]),
      { label: "Deny", choice: "deny" },
    ];
    for (const c of choices) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = c.label;
      if (c.primary) b.className = "primary";
      b.onclick = () => port.postMessage({ type: "site", id: current.id, choice: c.choice });
      actions.appendChild(b);
    }
  } else if (current.kind === "perm") {
    $("title").textContent = "Nara requests permission";
    $("detail").textContent = current.title || "Confirm action";
    for (const o of (current.options || [])) {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = o.name;
      if (o.kind?.startsWith("allow")) b.className = "primary";
      b.onclick = () => port.postMessage({ type: "perm", id: current.id, optionId: o.optionId });
      actions.appendChild(b);
    }
  }
}

port.onMessage.addListener((m) => {
  if (m.type === "prompt") render(m.prompt);
});

window.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    denyCurrent();
  } else if (e.key === "Enter" && !e.shiftKey) {
    const primary = $("actions").querySelector("button.primary") || $("actions").querySelector("button");
    if (primary) {
      e.preventDefault();
      primary.click();
    }
  }
});
