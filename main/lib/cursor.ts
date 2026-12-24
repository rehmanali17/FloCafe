/** Opaque pagination cursors: base64url text of `|`-joined key parts. */
export function encodeCursor(parts: string[]): string {
  return Buffer.from(parts.join('|'), 'utf8').toString('base64url');
}

/** Decodes a cursor with exactly `expectedParts` non-empty parts, or throws `onInvalid()`. */
export function decodeCursor(
  cursor: string,
  expectedParts: number,
  onInvalid: () => Error,
): string[] {
  const decoded = Buffer.from(String(cursor), 'base64url').toString('utf8');
  const parts = decoded.split('|');
  if (parts.length !== expectedParts || parts.some((part) => part.length === 0)) throw onInvalid();
  return parts;
}
