// A shared sheet: painting, the tool tray, other painters' strokes and cursors.

import { cleanName, encodeCursor, filterNameInput, seedFromSlug, type Peer, type ServerControl, type StampedChunk } from "../../shared/protocol.ts";
import { Engine, PARAMS, SHEET_H, SHEET_W, STEP_SECONDS } from "./engine/engine";
import { PIGMENTS, swatchCss } from "./engine/pigments";
import { BoardSocket, serverBase, type Status } from "./net/socket";
import { OutgoingStroke, RemoteStrokes } from "./net/strokes";
import { clampSize, singlePigment, SIZE_PRESETS, Stroke, TOOLS, type Size, type Tool } from "./tools/brush";
import { setupInfo } from "./info";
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
};

/** Simulation keeps running this long after the last wet stroke, then rests. */
const SETTLE_AFTER_MS = 120_000;
/** History replay: never simulate more than this many steps for one gap (40 s: everything has dried). */
const MAX_GAP_STEPS = 2400;
const CURSOR_EVERY_MS = 66;
/** A finger waits this long (or until it moves) before painting, so a two-finger pinch leaves no dab. */
const TOUCH_HOLD_MS = 90;
const TOUCH_SLOP_PX = 10;

export function startBoard(slug: string): void {
  document.getElementById("board")!.hidden = false;
  document.title = `${slug} · Puddle`;

  const canvas = document.getElementById("sheet") as HTMLCanvasElement;
  const cursorEl = document.getElementById("cursor") as HTMLDivElement;
  const cursorsEl = document.getElementById("cursors") as HTMLDivElement;
  const statusEl = document.getElementById("status") as HTMLButtonElement;
  const paintersEl = document.getElementById("painters") as HTMLUListElement;
  const tray = document.getElementById("tray") as HTMLElement;

  const state = {
    tool: "wash" as Tool,
    pigment: 6,
    /** each tool keeps its own size */
    sizes: { wash: 1, water: 1, pencil: 1 } as Record<Tool, Size>,
  };
  const currentSize = (): Size => state.sizes[state.tool];

  const seedParam = new URLSearchParams(location.search).get("seed");
  let engine: Engine;
  try {
    engine = new Engine(canvas, seedParam ? Number(seedParam) || 1 : seedFromSlug(slug));
  } catch (e) {
    const el = document.getElementById("error")!;
    el.textContent = "Puddle needs WebGL2 with float textures, which this browser doesn't offer. " + (e as Error).message;
    el.hidden = false;
    tray.hidden = true;
    throw e;
  }

  // ---- layout: the sheet fits the window above the tray; two fingers zoom and turn it ----

  setupInfo(`${location.origin}${location.pathname}`);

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
    vw = window.innerWidth;
    vh = window.innerHeight;
    canvas.width = Math.round(vw * dpr);
    canvas.height = Math.round(vh * dpr);
    const margin = vw < 640 ? 6 : 18;
    const trayH = tray.offsetHeight + (vw < 640 ? 10 : 24);
    const top = margin + (vw < 640 ? 0 : 22); // room for the status pill
    const availW = vw - margin * 2, availH = vh - top - trayH;
    fit = { k: Math.min(availW / SHEET_W, availH / SHEET_H), angle: 0, tx: vw / 2, ty: top + availH / 2 };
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

  const swatchesEl = document.getElementById("swatches")!;
  PIGMENTS.forEach((p, i) => {
    const b = radioButton(swatchesEl, "swatch", p.name, i === state.pigment, () => {
      state.pigment = i;
      // The water brush carries no colour: picking one means "paint with it".
      if (state.tool === "water") toolButtons.wash.click();
    });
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

  async function savePng(): Promise<void> {
    const blob = await engine.toPng();
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `puddle-${slug}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.png`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  document.getElementById("save")!.addEventListener("click", savePng);
  document.getElementById("notice-save")!.addEventListener("click", savePng);

  // ---- other painters ----

  const peers = new Map<number, { peer: Peer; el: HTMLDivElement; x: number; y: number; seen: number }>();
  const remote = new RemoteStrokes(engine);
  let lastWet = -Infinity;
  remote.onWet = () => (lastWet = performance.now());

  /** History waiting to be replayed on the next frame. */
  let history: StampedChunk[] = [];
  let historyUntil = 0;
  let boardTimeAtWelcome = 0;
  let welcomedAt = 0;
  /** board time up to which the sheet has been simulated during replay */
  let replayClock = 0;
  let expiresAt = 0;
  let status: Status = "connecting";

  function peerColor(id: number): string {
    return `hsl(${(id * 137) % 360} 55% 55%)`;
  }

  function addPeer(peer: Peer): void {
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
      }
      return li;
    };
    paintersEl.replaceChildren(row(myId, myName, true), ...[...peers.values()].map((p) => row(p.peer.id, p.peer.name, false)));
  }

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
    else if (status === "offline") statusEl.textContent = "Offline, reconnecting…";
    else if (status === "closed") statusEl.textContent = "";
    else {
      const n = peers.size + 1;
      const who = n === 1 ? "Just you" : `${n} painting`;
      const left = expiresAt - Date.now();
      statusEl.textContent = left > 0 ? `${who} · dries in ${formatLeft(left)}` : who;
    }
  }

  function showNotice(text: string): void {
    document.getElementById("notice-text")!.textContent = text;
    document.getElementById("notice")!.hidden = false;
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
      clearBtn.textContent = "Clear for everyone?";
      clearTimeout(disarm);
      disarm = window.setTimeout(() => {
        clearBtn.classList.remove("armed");
        clearBtn.textContent = "Clear";
      }, 3000);
      return;
    }
    clearTimeout(disarm);
    clearBtn.classList.remove("armed");
    clearBtn.textContent = "Clear";
    socket.sendControl({ type: "clear" });
  });

  function clearSheet(seq: number): void {
    knownClearSeq = seq;
    engine.clear();
    remote.reset();
    history = history.filter((c) => c.seq > seq);
  }

  let toastTimer = 0;
  function toast(text: string): void {
    const el = document.getElementById("toast")!;
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (el.hidden = true), 3500);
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

  const socket = new BoardSocket(serverBase(), slug, localStorage.getItem(NAME_KEY) ?? "", {
    control(msg: ServerControl) {
      switch (msg.type) {
        case "welcome":
          for (const id of [...peers.keys()]) removePeer(id);
          msg.peers.forEach(addPeer);
          myId = msg.you.id;
          showMe(msg.you.name);
          isHost = false;
          hostTools.hidden = true;
          socket.sendControl({ type: "host", secret: hostSecret() });
          if (msg.clearSeq > knownClearSeq) clearSheet(msg.clearSeq);
          historyUntil = msg.seq;
          boardTimeAtWelcome = msg.boardTime;
          welcomedAt = performance.now();
          expiresAt = msg.expiresAt;
          break;
        case "join":
          addPeer(msg.peer);
          break;
        case "leave":
          removePeer(msg.id);
          break;
        case "rename":
          if (msg.id === myId) showMe(msg.name);
          else {
            const p = peers.get(msg.id);
            if (p) {
              p.peer.name = msg.name;
              p.el.querySelector("span")!.textContent = msg.name;
            }
            showPainters();
          }
          break;
        case "expires":
          expiresAt = msg.expiresAt;
          break;
        case "host":
          isHost = true;
          hostTools.hidden = false;
          layout();
          break;
        case "clear":
          clearSheet(msg.clearSeq);
          toast(isHost ? "Sheet cleared for everyone." : "The host cleared the sheet.");
          break;
        case "full":
          showNotice("This sheet already has as many painters as it can take.");
          break;
        case "dried":
          showNotice("This sheet has dried up.");
          break;
      }
      showStatus();
    },
    stroke(c) {
      if (c.seq <= historyUntil) history.push(c);
      else remote.receive(c, performance.now());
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
      if (s === "closed" && detail === "dried") showNotice("This sheet has dried up.");
      showStatus();
    },
  });

  /** Paint the history, letting the paper dry between strokes as it did for the painters. */
  function replayHistory(): void {
    if (!history.length) return;
    const batch = history;
    history = [];
    for (const c of batch) {
      const gap = Math.min(MAX_GAP_STEPS, Math.max(0, Math.round((c.time - replayClock) / 1000 / STEP_SECONDS)));
      for (let i = 0; i < gap; i++) engine.step();
      replayClock = Math.max(replayClock, c.time);
      remote.replay(c);
    }
    // Catch up to now.
    const now = boardTimeAtWelcome + (performance.now() - welcomedAt);
    const gap = Math.min(MAX_GAP_STEPS, Math.max(0, Math.round((now - replayClock) / 1000 / STEP_SECONDS)));
    for (let i = 0; i < gap; i++) engine.step();
    replayClock = now;
    lastWet = performance.now();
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

  /** Sheet points of a pointer event, including the ones the browser coalesced. */
  function pointsOf(e: PointerEvent): SheetPt[] {
    const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    return (events.length ? events : [e]).map((ev) => ({ ...toSheet(ev.clientX, ev.clientY), p: pressureOf(ev) }));
  }

  function feed(s: Live, pts: SheetPt[]): void {
    for (const pt of pts) {
      s.out.add(pt.x, pt.y, pt.p);
      const dabs = s.stroke.add(pt);
      if (dabs.length) {
        engine.stamp(s.stroke.stampFor(dabs));
        if (TOOLS[s.stroke.tool].kind === "wet") lastWet = performance.now();
      }
    }
  }

  const onSheet = (pt: Pt) => pt.x >= -20 && pt.y >= -20 && pt.x <= SHEET_W + 20 && pt.y <= SHEET_H + 20;

  function beginStroke(pointerId: number, pts: SheetPt[]): void {
    const out = new OutgoingStroke(state.tool, state.pigment, currentSize());
    remote.mine.add(out.id);
    outgoing.push(out);
    const s = { stroke: new Stroke(state.tool, currentSize(), singlePigment(state.pigment)), out };
    strokes.set(pointerId, s);
    feed(s, pts);
  }

  function endStroke(pointerId: number): void {
    strokes.get(pointerId)?.out.end();
    strokes.delete(pointerId);
  }

  // ---- touch: one finger paints, two fingers zoom, turn and move the sheet ----

  /** fingers on the screen, CSS pixels */
  const touches = new Map<number, Pt>();
  /** a finger that just landed: it paints once it moves or stays, unless a second finger joins first */
  let pendingTouch: { id: number; start: Pt; at: number; pts: SheetPt[] } | null = null;
  let gesture: { a: number; b: number; a0: Pt; b0: Pt; start: View } | null = null;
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
    gesture = { a, b, a0: { ...touches.get(a)! }, b0: { ...touches.get(b)! }, start: view };
  }

  canvas.addEventListener("pointerdown", (e) => {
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
  let lastStatus = 0;

  function frame(now: number): void {
    const dt = Math.min(0.1, (now - prev) / 1000);
    prev = now;

    replayHistory();

    // Send what our strokes have gathered.
    for (let i = outgoing.length - 1; i >= 0; i--) {
      for (const msg of outgoing[i].flush(now)) socket.send(msg);
      if (outgoing[i].done) outgoing.splice(i, 1);
    }

    sendCursor(now);
    remote.tick(now);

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
    if (pendingTouch && now - pendingTouch.at > TOUCH_HOLD_MS) commitPending();
    engine.render(view, dpr);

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
    layout();
    updateCursorSize();
  });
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
      if (TOOLS[tool].kind === "wet") lastWet = performance.now();
    },
    /** Run n simulation steps right away (n / 60 seconds of drying). */
    steps(n: number) {
      for (let i = 0; i < n; i++) engine.step();
    },
    clear: () => engine.clear(),
  };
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
