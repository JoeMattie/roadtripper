import './panels.css';

/**
 * The one loading indicator: spinner + text. role="status" makes it a polite live region, so it is
 * announced once when it appears, not on every frame. With reduced motion the spinner is a static ring.
 */
export default function Busy({ children, compact = false }: { children: string; compact?: boolean }) {
  return (
    <span className={compact ? 'rt-busy rt-busy--compact' : 'rt-busy'} role="status">
      <span className="rt-spinner" aria-hidden="true" />
      <span>{children}</span>
    </span>
  );
}
