const MAX_SYMBOL_LENGTH = 32;
/** Symbol used when a token has none, or none survives sanitizing. */
export const FALLBACK_SYMBOL = 'UNKNOWN';
// Control/format/unassigned/surrogate characters plus the line and paragraph separators.
export const UNSAFE = /[\p{C}\p{Zl}\p{Zp}]/gu;

/**
 * Strips control/format characters and line/paragraph separators, trims and truncates to
 * `maxLength` code points (never splitting a surrogate pair). May return an empty string.
 */
export function sanitizeText(value: string, maxLength: number): string {
  const cleaned = value.replace(UNSAFE, '').trim();
  return Array.from(cleaned).slice(0, maxLength).join('').trim();
}

/**
 * Sanitizes on-chain token text: see sanitizeText, capped at MAX_SYMBOL_LENGTH, with
 * FALLBACK_SYMBOL when nothing survives.
 */
export function sanitizeSymbol(value: string): string {
  const sanitized = sanitizeText(value, MAX_SYMBOL_LENGTH);
  return sanitized === '' ? FALLBACK_SYMBOL : sanitized;
}
