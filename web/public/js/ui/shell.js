// Theme (follows the system, plus a toggle) and the two pages.
import { $, $$ } from "./dom.js";

export function initTheme() {
  const mq = matchMedia("(prefers-color-scheme: dark)");
  let chosen = null;
  try {
    chosen = localStorage.getItem("verilizer-theme");
  } catch {}
  const q = new URLSearchParams(location.search).get("theme");
  if (q) chosen = q;
  const apply = () => {
    const t = chosen || (mq.matches ? "dark" : "light");
    document.documentElement.dataset.theme = t;
    $("#themeBtn use").setAttribute("href", t === "dark" ? "#i-sun" : "#i-moon");
    $("#themeBtn").setAttribute("aria-label", t === "dark" ? "Switch to light theme" : "Switch to dark theme");
  };
  apply();
  mq.addEventListener("change", () => {
    if (!chosen) apply();
  });
  $("#themeBtn").onclick = () => {
    chosen = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("verilizer-theme", chosen);
    } catch {}
    apply();
  };
}

/** @param {(page: string) => void} [onPage] */
export function initPages(onPage) {
  const go = (p, push = true) => {
    $("#pageRun").hidden = p !== "run";
    $("#pageWiz").hidden = p !== "wiz";
    if (onPage) onPage(p);
    $$("[data-page]").forEach((b) => (b.dataset.page === p ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
    if (push) history.replaceState(null, "", p === "wiz" ? "#wizualizer" : location.pathname + location.search);
    scrollTo(0, 0);
  };
  $$("[data-page]").forEach((b) => (b.onclick = () => go(b.dataset.page)));
  const q = new URLSearchParams(location.search).get("page");
  if (location.hash === "#wizualizer" || q === "wiz") go("wiz", false);
}
