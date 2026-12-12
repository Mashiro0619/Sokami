import type { TurnId } from "@sokami/contracts";
import { createContext, useContext, useLayoutEffect } from "react";

type Pin = (turnId: TurnId) => () => void;
export const PinTurn = createContext<Pin | null>(null);

/** Keep local edit state and modal owners mounted even after they leave the viewport. */
export function useTurnPin(turnId: TurnId, enabled: boolean) {
  const pin = useContext(PinTurn);
  useLayoutEffect(() => (enabled ? pin?.(turnId) : undefined), [pin, turnId, enabled]);
}
