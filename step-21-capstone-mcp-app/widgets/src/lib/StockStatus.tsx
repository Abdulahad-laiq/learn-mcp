/** "Out" or "Low" as a chip with words, not colour alone, so it reads the same to everyone. */
export function StockStatus({ onHand, low }: { onHand: number; low: boolean }) {
  if (onHand <= 0) return <span className="chip bad">Out</span>;
  if (low) return <span className="chip bad">Low</span>;
  return <span className="chip ok">OK</span>;
}
