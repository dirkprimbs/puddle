// The start page: a new random sheet, one with a name of your own, or back to
// a sheet this browser painted on.

import { isSlug } from "../../shared/protocol.ts";
import { randomSlug } from "../../shared/words.ts";
import { forgetSheet, recentSheets } from "./recent";

export function startLanding(base: string): void {
  document.getElementById("landing")!.hidden = false;
  document.documentElement.style.overflow = "auto";
  document.body.style.overflow = "auto";

  const go = (slug: string) => location.assign(`${base}b/${slug}`);

  document.getElementById("new-sheet")!.addEventListener("click", () => go(randomSlug()));
  showRecent(base);
  wireVideoFacades();

  const form = document.getElementById("own-name") as HTMLFormElement;
  const input = document.getElementById("own-slug") as HTMLInputElement;
  const err = document.getElementById("own-error")!;
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const slug = input.value
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/[^a-z0-9-]/g, "")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    if (!isSlug(slug)) {
      err.hidden = false;
      return;
    }
    go(slug);
  });
}

/**
 * Swap a YouTube facade for the real player only when someone presses play,
 * so a plain visit sends nothing to YouTube (same approach as the blog engine).
 */
function wireVideoFacades(): void {
  const play = (el: HTMLElement) => {
    const id = el.dataset.yt;
    if (!id || el.dataset.loaded) return;
    el.dataset.loaded = "1";
    const iframe = document.createElement("iframe");
    iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share";
    iframe.allowFullscreen = true;
    iframe.title = "YouTube video player";
    iframe.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(id)}?autoplay=1`;
    el.removeAttribute("role");
    el.removeAttribute("tabindex");
    el.replaceChildren(iframe);
  };
  for (const el of document.querySelectorAll<HTMLElement>(".yt-facade")) {
    el.addEventListener("click", () => play(el));
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      play(el);
    });
  }
}

/** "dries in 1 h 20 min" */
function driesIn(expiresAt: number): string {
  if (!expiresAt) return "";
  const min = Math.max(1, Math.ceil((expiresAt - Date.now()) / 60000));
  if (min < 60) return `dries in ${min} min`;
  const h = Math.floor(min / 60), m = min % 60;
  return m ? `dries in ${h} h ${m} min` : `dries in ${h} h`;
}

/** The sheets this browser painted on, each a small picture that leads back to it. */
function showRecent(base: string): void {
  const section = document.getElementById("recent")!;
  const list = document.getElementById("recent-list")!;
  const sheets = recentSheets();
  section.hidden = sheets.length === 0;
  list.replaceChildren(
    ...sheets.map((s) => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.href = `${base}b/${s.slug}`;
      const pic = document.createElement("span");
      pic.className = "recent-pic";
      if (s.thumb) {
        const img = document.createElement("img");
        img.src = s.thumb;
        img.alt = "";
        pic.append(img);
      }
      const name = document.createElement("span");
      name.className = "recent-name";
      name.textContent = s.slug; // plain text, never HTML
      const when = document.createElement("span");
      when.className = "recent-when";
      when.textContent = driesIn(s.expiresAt);
      a.append(pic, name, when);
      const forget = document.createElement("button");
      forget.type = "button";
      forget.className = "recent-forget";
      forget.textContent = "×";
      forget.title = forget.ariaLabel = `Remove ${s.slug} from this list`;
      forget.addEventListener("click", () => {
        forgetSheet(s.slug);
        showRecent(base);
      });
      li.append(a, forget);
      return li;
    }),
  );
}
