const ANSI_ESCAPE_PREFIX = `${String.fromCharCode(27)}\\[`;
const ANSI_ESCAPE = new RegExp(`${ANSI_ESCAPE_PREFIX}[0-9;]*m`, "g");

const ANSI_ESCAPE_EXTENDED = new RegExp(`${ANSI_ESCAPE_PREFIX}[0-9;]*[A-Za-z]`, "g");

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE, "").replace(ANSI_ESCAPE_EXTENDED, "");
}
