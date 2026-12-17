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
    $("title").textContent = `Izinkan Nara bertindak di ${current.host}?`;
    $("detail").textContent = current.action === "upload_file"
      ? `Nara mau upload file dari komputer lu ke situs ini: ${current.detail}`
      : current.action === "javascript"
        ? "Nara mau jalanin JavaScript di halaman ini."
        : "Nara mau klik, ngetik, atau scroll di halaman ini. Ganti ke mode ⚡ Otomatis di panel kalau gak mau ditanya terus.";

    const choices = [
      { label: "Izinkan aksi ini", choice: "once", primary: true },
      ...(current.action === "upload_file" ? [] : [{ label: "Selalu izinkan di situs ini", choice: "always" }]),
      { label: "Tolak", choice: "deny" },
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
    $("title").textContent = "Nara minta izin";
    $("detail").textContent = current.title || "Konfirmasi tindakan";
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
