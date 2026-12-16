// A shared sheet: painting, the tool tray, other painters' strokes and cursors.

import {
  cleanName,
  decodeStroke,
  encodeCursor,
  encodeSnapshot,
  filterNameInput,
  MSG_SNAPSHOT,
  seedFromSlug,
  SNAPSHOT_MAX_BYTES,
  type Peer,
  type ServerControl,
  type SnapshotFrame,
  type StampedChunk,
} from "../../shared/protocol.ts";
import { PALETTES, PAPERS, paletteIndexFor, paperIndexFor } from "../../shared/sheet.ts";
import { Engine, PARAMS, QUALITIES, SHEET_H, SHEET_W, type Quality } from "./engine/engine";
import { SimpleEngine } from "./engine/simple";
import type { PaintEngine } from "./engine/types";
import { linearToSrgb, PIGMENTS, swatchCss } from "./engine/pigments";
import { BoardSocket, serverBase, type Status } from "./net/socket";
import { OutgoingStroke, RemoteStrokes } from "./net/strokes";
import { clampSize, freshSamples, singlePigment, SIZE_PRESETS, Stroke, TOOLS, type Size, type Tool } from "./tools/brush";
import { qrSvg, setupInfo } from "./info";
import { download, makePostcard, SheetRecorder, videoFormat } from "./exports";
import { forgetSheet, rememberSheet } from "./recent";
import { isFitted, keepOnScreen, pinch, toScreen as viewToScreen, toSheet as viewToSheet, type Pt, type View } from "./view";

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
  salt: {
    label: "Salt: drop it into damp paint",
    svg: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M8.5 9h7l-.8 10.2a1.6 1.6 0 0 1-1.6 1.5h-2.2a1.6 1.6 0 0 1-1.6-1.5z" fill="currentColor" fill-opacity=".12"/><path d="M8.8 9c0-2.4 1.4-3.6 3.2-3.6s3.2 1.2 3.2 3.6"/><g fill="currentColor" stroke="none"><circle cx="11" cy="7.3" r=".55"/><circle cx="13" cy="7.3" r=".55"/><rect x="4.4" y="3.2" width="1.4" height="1.4" rx=".3" transform="rotate(20 5.1 3.9)"/><rect x="18.2" y="2.4" width="1.2" height="1.2" rx=".3" transform="rotate(-15 18.8 3)"/><rect x="19.4" y="6" width="1" height="1" rx=".25"/></g></svg>`,
  },
};

/** Catching up: a pause between two strokes longer than this is skipped by letting the paint dry at once. */
const REPLAY_REAL_GAP_S = 2;
/** Catching up: at most this much time per frame, so the page keeps responding. */
const REPLAY_BUDGET_MS = 10;
/** The keeper sends a fresh snapshot this often while the sheet changes. */
const SNAPSHOT_EVERY_MS = 30_000;
/** Quality: step down when frames take longer than this on average while paint is wet... */
const SLOW_FRAME_MS = 45;
/** ...measured over this long, */
const QUALITY_WINDOW_MS = 3000;
/** ...or right away after a single frame this slow. */
const AWFUL_FRAME_MS = 1000;
const QUALITY_KEY = "puddle-quality";
const CURSOR_EVERY_MS = 66;
/** A finger waits this long (or until it moves) before painting, so a two-finger pinch leaves no dab. */
const TOUCH_HOLD_MS = 90;
const TOUCH_SLOP_PX = 10;
/** Two fingers that land and lift within this long, barely moving, wave at the others. */
const WAVE_TAP_MS = 300;
/** The host's hair dryer: this long at this many times the drying speed, then everything settles. */
const DRYER_MS = 1500;
const DRYER_BOOST = 12;
/** A prompt stays on screen this long unless dismissed. */
const PROMPT_SHOW_MS = 45_000;
/** The time-lapse when a sheet dries up takes about this long. */
const TIMELAPSE_MS = 12_000;
/** The time-lapse keeps at most this many stroke points (older ones are dropped with their base picture). */
const TIMELAPSE_MAX_POINTS = 300_000;
/** The start page's preview of this sheet: refreshed once the painting has rested this long... */
const THUMB_QUIET_MS = 2000;
/** ...but not more often than this. */
const THUMB_EVERY_MS = 15_000;
const THUMB_W = 240;

