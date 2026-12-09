// Routes: <base>            the start page
//         <base>b/<name>    a shared sheet

import { isSlug } from "../../shared/protocol.ts";
import { startBoard } from "./board";
import { startLanding } from "./landing";

const base = import.meta.env.BASE_URL; // "/puddle/"
const rest = location.pathname.startsWith(base) ? location.pathname.slice(base.length) : "";
const m = rest.match(/^b\/([^/]+)\/?$/);

if (m && isSlug(decodeURIComponent(m[1]))) {
  startBoard(decodeURIComponent(m[1]));
  if (import.meta.env.DEV && new URLSearchParams(location.search).has("scene")) {
    import("./dev/scene").then((s) => s.runScene(window.puddle as Parameters<typeof s.runScene>[0]));
  }
} else {
  if (rest) history.replaceState(null, "", base);
  startLanding(base);
}
