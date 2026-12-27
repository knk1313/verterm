// One word of a command line typed into a POSIX shell (bash, zsh, sh) or fish.

/**
 * `text` in single quotes. `'` and `\` go outside them, each escaped by itself:
 * fish reads a backslash inside single quotes as an escape, the others do not.
 */
export const shellQuote = (text: string): string => `'${text.replace(/['\\]/g, "'\\$&'")}'`;
