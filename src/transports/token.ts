import { createHash } from 'node:crypto';

export function digest(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** The credential of an `Authorization: Bearer <token>` header, or undefined for any other shape. */
export function presentedToken(header: string | undefined): string | undefined {
  const match = /^Bearer (.*)$/i.exec(header ?? '');
  return match?.[1];
}
