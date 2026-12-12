import type { ModelId } from "@sokami/contracts";
import type { Model, ModelProtocol, ModelProvider, ReasoningLevel } from "@sokami/host-models/protocol";

export interface SessionModel {
  readonly model: Model;
  readonly providerName: string;
  readonly protocols: readonly ModelProtocol[];
  readonly defaultProtocol: ModelProtocol;
}

export interface SessionModelChoice {
  readonly modelId: ModelId;
  readonly protocol: ModelProtocol | null;
  readonly reasoning: ReasoningLevel;
}

export function flattenModels(providers: readonly ModelProvider[]): SessionModel[] {
  return providers.flatMap((provider) =>
    provider.models.map((model) => {
      const protocols = model.protocols?.length ? model.protocols : [model.protocol ?? provider.protocol];
      const defaultProtocol =
        model.protocol !== null && protocols.includes(model.protocol)
          ? model.protocol
          : (protocols[0] ?? provider.protocol);
      return { model, providerName: provider.name, protocols, defaultProtocol };
    }),
  );
}

/** Preserve an explicit transport only when it is supported by the new model. */
export function switchModel(
  target: SessionModel,
  protocol: ModelProtocol | null,
  reasoning: ReasoningLevel,
): SessionModelChoice {
  const levels = target.model.reasoningLevels;
  return {
    modelId: target.model.id,
    protocol: protocol !== null && target.protocols.includes(protocol) ? protocol : null,
    reasoning: reasoning === "off" || levels.includes(reasoning) ? reasoning : "off",
  };
}
