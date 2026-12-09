// The start page: a new random sheet, or one with a name of your own.

import { isSlug } from "../../shared/protocol.ts";
import { randomSlug } from "../../shared/words.ts";

export function startLanding(base: string): void {
  document.getElementById("landing")!.hidden = false;
  document.documentElement.style.overflow = "auto";
  document.body.style.overflow = "auto";

  const go = (slug: string) => location.assign(`${base}b/${slug}`);

  document.getElementById("new-sheet")!.addEventListener("click", () => go(randomSlug()));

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
