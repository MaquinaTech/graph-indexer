/** A string as a literal inside a regular expression: every metacharacter escaped. */
export const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A name as a whole word, for a regular expression with the `u` flag. `\b` only knows [A-Za-z0-9_], so it
 * misses a name that starts or ends with `$` or a letter outside ASCII (`$fetch`, `été`).
 */
export const wholeWord = (name) => `(?<![\\p{L}\\p{N}\\p{M}_$])${escapeRegExp(name)}(?![\\p{L}\\p{N}\\p{M}_$])`;
