import type { RedactionFinding } from './types.js';

interface SecretPatternSpec {
  kind: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
  preview: (match: string) => string;
}

function maskPrefix(value: string, keep = 3): string {
  const clean = value.trim();
  const prefix = clean.slice(0, Math.min(keep, clean.length));
  return `${prefix}***[REDACTED]`;
}

const SECRET_PATTERNS: SecretPatternSpec[] = [
  {
    kind: 'pem-private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => '[PEM_PRIVATE_KEY_REDACTED]',
    preview: () => '[PEM_PRIVATE_KEY_REDACTED]',
  },
  {
    kind: 'api-token',
    regex:
      /\b(?:sk-ant-[A-Za-z0-9_-]{12,}|sk_(?:live|test)_[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,})\b/g,
    replace: (match: string) => maskPrefix(match, 3),
    preview: (match: string) => maskPrefix(match, 3),
  },
  {
    kind: 'jwt-token',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: (match: string) => maskPrefix(match, 3),
    preview: (match: string) => maskPrefix(match, 3),
  },
  {
    kind: 'auth-header',
    regex: /\b(Authorization\s*:\s*(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{6,})/gi,
    replace: (_m: string, prefix: string, secret: string) => `${prefix}${maskPrefix(secret, 3)}`,
    preview: () => 'Authorization: ***[REDACTED]',
  },
  {
    kind: 'bearer-inline',
    regex: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{10,})/g,
    replace: (_m: string, prefix: string, secret: string) => `${prefix}${maskPrefix(secret, 3)}`,
    preview: () => 'Bearer ***[REDACTED]',
  },
  {
    kind: 'cookie-header',
    regex: /\b((?:Set-)?Cookie\s*:\s*)([^\r\n;]{6,})/gi,
    replace: (_m: string, prefix: string) => `${prefix}***[REDACTED]`,
    preview: () => 'Cookie: ***[REDACTED]',
  },
  {
    kind: 'url-userinfo',
    regex: /\b((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
    replace: (_m: string, scheme: string, user: string) => `${scheme}${user}:***[REDACTED]@`,
    preview: () => 'url-userinfo:***[REDACTED]',
  },
  {
    kind: 'env-assignment',
    regex:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|AUTH_TOKEN|ACCESS_KEY)[A-Z0-9_]*\s*[:=]\s*)(['"]?)([^\s'"`,;]{8,})\2/g,
    replace: (_m: string, prefix: string, quote: string, val: string) =>
      `${prefix}${quote}${maskPrefix(val, 3)}${quote}`,
    preview: (_m: string) => 'env:***[REDACTED]',
  },
];

const HOST_PATH_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  { regex: /[A-Za-z]:\\Users\\[^\\\s"'`<>|]+/gi, replacement: '<HOME>' },
  { regex: /[A-Za-z]:\/Users\/[^/\s"'`<>|]+/gi, replacement: '<HOME>' },
  { regex: /\/Users\/[^/\s"'`<>|]+/g, replacement: '<HOME>' },
  { regex: /\/home\/[^/\s"'`<>|]+/g, replacement: '<HOME>' },
];

export function redactText(input: string): { text: string; findings: RedactionFinding[] } {
  let out = input;
  const findings: RedactionFinding[] = [];

  for (const spec of SECRET_PATTERNS) {
    out = out.replace(spec.regex, (...args: string[]) => {
      const fullMatch = args[0] ?? '';
      if (fullMatch.includes('***[REDACTED]') || fullMatch.includes('[PEM_PRIVATE_KEY_REDACTED]')) {
        return fullMatch;
      }
      findings.push({
        kind: spec.kind,
        preview: spec.preview(fullMatch),
      });
      return spec.replace(...args);
    });
  }

  for (const pathSpec of HOST_PATH_PATTERNS) {
    out = out.replace(pathSpec.regex, () => {
      findings.push({
        kind: 'host-path',
        preview: '<HOME>',
      });
      return pathSpec.replacement;
    });
  }

  return { text: out, findings };
}

export function containsSecrets(input: string): boolean {
  return redactText(input).findings.length > 0;
}
