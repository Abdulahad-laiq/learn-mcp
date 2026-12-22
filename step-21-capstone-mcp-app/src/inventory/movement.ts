import type { MovementReason } from "./queries";

/**
 * The change to stock on hand for a movement, from what the model sent.
 * "sold" always takes stock away and "received" and "returned" always add,
 * whatever sign the model used, so a model that writes -5 for "received 5"
 * can't turn a delivery into a loss. Only "adjusted" (a count correction)
 * keeps the sign it was given.
 */
export function signedQuantity(reason: MovementReason, quantity: number): number {
  if (reason === "sold") return -Math.abs(quantity);
  if (reason === "adjusted") return quantity;
  return Math.abs(quantity);
}
