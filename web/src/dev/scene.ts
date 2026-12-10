// Dev only (?scene): paints a fixed test sheet and shows it at 1:1 as a PNG,
// so engine changes can be compared by eye. ?view=x,y pans the 1:1 view.

import type { PaintEngine } from "../engine/types";
import type { Size, Tool } from "../tools/brush";

interface Hooks {
  engine: PaintEngine;
  paint(tool: Tool, pigment: number, size: Size, points: [number, number, number?][]): void;
  steps(n: number): void;
  clear(): void;
}

type Pt = [number, number, number];

const line = (x0: number, y0: number, x1: number, y1: number, n = 60, p = 0.5): Pt[] =>
  Array.from({ length: n + 1 }, (_, i) => [x0 + ((x1 - x0) * i) / n, y0 + ((y1 - y0) * i) / n, p]);

/** Back-and-forth strokes filling a rectangle, like laying a wash. */
const block = (cx: number, cy: number, rx: number, ry: number): Pt[] => {
  const pts: Pt[] = [];
  let dir = 1;
  for (let y = -ry; y <= ry; y += 16) {
    pts.push(...(dir > 0 ? line(cx - rx, cy + y, cx + rx, cy + y, 30) : line(cx + rx, cy + y, cx - rx, cy + y, 30)));
    dir = -dir;
  }
  return pts;
};

export async function runScene(P: Hooks): Promise<void> {
  P.clear();
  P.paint("pencil", 7, 1, line(60, 60, 560, 90));
  P.paint("pencil", 7, 2, line(60, 100, 560, 70, 60, 0.95));
  P.paint("wash", 6, 2, block(220, 250, 150, 60)); // ultramarine
  P.paint("wash", 0, 2, block(330, 330, 150, 50)); // yellow, wet-in-wet over it
  P.paint("wash", 2, 2, block(850, 200, 170, 70)); // rose
  P.steps(1500); // dry
  P.paint("wash", 5, 2, block(900, 300, 120, 60)); // cerulean glazed over dry rose
  P.paint("wash", 3, 2, block(250, 620, 170, 60)); // umber
  P.paint("wash", 4, 1, line(650, 600, 1100, 700)); // single green stroke
  P.paint("pencil", 1, 1, line(650, 480, 1100, 560, 60, 0.7));
  P.paint("wash", 1, 1, line(700, 520, 1050, 560)); // wash over red pencil
  P.steps(200);
  P.paint("water", 0, 2, line(120, 620, 420, 560)); // water brush through damp umber
  P.paint("water", 0, 2, line(720, 160, 1000, 260)); // water brush on dried rose
  P.steps(2500);

  const blob = await P.engine.toPng();
  const img = document.createElement("img");
  img.src = URL.createObjectURL(blob);
  img.style.cssText = "position:fixed;left:0;top:0;z-index:99;background:#fff;transform-origin:0 0";
  const v = new URLSearchParams(location.search).get("view");
  if (v) {
    const [x, y] = v.split(",").map(Number);
    img.style.transform = `translate(${-x}px, ${-y}px)`;
  }
  document.body.appendChild(img);
}
