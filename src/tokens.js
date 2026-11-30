/**
 * VK_ACCESS_TOKEN may hold the tokens of several communities: someone running
 * a hundred of them should not need a hundred copies of the server, each with
 * its own copy of every tool. VK tokens contain neither commas nor whitespace,
 * so either separates them — a comma on one line, or one token per line.
 * Empty pieces are dropped and repeats collapse; order is kept, because the
 * first token is the one that serves reads.
 */
export function parseTokens(value) {
  return [...new Set(String(value ?? '').split(/[\s,]+/).filter(Boolean))];
}
