// Prefixed lowercase ULIDs: branded types, the generator and the single validation entry point.

/** Object kinds that have IDs. */
export type IdPrefix =
  | "prj"
  | "ses"
  | "trn"
  | "stp"
  | "itm"
  | "mpr"
  | "mdl"
  | "crd"
  | "res"
  | "apr"
  | "prl"
  | "que"
  | "job"
  | "clr"
  | "trm"
  | "wkt"
  | "mem"
  | "hok"
  | "agt"
  | "brw"
  | "swm"
  | "smb"
  | "stk"
  | "rdv";

/** `<prefix>_<26 lowercase ULID chars>`, branded so one kind of ID cannot be passed as another. */
export type Id<P extends IdPrefix> = string & { readonly __id: P };

export type ProjectId = Id<"prj">;
export type SessionId = Id<"ses">;
export type TurnId = Id<"trn">;
export type StepId = Id<"stp">;
export type ItemId = Id<"itm">;
export type ModelProviderId = Id<"mpr">;
export type ModelId = Id<"mdl">;
export type CredentialId = Id<"crd">;
export type ResourceId = Id<"res">;
export type ApprovalId = Id<"apr">;
export type PermissionRuleId = Id<"prl">;
export type QueuedMessageId = Id<"que">;
export type BackgroundJobId = Id<"job">;
export type ClarificationId = Id<"clr">;
export type TerminalId = Id<"trm">;
export type WorktreeId = Id<"wkt">;
export type MemoryTombstoneId = Id<"mem">;
export type HookRunId = Id<"hok">;
export type ExternalAgentId = Id<"agt">;
export type BrowserTabId = Id<"brw">;
export type SwarmId = Id<"swm">;
export type SwarmMessageId = Id<"smb">;
export type SwarmTaskId = Id<"stk">;
export type RemoteDeviceId = Id<"rdv">;

// Crockford Base32, lowercase: no i, l, o, u.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
// The first ULID char is 0-7 because the timestamp is 48 bits in 50 bits of digits.
const ID_PATTERN = /^[a-z]{3}_[0-7][0-9a-hjkmnp-tv-z]{25}$/;
const MAX_TIME = 0xffff_ffff_ffff;
const RANDOM_DIGITS = 16;

// The only module-level state in this package: the previous ID, so IDs are monotonic within a process.
let lastTime = -1;
const lastRandom = new Uint8Array(RANDOM_DIGITS);

/**
 * Returns a new ID. IDs of one kind sort by creation order: within one millisecond, or when the clock
 * goes backwards, the random part of the previous ID is incremented. `now` exists for tests.
 */
export function newId<P extends IdPrefix>(prefix: P, now: number = Date.now()): Id<P> {
  if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
    throw new RangeError("ID timestamp out of range");
  }
  if (now > lastTime) {
    lastTime = now;
    globalThis.crypto.getRandomValues(lastRandom);
    for (let i = 0; i < RANDOM_DIGITS; i++) {
      lastRandom[i] = (lastRandom[i] ?? 0) & 31;
    }
  } else {
    incrementRandom();
  }
  let random = "";
  for (const digit of lastRandom) {
    random += ALPHABET.charAt(digit);
  }
  // The brand is created here and nowhere else.
  return `${prefix}_${encodeTime(lastTime)}${random}` as Id<P>;
}

/** Checks prefix, length, alphabet and first character; the only way an outside string becomes an ID. */
export function isId<P extends IdPrefix>(prefix: P, value: unknown): value is Id<P> {
  return typeof value === "string" && value.startsWith(`${prefix}_`) && ID_PATTERN.test(value);
}

function incrementRandom(): void {
  let index = RANDOM_DIGITS - 1;
  while (index >= 0 && lastRandom[index] === 31) {
    index--;
  }
  if (index < 0) {
    throw new Error("ID space exhausted within one millisecond");
  }
  lastRandom[index] = (lastRandom[index] ?? 0) + 1;
  for (let i = index + 1; i < RANDOM_DIGITS; i++) {
    lastRandom[i] = 0;
  }
}

function encodeTime(time: number): string {
  let out = "";
  let rest = time;
  for (let i = 0; i < 10; i++) {
    out = ALPHABET.charAt(rest % 32) + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}
