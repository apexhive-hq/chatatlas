const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'of', 'on', 'or', 'our', 'please', 'so',
  'that', 'the', 'their', 'then', 'there', 'these', 'they', 'this', 'to', 'use',
  'using', 'was', 'we', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
  'you', 'your', 'can', 'could', 'would', 'should', 'need', 'help', 'let',
]);

const HAN_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const LATIN_WORD_RE = /[a-z0-9][a-z0-9._:/-]{1,63}/gi;
const CAMEL_SPLIT_RE = /([a-z0-9])([A-Z])/g;

function splitSubTokens(raw: string): string[] {
  const parts = new Set<string>();
  const lower = raw.toLowerCase();
  if (lower.length >= 2) parts.add(lower);

  const camelExpanded = raw.replace(CAMEL_SPLIT_RE, '$1 $2').toLowerCase();
  for (const piece of camelExpanded.split(/[^a-z0-9]+/)) {
    if (piece.length >= 2) parts.add(piece);
  }
  return [...parts];
}

export function tokenizeToArray(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (tok: string) => {
    if (!tok || seen.has(tok)) return;
    seen.add(tok);
    out.push(tok);
  };

  for (const match of text.matchAll(LATIN_WORD_RE)) {
    const raw = match[0];
    for (const sub of splitSubTokens(raw)) {
      if (!STOPWORDS.has(sub)) add(sub);
    }
  }

  for (const match of text.matchAll(HAN_RUN_RE)) {
    const run = match[0];
    const chars = [...run];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch) add(ch);
      if (i + 1 < chars.length) {
        add(`${ch}${chars[i + 1]}`);
      }
    }
  }

  return out;
}

/** Build an FTS5-indexable whitespace-separated string with Latin sub-tokens and CJK unigrams/bigrams. */
export function buildIndexTokensText(text: string): string {
  const tokens: string[] = [];
  for (const match of text.matchAll(LATIN_WORD_RE)) {
    for (const sub of splitSubTokens(match[0])) {
      tokens.push(sub);
    }
  }
  for (const match of text.matchAll(HAN_RUN_RE)) {
    const chars = [...match[0]];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch) tokens.push(ch);
      if (i + 1 < chars.length) {
        tokens.push(`${ch}${chars[i + 1]}`);
      }
    }
  }
  return tokens.join(' ');
}

export interface TolerantQueryResult {
  ftsQuery: string;
  clues: string[];
}

/** Build a fail-safe OR-joined FTS5 MATCH string that never crashes on punctuation or operators. */
export function buildTolerantFtsQuery(rawQuery: string): TolerantQueryResult {
  const tokens = tokenizeToArray(rawQuery).slice(0, 24);
  if (tokens.length === 0) {
    return { ftsQuery: '', clues: [] };
  }
  const safeTerms = tokens
    .map((t) => t.replace(/"/g, '').trim())
    .filter((t) => t.length > 0);
  if (safeTerms.length === 0) {
    return { ftsQuery: '', clues: [] };
  }
  const ftsQuery = safeTerms.map((t) => `"${t}"`).join(' OR ');
  return { ftsQuery, clues: safeTerms };
}

export function extractStructuralAnchors(text: string): {
  fileRefs: string[];
  identifiers: string[];
} {
  const fileRefs = new Set<string>();
  const identifiers = new Set<string>();

  const pathRe = /(?:^|[\s(`'"])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+|\.[a-z][a-z0-9_-]{1,24})\b/g;
  for (const match of text.matchAll(pathRe)) {
    const candidate = (match[1] ?? '').trim();
    if (candidate.length >= 3 && candidate.length <= 120 && !candidate.startsWith('http')) {
      fileRefs.add(candidate);
    }
  }

  const extFileRe = /\b[A-Za-z0-9_-]+\.(?:ts|js|mjs|cjs|tsx|jsx|py|rs|go|sql|json|yaml|yml|md|css|html|toml|vscdb|har)\b/gi;
  for (const match of text.matchAll(extFileRe)) {
    fileRefs.add(match[0]);
  }

  const codeRe = /\b(?:HTTP\s*[45]\d{2}|E[A-Z0-9]{2,12}|[45]\d{2}|oauth|webhook|sqlite|css|invoice|docker|postgres)\b/gi;
  for (const match of text.matchAll(codeRe)) {
    identifiers.add(match[0].toLowerCase());
  }

  return {
    fileRefs: [...fileRefs].slice(0, 20),
    identifiers: [...identifiers].slice(0, 20),
  };
}

export function topKeywords(text: string, maxCount = 12): string[] {
  const freq = new Map<string, number>();
  for (const match of text.matchAll(LATIN_WORD_RE)) {
    for (const sub of splitSubTokens(match[0])) {
      if (STOPWORDS.has(sub) || sub.length < 3 || /^\d+$/.test(sub)) continue;
      freq.set(sub, (freq.get(sub) ?? 0) + 1);
    }
  }
  for (const match of text.matchAll(HAN_RUN_RE)) {
    const chars = [...match[0]];
    for (let i = 0; i + 1 < chars.length; i += 1) {
      const bigram = `${chars[i]}${chars[i + 1]}`;
      freq.set(bigram, (freq.get(bigram) ?? 0) + 1);
    }
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxCount)
    .map(([word]) => word);
}
