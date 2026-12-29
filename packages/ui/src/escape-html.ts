const HTML_ESCAPE_TEST = /[&<>"']/u;

const HTML_ESCAPE_PATTERN = /[&<>"']/gu;

const HTML_ESCAPES = new Map<string, string>([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);

export function escapeHtml(value: string): string {
  if (!HTML_ESCAPE_TEST.test(value)) return value;

  return value.replace(HTML_ESCAPE_PATTERN, match => HTML_ESCAPES.get(match) ?? match);
}
