import { Engine, PARAMS, SHEET_H, SHEET_W, STEP_SECONDS } from "./engine/engine";
import { PIGMENTS, swatchCss } from "./engine/pigments";
import { clampSize, singlePigment, SIZE_PRESETS, Stroke, TOOLS, type Size, type Tool } from "./tools/brush";

const ICONS: Record<Tool, { label: string; svg: string }> = {
  wash: {
    label: "Wash brush",
    svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20 3 11 12"/><path d="M11 12c-3-1-6 1-6 4 0 2-1 3-2 4 4 1 8 0 9-3 .5-1.6 0-3.5-1-5z" fill="currentColor" fill-opacity=".18"/></svg>`,
  },
  water: {
    label: "Water brush: wet, smudge and mix",
    svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 3c3.5 4.5 6 7.6 6 10.6A6 6 0 0 1 6 13.6C6 10.6 8.5 7.5 12 3z" fill="#7fb4d8" fill-opacity=".35"/></svg>`,
  },
  pencil: {
    label: "Pencil",
    svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M4 20l1.2-4.6L16 4.6a2 2 0 0 1 2.8 0l.6.6a2 2 0 0 1 0 2.8L8.6 18.8z"/><path d="M14 6.6 17.4 10"/><path d="M4 20l4.6-1.2" /></svg>`,
  },
};

const state = {
  tool: "wash" as Tool,
  pigment: 6,
  /** each tool keeps its own size */
  sizes: { wash: 1, water: 1, pencil: 1 } as Record<Tool, Size>,
};
const currentSize = (): Size => state.sizes[state.tool];

const canvas = document.getElementById("sheet") as HTMLCanvasElement;
const cursorEl = document.getElementById("cursor") as HTMLDivElement;
const tray = document.getElementById("tray") as HTMLElement;

function paperSeed(): number {
  const q = new URLSearchParams(location.search).get("seed");
  return q ? Number(q) || 1 : Math.floor(Math.random() * 1e6);
}

let engine: Engine;
try {
  engine = new Engine(canvas, paperSeed());
} catch (e) {
  const el = document.getElementById("error")!;
  el.textContent = "Puddle needs WebGL2 with float textures, which this browser doesn't offer. " + (e as Error).message;
  el.hidden = false;
  tray.hidden = true;
  throw e;
}

// ---- layout: the sheet keeps its 3:2 shape, centred above the tray ----

let dpr = 1;
const sheetRect = { x: 0, y: 0, w: 0, h: 0 };

function layout(): void {
  dpr = Math.min(window.devicePixelRatio || 1, 2);
  const vw = window.innerWidth, vh = window.innerHeight;
  canvas.width = Math.round(vw * dpr);
  canvas.height = Math.round(vh * dpr);
  const margin = vw < 640 ? 6 : 18;
  const trayH = tray.offsetHeight + (vw < 640 ? 10 : 24);
  const availW = vw - margin * 2, availH = vh - margin - trayH;
  const scale = Math.min(availW / SHEET_W, availH / SHEET_H);
  sheetRect.w = SHEET_W * scale;
  sheetRect.h = SHEET_H * scale;
  sheetRect.x = (vw - sheetRect.w) / 2;
  sheetRect.y = margin + (availH - sheetRect.h) / 2;
}

function toSheet(clientX: number, clientY: number): { x: number; y: number } {
  return {
    x: ((clientX - sheetRect.x) / sheetRect.w) * SHEET_W,
    y: ((clientY - sheetRect.y) / sheetRect.h) * SHEET_H,
  };
}

// ---- tray ----

function radioButton(group: HTMLElement, cls: string, label: string, checked: boolean, onPick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.setAttribute("role", "radio");
  b.setAttribute("aria-label", label);
  b.title = label;
  b.setAttribute("aria-checked", String(checked));
  b.addEventListener("click", () => {
    group.querySelectorAll("[role=radio]").forEach((el) => el.setAttribute("aria-checked", "false"));
    b.setAttribute("aria-checked", "true");
    onPick();
    updateCursorSize();
  });
  group.appendChild(b);
  return b;
}

const toolsEl = document.getElementById("tools")!;
(Object.keys(ICONS) as Tool[]).forEach((t) => {
  const b = radioButton(toolsEl, "tool", ICONS[t].label, t === state.tool, () => {
    state.tool = t;
    showSize();
  });
  b.innerHTML = ICONS[t].svg;
});

const swatchesEl = document.getElementById("swatches")!;
PIGMENTS.forEach((p, i) => {
  const b = radioButton(swatchesEl, "swatch", p.name, i === state.pigment, () => (state.pigment = i));
  b.style.background = swatchCss(i);
});

const sizesEl = document.getElementById("sizes")!;
const sizeButtons = SIZE_PRESETS.map((preset, i) => {
  const b = radioButton(sizesEl, "size", ["Small", "Medium", "Large"][i] + " (or use the mouse wheel)", preset === 1, () => {
    state.sizes[state.tool] = preset;
  });
  const dot = document.createElement("span");
  dot.style.width = dot.style.height = `${6 + i * 5}px`;
  b.appendChild(dot);
  return b;
});

