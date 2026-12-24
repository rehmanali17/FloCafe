/** Idempotency hashing for expense writes: a replayed request must hash the same as the original. */
import { createHash } from 'crypto';

/** Stable JSON for hashing: object keys sorted, arrays kept in order. */
export function canonicalizeExpenseRequest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalizeExpenseRequest).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalizeExpenseRequest((value as Record<string, unknown>)[key])}`,
      );
    return `{${entries.join(',')}}`;
  }
  if (value === undefined) return 'undefined';
  return JSON.stringify(value);
}

export function expenseRequestHash(operation: string, resourceId: string, fields: unknown): string {
  return createHash('sha256')
    .update(canonicalizeExpenseRequest({ operation, resource_id: resourceId, fields }))
    .digest('hex');
}
