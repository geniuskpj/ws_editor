// (M3 D8) cold-load start mark — FIRST line so boot measures everything
try { performance.mark("m3:boot-start"); } catch { /* old engines */ }

import { render } from "preact";
import { App } from "./App";

const root = document.getElementById("app");
if (root !== null) render(<App />, root);
