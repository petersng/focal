/** Replaces each non-empty secret in text with `***`. */
export function redact(text: string, secrets: string[]): string {
  return secrets.filter(Boolean).reduce((t, s) => t.split(s).join("***"), text);
}
