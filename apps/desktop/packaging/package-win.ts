// Backwards-compatible Windows packaging entrypoint delegating to unified `./package.ts`.

import { packageDesktop } from "./package.ts";

await packageDesktop("win", "x64");
