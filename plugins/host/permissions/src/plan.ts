// Built-in `propose_plan` meta-tool: submits a Markdown plan for user review (keep context / clear context / revise).

import type { ApprovalId, JsonObject, ResourceId, SessionId, TurnId } from "@sokami/contracts";
import type { ToolDefinition, ToolResult } from "@sokami/host-tools";
import { z } from "zod";
import type { PermissionMode, PlanDecision } from "./protocol.ts";

const proposePlanArgsSchema = z.object({
  title: z.string().min(1).max(200),
  markdown: z.string().min(1).max(200_000),
});

export interface ProposePlanToolDeps {
  savePlanResource?(sessionId: SessionId, title: string, markdown: string): Promise<ResourceId | null>;
  requestPlanReview(input: {
    sessionId: SessionId;
    turnId: TurnId;
    title: string;
    markdown: string;
    resourceId: ResourceId | null;
    signal: AbortSignal;
    steerSignal?: AbortSignal;
  }): Promise<{
    planId: ApprovalId;
    decision: PlanDecision | "cancelled";
    steered?: boolean;
    feedback?: string;
    nextMode?: Exclude<PermissionMode, "plan">;
  }>;
}

/** Creates the `propose_plan` meta-tool registered on `ctx.tools`. */
export function createProposePlanTool(deps: ProposePlanToolDeps): ToolDefinition {
  return {
    name: "propose_plan",
    description:
      "Submit a complete Markdown implementation plan for user review. In Plan mode, call this once your analysis is complete so the user can approve execution (keeping or clearing context) or request revisions.",
    category: "meta",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short descriptive title of the proposed plan." },
        markdown: { type: "string", description: "Full implementation plan in Markdown format." },
      },
      required: ["title", "markdown"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const title = typeof args.title === "string" ? args.title : "Plan";
      return { kind: "meta", summary: `propose_plan: ${title.slice(0, 80)}` };
    },
    async execute(args, ctx): Promise<ToolResult> {
      const parsed = proposePlanArgsSchema.safeParse(args);
      if (!parsed.success) {
        return {
          content: [
            { type: "text", text: `Invalid propose_plan arguments: ${parsed.error.issues[0]?.message ?? "invalid"}` },
          ],
          isError: true,
          outcome: "error",
        };
      }

      const resourceId =
        (await deps.savePlanResource?.(ctx.sessionId, parsed.data.title, parsed.data.markdown).catch(() => null)) ??
        null;

      const response = await deps.requestPlanReview({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        title: parsed.data.title,
        markdown: parsed.data.markdown,
        resourceId,
        signal: ctx.signal,
        ...(ctx.steerSignal === undefined ? {} : { steerSignal: ctx.steerSignal }),
      });

      if (response.decision === "cancelled") {
        if (response.steered === true) {
          return {
            content: [
              {
                type: "text",
                text: "Plan review was interrupted because the user sent a new steering message; incorporate their update and call propose_plan again when ready.",
              },
            ],
            isError: false,
            outcome: "completed",
            details: { steered: true, planId: response.planId, title: parsed.data.title } satisfies JsonObject,
            ...(resourceId === null ? {} : { resourceIds: [resourceId] }),
          };
        }
        return {
          content: [{ type: "text", text: "Plan review was cancelled." }],
          isError: true,
          outcome: "interrupted",
          ...(resourceId === null ? {} : { resourceIds: [resourceId] }),
        };
      }

      const details: JsonObject = {
        planId: response.planId,
        title: parsed.data.title,
        decision: response.decision,
        ...(response.nextMode === undefined ? {} : { nextMode: response.nextMode }),
        ...(response.feedback === undefined ? {} : { feedback: response.feedback }),
      };

      if (response.decision === "revise") {
        const fb = response.feedback?.trim() ?? "";
        return {
          content: [
            {
              type: "text",
              text:
                fb === ""
                  ? "The user asked to revise the plan. Stay in Plan mode, refine the plan, and call propose_plan again."
                  : `The user requested revisions to the plan:\n${fb}\n\nStay in Plan mode, address this feedback, and call propose_plan again.`,
            },
          ],
          isError: false,
          outcome: "completed",
          details,
          ...(resourceId === null ? {} : { resourceIds: [resourceId] }),
        };
      }

      const modeLabel = response.nextMode ?? "workspace_auto";
      const clearNote =
        response.decision === "execute_clear_context"
          ? "Prior exploration context has been cleared; execute directly from this approved plan."
          : "Current context is preserved; execute the approved plan now.";

      return {
        content: [
          {
            type: "text",
            text: `Plan "${parsed.data.title}" approved! Permission mode switched to "${modeLabel}". ${clearNote}`,
          },
        ],
        isError: false,
        outcome: "completed",
        details,
        ...(resourceId === null ? {} : { resourceIds: [resourceId] }),
      };
    },
  };
}
