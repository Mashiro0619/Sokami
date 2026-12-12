// Built-in `ask_user` meta-tool: structured multi-question clarification suspended until the user responds.

import type { ClarificationId, JsonObject, SessionId, TurnId } from "@sokami/contracts";
import type { ToolDefinition, ToolResult } from "@sokami/host-tools";
import { z } from "zod";
import type { ClarificationAnswer, ClarificationQuestion } from "./protocol.ts";

const optionSchema = z.object({
  value: z
    .string()
    .min(1)
    .max(200)
    .refine((value) => value.trim() === value, "Option values cannot start or end with whitespace."),
  label: z.string().trim().min(1).max(300),
  description: z.string().max(600).optional(),
});

const questionSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .refine(
        (id) => id.trim() === id && !Object.hasOwn(Object.prototype, id),
        "Question IDs must be non-blank and cannot be reserved object keys.",
      ),
    title: z.string().trim().min(1).max(400),
    description: z.string().max(1000).optional(),
    multiple: z.boolean().optional(),
    required: z.boolean().optional(),
    allowCustom: z.boolean().optional(),
    options: z
      .array(optionSchema)
      .min(1)
      .max(12)
      .refine(
        (options) => new Set(options.map((o) => o.value)).size === options.length,
        "Option values must be unique within each question.",
      )
      .optional(),
  })
  .refine((q) => q.options !== undefined || q.allowCustom !== false, "Provide options or allow a free-text answer.");

export const askUserArgsSchema = z.object({
  questions: z
    .array(questionSchema)
    .min(1)
    .max(8)
    .refine(
      (questions) => new Set(questions.map((q) => q.id)).size === questions.length,
      "Question IDs must be unique.",
    ),
});

export interface AskUserToolDeps {
  requestClarification(input: {
    sessionId: SessionId;
    turnId: TurnId;
    questions: ClarificationQuestion[];
    signal: AbortSignal;
    steerSignal?: AbortSignal;
  }): Promise<{
    clarificationId: ClarificationId;
    cancelled: boolean;
    steered?: boolean;
    skippedAll: boolean;
    answers: ClarificationAnswer[];
  }>;
}

/** Creates the `ask_user` meta-tool registered on `ctx.tools`. */
export function createAskUserTool(deps: AskUserToolDeps): ToolDefinition {
  return {
    name: "ask_user",
    description:
      "Ask the user 1 to 8 structured clarification questions (single-choice, multi-choice, or free text) and wait for their answers before proceeding.",
    category: "meta",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              id: {
                type: "string",
                minLength: 1,
                maxLength: 64,
                description: "Stable non-blank identifier, unique among these questions.",
              },
              title: { type: "string", description: "Clear question shown to the user." },
              description: { type: "string", description: "Optional brief context." },
              multiple: { type: "boolean", description: "True to allow choosing multiple options." },
              required: { type: "boolean", description: "Whether the question must be answered." },
              allowCustom: { type: "boolean", description: "True to show a free-text custom answer box." },
              options: {
                type: "array",
                minItems: 1,
                maxItems: 12,
                items: {
                  type: "object",
                  properties: {
                    value: {
                      type: "string",
                      minLength: 1,
                      maxLength: 200,
                      description: "Unique within this question.",
                    },
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["value", "label"],
                },
              },
            },
            required: ["id", "title"],
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const qs = Array.isArray(args.questions) ? args.questions : [];
      return { kind: "meta", summary: `ask_user (${qs.length} questions)` };
    },
    async execute(args, ctx): Promise<ToolResult> {
      const parsed = askUserArgsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: [
            { type: "text", text: `Invalid ask_user arguments: ${parsed.error.issues[0]?.message ?? "invalid"}` },
          ],
          isError: true,
          outcome: "error",
        };
      }

      const questions: ClarificationQuestion[] = parsed.data.questions.map((q) => ({
        id: q.id,
        title: q.title,
        ...(q.description === undefined ? {} : { description: q.description }),
        ...(q.multiple === undefined ? {} : { multiple: q.multiple }),
        ...(q.required === undefined ? {} : { required: q.required }),
        ...(q.allowCustom === undefined ? {} : { allowCustom: q.allowCustom }),
        ...(q.options === undefined
          ? {}
          : {
              options: q.options.map((opt) => ({
                value: opt.value,
                label: opt.label,
                ...(opt.description === undefined ? {} : { description: opt.description }),
              })),
            }),
      }));

      const outcome = await deps.requestClarification({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        questions,
        signal: ctx.signal,
        ...(ctx.steerSignal === undefined ? {} : { steerSignal: ctx.steerSignal }),
      });

      if (outcome.cancelled) {
        if (outcome.steered === true) {
          return {
            content: [
              {
                type: "text",
                text: "Clarification was interrupted because the user sent a new steering message; read their message and continue.",
              },
            ],
            isError: false,
            outcome: "completed",
            details: { steered: true, clarificationId: outcome.clarificationId } satisfies JsonObject,
          };
        }
        return {
          content: [{ type: "text", text: "Clarification was cancelled before the user answered." }],
          isError: true,
          outcome: "interrupted",
        };
      }

      if (outcome.skippedAll) {
        return {
          content: [
            {
              type: "text",
              text: "The user skipped the clarification questions; proceed with sensible defaults or explain assumptions.",
            },
          ],
          isError: false,
          outcome: "completed",
          details: { skippedAll: true, questionCount: questions.length } satisfies JsonObject,
        };
      }

      const lines = outcome.answers.map((ans) => {
        const q = questions.find((item) => item.id === ans.questionId);
        const title = q?.title ?? ans.questionId;
        if (ans.skipped) return `- ${title}: (skipped)`;
        const parts = [...ans.selected];
        if (ans.customText !== undefined && ans.customText.trim() !== "") {
          parts.push(ans.customText.trim());
        }
        return `- ${title}: ${parts.length > 0 ? parts.join(", ") : "(no answer)"}`;
      });

      return {
        content: [{ type: "text", text: `User clarification answers:\n${lines.join("\n")}` }],
        isError: false,
        outcome: "completed",
        details: {
          clarificationId: outcome.clarificationId,
          answers: outcome.answers.map((a) => ({
            questionId: a.questionId,
            selected: a.selected,
            ...(a.customText === undefined ? {} : { customText: a.customText }),
            ...(a.skipped === undefined ? {} : { skipped: a.skipped }),
          })),
        } satisfies JsonObject,
      };
    },
  };
}
