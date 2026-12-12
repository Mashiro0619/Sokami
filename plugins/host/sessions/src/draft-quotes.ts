import { isId, type SessionId, type TurnId } from "@sokami/contracts";
import { z } from "zod";
import { type DraftQuote, SessionLimits } from "./protocol.ts";

const quote: z.ZodType<DraftQuote> = z
  .strictObject({
    id: z.string().min(1),
    kind: z.enum(["code", "diff-comment", "diagnostic"]),
    label: z.string().min(1),
    detail: z.string().exactOptional(),
    markdown: z.string().min(1),
    filePath: z.string().exactOptional(),
    startLine: z.number().int().positive().exactOptional(),
    endLine: z.number().int().positive().exactOptional(),
    review: z
      .strictObject({
        sessionId: z.custom<SessionId>((id) => isId("ses", id)),
        turnId: z.custom<TurnId>((id) => isId("trn", id)),
        display: z.string(),
        side: z.enum(["old", "new"]),
        commentOffset: z.number().int().nonnegative(),
      })
      .exactOptional(),
  })
  .refine(
    (q) =>
      !q.review ||
      (q.kind === "diff-comment" &&
        !!q.filePath &&
        q.startLine !== undefined &&
        q.endLine !== undefined &&
        q.startLine <= q.endLine &&
        q.review.commentOffset < q.markdown.length),
    "Invalid review coordinates",
  );

export const draftQuotesSchema = z
  .array(quote)
  .refine((quotes) => new Set(quotes.map((q) => q.id)).size === quotes.length, "Duplicate quote ID")
  .refine(
    (quotes) =>
      quotes.reduce((size, item) => size + item.markdown.length + 2, 0) <= SessionLimits.inputTextMaxLength + 2,
    "Draft quotes exceed message limit",
  );
