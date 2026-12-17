// Appearance (theme, accent color, font, size) — applied before render to prevent flicker.
// Default: system theme, turmeric accent (Nara brand), sans UI + serif replies, 14px
const UI_DEFAULT = { theme: "system", accent: "#e3a21a", font: "claude", fontCustom: "", size: 14 };
const FONTS = {
  sans: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif',
  serif: 'ui-serif, Georgia, "Times New Roman", serif',
  mono: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
};
function onAccent(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || "").trim());
  if (!m) return "#2a1f05";
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  return (r * 299 + g * 587 + b * 114) / 1000 > 155 ? "#2a1f05" : "#ffffff";
}
function applyUI(ui) {
  const r = document.documentElement;
  r.dataset.theme = ui.theme;
  const accent = ui.accent || UI_DEFAULT.accent;
  r.style.setProperty("--accent", accent);
  r.style.setProperty("--on-accent", onAccent(accent));
  r.style.setProperty("--fs", ui.size + "px");
  const font = ui.font === "custom" && ui.fontCustom.trim()
    ? `"${ui.fontCustom.trim().replace(/["\\]/g, "")}", ${FONTS.sans}` : FONTS[ui.font] || FONTS.sans;
  r.style.setProperty("--font", ui.font === "claude" ? FONTS.sans : font);
  r.style.setProperty("--font-response", ui.font === "claude" ? FONTS.serif : font);
}
try { applyUI({ ...UI_DEFAULT, ...JSON.parse(localStorage.agyUI2 || "{}") }); } catch { applyUI(UI_DEFAULT); }
