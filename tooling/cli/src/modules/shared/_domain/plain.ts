/**
 * Text that another person or a server wrote, made safe to print. A terminal obeys control characters: they can
 * move the cursor and write over a line that the tool printed. Each one becomes "?", and so does each character
 * that changes the direction of the text.
 */
export function plain(text: string, max = 300): string {
  let out = ''
  for (const char of text) {
    const code = char.codePointAt(0)!
    const control = code < 0x20 || (code >= 0x7f && code <= 0x9f)
    const direction =
      code === 0x200e || code === 0x200f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)
    out += control || direction ? '?' : char
    if (out.length >= max) return out + '...'
  }
  return out
}

/** True when a text holds a character that `plain` would replace. */
export function hasControl(text: string): boolean {
  return plain(text, Infinity) !== text
}