export function startBoard(slug: string): void {
  document.getElementById("board")!.hidden = false;
  document.title = `${slug} · Puddle`;

  let canvas = document.getElementById("sheet") as HTMLCanvasElement;
  const cursorEl = document.getElementById("cursor") as HTMLDivElement;
  const cursorsEl = document.getElementById("cursors") as HTMLDivElement;
  const statusEl = document.getElementById("status") as HTMLButtonElement;
  const paintersEl = document.getElementById("painters") as HTMLUListElement;
  const tray = document.getElementById("tray") as HTMLElement;

  // A sheet's name picks its paper and the five colours on its tray, the same
  // for everyone; the host may pick others.
  let paperIdx = paperIndexFor(slug);
  let paletteIdx = paletteIndexFor(slug);
  /** the colour the brush starts with: ultramarine if the palette has it */
  const startPigment = (pigments: number[]) => (pigments.includes(6) ? 6 : pigments[0]);
  const state = {
    tool: "wash" as Tool,
    pigment: startPigment(PALETTES[paletteIdx].pigments),
    /** each tool keeps its own size */
    sizes: { wash: 1, water: 1, pencil: 1, salt: 1 } as Record<Tool, Size>,
  };
  const currentSize = (): Size => state.sizes[state.tool];

  // ---- the paint engine: watercolor on the graphics card, or the plain fallback ----

  const params = new URLSearchParams(location.search);
  /** the projector view: the sheet for a big screen, with a QR code to join; watches, never paints */
  const projector = params.has("projector");
  if (projector) document.body.classList.add("projector");
  const seedParam = params.get("seed");
  const seed = seedParam ? Number(seedParam) || 1 : seedFromSlug(slug);
  let engine: PaintEngine;
  let gl: Engine | null = null;
  let simpleBecause = "";
  try {
    if (params.has("simple") || sessionStorage.getItem("puddle-simple") === "1") throw new Error("simple mode requested");
    const asked = params.get("quality") ?? localStorage.getItem(QUALITY_KEY);
    const quality = asked !== null && QUALITIES[Number(asked)] ? (Number(asked) as Quality) : undefined;
    gl = new Engine(canvas, seed, { quality, half: params.get("gl") === "half", paper: PAPERS[paperIdx] });
    engine = gl;
    if (quality === undefined) {
      // First visit on this device: measure, and start at a quality it can carry.
      const ms = gl.benchmark();
      const q: Quality = ms <= 20 ? 0 : ms <= 40 ? 1 : ms <= 120 ? 2 : 3;
      gl.setQuality(q);
      localStorage.setItem(QUALITY_KEY, String(q));
    }
  } catch (e) {
    simpleBecause = (e as Error).message;
    // A canvas that ever had a WebGL context can't draw in 2D: start from a fresh one.
    const fresh = canvas.cloneNode() as HTMLCanvasElement;
    canvas.replaceWith(fresh);
    canvas = fresh;
    gl = null;
    try {
      engine = new SimpleEngine(canvas, seed, PAPERS[paperIdx]);
    } catch (e2) {
      document.getElementById("board")!.hidden = true;
      document.getElementById("error-why")!.textContent = `${simpleBecause} ${(e2 as Error).message}`;
      document.getElementById("error")!.hidden = false;
      throw e2;
    }
  }

  // The graphics driver can drop the sheet (memory pressure, a GPU reset). Reload;
  // if it keeps happening, the next load uses the plain fallback.
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    const last = Number(sessionStorage.getItem("puddle-lost") || 0);
    sessionStorage.setItem("puddle-lost", String(Date.now()));
    if (Date.now() - last < 60_000) sessionStorage.setItem("puddle-simple", "1");
    toast("The graphics card dropped the sheet. Reloading…");
    setTimeout(() => location.reload(), 900);
  });

  // ---- layout: the sheet fits the window above the tray; two fingers zoom and turn it ----

  const sheetLink = `${location.origin}${location.pathname}`;
  setupInfo(sheetLink);
  (document.getElementById("info-projector") as HTMLAnchorElement).href = `${sheetLink}?projector`;
  if (projector) {
    document.getElementById("join-qr")!.append(qrSvg(sheetLink));
    document.getElementById("join-link")!.textContent = sheetLink.replace(/^https?:\/\//, "");
    document.getElementById("join")!.hidden = false;
  }
  function showLook(): void {
    document.getElementById("info-sheet")!.textContent = `This sheet: ${PAPERS[paperIdx].name} paper, ${PALETTES[paletteIdx].name} colours.`;
  }
  showLook();

  const fitBtn = document.getElementById("fit") as HTMLButtonElement;
  let dpr = 1;
  let vw = 0, vh = 0;
  /** the sheet fitted into the window, upright */
  let fit: View = { k: 1, angle: 0, tx: 0, ty: 0 };
  /** what this painter sees: the fit, or their own zoom and turn */
  let view: View = fit;
  let fitted = true;

  function layout(): void {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    // The canvas's own box, not the window: on iPad Safari the two can differ, and
    // then the picture would be stretched against where the pencil really is.
    vw = canvas.clientWidth || window.innerWidth;
    vh = canvas.clientHeight || window.innerHeight;
    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);
    const margin = vw < 640 ? 6 : 18;
    const trayH = tray.offsetHeight + (vw < 640 ? 10 : 24);
    const top = margin + (vw < 640 ? 0 : 22); // room for the status pill
    // The projector view keeps the right edge for the join card, when there is room.
    const side = projector && vw >= 900 ? 220 + 24 : 0;
    const availW = vw - margin * 2 - side, availH = vh - top - trayH;
    fit = { k: Math.min(availW / SHEET_W, availH / SHEET_H), angle: 0, tx: margin + availW / 2, ty: top + availH / 2 };
    setView(fitted ? fit : keepOnScreen(view, vw, vh));
  }

  function setView(v: View): void {
    fitted = isFitted(v, fit);
    view = fitted ? fit : v;
    fitBtn.hidden = fitted;
    updateCursorSize();
  }

  fitBtn.addEventListener("click", () => setView(fit));

  const toSheet = (cx: number, cy: number) => viewToSheet(view, cx, cy);
  const toScreen = (x: number, y: number) => viewToScreen(view, x, y);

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
  const toolButtons = {} as Record<Tool, HTMLButtonElement>;
  (Object.keys(ICONS) as Tool[]).forEach((t) => {
    const b = (toolButtons[t] = radioButton(toolsEl, "tool", ICONS[t].label, t === state.tool, () => {
      state.tool = t;
      showSize();
    }));
    b.innerHTML = ICONS[t].svg;
  });

  // ---- your colours: the sheet's to start with, then whatever you pick (your tray only) ----

  const COLOURS_KEY = `puddle-colours:${slug}`;
  const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((i) => b.includes(i));
  let myPigments: number[] | null = (() => {
    try {
      const v: unknown = JSON.parse(sessionStorage.getItem(COLOURS_KEY) ?? "null");
      if (Array.isArray(v) && v.length && v.every((i) => Number.isInteger(i) && PIGMENTS[i])) return [...new Set(v as number[])];
    } catch {
      /* nothing kept */
    }
    return null;
  })();
  const trayPigments = (): number[] => myPigments ?? PALETTES[paletteIdx].pigments;

  function setMyPigments(p: number[] | null): void {
    // Picking exactly the sheet's colours means following the sheet again.
    myPigments = p && !sameSet(p, PALETTES[paletteIdx].pigments) ? p : null;
    if (myPigments) sessionStorage.setItem(COLOURS_KEY, JSON.stringify(myPigments));
    else sessionStorage.removeItem(COLOURS_KEY);
    showSwatches();
    showColourPicker();
  }

  const swatchesEl = document.getElementById("swatches")!;
  function showSwatches(): void {
    const pigments = trayPigments();
    if (!pigments.includes(state.pigment)) state.pigment = startPigment(pigments);
    swatchesEl.replaceChildren();
    for (const i of pigments) {
      const b = radioButton(swatchesEl, "swatch", PIGMENTS[i].name, i === state.pigment, () => {
        state.pigment = i;
        // Water and salt carry no colour: picking one means "paint with it".
        if (state.tool === "water" || state.tool === "salt") toolButtons.wash.click();
      });
      b.style.background = swatchCss(i);
    }
  }
  showSwatches();

  const pigmentPick = document.getElementById("pigment-pick")!;
  const setPick = document.getElementById("set-pick")!;
  const coloursReset = document.getElementById("colours-reset") as HTMLButtonElement;
  PIGMENTS.forEach((p, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pigment-chip";
    const dot = document.createElement("i");
    dot.style.background = swatchCss(i);
    const label = document.createElement("span");
    label.textContent = p.name;
    b.append(dot, label);
    b.addEventListener("click", () => {
      const cur = trayPigments();
      if (cur.includes(i)) {
        if (cur.length === 1) return; // something to paint with stays
        setMyPigments(cur.filter((k) => k !== i));
      } else {
        state.pigment = i; // a colour just added is the one you want next
        setMyPigments([...cur, i]);
        if (state.tool === "water" || state.tool === "salt") toolButtons.wash.click();
      }
    });
    pigmentPick.append(b);
  });
  PALETTES.forEach((p) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "palette-chip";
    b.setAttribute("role", "radio");
    b.title = p.name[0].toUpperCase() + p.name.slice(1);
    b.setAttribute("aria-label", b.title);
    for (const k of p.pigments) {
      const dot = document.createElement("i");
      dot.style.background = swatchCss(k);
      b.append(dot);
    }
    b.addEventListener("click", () => setMyPigments([...p.pigments]));
    setPick.append(b);
  });
  coloursReset.addEventListener("click", () => setMyPigments(null));
  function showColourPicker(): void {
    const cur = trayPigments();
    pigmentPick.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-pressed", String(cur.includes(i))));
    setPick.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-checked", String(sameSet(cur, PALETTES[i].pigments))));
    coloursReset.hidden = myPigments === null;
  }
  showColourPicker();

  /** A small menu above the tray, opened by `btn`. */
  function popover(btn: HTMLButtonElement, menu: HTMLElement): (open?: boolean) => void {
    const toggle = (open = menu.hidden) => {
      menu.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      if (!open) return;
      const r = btn.getBoundingClientRect();
      menu.style.bottom = `${window.innerHeight - tray.getBoundingClientRect().top + 8}px`;
      const w = menu.offsetWidth;
      menu.style.left = `${Math.min(Math.max(8, r.left + r.width / 2 - w / 2), window.innerWidth - w - 8)}px`;
    };
    btn.addEventListener("click", () => toggle());
    document.addEventListener("pointerdown", (e) => {
      if (!menu.hidden && !menu.contains(e.target as Node) && !btn.contains(e.target as Node)) toggle(false);
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !menu.hidden) toggle(false);
    });
    return toggle;
  }
  popover(document.getElementById("colours-btn") as HTMLButtonElement, document.getElementById("colours-menu")!);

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

  /** the finished painting, kept while the time-lapse replays it */
  let finalPng: Blob | null = null;
  async function savePng(): Promise<void> {
    const blob = finalPng ?? (await engine.toPng());
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `puddle-${slug}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  const stamp = () => new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-");
  async function savePostcard(): Promise<void> {
    try {
      const painting = finalPng ?? (await engine.toPng());
      const card = await makePostcard(painting, {
        slug,
        names: painterNames(),
        date: new Date(),
        logoUrl: `${import.meta.env.BASE_URL}logo-mark.webp`,
        home: `${location.host}${import.meta.env.BASE_URL}`.replace(/\/$/, ""),
      });
      download(card, `puddle-${slug}-postcard-${stamp()}.png`);
    } catch (e) {
      console.warn("Puddle: postcard failed", e);
      toast("Sorry, the postcard didn't work in this browser.");
    }
  }
  const toggleSave = popover(document.getElementById("save") as HTMLButtonElement, document.getElementById("save-menu")!);
  document.getElementById("save-png")!.addEventListener("click", () => {
    toggleSave(false);
    savePng();
  });
  document.getElementById("save-card")!.addEventListener("click", () => {
    toggleSave(false);
    savePostcard();
  });
  document.getElementById("notice-save")!.addEventListener("click", savePng);
  document.getElementById("notice-card")!.addEventListener("click", savePostcard);

  // ---- other painters ----

  const peers = new Map<number, { peer: Peer; el: HTMLDivElement; x: number; y: number; seen: number }>();
  /** every painter seen on this sheet, by id, and who of them painted: for the postcard */
  const everyone = new Map<number, string>();
  const painted = new Set<number>();
  function painterNames(): string[] {
    const ids = painted.size ? [...painted] : [...everyone.keys()];
    // A reconnect brings a new id under the same name: list each name once.
    return [...new Set(ids.map((id) => everyone.get(id)).filter((n): n is string => !!n))];
  }
  const remote = new RemoteStrokes(engine);

  /** History waiting to be replayed on the next frames. */
  let history: StampedChunk[] = [];
  let historyUntil = 0;
  /** the welcome announced a snapshot that hasn't been loaded yet */
  let snapshotPending = false;
  /** history replayed, but the sheet hasn't been brought up to the present yet */
  let replayOpen = false;
  /** this browser keeps the sheet's snapshot up to date for late joiners */
  let isKeeper = false;
  let lastSnapshotAt = 0;
  let sheetChanged = false;
  let snapshotBusy = false;
  let boardTimeAtWelcome = 0;
  let welcomedAt = 0;
  /** board time up to which the sheet has been simulated during replay */
  let replayClock = 0;
  /** the sheet has caught up once; later reconnects just add what was missed */
  let live = false;
  let expiresAt = 0;
  let status: Status = "connecting";

  function peerColor(id: number): string {
    return `hsl(${(id * 137) % 360} 55% 55%)`;
  }

  /** A name from the network, cleaned once more here: the page doesn't rely on the server alone. */
  const safeName = (raw: unknown) => cleanName(raw) || "painter";

  function addPeer(from: Peer): void {
    const peer: Peer = { id: Number(from.id) | 0, name: safeName(from.name) };
    if (peers.has(peer.id)) return;
    const el = document.createElement("div");
    el.className = "peer";
    el.style.opacity = "0";
    const dot = document.createElement("i");
    dot.style.background = peerColor(peer.id);
    const name = document.createElement("span");
    name.textContent = peer.name; // plain text, never HTML
    el.append(dot, name);
    cursorsEl.appendChild(el);
    peers.set(peer.id, { peer, el, x: 0, y: 0, seen: 0 });
    everyone.set(peer.id, peer.name);
    showStatus();
  }

  function removePeer(id: number): void {
    peers.get(id)?.el.remove();
    peers.delete(id);
    showStatus();
  }

  // ---- the "N painting" pill opens a list of everyone's names ----

  function showPainters(): void {
    if (paintersEl.hidden) return;
    const row = (id: number, name: string, you: boolean) => {
      const li = document.createElement("li");
      const dot = document.createElement("i");
      dot.style.background = peerColor(id);
      const label = document.createElement("span");
      label.textContent = name; // plain text, never HTML
      li.append(dot, label);
      if (you) {
        const tag = document.createElement("span");
        tag.className = "you";
        tag.textContent = "(you)";
        li.append(tag);
      } else if (isHost) {
        // The host can take someone off the sheet: two clicks, like Clear.
        const armed = armedRemove?.id === id && performance.now() < armedRemove.until;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = armed ? "remove armed" : "remove";
        rm.textContent = armed ? "Really remove?" : "Remove";
        rm.title = `Take ${name} off this sheet; they can't come back to it`;
        rm.addEventListener("click", () => {
          if (armedRemove?.id !== id || performance.now() >= armedRemove.until) {
            armedRemove = { id, until: performance.now() + 3000 };
            setTimeout(showPainters, 3050);
          } else {
            armedRemove = null;
            socket.sendControl({ type: "remove", id });
            toast(`${name} is off the sheet.`);
          }
          showPainters();
        });
        li.append(rm);
      }
      return li;
    };
    const others = [...peers.values()].map((p) => row(p.peer.id, p.peer.name, false));
    paintersEl.replaceChildren(...(projector ? others : [row(myId, myName, true), ...others]));
  }

  let armedRemove: { id: number; until: number } | null = null;

  function togglePainters(open = paintersEl.hidden): void {
    paintersEl.hidden = !open;
    statusEl.setAttribute("aria-expanded", String(open));
    showPainters();
  }

  statusEl.addEventListener("click", () => togglePainters());
  document.addEventListener("pointerdown", (e) => {
    if (!paintersEl.hidden && !paintersEl.contains(e.target as Node) && !statusEl.contains(e.target as Node)) togglePainters(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !paintersEl.hidden) togglePainters(false);
  });

  function showStatus(): void {
    statusEl.classList.toggle("offline", status === "offline");
    statusEl.disabled = status !== "open";
    if (status !== "open" && !paintersEl.hidden) togglePainters(false);
    showPainters();
    if (status === "connecting") statusEl.textContent = "Connecting…";
    else if (status === "open" && catchingUp()) statusEl.textContent = "Fetching the painting…";
    else if (status === "offline") statusEl.textContent = "Offline, reconnecting…";
    else if (status === "closed") statusEl.textContent = "";
    else {
      const n = peers.size + (projector ? 0 : 1);
      const who = projector ? (n ? `${n} painting` : "Nobody painting yet") : n === 1 ? "Just you" : `${n} painting`;
      const left = expiresAt - Date.now();
      statusEl.textContent = left > 0 ? `${who} · dries in ${formatLeft(left)}` : who;
    }
  }

  function showNotice(text: string, card = false): void {
    document.getElementById("notice-text")!.textContent = text;
    const el = document.getElementById("notice")!;
    el.classList.toggle("card", card);
    el.hidden = false;
  }

  // ---- host: whoever opened the sheet first; that window keeps the key ----
  // Per window (sessionStorage), not per browser: a second window on the same
  // computer is another painter, not a second host. A reload keeps the key.

  const HOST_KEY = `puddle-host:${slug}`;
  function hostSecret(): string {
    let secret = sessionStorage.getItem(HOST_KEY);
    if (!secret) {
      const bytes = crypto.getRandomValues(new Uint8Array(32));
      secret = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
      sessionStorage.setItem(HOST_KEY, secret);
    }
    return secret;
  }

  const hostTools = document.getElementById("host-tools")!;
  const clearBtn = document.getElementById("clear") as HTMLButtonElement;
  let isHost = false;
  /** seq of the last clear this sheet has applied */
  let knownClearSeq = 0;
  let disarm = 0;

  clearBtn.addEventListener("click", () => {
    if (!clearBtn.classList.contains("armed")) {
      clearBtn.classList.add("armed");
      clearBtn.textContent = "Really clear it for everyone?";
      clearTimeout(disarm);
      disarm = window.setTimeout(() => {
        clearBtn.classList.remove("armed");
        clearBtn.textContent = "Clear the sheet";
      }, 3000);
      return;
    }
    clearTimeout(disarm);
    clearBtn.classList.remove("armed");
    clearBtn.textContent = "Clear the sheet";
    socket.sendControl({ type: "clear" });
    toggleHostMenu(false);
  });

  function clearSheet(seq: number): void {
    knownClearSeq = seq;
    engine.clear();
    remote.reset();
    history = history.filter((c) => c.seq > seq);
    recording = emptyRecording();
  }

  let toastTimer = 0;
  function toast(text: string): void {
    const el = document.getElementById("toast")!;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (el.hidden = true), 3500);
  }

  // ---- host: a prompt, the hair dryer ----

  const hostBtn = document.getElementById("host-btn") as HTMLButtonElement;
  const hostMenu = document.getElementById("host-menu")!;
  function toggleHostMenu(open = hostMenu.hidden): void {
    hostMenu.hidden = !open;
    hostBtn.setAttribute("aria-expanded", String(open));
    if (!open) return;
    // Above the tray, its right edge under the Host button's.
    const r = hostBtn.getBoundingClientRect();
    hostMenu.style.bottom = `${window.innerHeight - tray.getBoundingClientRect().top + 8}px`;
    hostMenu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  }
  hostBtn.addEventListener("click", () => toggleHostMenu());
  document.addEventListener("pointerdown", (e) => {
    if (!hostMenu.hidden && !hostMenu.contains(e.target as Node) && !hostBtn.contains(e.target as Node)) toggleHostMenu(false);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !hostMenu.hidden) toggleHostMenu(false);
  });
  // The host's pickers for paper and colours; the server tells everyone (the host too).
  const paperPick = document.getElementById("paper-pick")!;
  const palettePick = document.getElementById("palette-pick")!;
  PAPERS.forEach((p, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "paper-chip";
    b.setAttribute("role", "radio");
    b.textContent = p.name[0].toUpperCase() + p.name.slice(1);
    b.style.background = `rgb(${p.color.map((v) => Math.round(linearToSrgb(v) * 255)).join(", ")})`;
    b.addEventListener("click", () => socket.sendControl({ type: "look", paper: i }));
    paperPick.append(b);
  });
  PALETTES.forEach((p, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "palette-chip";
    b.setAttribute("role", "radio");
    b.title = p.name[0].toUpperCase() + p.name.slice(1);
    b.setAttribute("aria-label", b.title);
    for (const k of p.pigments) {
      const dot = document.createElement("i");
      dot.style.background = swatchCss(k);
      b.append(dot);
    }
    b.addEventListener("click", () => socket.sendControl({ type: "look", palette: i }));
    palettePick.append(b);
  });
  function showPickers(): void {
    paperPick.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-checked", String(i === paperIdx)));
    palettePick.querySelectorAll("button").forEach((b, i) => b.setAttribute("aria-checked", String(i === paletteIdx)));
  }
  showPickers();

  /** The sheet's paper and colours, from the server. */
  function applyLook(paper: number, palette: number): void {
    if (!Number.isInteger(paper) || !Number.isInteger(palette) || !PAPERS[paper] || !PALETTES[palette]) return;
    if (paper !== paperIdx) {
      paperIdx = paper;
      engine.setPaper(PAPERS[paper]);
      shownOnce = false; // show the new paper even while catching up
    }
    if (palette !== paletteIdx) {
      paletteIdx = palette;
      showSwatches();
    }
    showLook();
    showPickers();
  }

  for (const [id, type] of [
    ["prompt-btn", "prompt"],
    ["dry-btn", "dry"],
  ] as const) {
    document.getElementById(id)!.addEventListener("click", () => {
      socket.sendControl({ type });
      toggleHostMenu(false);
    });
  }

  // ---- host: pause painting for everyone else (a talk, a moment of attention) ----

  let paused = false;
  const pausedEl = document.getElementById("paused")!;
  const pauseBtn = document.getElementById("pause-btn") as HTMLButtonElement;
  function showPaused(): void {
    document.body.classList.toggle("paused-out", paused && !isHost && !projector);
    pausedEl.hidden = !paused || projector || dried;
    pausedEl.textContent = isHost ? "Painting is paused for everyone but you" : "The host has paused painting for a moment";
    pauseBtn.textContent = paused ? "Let everyone paint again" : "Pause painting for everyone else";
  }
  // ---- host: finish the sheet now: it dries for everyone, the time-lapse plays, the host gets the video ----

  const finishBtn = document.getElementById("finish-btn") as HTMLButtonElement;
  const FINISH_TEXT = finishBtn.textContent!;
  let finishDisarm = 0;
  /** this window finished the sheet: record the time-lapse as it plays */
  let finishing = false;
  finishBtn.addEventListener("click", () => {
    if (!finishBtn.classList.contains("armed")) {
      finishBtn.classList.add("armed");
      finishBtn.textContent = "Really end the sheet for everyone?";
      clearTimeout(finishDisarm);
      finishDisarm = window.setTimeout(() => {
        finishBtn.classList.remove("armed");
        finishBtn.textContent = FINISH_TEXT;
      }, 3000);
      return;
    }
    clearTimeout(finishDisarm);
    finishBtn.classList.remove("armed");
    finishBtn.textContent = FINISH_TEXT;
    finishing = true;
    socket.sendControl({ type: "finish" });
    toggleHostMenu(false);
  });

  pauseBtn.addEventListener("click", () => {
    socket.sendControl({ type: "pause", on: !paused });
    toggleHostMenu(false);
  });

  const promptEl = document.getElementById("prompt")!;
  let promptTimer = 0;
  let promptShown = "";
  function showPrompt(text: string): void {
    promptShown = text;
    document.getElementById("prompt-text")!.textContent = text;
    promptEl.hidden = false;
    clearTimeout(promptTimer);
    promptTimer = window.setTimeout(() => (promptEl.hidden = true), PROMPT_SHOW_MS);
  }
  promptEl.addEventListener("click", () => (promptEl.hidden = true));

  /** The hair dryer runs until then. */
  let dryerUntil = 0;

  // ---- waving: right-click, or a two-finger tap ----

  let lastWave = 0;
  function wave(cx: number, cy: number): void {
    if (projector) return;
    const pt = toSheet(cx, cy);
    if (pt.x < 0 || pt.y < 0 || pt.x > SHEET_W || pt.y > SHEET_H || status !== "open") return;
    const now = performance.now();
    if (now - lastWave < 600) return;
    lastWave = now;
    socket.sendControl({ type: "wave", x: Math.round(pt.x), y: Math.round(pt.y) });
    showWave(myId, pt.x, pt.y);
  }

  function showWave(id: number, x: number, y: number): void {
    const s = toScreen(x, y);
    const el = document.createElement("div");
    el.className = "wave";
    el.style.left = `${s.x}px`;
    el.style.top = `${s.y}px`;
    el.style.setProperty("--c", peerColor(id));
    const name = peers.get(id)?.peer.name;
    if (name) {
      const label = document.createElement("span");
      label.textContent = `${name} waves`; // plain text, never HTML
      el.append(label);
    }
    cursorsEl.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  // ---- this sheet on the start page: remembered in this browser only, with a small picture ----

  let thumbStale = false;
  let thumbBusy: Promise<void> | null = null;
  let lastThumbAt = -Infinity;
  let lastChangeAt = 0;
  function saveThumb(): Promise<void> {
    if (dried || catchingUp()) return Promise.resolve();
    thumbBusy ??= (async () => {
      // The first picture (just joined) doesn't hold back the first real one.
      lastThumbAt = thumbStale ? performance.now() : -Infinity;
      thumbStale = false;
      try {
        const bmp = await createImageBitmap(await engine.toPng());
        const c = document.createElement("canvas");
        c.width = THUMB_W;
        c.height = Math.round((THUMB_W * SHEET_H) / SHEET_W);
        const ctx = c.getContext("2d")!;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(bmp, 0, 0, c.width, c.height);
        bmp.close();
        if (!dried) rememberSheet(slug, { thumb: c.toDataURL("image/jpeg", 0.78) });
      } catch (e) {
        console.warn("Puddle: no preview for the start page", e);
      }
    })().finally(() => (thumbBusy = null));
    return thumbBusy;
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && thumbStale) saveThumb();
  });

  // The logo goes back to the start page, after asking once.
  const logoBtn = document.getElementById("logo-btn") as HTMLButtonElement;
  const leaveEl = document.getElementById("leave")!;
  const askLeave = (open: boolean) => {
    leaveEl.hidden = !open;
    logoBtn.setAttribute("aria-expanded", String(open));
    if (open) (document.getElementById("leave-yes") as HTMLButtonElement).focus();
  };
  logoBtn.addEventListener("click", () => askLeave(Boolean(leaveEl.hidden)));
  document.getElementById("leave-no")!.addEventListener("click", () => askLeave(false));
  document.getElementById("leave-yes")!.addEventListener("click", async () => {
    // Take the latest picture along, but don't keep anyone waiting for it.
    await Promise.race([saveThumb(), new Promise((r) => setTimeout(r, 1500))]);
    location.assign(import.meta.env.BASE_URL);
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !leaveEl.hidden) askLeave(false);
  });
  // A tap outside the question closes it, and doesn't paint.
  window.addEventListener(
    "pointerdown",
    (e) => {
      if (leaveEl.hidden) return;
      const t = e.target as Node;
      if (leaveEl.contains(t) || logoBtn.contains(t)) return;
      e.preventDefault();
      e.stopPropagation();
      askLeave(false);
    },
    { capture: true },
  );

  // ---- when the sheet dries up: a time-lapse of how the painting came together ----

  /** What the time-lapse replays: the picture it starts from, then every stroke since. */
  type Recording = {
    base: SnapshotFrame | null;
    chunks: StampedChunk[];
    points: number;
    /** the host's hair dryer, by board time */
    events: { time: number; type: "dry" }[];
  };
  const emptyRecording = (base: SnapshotFrame | null = null): Recording => ({ base, chunks: [], points: 0, events: [] });
  let recording = emptyRecording();
  const boardNow = () => boardTimeAtWelcome + (performance.now() - welcomedAt);
  function record(c: StampedChunk): void {
    painted.add(c.clientId);
    if (recording.points > TIMELAPSE_MAX_POINTS) return; // too long a story: no time-lapse
    recording.chunks.push(c);
    recording.points += c.points.length;
  }
  /** Our own strokes, as the others received them. */
  function recordOwn(msg: Uint8Array): void {
    const c = decodeStroke(msg);
    if (c) record({ ...c, seq: 0, clientId: myId, time: boardNow() });
  }

  let dried = false;
  let lapse: {
    /** strokes, and the host's hair dryer, in order */
    chunks: (StampedChunk | { time: number; type: "dry" })[];
    /** when each chunk plays, ms into the time-lapse before speeding up */
    at: number[];
    /** the paint dries at once before this chunk */
    dryFirst: boolean[];
    i: number;
    start: number;
    rate: number;
    strokes: RemoteStrokes;
  } | null = null;
  const replayBtn = document.getElementById("notice-replay") as HTMLButtonElement;
  replayBtn.addEventListener("click", () => startTimelapse());
  const videoBtn = document.getElementById("notice-video") as HTMLButtonElement;
  const videoFmt = videoFormat();
  videoBtn.addEventListener("click", () => saveVideo());

  /** Records the time-lapse while it plays again, then hands over the video. */
  let recorder: SheetRecorder | null = null;
  let lapseEndedAt = 0;
  /** The video starts on the empty sheet for this long, and holds the painting at the end for this long. */
  const VIDEO_LEAD_MS = 600;
  const VIDEO_HOLD_MS = 2500;
  /** The sheet's part of the canvas, device pixels (the view is fitted and upright while recording). */
  const sheetRect = () => {
    const w = SHEET_W * view.k * dpr, h = SHEET_H * view.k * dpr;
    return { x: view.tx * dpr - w / 2, y: view.ty * dpr - h / 2, w, h };
  };
  async function saveVideo(): Promise<void> {
    if (!videoFmt || lapse || recorder) return;
    setView(fit);
    const r = sheetRect();
    const scale = Math.min(1, 1600 / r.w);
    try {
      recorder = new SheetRecorder(r.w * scale, r.h * scale, `${slug} · Puddle`, videoFmt);
    } catch (e) {
      console.warn("Puddle: can't record video here", e);
      toast("Sorry, this browser can't record the video.");
      return;
    }
    await startTimelapse("Recording the time-lapse video…", VIDEO_LEAD_MS);
  }
  function recordFrame(now: number): void {
    if (!recorder) return;
    const r = sheetRect();
    recorder.draw(canvas, r.x, r.y, r.w, r.h);
    if (lapse || now - lapseEndedAt < VIDEO_HOLD_MS) return;
    const done = recorder;
    recorder = null;
    done
      .stop()
      .then((blob) => download(blob, `puddle-${slug}-timelapse-${stamp()}.${done.ext}`))
      .catch((e) => console.warn("Puddle: video failed", e))
      .finally(() => {
        document.getElementById("notice-text")!.textContent = driedText;
        replayBtn.hidden = videoBtn.hidden = false;
      });
  }

  /** what the card says once the time-lapse is over */
  let driedText = "This sheet has dried up.";
  async function onDried(byHost = false): Promise<void> {
    if (dried) return;
    dried = true;
    forgetSheet(slug); // nothing to go back to
    tray.style.visibility = "hidden"; // nothing left to paint with
    showPaused();
    for (const id of [...strokes.keys()]) endStroke(id);
    promptEl.hidden = true;
    finalPng = await engine.toPng().catch(() => null);
    const why = (driedText = byHost ? "The host finished the sheet." : "This sheet has dried up.");
    if (recording.points > TIMELAPSE_MAX_POINTS || !recording.chunks.length || catchingUp()) {
      showNotice(why, true);
      return;
    }
    // The host who finished it takes the video home from this first showing.
    if (finishing && isHost && videoFmt) await saveVideo();
    else await startTimelapse(`${why} Here is how the painting came together…`);
  }

  async function startTimelapse(text = "This sheet has dried up. Here is how the painting came together…", lead = 0): Promise<void> {
    if (lapse) return;
    replayBtn.hidden = videoBtn.hidden = true;
    showNotice(text, true);
    const chunks = [...recording.chunks, ...recording.events].sort((a, b) => a.time - b.time);
    const at: number[] = [];
    const dryFirst: boolean[] = [];
    let t = 0;
    chunks.forEach((c, i) => {
      const gap = i ? c.time - chunks[i - 1].time : 0;
      // Long pauses shrink to a beat; the paint dries over them as it did.
      t += Math.min(gap, 1200);
      at.push(t);
      dryFirst.push(gap > REPLAY_REAL_GAP_S * 1000);
    });
    engine.clear();
    remote.reset();
    if (recording.base) await engine.loadSnapshot(recording.base).catch(() => {});
    lapse = { chunks, at, dryFirst, i: 0, start: performance.now() + lead, rate: Math.max(1, t / TIMELAPSE_MS), strokes: new RemoteStrokes(engine) };
  }

  function playTimelapse(now: number): void {
    if (!lapse) return;
    const t = (now - lapse.start) * lapse.rate;
    if (t < 0) return;
    const t0 = performance.now();
    while (lapse.i < lapse.chunks.length && lapse.at[lapse.i] <= t && performance.now() - t0 < REPLAY_BUDGET_MS) {
      if (lapse.dryFirst[lapse.i]) engine.fastDry();
      const c = lapse.chunks[lapse.i++];
      if (!("type" in c)) lapse.strokes.replay(c);
      else dryerUntil = now + DRYER_MS / Math.min(lapse.rate, 3);
    }
    // Done once everything has played and the hair dryer is off.
    if (lapse.i < lapse.chunks.length || now < dryerUntil) return;
    lapse = null;
    lapseEndedAt = now;
    engine.fastDry();
    if (recorder) return; // recordFrame finishes up
    document.getElementById("notice-text")!.textContent = driedText;
    replayBtn.hidden = false;
    videoBtn.hidden = !videoFmt;
  }

  // ---- your own name: chosen once, remembered for every sheet ----

  const NAME_KEY = "puddle-name";
  const meInput = document.getElementById("me") as HTMLInputElement;
  const meChip = document.getElementById("me-chip") as HTMLLabelElement;
  meChip.hidden = true;
  let myId = 0;
  let myName = "";

  function showMe(name: string): void {
    myName = name;
    if (!projector) everyone.set(myId, name);
    if (document.activeElement !== meInput) meInput.value = name;
    meInput.style.width = `${Math.max(4, [...meInput.value].length + 1)}ch`;
    (document.getElementById("me-dot") as HTMLElement).style.background = peerColor(myId);
    meChip.hidden = false;
  }

  function commitName(): void {
    const name = cleanName(meInput.value);
    if (!name || name === myName) {
      meInput.value = myName;
      showMe(myName);
      return;
    }
    localStorage.setItem(NAME_KEY, name);
    socket.name = name;
    socket.sendControl({ type: "rename", name });
  }

  // Only letters, digits and spaces make it into the field, so what you type is what others see.
  meInput.addEventListener("input", () => {
    const clean = filterNameInput(meInput.value);
    if (clean !== meInput.value) {
      const pos = Math.min(clean.length, meInput.selectionStart ?? clean.length);
      meInput.value = clean;
      meInput.setSelectionRange(pos, pos);
    }
    meInput.style.width = `${Math.max(4, [...meInput.value].length + 1)}ch`;
  });
  meInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") meInput.blur();
    if (e.key === "Escape") {
      meInput.value = myName;
      meInput.blur();
    }
    e.stopPropagation();
  });
  meInput.addEventListener("blur", commitName);

  const socket = new BoardSocket(serverBase(), slug, projector ? "" : (localStorage.getItem(NAME_KEY) ?? ""), !!gl, {
    control(msg: ServerControl) {
      switch (msg.type) {
        case "welcome":
          for (const id of [...peers.keys()]) removePeer(id);
          msg.peers.forEach(addPeer);
          myId = Number(msg.you.id) | 0;
          showMe(safeName(msg.you.name));
          isHost = false;
          hostTools.hidden = true;
          toggleHostMenu(false);
          if (!projector) socket.sendControl({ type: "host", secret: hostSecret() });
          paused = !!msg.paused;
          showPaused();
          if (msg.clearSeq > knownClearSeq) clearSheet(msg.clearSeq);
          if (msg.snapshot !== undefined) {
            // The sheet will be replaced by the snapshot; anything older is moot.
            snapshotPending = true;
            history = [];
            remote.reset();
            knownClearSeq = msg.clearSeq;
          }
          historyUntil = msg.seq;
          replayOpen = true;
          // Already live: this sheet kept drying while we were offline, so missed strokes go on as they are.
          if (live && msg.snapshot === undefined) replayClock = Infinity;
          boardTimeAtWelcome = msg.boardTime;
          welcomedAt = performance.now();
          if (msg.prompt && msg.prompt !== promptShown) showPrompt(msg.prompt);
          applyLook(msg.paper, msg.palette);
          expiresAt = msg.expiresAt;
          rememberSheet(slug, { expiresAt });
          break;
        case "join":
          addPeer(msg.peer);
          break;
        case "leave":
          removePeer(msg.id);
          break;
        case "rename": {
          const name = safeName(msg.name);
          if (msg.id === myId) showMe(name);
          else {
            const p = peers.get(msg.id);
            if (p) {
              p.peer.name = name;
              p.el.querySelector("span")!.textContent = name; // plain text, never HTML
            }
            showPainters();
          }
          break;
        }
        case "expires":
          expiresAt = msg.expiresAt;
          rememberSheet(slug, { expiresAt });
          break;
        case "keeper":
          isKeeper = msg.on;
          // The first picture a little later, then every half minute while the sheet changes.
          lastSnapshotAt = performance.now() - SNAPSHOT_EVERY_MS + 5000;
          sheetChanged = true;
          break;
        case "host":
          isHost = true;
          hostTools.hidden = false;
          layout();
          showPaused();
          break;
        case "pause":
          paused = msg.on;
          showPaused();
          if (!projector) toast(isHost ? (paused ? "Painting paused for everyone else." : "Everyone can paint again.") : paused ? "The host paused painting." : "Painting again!");
          break;
        case "removed":
          tray.style.visibility = "hidden";
          for (const id of [...strokes.keys()]) endStroke(id);
          showNotice("The host took you off this sheet.");
          break;
        case "clear":
          clearSheet(msg.clearSeq);
          toast(isHost ? "Sheet cleared for everyone." : "The host cleared the sheet.");
          break;
        case "full":
          showNotice("This sheet already has as many painters as it can take.");
          break;
        case "dried":
          onDried(!!msg.byHost);
          break;
        case "prompt":
          showPrompt(msg.text);
          break;
        case "look": {
          const news = msg.paper !== paperIdx ? `${PAPERS[msg.paper]?.name} paper` : msg.palette !== paletteIdx ? `the ${PALETTES[msg.palette]?.name} colours` : "";
          applyLook(msg.paper, msg.palette);
          const kept = myPigments && news.startsWith("the ") ? " You kept your own." : "";
          if (news && !isHost && !projector) toast(`The host picked ${news}.${kept}`);
          break;
        }
        case "dry":
          dryerUntil = performance.now() + DRYER_MS;
          recording.events.push({ time: boardNow(), type: "dry" });
          toast(isHost ? "Hair dryer on." : "The host is drying the sheet.");
          break;
        case "wave":
          showWave(msg.id, msg.x, msg.y);
          break;
      }
      showStatus();
    },
    stroke(c) {
      sheetChanged = true;
      thumbStale = true;
      lastChangeAt = performance.now();
      record(c);
      if (c.seq <= historyUntil) history.push(c);
      else remote.receive(c, performance.now());
    },
    snapshot(s: SnapshotFrame) {
      // The time-lapse starts from this picture.
      recording = emptyRecording(s);
      engine
        .loadSnapshot(s)
        .catch((e) => console.warn("Puddle: snapshot unreadable, painting from the strokes we have", e))
        .finally(() => {
          snapshotPending = false;
          replayClock = 0;
          showStatus();
        });
    },
    cursor(c) {
      const p = peers.get(c.clientId);
      if (!p) return;
      p.x = c.x;
      p.y = c.y;
      p.seen = performance.now();
    },
    status(s, detail) {
      status = s;
      if (s === "closed" && detail === "dried") onDried();
      showStatus();
    },
  }, projector);

  /** True until the sheet shows what the others see: snapshot loaded and history painted. */
  function catchingUp(): boolean {
    return snapshotPending || history.length > 0 || replayOpen;
  }

  /** Let the sheet dry from the replay clock up to board time t: short pauses for real, long ones at once. */
  function dryUntil(t: number): void {
    const gap = (t - replayClock) / 1000;
    if (gap > REPLAY_REAL_GAP_S) engine.fastDry();
    else for (let i = Math.round(gap / engine.stepSeconds); i > 0; i--) engine.step();
    replayClock = Math.max(replayClock, t);
  }

  /** Paint the history a little each frame, so the page keeps responding. */
  function replayHistory(): void {
    if (snapshotPending || (!history.length && !replayOpen)) return;
    const t0 = performance.now();
    while (history.length && performance.now() - t0 < REPLAY_BUDGET_MS) {
      const c = history.shift()!;
      dryUntil(c.time);
      remote.replay(c);
    }
    if (history.length) return;
    // Bring the sheet up to the present.
    dryUntil(boardTimeAtWelcome + (performance.now() - welcomedAt));
    replayOpen = false;
    live = true;
    showStatus();
    saveThumb(); // the start page shows this sheet as it is now
  }

  /** The keeper's job: a fresh picture of the sheet for late joiners, when nothing is half-painted. */
  function maybeSendSnapshot(now: number): void {
    if (!isKeeper || snapshotBusy || !sheetChanged || now - lastSnapshotAt < SNAPSHOT_EVERY_MS) return;
    if (catchingUp() || strokes.size || outgoing.length || remote.busy || !socket.open) return;
    const pic = engine.exportSnapshot();
    if (!pic) return;
    const seq = socket.lastSeq;
    socket.sendControl({ type: "snapshot", seq });
    snapshotBusy = true;
    lastSnapshotAt = now;
    sheetChanged = false;
    pic
      .then((p) => {
        // More than the server takes would cost this painter the connection.
        if (p.image.byteLength <= SNAPSHOT_MAX_BYTES) socket.sendSnapshot(encodeSnapshot(MSG_SNAPSHOT, { seq, ...p }));
      })
      .catch((e) => console.warn("Puddle: snapshot failed", e))
      .finally(() => (snapshotBusy = false));
  }

  // ---- painting ----

  const strokes = new Map<number, { stroke: Stroke; out: OutgoingStroke }>();
  const outgoing: OutgoingStroke[] = [];
  let lastCursorSent = 0;
  let pendingCursor: { x: number; y: number } | null = null;

  function pressureOf(e: PointerEvent): number {
    if (e.pointerType === "pen" && e.pressure > 0) return Math.min(1, e.pressure);
    return 0.5;
  }

  type Live = { stroke: Stroke; out: OutgoingStroke };
  type SheetPt = { x: number; y: number; p: number };

  /** time of the newest sample taken from each pointer */
  const lastSample = new Map<number, number>();

  /**
   * Sheet points of a pointer event, including the ones the browser coalesced.
   * iPad Safari repeats or reorders Apple Pencil samples in that list, so only
   * samples newer than the last one count, and the event itself has the last word.
   */
  function pointsOf(e: PointerEvent): SheetPt[] {
    if (e.type === "pointerdown") lastSample.delete(e.pointerId);
    const coalesced = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    const events: PointerEvent[] = freshSamples(coalesced, lastSample.get(e.pointerId) ?? -Infinity);
    const end = events[events.length - 1];
    if (!end || end.clientX !== e.clientX || end.clientY !== e.clientY) events.push(e);
    lastSample.set(e.pointerId, Math.max(e.timeStamp, ...events.map((ev) => ev.timeStamp)));
    return events.map((ev) => ({ ...toSheet(ev.clientX, ev.clientY), p: pressureOf(ev) }));
  }

  function feed(s: Live, pts: SheetPt[]): void {
    for (const pt of pts) {
      s.out.add(pt.x, pt.y, pt.p);
      const dabs = s.stroke.add(pt);
      if (dabs.length) engine.stamp(s.stroke.stampFor(dabs));
    }
  }

  const onSheet = (pt: Pt) => pt.x >= -20 && pt.y >= -20 && pt.x <= SHEET_W + 20 && pt.y <= SHEET_H + 20;

  let pausedNudge = 0;
  function beginStroke(pointerId: number, pts: SheetPt[]): void {
    if (paused && !isHost) {
      if (performance.now() - pausedNudge > 4000) toast("The host has paused painting for a moment.");
      pausedNudge = performance.now();
      return;
    }
    const out = new OutgoingStroke(state.tool, state.pigment, currentSize());
    remote.mine.add(out.id);
    outgoing.push(out);
    const s = { stroke: new Stroke(state.tool, currentSize(), singlePigment(state.pigment)), out };
    strokes.set(pointerId, s);
    feed(s, pts);
  }

  function endStroke(pointerId: number): void {
    lastSample.delete(pointerId);
    strokes.get(pointerId)?.out.end();
    strokes.delete(pointerId);
  }

  // ---- touch: one finger paints, two fingers zoom, turn and move the sheet ----

  /** fingers on the screen, CSS pixels */
  const touches = new Map<number, Pt>();
  /** a finger that just landed: it paints once it moves or stays, unless a second finger joins first */
  let pendingTouch: { id: number; start: Pt; at: number; pts: SheetPt[] } | null = null;
  let gesture: { a: number; b: number; a0: Pt; b0: Pt; start: View; at: number } | null = null;
  /** after a pinch, the finger left on the screen doesn't paint until all fingers are up */
  let gestureLock = false;

  function commitPending(): void {
    if (!pendingTouch) return;
    beginStroke(pendingTouch.id, pendingTouch.pts);
    pendingTouch = null;
  }

  function startGesture(): void {
    pendingTouch = null;
    // A stroke the first finger already started ends here.
    for (const id of touches.keys()) endStroke(id);
    const [a, b] = [...touches.keys()];
    gesture = { a, b, a0: { ...touches.get(a)! }, b0: { ...touches.get(b)! }, start: view, at: performance.now() };
  }

  canvas.addEventListener("pointerdown", (e) => {
    // Until the painting has arrived, a stroke would be painted over by it.
    if (catchingUp() || dried || projector) return;
    // Only the main button paints; the right one waves (contextmenu).
    if (e.button > 0) return;
    if (e.pointerType === "touch") {
      canvas.setPointerCapture(e.pointerId);
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (touches.size >= 2) {
        if (!gesture) startGesture();
      } else if (!gestureLock) {
        const pts = pointsOf(e);
        if (onSheet(pts[0])) pendingTouch = { id: e.pointerId, start: { x: e.clientX, y: e.clientY }, at: performance.now(), pts };
      }
      return;
    }
    const pts = pointsOf(e);
    if (!onSheet(pts[0])) return;
    canvas.setPointerCapture(e.pointerId);
    beginStroke(e.pointerId, pts);
  });

  canvas.addEventListener("pointermove", (e) => {
    moveCursor(e);
    if (e.pointerType === "touch") {
      if (!touches.has(e.pointerId)) return;
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (gesture) {
        const a1 = touches.get(gesture.a), b1 = touches.get(gesture.b);
        if (a1 && b1) setView(keepOnScreen(pinch(gesture.start, gesture.a0, gesture.b0, a1, b1, fit.k), vw, vh));
        return;
      }
      if (pendingTouch?.id === e.pointerId) {
        pendingTouch.pts.push(...pointsOf(e));
        if (Math.hypot(e.clientX - pendingTouch.start.x, e.clientY - pendingTouch.start.y) > TOUCH_SLOP_PX) commitPending();
        return;
      }
    }
    const s = strokes.get(e.pointerId);
    if (s) feed(s, pointsOf(e));
    if (e.pointerType !== "touch" || s) {
      const pt = toSheet(e.clientX, e.clientY);
      if (pt.x >= 0 && pt.y >= 0 && pt.x <= SHEET_W && pt.y <= SHEET_H) pendingCursor = pt;
    }
  });

  /** Send the latest cursor position at most every 66 ms; the last one always goes out. */
  function sendCursor(now: number): void {
    if (!pendingCursor || now - lastCursorSent < CURSOR_EVERY_MS) return;
    socket.send(encodeCursor(pendingCursor.x, pendingCursor.y), false);
    pendingCursor = null;
    lastCursorSent = now;
  }

  for (const type of ["pointerup", "pointercancel"] as const) {
    canvas.addEventListener(type, (e) => {
      if (e.pointerType === "touch") {
        touches.delete(e.pointerId);
        if (pendingTouch?.id === e.pointerId) {
          // A quick tap still leaves a dab.
          if (type === "pointerup") commitPending();
          pendingTouch = null;
        }
        if (gesture && (e.pointerId === gesture.a || e.pointerId === gesture.b)) {
          // A quick two-finger tap that barely moved waves at the others.
          const a1 = touches.get(gesture.a) ?? { x: e.clientX, y: e.clientY };
          const b1 = touches.get(gesture.b) ?? { x: e.clientX, y: e.clientY };
          const moved = Math.max(Math.hypot(a1.x - gesture.a0.x, a1.y - gesture.a0.y), Math.hypot(b1.x - gesture.b0.x, b1.y - gesture.b0.y));
          if (type === "pointerup" && performance.now() - gesture.at < WAVE_TAP_MS && moved < TOUCH_SLOP_PX * 2) {
            setView(gesture.start);
            wave((gesture.a0.x + gesture.b0.x) / 2, (gesture.a0.y + gesture.b0.y) / 2);
          }
          gesture = null;
          gestureLock = true;
        }
        if (touches.size === 0) gestureLock = false;
      }
      endStroke(e.pointerId);
    });
  }

  // Safari's own pinch gestures would zoom the page.
  for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (e) => e.preventDefault());

  canvas.addEventListener("pointerleave", () => (cursorEl.style.opacity = "0"));

  // Right-click waves at the others.
  canvas.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    wave(e.clientX, e.clientY);
  });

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
    const r = TOOLS[state.tool].radius * currentSize() * view.k;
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

  // ---- main loop ----

  let acc = 0;
  let prev = performance.now();
  let shownOnce = false;
  let lastStatus = 0;

  // ---- quality: a device that can't keep up with wet paint steps down, and remembers ----

  let speedFrom = 0, speedFrames = 0, speedLast = 0;
  function watchSpeed(now: number, simulating: boolean): void {
    if (!gl || gl.quality >= QUALITIES.length - 1 || !simulating || document.hidden) {
      speedFrom = 0;
      return;
    }
    const frameMs = now - speedLast;
    speedLast = now;
    if (!speedFrom) {
      speedFrom = now;
      speedFrames = 0;
      return;
    }
    speedFrames++;
    let avg = frameMs;
    if (frameMs < AWFUL_FRAME_MS) {
      if (now - speedFrom < QUALITY_WINDOW_MS || speedFrames < 5) return;
      avg = (now - speedFrom) / speedFrames;
    }
    speedFrom = 0;
    if (avg <= SLOW_FRAME_MS) return;
    const q = (gl.quality + 1) as Quality;
    gl.setQuality(q);
    localStorage.setItem(QUALITY_KEY, String(q));
    console.info(`Puddle: frames took ${avg.toFixed(0)} ms, now at quality ${q}`, gl.info());
  }

  function frame(now: number): void {
    const dt = Math.min(0.1, (now - prev) / 1000);
    prev = now;

    replayHistory();

    // Send what our strokes have gathered.
    for (let i = outgoing.length - 1; i >= 0; i--) {
      const msgs = outgoing[i].flush(now);
      if (msgs.length) {
        sheetChanged = thumbStale = true;
        lastChangeAt = now;
      }
      for (const msg of msgs) recordOwn(msg);
      for (const msg of msgs) socket.send(msg);
      if (outgoing[i].done) outgoing.splice(i, 1);
    }

    sendCursor(now);
    // Live strokes wait until the history under them is painted.
    if (!catchingUp()) remote.tick(now);

    playTimelapse(now);
    // The hair dryer, or the time-lapse's fast clock, dry the paint faster.
    const boost = now < dryerUntil ? DRYER_BOOST : lapse ? Math.min(8, lapse.rate) : 1;
    if (dryerUntil && now >= dryerUntil) {
      dryerUntil = 0;
      engine.fastDry();
    }

    let n = 0;
    if (engine.busy) {
      acc += dt;
      const stepS = engine.stepSeconds;
      while (acc >= stepS && n < 3) {
        engine.step(boost);
        acc -= stepS;
        n++;
      }
      if (n === 3) acc = 0;
    } else {
      acc = 0;
    }
    watchSpeed(now, n > 0 && !catchingUp());
    maybeSendSnapshot(now);
    if (thumbStale && now - lastChangeAt > THUMB_QUIET_MS && now - lastThumbAt > THUMB_EVERY_MS && !strokes.size && !catchingUp()) saveThumb();
    if (pendingTouch && now - pendingTouch.at > TOUCH_HOLD_MS) commitPending();
    // While catching up, keep showing the sheet as it was (the empty paper for a
    // newcomer) instead of the painting going on stroke by stroke.
    if (!catchingUp() || !shownOnce) {
      engine.render(view, dpr);
      shownOnce = true;
    }
    recordFrame(now);

    for (const p of peers.values()) {
      const visible = p.seen > 0 && now - p.seen < 4000;
      p.el.style.opacity = visible ? "1" : "0";
      if (visible) {
        const s = toScreen(p.x, p.y);
        p.el.style.transform = `translate(${s.x}px, ${s.y}px)`;
      }
    }
    if (now - lastStatus > 1000) {
      showStatus();
      lastStatus = now;
    }
    requestAnimationFrame(frame);
  }

  window.addEventListener("resize", () => {
    shownOnce = false; // a resized canvas is blank: draw it once even while catching up
    layout();
    updateCursorSize();
  });
  if (projector) {
    let idle = 0;
    const wake = () => {
      document.body.classList.remove("idle");
      clearTimeout(idle);
      idle = window.setTimeout(() => document.body.classList.add("idle"), 2500);
    };
    window.addEventListener("pointermove", wake);
    wake();
    canvas.addEventListener("dblclick", () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else document.documentElement.requestFullscreen?.().catch(() => {});
    });
    toast("Projector view: double-click for full screen.");
  }

  layout();
  updateCursorSize();
  requestAnimationFrame(frame);

  // ---- hooks for tuning in the console and for automated checks ----

  window.puddle = {
    engine,
    PARAMS,
    socket,
    /** Where a sheet point is on screen right now (CSS pixels), for scripted pointer tests. */
    toScreen,
    /** Paint a stroke through sheet points [x, y, pressure] and send it like a real one. */
    paint(tool: Tool, pigment: number, size: Size, points: [number, number, number?][]) {
      const out = new OutgoingStroke(tool, pigment, size);
      remote.mine.add(out.id);
      const s = new Stroke(tool, size, singlePigment(pigment));
      for (const [x, y, p] of points) {
        out.add(x, y, p ?? 0.5);
        const dabs = s.add({ x, y, p: p ?? 0.5 });
        if (dabs.length) engine.stamp(s.stampFor(dabs));
      }
      out.end();
      outgoing.push(out);
    },
    /** Run n simulation steps right away (n × engine.stepSeconds of drying). */
    steps(n: number) {
      for (let i = 0; i < n; i++) engine.step();
    },
    clear: () => engine.clear(),
    info: () => ({ ...engine.info(), catchingUp: catchingUp(), keeper: isKeeper, simpleBecause }),
    setQuality: (q: Quality) => gl?.setQuality(q),
    /** Send a snapshot now if this browser is the keeper (tests). */
    snapshotNow() {
      lastSnapshotAt = -Infinity;
      sheetChanged = true;
      maybeSendSnapshot(performance.now());
    },
  };
  if (simpleBecause) toast("Simple paint mode: this browser isn't offering graphics acceleration.");
}

function formatLeft(ms: number): string {
  const min = Math.ceil(ms / 60000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} h ${m} min` : `${h} h`;
}

declare global {
  interface Window {
    puddle: unknown;
  }
}