/** Highlight the preset nearest the current size and resize the cursor ring. */
function showSize(): void {
  const s = currentSize();
  let best = 0;
  SIZE_PRESETS.forEach((p, i) => {
    if (Math.abs(Math.log(p / s)) < Math.abs(Math.log(SIZE_PRESETS[best] / s))) best = i;
  });
  sizeButtons.forEach((b, i) => b.setAttribute("aria-checked", String(i === best)));
  updateCursorSize();
}

document.getElementById("save")!.addEventListener("click", async () => {
  const blob = await engine.toPng();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `puddle-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.png`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
});

// ---- painting ----

const strokes = new Map<number, Stroke>();
let lastWet = -Infinity;

function pressureOf(e: PointerEvent): number {
  if (e.pointerType === "pen" && e.pressure > 0) return Math.min(1, e.pressure);
  return 0.5;
}

function feed(stroke: Stroke, e: PointerEvent): void {
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of events.length ? events : [e]) {
    const pt = toSheet(ev.clientX, ev.clientY);
    const dabs = stroke.add({ ...pt, p: pressureOf(ev) });
    if (dabs.length) {
      engine.stamp(stroke.stampFor(dabs));
      if (TOOLS[stroke.tool].kind === "wet") lastWet = performance.now();
    }
  }
}

canvas.addEventListener("pointerdown", (e) => {
  const pt = toSheet(e.clientX, e.clientY);
  if (pt.x < -20 || pt.y < -20 || pt.x > SHEET_W + 20 || pt.y > SHEET_H + 20) return;
  canvas.setPointerCapture(e.pointerId);
  const mix = singlePigment(state.pigment);
  const stroke = new Stroke(state.tool, currentSize(), mix);
  strokes.set(e.pointerId, stroke);
  feed(stroke, e);
});

canvas.addEventListener("pointermove", (e) => {
  moveCursor(e);
  const stroke = strokes.get(e.pointerId);
  if (stroke) feed(stroke, e);
});

for (const type of ["pointerup", "pointercancel"] as const) {
  canvas.addEventListener(type, (e) => strokes.delete(e.pointerId));
}

canvas.addEventListener("pointerleave", () => (cursorEl.style.opacity = "0"));

// Mouse wheel (or trackpad scroll/pinch) over the sheet changes the brush size smoothly.
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const px = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    state.sizes[state.tool] = clampSize(currentSize() * Math.exp(-px * 0.0015));
    showSize();
  },
  { passive: false },
);

function updateCursorSize(): void {
  const r = TOOLS[state.tool].radius * currentSize() * (sheetRect.w / SHEET_W);
  const d = Math.max(6, r * 2);
  cursorEl.style.width = cursorEl.style.height = `${d}px`;
}

function moveCursor(e: PointerEvent): void {
  if (e.pointerType !== "mouse") {
    cursorEl.style.opacity = "0";
    return;
  }
  cursorEl.style.opacity = "1";
  cursorEl.style.left = `${e.clientX}px`;
  cursorEl.style.top = `${e.clientY}px`;
}

// ---- main loop: fixed-step simulation, paused once everything has dried ----

const SETTLE_AFTER_MS = 120_000;
let acc = 0;
let prev = performance.now();

function frame(now: number): void {
  const dt = Math.min(0.1, (now - prev) / 1000);
  prev = now;
  if (now - lastWet < SETTLE_AFTER_MS) {
    acc += dt;
    let n = 0;
    while (acc >= STEP_SECONDS && n < 3) {
      engine.step();
      acc -= STEP_SECONDS;
      n++;
    }
    if (n === 3) acc = 0;
  } else {
    acc = 0;
  }
  engine.render(sheetRect, dpr);
  requestAnimationFrame(frame);
}

window.addEventListener("resize", () => {
  layout();
  updateCursorSize();
});
layout();
updateCursorSize();
requestAnimationFrame(frame);

// ---- hooks for tuning in the console and for automated checks ----

declare global {
  interface Window {
    puddle: unknown;
  }
}

window.puddle = {
  engine,
  PARAMS,
  /** Paint a stroke through sheet points [x, y, pressure]. */
  paint(tool: Tool, pigment: number, size: Size, points: [number, number, number?][]) {
    const s = new Stroke(tool, size, singlePigment(pigment));
    for (const [x, y, p] of points) {
      const dabs = s.add({ x, y, p: p ?? 0.5 });
      if (dabs.length) engine.stamp(s.stampFor(dabs));
    }
    if (TOOLS[tool].kind === "wet") lastWet = performance.now();
  },
  /** Run n simulation steps right away (n / 60 seconds of drying). */
  steps(n: number) {
    for (let i = 0; i < n; i++) engine.step();
  },
  clear: () => engine.clear(),
};

if (import.meta.env.DEV && new URLSearchParams(location.search).has("scene")) {
  import("./dev/scene").then((m) => m.runScene(window.puddle as Parameters<typeof m.runScene>[0]));
}
