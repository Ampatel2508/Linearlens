/**
 * Parse JSON objects from LLM chat responses that may include thinking blocks,
 * markdown fences, or other leading noise.
 *
 * Ported from call-analyzer/app/services/llm_json.py.
 */

class JsonExtractionError extends Error {}

function stripMarkdownFences(text: string): string {
  const cleaned = text.replace(/```(?:json)?/gi, '').replace(/```/g, '');
  return cleaned.trim();
}

function stripRedactedThinking(text: string): string {
  let t = text.trim();

  // Paired tags (repeat for stacked blocks)
  while (true) {
    const newT = t.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
    if (newT === t) break;
    t = newT;
  }

  // Unterminated: opening tag with no closing tag — keep content from first JSON anchor.
  while (true) {
    const m = /<think>/i.exec(t);
    if (!m) break;
    const rest = t.slice(m.index + m[0].length);
    const anchorCandidates = [
      rest.indexOf('{"results"'),
      rest.indexOf('{"suggestions"'),
    ].filter((idx) => idx >= 0);
    const anchor =
      anchorCandidates.length > 0
        ? Math.min(...anchorCandidates)
        : rest.indexOf('{');
    if (anchor >= 0) {
      t = (t.slice(0, m.index) + rest.slice(anchor)).trim();
    } else {
      t = t.slice(0, m.index).trim();
      break;
    }
  }

  return t;
}

function jsonObjectStart(s: string): number {
  for (const anchor of ['{"results"', '{"suggestions"']) {
    const idx = s.indexOf(anchor);
    if (idx >= 0) return idx;
  }
  return s.indexOf('{');
}

function extractBalancedObject(cleaned: string, start: number): string {
  if (start < 0) {
    throw new JsonExtractionError('No JSON object found');
  }

  let depth = 0;
  let inString = false;
  let escape = false;
  let end: number | null = null;

  for (let index = start; index < cleaned.length; index++) {
    const char = cleaned[index];

    if (inString) {
      if (escape) {
        escape = false;
      } else if (char === '\\') {
        escape = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        end = index + 1;
        break;
      }
    }
  }

  if (end === null) {
    throw new JsonExtractionError('Incomplete JSON object');
  }

  return cleaned.slice(start, end);
}

/**
 * Parse the first JSON object from an LLM response.
 *
 * Handles markdown code fences, paired or unterminated <think> blocks,
 * and stray prose before {"results" / {"suggestions" or the first {.
 */
export function parseLlmJsonObject(raw: string): any {
  let cleaned = raw.trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    // fall through to cleanup
  }

  cleaned = stripMarkdownFences(cleaned);
  cleaned = stripRedactedThinking(cleaned);
  cleaned = cleaned.trim();

  const start = jsonObjectStart(cleaned);
  if (start === -1) {
    throw new JsonExtractionError('No JSON object found');
  }

  const fragment = extractBalancedObject(cleaned, start);
  return JSON.parse(fragment);
}

/**
 * Best-effort recovery for a response cut off mid-object (e.g. a reasoning model that
 * hit its token budget before closing its JSON). Closes any open string and any open
 * braces at the point of truncation and tries to parse the result.
 *
 * Returns null when there is nothing to salvage (not truncated, or still unparsable
 * once repaired) — callers should fall back to their normal failure path in that case.
 */
export function tryParseTruncatedJsonObject(raw: string): any | null {
  let cleaned = raw.trim();
  cleaned = stripMarkdownFences(cleaned);
  cleaned = stripRedactedThinking(cleaned);
  cleaned = cleaned.trim();

  const start = jsonObjectStart(cleaned);
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escape = false;

  for (let index = start; index < cleaned.length; index++) {
    const char = cleaned[index];
    if (inString) {
      if (escape) escape = false;
      else if (char === '\\') escape = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }

  if (depth <= 0) return null;

  let repaired = cleaned.slice(start);
  if (inString) repaired += '"';
  else repaired = repaired.replace(/,\s*$/, '');
  repaired += '}'.repeat(depth);

  try {
    return JSON.parse(repaired);
  } catch {
    return null;
  }
}
