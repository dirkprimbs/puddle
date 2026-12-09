// The (i) panel on a sheet: a QR code and link to this sheet, and where Puddle comes from.

import qrcode from "qrcode-generator";

const SVG_NS = "http://www.w3.org/2000/svg";

/** The dark modules of a QR code for `text` as one SVG path, `size` modules square including the quiet zone. */
export function qrPath(text: string, margin = 2): { size: number; d: string } {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  let d = "";
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; ) {
      if (!qr.isDark(y, x)) {
        x++;
        continue;
      }
      let run = 1;
      while (x + run < n && qr.isDark(y, x + run)) run++;
      d += `M${x + margin} ${y + margin}h${run}v1h-${run}z`;
      x += run;
    }
  }
  return { size: n + margin * 2, d };
}

/** A QR code for `text` as an SVG element: dark modules on a light quiet zone. */
export function qrSvg(text: string): SVGSVGElement {
  const { size, d } = qrPath(text);
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(size));
  bg.setAttribute("height", String(size));
  bg.setAttribute("fill", "#fffdf8");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#3b3530");
  svg.append(bg, path);
  return svg;
}

/** Wire up the (i) button and its panel for the sheet at `link`. */
export function setupInfo(link: string): void {
  const btn = document.getElementById("info-btn") as HTMLButtonElement;
  const panel = document.getElementById("info") as HTMLDivElement;
  const linkEl = document.getElementById("info-link") as HTMLAnchorElement;
  const copyBtn = document.getElementById("info-copy") as HTMLButtonElement;
  const qrBox = document.getElementById("info-qr") as HTMLDivElement;
  let drawn = false;

  linkEl.href = link;
  linkEl.textContent = link.replace(/^https?:\/\//, "");

  const open = (yes: boolean) => {
    if (yes && !drawn) {
      qrBox.append(qrSvg(link));
      drawn = true;
    }
    panel.hidden = !yes;
    btn.setAttribute("aria-expanded", String(yes));
    if (yes) copyBtn.textContent = "Copy link";
  };

  btn.addEventListener("click", () => open(Boolean(panel.hidden)));
  document.getElementById("info-close")!.addEventListener("click", () => open(false));
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !panel.hidden) open(false);
  });
  // A tap outside the panel closes it, and doesn't paint.
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (panel.hidden) return;
      const t = e.target as Node;
      if (panel.contains(t) || btn.contains(t)) return;
      e.preventDefault();
      e.stopPropagation();
      open(false);
    },
    { capture: true },
  );

  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(link);
      copyBtn.textContent = "Copied";
    } catch {
      // No clipboard access (plain http, old browser): select the link instead.
      getSelection()?.selectAllChildren(linkEl);
    }
  });
}
