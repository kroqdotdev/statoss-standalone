/**
 * A LIKE pattern for text anywhere in a value, with %, _ and the escape
 * character in the text taken as themselves. Use it with ESCAPE '\\'.
 */
export function containing(text: string): string {
  return `%${text.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
}
