/**
 * Text from an indexed repository (file names, headings, signatures, comments) reaches the agent
 * inside tool results and hook context. Characters that are invisible or that steer a terminal or
 * the reading direction must not ride along: a control character could clear or rewrite what a
 * terminal shows, and a bidi override makes text read differently from what it is.
 */

// C0 controls but tab, newline, carriage return (CRLF files) and the vertical tab and form feed of
// page breaks (C, Python; harmless in a terminal, and an edit must match them), DEL, C1 controls, bidi embeddings/overrides/isolates, line and
// paragraph separators
export const UNSAFE_CHARS = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g;
// in a file name a newline or a tab is unsafe too: one line of a listing could pose as two
const UNSAFE_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u2028\u2029]/;

/** Whether a repository-relative path holds a character no listing can show faithfully. */
export const unsafeName = (rel) => UNSAFE_IN_NAME.test(rel);

/** `text` with each unsafe character written as a visible escape (`\u202e`). */
export function safeText(text) {
    return String(text).replace(UNSAFE_CHARS, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
