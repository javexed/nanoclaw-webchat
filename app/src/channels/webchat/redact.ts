/**
 * Sensitive-data redaction for webchat.
 *
 * Applied before sending message bodies to PWA clients (and to Web Push
 * payloads) so credentials surfaced in agent output don't leak to the chat
 * surface or to push providers. v2 has no host-wide redaction layer; this is
 * a webchat-internal utility.
 */

interface RedactPattern {
  pattern: RegExp;
  label: string;
  keep?: { prefix?: number; suffix?: number };
}

const PATTERNS: RedactPattern[] = [
  // Anthropic API keys
  { pattern: /sk-ant-api03-[A-Za-z0-9_-]{80,}/g, label: 'ANTHROPIC_KEY', keep: { prefix: 14, suffix: 4 } },
  // Anthropic OAuth tokens
  { pattern: /sk-ant-oat01-[A-Za-z0-9_-]{40,}/g, label: 'ANTHROPIC_TOKEN', keep: { prefix: 14, suffix: 4 } },
  // Generic sk- keys (Stripe, OpenAI, etc.)
  { pattern: /sk-[A-Za-z0-9_-]{20,}/g, label: 'API_KEY', keep: { prefix: 3, suffix: 4 } },
  // GitHub tokens
  { pattern: /gh[ps]_[A-Za-z0-9_]{30,}/g, label: 'GITHUB_TOKEN', keep: { prefix: 4, suffix: 4 } },
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/g, label: 'GITHUB_PAT', keep: { prefix: 11, suffix: 4 } },
  // AWS access keys
  { pattern: /AKIA[A-Z0-9]{12,}/g, label: 'AWS_KEY', keep: { prefix: 4, suffix: 4 } },
  // Slack tokens
  { pattern: /xox[bpras]-[A-Za-z0-9-]{10,}/g, label: 'SLACK_TOKEN', keep: { prefix: 5, suffix: 4 } },
  // Discord bot tokens
  {
    pattern: /[MN][A-Za-z0-9]{23,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g,
    label: 'DISCORD_TOKEN',
    keep: { prefix: 5, suffix: 4 },
  },
  // Azure / Entra client secrets (tilde is a strong signal)
  {
    pattern: /[A-Za-z0-9_-]{8,}~[A-Za-z0-9~._-]{20,}/g,
    label: 'CLIENT_SECRET',
    keep: { prefix: 4, suffix: 4 },
  },
  // PEM private keys
  {
    pattern: /-----BEGIN\s+(RSA\s+)?PRIVATE\s+KEY-----[\s\S]*?-----END\s+(RSA\s+)?PRIVATE\s+KEY-----/g,
    label: 'PRIVATE_KEY',
  },
  // Connection strings with passwords. The user/password segments must NOT
  // contain `/` so we don't match URLs whose path happens to look like
  // `host/segment:other@thing` (false-positive that mangles benign chat).
  { pattern: /:\/\/[^/:\s]+:([^@\s/]{8,})@/g, label: 'CONN_PASSWORD', keep: { prefix: 0, suffix: 0 } },
  // Env-style secrets: KEY=value
  {
    pattern: /(?:PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY|AUTH_TOKEN|ACCESS_KEY)\s*=\s*['"]?([^\s'"`,;]{8,})['"]?/gi,
    label: 'ENV_SECRET',
  },
  // Conversational credentials. Two anti-cascade guards:
  //   1. Leading `\b` skips trigger words inside already-bracketed labels
  //      where the prior char is `_` (e.g. `password` inside `_PASSWORD:`).
  //   2. `(?!\[)` lookahead skips values that are themselves a bracketed
  //      redaction (e.g. `API_KEY=[ENV_SECRET:****]` shouldn't get re-masked).
  // Without these the PASSWORD/SECRET rules re-eat earlier rules' output and
  // the greedy `\S{4,}` can swallow following non-secret content (like the
  // host in a connection string).
  {
    pattern: /\b(?:pass(?:word)?|pwd|passcode|pin)\s*(?::|is|=)\s*['"]?(?!\[)(\S{4,})['"]?/gi,
    label: 'PASSWORD',
  },
  {
    pattern: /\b(?:secret|token|api[_-]?key|auth[_-]?key|access[_-]?key)\s*(?::|is|=)\s*['"]?(?!\[)(\S{6,})['"]?/gi,
    label: 'SECRET',
  },
];

/**
 * A value that names a secret rather than holding one: a shell or PowerShell
 * variable, command substitution, %VAR%, {{template}} or <placeholder>. The
 * key=value rules leave these alone (`dbPassword="$DB_PASSWORD"`).
 */
// Each form must be whole: an unbraced variable is upper-case (`$DB_PASSWORD`,
// not `$ecretPassw0rd`), a placeholder closes (`<your-password>`, not
// `<hunter2`), a substitution closes its parenthesis. A real secret that
// merely starts with `$` or `<` is masked.
const REFERENCE =
  /^(?:\$\{[A-Za-z_]\w*\}|\$[A-Z_][A-Z0-9_]*|\$\([^()]*\)|\$env:[A-Za-z_]\w*|%[A-Za-z_]\w*%|\{\{[^{}]*\}\}|<[A-Za-z][\w .-]{0,40}>)['"]?[,;)]?$/;

/**
 * "the password is required": after "is", one of these words is prose, not a
 * password. A list, not "any lowercase word": "my password is letmein" is a
 * password.
 */
const PROSE_WORD =
  /^(?:blank|empty|required|missing|wrong|incorrect|invalid|correct|valid|set|unset|not|none|null|optional|needed|expired|changed|reset|stored|saved|hidden|masked|redacted|the|a|an|your|my|our|their|its|in|on|at|for|too|still|now|here|there|below|above|same|different|weak|strong|long|short|new|old|available|unavailable|enabled|disabled|sensitive|generated|encrypted|hashed|known|unknown|shown|visible|safe|configured|provided|ready|attached|included|rotated|revoked|working|real|actual|fake|plain|simple|easy|hard|obvious|fine|ok|okay|good|bad|important|mandatory|shared|personal|private|public|temporary|permanent|default|random|unique|complex|broken|compromised|leaked|exposed|right|also|only|just|probably|usually|always|never|currently|already|correctly|incorrectly|gone|lost|done|off|fixed|updated|deleted|removed|active|inactive|locked|unlocked|pending|accepted|rejected|cleared|different)[^\w\s]*$/;

/** A `<placeholder with spaces>` the value regex cut at its first space: closed within the next few words. */
const PLACEHOLDER = /^['"]?<[A-Za-z][\w .-]{0,40}>/;

function maskValue(value: string, label: string, keep?: { prefix?: number; suffix?: number }): string {
  const prefix = keep?.prefix ?? 0;
  const suffix = keep?.suffix ?? 0;
  if (prefix + suffix >= value.length) return `[${label}:****]`;
  const head = prefix > 0 ? value.slice(0, prefix) : '';
  const tail = suffix > 0 ? value.slice(-suffix) : '';
  return `[${label}:${head}****${tail}]`;
}

/**
 * Scan text for sensitive patterns and replace them with masked versions.
 * Returns the original text if nothing sensitive is found.
 */
export function redactSensitiveData(text: string): string {
  let result = text;
  for (const { pattern, label, keep } of PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, (match: string, ...args: unknown[]) => {
      const value = args[0];
      const offset = args[args.length - 2] as number;
      const whole = args[args.length - 1] as string;
      if (typeof value === 'string' && REFERENCE.test(value)) return match;
      if (typeof value === 'string' && /^['"]?</.test(value)) {
        const at = offset + match.lastIndexOf(value);
        if (PLACEHOLDER.test(whole.slice(at, at + 48))) return match;
      }
      if (label === 'CONN_PASSWORD') {
        const colonAt = match.indexOf(':', 3);
        const atSign = match.lastIndexOf('@');
        if (colonAt >= 0 && atSign > colonAt) {
          const password = match.slice(colonAt + 1, atSign);
          return match.slice(0, colonAt + 1) + maskValue(password, label, keep) + match.slice(atSign);
        }
      }
      if (label === 'ENV_SECRET') {
        const eqIdx = match.indexOf('=');
        if (eqIdx >= 0) {
          const key = match.slice(0, eqIdx + 1);
          const val = match.slice(eqIdx + 1).replace(/^['"]|['"]$/g, '');
          return key + maskValue(val, label, { prefix: 0, suffix: 0 });
        }
      }
      if (label === 'PASSWORD' || label === 'SECRET') {
        const sep = match.match(/^(.+?(?::|is|=)\s*['"]?)(.+?)(['"]?)$/i);
        if (sep && /\bis\s*['"]?$/i.test(sep[1]) && PROSE_WORD.test(sep[2])) return match;
        if (sep) return sep[1] + maskValue(sep[2], label, { prefix: 0, suffix: 0 }) + sep[3];
      }
      return maskValue(match, label, keep);
    });
  }
  return result;
}

/**
 * Redact a message's content. Structured messages (approval and skill-draft
 * cards, a2a copies) store JSON: run the redaction over each string inside it,
 * never over the raw JSON, where a masked value could swallow an escaped quote
 * ("password is required\"" became "password is [PASSWORD:****]"") and leave
 * the client unable to parse the card. Anything else is redacted as text.
 */
export function redactMessageContent(content: string): string {
  const t = content.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      JSON.parse(content);
    } catch {
      return redactSensitiveData(content);
    }
    // Valid JSON: its string literals are the only quoted runs, so each can be
    // redacted in place. Everything else (spacing, key order, numbers too big
    // for a double) stays byte for byte.
    return content.replace(/"(?:[^"\\]|\\.)*"/g, (lit) => {
      const v = JSON.parse(lit) as string;
      const r = redactSensitiveData(v);
      return r === v ? lit : JSON.stringify(r);
    });
  }
  return redactSensitiveData(content);
}
