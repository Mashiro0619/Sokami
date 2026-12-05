// Disables Zod v4's `new Function("")` JIT probe in the Electron renderer so strict CSP (`script-src 'self'`)
// never records a spurious `securitypolicyviolation` when built-in or external desktop plugins construct schemas.
import { z } from "zod";

z.config({ jitless: true });
