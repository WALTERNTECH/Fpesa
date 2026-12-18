/**
 * Placeholder rows while a record loads.
 *
 * A spinner says "wait" and nothing else; the screen is blank until it is
 * not, and then everything jumps into place at once. Rows in the shape of the
 * thing being fetched say what is coming and roughly how much, and the layout
 * does not move when the data lands.
 */
export function Skeleton({ rows = 5 }: { rows?: number }): JSX.Element {
  return (
    <div aria-hidden="true">
      {Array.from({ length: rows }, (_, i) => (
        <div className="sk-row" key={i}>
          <span className="sk a" />
          <span className="sk b" />
        </div>
      ))}
    </div>
  );
}
