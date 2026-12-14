// SQLite searches recording metadata for literal, whitespace-separated terms.
export class CatalogText {
  static terms(text: string): string[] {
    return text.toLowerCase().trim().split(/\s+/).filter(Boolean);
  }

  static utteranceCase(source: string): string {
    if (source !== source.toUpperCase()) return source;
    return source.toLowerCase()
      .replace(/\bi\b/g, 'I')
      .replace(/(^|[.!?]\s+)([^\p{L}\p{N}]*)(\p{L})/gu,
        (_, boundary, prefix, letter) => boundary + prefix + letter.toUpperCase());
  }

  static highlight(text: string, terms: string[]): {text: string; matched: boolean}[] {
    const unique = [...new Set(terms)].filter(Boolean).sort((a,b) => b.length - a.length);
    if (!unique.length) return [{text, matched:false}];
    const escaped = unique.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // Keep the transcript's casing and punctuation. A topic like "cat" must not match "catalog".
    const word = '[\\p{L}\\p{M}\\p{N}_]';
    return text.split(new RegExp('(?<!' + word + ')(' + escaped.join('|') + ')(?!' + word + ')', 'iu'))
      .map((part, index) => ({text:part, matched:index % 2 === 1}))
      .filter(part => part.text.length > 0);
  }

  static appendHighlighted(parent: HTMLElement, text: string, terms: string[]) {
    for (const part of this.highlight(text, terms)) {
      if (part.matched) {
        const match = document.createElement('strong');
        match.textContent = part.text;
        parent.append(match);
      } else parent.append(part.text);
    }
  }
}
