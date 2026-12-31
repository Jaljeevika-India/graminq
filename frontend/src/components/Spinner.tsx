/** Small inline loading indicator. `label` is read by screen readers and shown next to the spinner. */
export function Spinner({ label, show = true }: { label?: string; show?: boolean }) {
  if (!show) return null;
  return (
    <span className="spin-wrap" role="status" aria-live="polite">
      <span className="spin" aria-hidden="true" />
      {label ? <span className="spin-label">{label}</span> : <span className="sr-only">Loading</span>}
    </span>
  );
}
