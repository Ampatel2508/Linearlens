/** Post-process LLM plain-text summaries so UI shows only the requested language.
 * Ported from call-analyzer/app/services/summary_text.py.
 */

export function stripHtmlLikeTags(text: string): string {
  return text.replace(/<[^>]*>/g, '');
}

function lineHasScript(line: string, script: 'hindi' | 'gujarati'): boolean {
  if (script === 'hindi') return /[ऀ-ॿ]/.test(line);
  if (script === 'gujarati') return /[઀-૿]/.test(line);
  return false;
}

function dropTrailingLinesWithoutScript(
  text: string,
  script: 'hindi' | 'gujarati',
): string {
  const lines = text.split('\n');
  while (lines.length && !lines[lines.length - 1].trim()) {
    lines.pop();
  }
  while (
    lines.length &&
    lines[lines.length - 1].trim() &&
    !lineHasScript(lines[lines.length - 1], script)
  ) {
    lines.pop();
  }
  return lines.join('\n').trim();
}

/**
 * Drop a leading block in the wrong script (common when models emit English reasoning
 * before a Hindi/Gujarati summary). Optionally drop trailing English-only lines.
 */
export function trimToRequestedScript(
  text: string,
  suggestionLanguage: string | null | undefined,
): string {
  if (!text || !suggestionLanguage) return text;

  const lang = suggestionLanguage.toLowerCase();
  let stripped = text.trim();

  if (lang === 'hindi') {
    const m = /[ऀ-ॿ]/.exec(stripped);
    if (m) stripped = stripped.slice(m.index).replace(/^\s+/, '');
    return dropTrailingLinesWithoutScript(stripped, 'hindi');
  }

  if (lang === 'gujarati') {
    const m = /[઀-૿]/.exec(stripped);
    if (m) stripped = stripped.slice(m.index).replace(/^\s+/, '');
    return dropTrailingLinesWithoutScript(stripped, 'gujarati');
  }

  return stripped;
}

/** Strip tags, then trim mixed-language wrappers for Hindi/Gujarati requests. */
export function sanitizeSummaryPlaintext(
  raw: string,
  suggestionLanguage: string | null | undefined,
): string {
  let text = stripHtmlLikeTags(raw).trim();
  text = trimToRequestedScript(text, suggestionLanguage);
  return text.trim();
}
