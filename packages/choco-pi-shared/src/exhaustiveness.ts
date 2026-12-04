/**
 * Throws for a value the type system proves cannot occur, closing an exhaustive
 * `switch` or `if` chain over a discriminated union.
 *
 * The message serializes the value with `JSON.stringify`, falling back to
 * `Object.prototype.toString` when it cannot be serialized (a `bigint` or a cycle).
 * Without `subject` it reads `Unhandled variant: <value>`; with a subject such as
 * `"memory scope"` it reads `Unexpected memory scope: <value>`.
 */
export function assertNever(value: never, subject?: string): never {
  const rendered = renderUnexpectedValue(value);
  throw new Error(
    subject === undefined ? `Unhandled variant: ${rendered}` : `Unexpected ${subject}: ${rendered}`,
  );
}

function renderUnexpectedValue(value: never): string {
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}
