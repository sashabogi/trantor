// maskSecrets and its helpers, taken from Floorplan v0.11.0 lib/health.mjs (same sha and licence as
// the other vendored files; the health check itself is NOT vendored).
// Vendored from Floorplan v0.11.0 (haydenschmitty/floorplan @ 94f81b463b7617e06d873ac71323ce71644c8399,
// MIT, see LICENSE.floorplan in this folder). Kept whole on purpose; Trantor's project map builds on it.

import { blockComments } from './common.mjs';

export const lineIndex = (src) => {
  const starts = [0];
  for (let i = 0; i < src.length; i++) if (src.charCodeAt(i) === 10) starts.push(i + 1);
  return (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
};

/** Shannon entropy in bits per character: random keys score ~4+, words and placeholders ~2-3. */
function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) || 0) + 1);
  let e = 0;
  for (const n of counts.values()) { const p = n / s.length; e -= p * Math.log2(p); }
  return e;
}

// Files where keys are usually fake: tests, fixtures, examples, docs.
const TEST_FILE = /(^|\/)(tests?|__tests__|__mocks__|spec|specs|e2e|fixtures?|testdata|mocks?)\/|\.(test|spec|stories)\.[a-z]+$|(^|\/)test_[^/]*\.py$|_test\.(py|go)$|(^|\/)conftest\.py$/i;
const EXAMPLE_FILE = /(^|\/)(examples?|samples?|docs?|demo)\/|\.(example|sample|template|dist|tmpl)(\.|$)|(^|\/)[^/]*example[^/]*$/i;
// The same "your key here" and "change this" words in Portuguese, Spanish, French and German, whole words only
// (between separators), so a random key that happens to hold the letters "sua" or "ici" is still a key.
const PLACEHOLDER_WORDS = 'generate'
  + '|sua|seu|aqui|aquí|troque|trocar|altere|alterar|mude|mudar|substitua|substituir|defina|definir|coloque|insira|gere|gerar|exemplo'
  + '|tu|cambia|cambiar|cambiame|cámbiame|reemplaza|reemplazar|genera|generar|ejemplo'
  + '|votre|ici|changez|changer|remplacez|remplacer|modifiez|générez|generez|exemple'
  + '|dein|deine|hier|ändern|aendern|ersetzen|beispiel';
const PLACEHOLDER = new RegExp(String.raw`your|xxxx|example|changeme|change[-_]?me|placeholder|replace|dummy|fake|sample|redacted|insert|<[^>]*>|\$\{|\{\{|%\(|\*\*\*|0{8,}|1234567|abcdef|_here\b|-here\b`
  + String.raw`|(?<![\p{L}\d])(?:${PLACEHOLDER_WORDS})(?![\p{L}\d])`, 'iu');

// ---------- 1. secrets ----------

// Well-known key formats. `sev` defaults to high; `live` formats are flagged even in test files.
const FORMATS = [
  { re: /\bAKIA[0-9A-Z]{16}\b/g, what: 'an Amazon Web Services (AWS) access key', svc: 'AWS', live: true },
  { re: /\b(?:sk|rk)_live_[0-9a-zA-Z]{20,}/g, what: 'a Stripe live secret key', svc: 'Stripe', live: true },
  { re: /\b(?:sk|rk)_test_[0-9a-zA-Z]{20,}/g, what: 'a Stripe test key', svc: 'Stripe', sev: 'medium' },
  { re: /\bwhsec_[A-Za-z0-9]{24,}/g, what: 'a Stripe webhook signing secret', svc: 'Stripe' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, what: 'a GitHub access token', svc: 'GitHub', live: true },
  { re: /\bgithub_pat_[A-Za-z0-9_]{50,}/g, what: 'a GitHub access token', svc: 'GitHub', live: true },
  { re: /\bglpat-[A-Za-z0-9_-]{20,}/g, what: 'a GitLab access token', svc: 'GitLab', live: true },
  { re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g, what: 'a Slack token', svc: 'Slack', live: true },
  { re: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]{20,}/g, what: 'a Slack webhook address (anyone with it can post to your Slack)', svc: 'Slack', sev: 'medium' },
  { re: /\bAIza[0-9A-Za-z_\-]{35}\b/g, what: 'a Google API key', svc: 'Google Cloud', sev: 'medium', skipIf: /firebase|authDomain|messagingSenderId/i },
  { re: /\bGOCSPX-[A-Za-z0-9_\-]{20,}/g, what: 'a Google sign-in client secret', svc: 'Google Cloud' },
  { re: /\bsk-ant-[a-z]+\d*-[A-Za-z0-9_\-]{40,}/g, what: 'an Anthropic (Claude) API key', svc: 'Anthropic', live: true },
  { re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{16,}T3BlbkFJ[A-Za-z0-9_\-]{16,}/g, what: 'an OpenAI API key', svc: 'OpenAI', live: true },
  { re: /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_\-]{40,}/g, what: 'an OpenAI API key', svc: 'OpenAI', live: true },
  // (a passphrase-protected key, ENCRYPTED PRIVATE KEY or Proc-Type: 4,ENCRYPTED, is left alone: see encryptedKeyAt)
  { re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY(?: BLOCK)?-----/g, what: 'a private key', svc: null, whole: true },
  { re: /\bSG\.[A-Za-z0-9_\-]{22}\.[A-Za-z0-9_\-]{43}\b/g, what: 'a SendGrid email API key', svc: 'SendGrid', live: true },
  { re: /\bsq0csp-[0-9A-Za-z_\-]{40,}/g, what: 'a Square app secret', svc: 'Square', live: true },
  { re: /\bsq0atp-[0-9A-Za-z_\-]{20,}/g, what: 'a Square access token', svc: 'Square', live: true },
  { re: /\bEAAA[A-Za-z0-9_\-]{60,}/g, what: 'a Square access token', svc: 'Square', live: true },
  { re: /\bshp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}\b/g, what: 'a Shopify access token', svc: 'Shopify', live: true },
  { re: /\bhf_[A-Za-z0-9]{30,}\b/g, what: 'a Hugging Face token', svc: 'Hugging Face', live: true },
  { re: /\bnpm_[A-Za-z0-9]{36}\b/g, what: 'an npm publishing token', svc: 'npm', live: true },
  { re: /\bsbp_[a-f0-9]{40}\b/g, what: 'a Supabase account token', svc: 'Supabase', live: true },
  { re: /\bsb_secret_[A-Za-z0-9_\-]{20,}/g, what: 'a Supabase secret key', svc: 'Supabase', live: true },
  { re: /\b\d{8,10}:AA[0-9A-Za-z_\-]{33}\b/g, what: 'a Telegram bot token', svc: 'Telegram', live: true },
  { re: /\bdop_v1_[a-f0-9]{64}\b/g, what: 'a DigitalOcean token', svc: 'DigitalOcean', live: true },
  { re: /\bpat[A-Za-z0-9]{14}\.[a-f0-9]{64}\b/g, what: 'an Airtable token', svc: 'Airtable', live: true },
];
// A key starts where a run of key characters starts: "\b" alone would also try from inside "sk-sk-sk-…" or
// "xoxb-xoxb-…" at every repeat, and each try scans to the end of the run (quadratic on a hostile file).
for (const fm of FORMATS) if (fm.re.source.startsWith('\\b')) fm.re = new RegExp(`(?<![A-Za-z0-9_\\-.])${fm.re.source.slice(2)}`, fm.re.flags);
const JWT = /(?<![A-Za-z0-9_\-.])eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{20,}/g;
const DB_URL = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?)(?:\+\w+)?:\/\/([^:\s\/'"@]{1,200}):([^@\s'"]{1,200})@([^\/\s'":?,]+)/g;
// .NET-style connection strings: "Server=db.example.com;User Id=app;Password=…;". Each part is bounded and
// ends at ";", so a long line of look-alikes can't make every match scan to its end.
const ADO_CONN = /\b(?:Server|Host|Data Source|Address|Addr)\s*=[^"'\n;]{0,200};(?:[^"'\n;]{0,200};){0,10}?[ \t]*(?:Password|Pwd)\s*=\s*([^;"'\n]{1,200})/gi;
// SQL Server's names for this computer: (localdb)\MSSQLLocalDB, (local), "."
const ADO_LOCAL_HOST = /^(\(localdb\)|\(local\)|\.)$/i;
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|db|postgres|mysql|redis|mongo|database|host\.docker\.internal)$/i;

// Names that hold secrets (after camelCase → snake_case). Public-by-design keys are excluded below.
const SECRET_NAME = /(?:^|[_.-])(api_?key|apikey|secret(?:_?key)?|client_?secret|app_?secret|token|access_?token|refresh_?token|auth_?token|authtoken|bearer_?token|passw(?:or)?d|passwd|pwd|private_?key|secret_?access_?key|signing_?(?:key|secret)|signature_?key|webhook_?secret|encryption_?key|auth(?:orization)?_?key|master_?key|credentials?)$/i;
const PUBLIC_NAME = /(^|_)(public|publishable|anon|site_?key|example|sample|test|dummy|fake|mock|placeholder|default|field|label|header|name|type|url|uri|endpoint|path|file|env|var|prefix|length|len|min|max|regex|pattern|format|expires?|ttl)(_|$)|^(next_public|vite|react_app|expo_public|nuxt_public|gatsby)_/i;
const ENV_LOOKUP = /Environment\.GetEnvironmentVariable|GetConnectionString\(|Configuration\[|os\.environ|os\.getenv|getenv\(|process\.env|import\.meta\.env|ENV\[|ENV\.fetch|System\.getenv|Deno\.env|secrets\.|config\(\s*['"]|env\(\s*['"]|\$\{\{/;
const PASSWORD_NAME = /pass|pwd/i;
const CONFIG_LANGS = new Set(['yaml', 'yml', 'ini', 'cfg', 'conf', 'properties', 'env', 'toml']);

const snake = (s) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const kindFromName = (name) => {
  const n = snake(name);
  if (/pass|pwd/.test(n)) return 'a password';
  if (/private_?key/.test(n)) return 'a private key';
  if (/token/.test(n)) return 'an access token';
  if (/api_?key|apikey/.test(n)) return 'an API key';
  if (/credential/.test(n)) return 'login credentials';
  return 'a secret key';
};
const mask = (v, password) => password || v.length < 12 ? `${v.length} characters` : `starts “${v.slice(0, 4)}…”, ${v.length} characters`;

// A stored password hash isn't the password: bcrypt / argon2 / scrypt / crypt(3) ($2b$…, $argon2id$…,
// $6$…), Django's pbkdf2_sha256$…, LDAP's {SSHA}…, and anything kept under a name that says it's a hash.
const HASHED_VALUE = /^\$(2[abxy]?|argon2(id|i|d)|scrypt|pbkdf2[\w-]*|[156]|y|7|sha\d*|md5)\$|^(pbkdf2_sha\d+|bcrypt(_sha256)?|argon2|scrypt|sha1|md5)\$|^\{(S?SHA\d*|SMD5|CRYPT|PBKDF2[\w-]*)\}/i;
// (HASH_SECRET, PASSWORD_HASH_KEY and HASH_SALT are the secret that makes the hash, so they don't count.)
const HASHED_NAME = /(^|_)(hash|hashed|hashes|digest|bcrypt|argon2?|scrypt|pbkdf2)(_(?!.*(secret|key|salt|pepper|token))|$)/i;
// Encrypted values are safe to commit (that's the point): dotenvx's encrypted:…, sops' ENC[AES256_GCM,…],
// Ansible Vault, AWS KMS ciphertext, HashiCorp Vault transit (vault:v1:…), age and PGP armour, OpenSSL's
// "Salted__" (U2FsdGVkX1…) and Python's Fernet (gAAAAA…).
const ENCRYPTED_VALUE = /^encrypted:[A-Za-z0-9+/=_-]{20,}|^ENC\[[A-Z0-9_]+,data:|^\$ANSIBLE_VAULT;|^!vault\b|^AQICAH[A-Za-z0-9+/=]{40,}$|^vault:v\d+:|^-----BEGIN (AGE ENCRYPTED FILE|PGP MESSAGE)-----|^U2FsdGVkX1[A-Za-z0-9+/=]{10,}|^gAAAAA[A-Za-z0-9_=-]{40,}/;
/** A value that's a password hash or ciphertext rather than the secret itself. */
export const protectedValue = (v, name = '') => ENCRYPTED_VALUE.test(v) || HASHED_VALUE.test(v) || HASHED_NAME.test(snake(name));

// A variable handed along, not a value: "$DB_PASSWORD" in a shell script or a PHP string, %DB_PASSWORD% on
// Windows, $env:DB_PASSWORD in PowerShell, $(dbPassword) in a pipeline or Makefile, #{password} in Ruby, or a
// few of them joined ("$DB_USER:$DB_PASSWORD"). The secret itself lives wherever that variable is set.
const VARIABLE_REF = String.raw`(?:\$[A-Za-z_]\w*|\$\{[A-Za-z_][\w.:-]*\}|\$\([A-Za-z_][\w.]*\)|#\{[A-Za-z_][\w.]*\}|%[A-Za-z_]\w*%|\$env:[A-Za-z_]\w*)`;
const VARIABLE_VALUE = new RegExp(`^${VARIABLE_REF}(?:[:@/._-]{1,3}${VARIABLE_REF})*$`, 'i');
// The words browsers' autofill reads (autoComplete="new-password"), not a password
const AUTOFILL_VALUE = /^(new-password|current-password|one-time-code)$/i;
// A path to one of the project's own files kept under a password-ish key, such as a map from page names to
// page files: 'confirm_password' => 'resources/js/pages/auth/confirm-password.tsx'
const FILE_PATH_VALUE = /^[\w@.-]+(?:\/[\w@.-]+)+\.(?:[cm]?[jt]sx?|vue|svelte|astro|php|py|rb|go|rs|java|kts?|swift|dart|html?|css|scss|less|md|txt|json|ya?ml|png|jpe?g|gif|svg|webp|ico)$/i;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/**
 * A ULID: a sortable record id (26 characters) whose first ten encode when it was made. A random key of the
 * same shape almost never decodes to a date between 2016 and a few years from now, so this tells them apart.
 */
export function isUlid(v) {
  if (!/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(v)) return false;
  let ms = 0;
  for (const c of v.slice(0, 10).toUpperCase()) ms = ms * 32 + CROCKFORD.indexOf(c);
  return ms >= Date.UTC(2016, 0, 1) && ms <= Date.now() + 5 * 365 * 864e5;
}

function valueLooksReal(v, name) {
  if (/\s/.test(v) || PLACEHOLDER.test(v)) return false;
  if (protectedValue(v, name)) return false;
  if (VARIABLE_VALUE.test(v) || FILE_PATH_VALUE.test(v) || AUTOFILL_VALUE.test(v)) return false;
  // a record id under a plain "…token" name (routeToken: '01J…'); access, auth, secret… tokens still count
  if (/token$/i.test(name) && !NOT_SITE_TOKEN.test(name) && isUlid(v)) return false;
  if (/^(none|null|nil|undefined|true|false|string|number|text|required|optional|bearer|basic|secret|token|password|test|dev|development|local|admin)$/i.test(v)) return false;
  if (/^[A-Z][A-Z0-9_]+$/.test(v)) return false;                 // the NAME of an env var
  if (/^env\([A-Za-z_][\w]*\)$/.test(v)) return false;           // Supabase config.toml reading one: "env(S3_SECRET_KEY)"
  if (/^[a-z_]+(\.[a-z_]+)+$/i.test(v)) return false;            // dotted identifier / key path
  if (/^(\.{0,2}\/|~\/|https?:\/\/|[a-z]:\\)/i.test(v)) return false; // paths and URLs
  if (/\.(json|pem|key|txt|ya?ml|env|crt|p12)$/i.test(v)) return false; // a file name, not the key
  if (/^x-[\w-]+$/i.test(v) || /^(application|text)\//.test(v)) return false;
  if (/^(.)\1+$/.test(v)) return false;
  if (/^(pass(word)?|secret|admin|test|user|changeit|letmein|qwerty|demo|guest|root|welcome)[\d!@#$._-]*$/i.test(v)) return false;
  if (PASSWORD_NAME.test(name)) return v.length >= 6 && !/^[a-z]+$/.test(v);
  return v.length >= 16 && entropy(v) >= 3.2 && /\d/.test(v) && /[a-zA-Z]/.test(v);
}

// Tokens that are public by design, because the browser has to send them: Cloudflare Web Analytics'
// beacon (data-cf-beacon='{"token":"…"}'), Mapbox public tokens (pk.…), and publishable keys, which services
// issue to be put in web pages: pk_… (Stripe, Clerk and others), Supabase's sb_publishable_…,
// PostHog's project key (phc_…) and Flutterwave's public key (FLWPUBK-…). Their secret partners (sk_…,
// sb_secret_…) are still found. A password is chosen by a person, so a "pk_" at its start excuses nothing.
const PUBLIC_TOKEN_LINE = /data-cf-beacon|cloudflareinsights\.com/i;
const PUBLIC_TOKEN_VALUE = /^pk\.[\w-]{20,}\.[\w-]{10,}$|^pk_(?:live_|test_)?[A-Za-z0-9_-]{10,}$|^sb_publishable_[A-Za-z0-9_-]{10,}$|^phc_[A-Za-z0-9]{20,}$|^FLWPUBK(?:_TEST)?-[A-Za-z0-9-]{20,}$/;
const publicByDesign = (value, name) => PUBLIC_TOKEN_VALUE.test(value) && !PASSWORD_NAME.test(name);

// A made-up value with a long run of the alphabet or the digits in it (…abcdefghij…, …0123456789…): a real key
// is random, and six in a row (up or down) turns up by chance in fewer than one in ten million keys.
const charClass = (c) => (c >= 48 && c <= 57 ? 1 : c >= 65 && c <= 90 ? 2 : c >= 97 && c <= 122 ? 3 : 0);
function hasSequence(v, min = 6) {
  let run = 1, dir = 0;
  for (let i = 1; i < v.length; i++) {
    const a = v.charCodeAt(i - 1), b = v.charCodeAt(i);
    const step = Math.abs(b - a) === 1 && charClass(a) && charClass(a) === charClass(b) ? b - a : 0;
    if (step && step === dir) run++;
    else { dir = step; run = step ? 2 : 1; }
    if (run >= min) return true;
  }
  return false;
}
// A site token handed to a browser tracker's script: the script reads it from the page, so every visitor has it.
// Names that say more than "token" (access, auth, secret…) and real key formats are never excused this way.
const SCRIPT_TAG = /<script\b|createElement\(\s*['"]script['"]\s*\)/i;
const TRACKER_FILE = /analytics|tracker|tracking|beacon|pixel|telemetry/i;
const NOT_SITE_TOKEN = /secret|passw|private|access|refresh|auth|bearer|api_?key|signing/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function trackerToken(name, value, src, file) {
  const n = snake(name);
  if (!/token$/.test(n) || NOT_SITE_TOKEN.test(n) || !SCRIPT_TAG.test(src)) return false;
  if (TRACKER_FILE.test(file.split('/').pop())) return true;
  const id = escapeRe(name), val = escapeRe(value);
  return new RegExp('<script\\b[^>]*\\bdata-[\\w-]+\\s*=\\s*(?:\\{\\s*' + id + '\\s*\\}|["\'`]' + val + ')', 'i').test(src)
    || new RegExp('dataset\\.\\w+\\s*=\\s*' + id + '\\b|setAttribute\\(\\s*[\'"]data-[\\w-]+[\'"]\\s*,\\s*' + id + '\\b').test(src);
}

/** 1-based line numbers inside docstrings or block comments (examples there aren't real config). */
function docLines(src, lang) {
  const set = new Set();
  if (!['python', 'typescript', 'javascript', 'java', 'kotlin', 'go', 'csharp', 'php', 'rust', 'swift'].includes(lang)) return set;
  const at = lineIndex(src);
  const spans = lang === 'python' ? [...src.matchAll(/("""|''')[\s\S]*?\1/g)].map((m) => [m.index, m.index + m[0].length]) : blockComments(src);
  for (const [s, e] of spans) { const a = at(s), b = at(e); for (let l = a; l <= b; l++) set.add(l); }
  return set;
}

/** A PEM private key block starting at `idx` that is passphrase-protected (legacy OpenSSL headers). */
const encryptedKeyAt = (src, idx) => /^[^\n]*\n(?:[^\n]*\n)?\s*Proc-Type:\s*4,\s*ENCRYPTED/.test(src.slice(idx, idx + 300));
/** A key file's head holds a private key that isn't passphrase-protected. */
const plainKeyIn = (head) => [...head.matchAll(/-----BEGIN ([A-Z ]*)PRIVATE KEY(?: BLOCK)?-----/g)].some((m) => !/ENCRYPTED/.test(m[1]) && !encryptedKeyAt(head, m.index));

/**
 * A name = "value" match that isn't one: the two answers of a choice (mode === 'signup' ? 'new-password' :
 * 'current-password'), where the first answer only looks like a name, or a psql variable the script fills in
 * from outside (PASSWORD :'app_password').
 */
function notAnAssignment(m, text, sqlish) {
  const [whole, q, name, , value] = m;
  const op = /^\s*(:=|=>|=|:)/.exec(whole.slice(q.length * 2 + name.length))?.[1];
  if (op !== ':') return false;
  if (q && /\?\s*$/.test(text.slice(0, m.index))) return true;
  // (psql reads :'name' as a variable with or without a space before it: PASSWORD:'app_password')
  return sqlish && !q && /^password$/i.test(name) && /^[A-Za-z_]\w*$/.test(value) && /^\s*:["']/.test(whole.slice(name.length));
}

function findSecrets(src, f, out) {
  const at = lineIndex(src);
  const isTest = TEST_FILE.test(f.path) || EXAMPLE_FILE.test(f.path);
  const seenLines = new Set();
  const add = (line, rec) => { if (seenLines.has(line)) return; seenLines.add(line); out.push({ k: 'secret', line, ...rec }); };

  for (const fm of FORMATS) {
    if (fm.skipIf?.test(src)) continue;
    for (const m of src.matchAll(fm.re)) {
      const v = m[0];
      if (isTest && (!fm.live || fm.whole)) continue;
      if (!fm.whole && (/EXAMPLE|xxxx|XXXX|0{10,}/.test(v) || entropy(v) < 3 || hasSequence(v))) continue;
      if (fm.whole && encryptedKeyAt(src, m.index)) continue;
      add(at(m.index), { what: fm.what, svc: fm.svc, sev: fm.sev || 'high', hint: fm.whole ? 'private key block' : mask(v) });
    }
  }
  if (!isTest) {
    for (const m of src.matchAll(JWT)) {
      let payload = null;
      try { payload = JSON.parse(Buffer.from(m[0].split('.')[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')); } catch { continue; }
      if (payload?.role !== 'service_role') continue; // "anon" keys are public by design
      add(at(m.index), { what: 'a Supabase service-role key (full access to your database, skipping all security rules)', svc: 'Supabase', sev: 'high', hint: mask(m[0]) });
    }
    for (const m of src.matchAll(ADO_CONN)) {
      const host = (/(?:Server|Host|Data Source|Address|Addr)\s*=\s*(?:tcp:)?([^;,"'\s]+)/i.exec(m[0])?.[1] || '').split(/[:\\]/)[0];
      const pw = m[1].trim();
      // the same rules as any other password: variables ($(DbPassword), %DB_PASSWORD%), C# interpolation
      // ({password}), placeholders and made-up words aren't secrets
      if (LOCAL_HOST.test(host) || ADO_LOCAL_HOST.test(host) || PLACEHOLDER.test(pw) || /^[:$%{<]/.test(pw) || !valueLooksReal(pw, 'password')) continue;
      add(at(m.index), { what: 'a database password inside a connection string', svc: 'your database', sev: 'high', hint: mask(pw, true) });
    }
    for (const m of src.matchAll(DB_URL)) {
      const [, user, pw, host] = m;
      if (LOCAL_HOST.test(host) || PLACEHOLDER.test(pw) || /^[:$%{<]/.test(pw) || pw.length < 4 || /^(password|pass|postgres|root|secret|admin|user)$/i.test(pw)) continue;
      add(at(m.index), { what: 'a database password inside a connection address', svc: 'your database', sev: 'high', hint: mask(pw, true) });
    }
  }
  if (isTest || f.category === 'docs') return;

  // Assignments: api_key = "…", "password": "…", PASSWORD=… (config files may leave values unquoted).
  const lines = src.split('\n');
  const inDoc = docLines(src, f.lang);
  // CI / docker-compose database containers get throwaway passwords
  const throwawayDb = /(^|\/)\.github\/|(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/i.test(f.path);
  const quoted = /(["']?)([A-Za-z_][\w.-]*)\1\s*(?::=|=>|=|:)\s*(?:[rbuRBU]{1,2})?(["'`])([^"'`\n]{6,200})\3/g;
  const unquoted = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*[:=]\s*([^\s#'"]{6,200})\s*(?:#.*)?$/;
  const sqlish = ['shell', 'sql'].includes(f.lang) || /\.(sh|bash|sql|psql)$/i.test(f.path);
  lines.forEach((text, i) => {
    // (in SQL, and in the SQL a shell script hands to psql, a line starting with -- is a comment)
    if (text.length > 400 || ENV_LOOKUP.test(text) || PUBLIC_TOKEN_LINE.test(text) || inDoc.has(i + 1) || /^\s*(#|\/\/|\*|\/\*|<!--)/.test(text) || (sqlish && /^\s*--\s/.test(text))) return;
    const pairs = [...text.matchAll(quoted)].filter((m) => !notAnAssignment(m, text, sqlish)).map((m) => [m[2], m[4]]);
    if (!pairs.length && (f.category === 'config' && CONFIG_LANGS.has(f.lang))) { const u = unquoted.exec(text); if (u) pairs.push([u[1], u[2]]); }
    for (const [name, value] of pairs) {
      const n = snake(name.split('.').pop());
      if (!SECRET_NAME.test(n) || PUBLIC_NAME.test(n) || publicByDesign(value, n) || !valueLooksReal(value, n)) continue;
      if (trackerToken(name.split('.').pop(), value, src, f.path)) continue;
      if (throwawayDb && /^(postgres|mysql|mariadb|mongo(_initdb_root)?|redis|pg|rabbitmq_default|db|database)_(root_)?(password|pass|pwd)$/.test(n)) continue;
      add(i + 1, { what: kindFromName(name), name: name.split('.').pop(), sev: 'high', hint: mask(value, PASSWORD_NAME.test(n)), generic: true });
    }
  });
}

/**
 * maskSecrets(text, file?): text that is safe to show or store, with every value that is or might be a secret
 * replaced with «hidden». A stable export: describe.mjs uses it on the code it quotes in worksheets, build.mjs on
 * every description, label and note before it goes into the map, and a driver can call it on text before
 * writing it (docs/unattended.md). Text without secrets comes back unchanged, so `maskSecrets(t) !== t` says
 * something was hidden.
 *
 * Here recall beats precision: hiding a harmless value costs a reader nothing. It hides every well-known key
 * format and private key block (in test files too), database passwords in connection addresses, any quoted
 * value given to a name that sounds secret, long random-looking quoted strings, and the lines Health itself
 * would flag. `file` ({ path, lang, category }) says the text is a file's source. Without it the text is
 * treated as prose written by a person or an agent: NAME=value lines count as settings, and long random-looking
 * strings are hidden even unquoted when they mix upper and lower case letters and digits the way generated keys
 * do (so commit hashes, UUIDs, file paths and ordinary words stay as they are).
 */
const HIDDEN = '«hidden»';
const QUOTED_ASSIGN = /(["']?)(?<![\w.-])([A-Za-z_][\w.-]{0,100})\1(\s*(?::=|=>|=|:)\s*(?:[rbuRBU]{1,2})?)(["'`])([^"'`\n]{0,2000})\4/g;
const RANDOM_LOOKING = /(["'`])([A-Za-z0-9+/=_\-]{32,1000})\1/g;
const BARE_RANDOM = /(?<![A-Za-z0-9+/=_\-])[A-Za-z0-9+/_\-]{32,1000}={0,2}(?![A-Za-z0-9+/=_\-])/g;
const count = (s, re) => (s.match(re) || []).length;
// generated: upper and lower case letters and digits all through it, not words (CamelCase names, paths) or a year
const looksGenerated = (v) => count(v, /\d+/g) >= 3 && count(v, /\d/g) >= 4 && count(v, /[A-Z]/g) >= 4 && count(v, /[a-z]/g) >= 4
  && count(v, /[A-Z][a-z]{3,}/g) < 3 && entropy(v) >= 4;
export function maskSecrets(src, file) {
  const prose = !file || typeof file !== 'object';
  const where = prose ? { path: '', lang: 'env', category: 'config' } : file;
  let out = String(src)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, `${HIDDEN} (a private key)`);
  for (const fm of FORMATS) out = out.replace(fm.re, HIDDEN);
  out = out.replace(JWT, HIDDEN).replace(DB_URL, (m, user, pw) => m.replace(`:${pw}@`, `:${HIDDEN}@`));
  out = out.replace(QUOTED_ASSIGN, (m, q, name, op, q2, value) => value && SECRET_NAME.test(snake(name.split('.').pop())) ? `${q}${name}${q}${op}${q2}${HIDDEN}${q2}` : m);
  out = out.replace(RANDOM_LOOKING, (m, q, v) => /\d/.test(v) && /[A-Za-z]/.test(v) && entropy(v) >= 4 ? `${q}${HIDDEN}${q}` : m);
  if (prose) out = out.replace(BARE_RANDOM, (v) => looksGenerated(v) ? HIDDEN : v);
  // and the lines Health itself flags (config files may leave values unquoted)
  const flagged = [];
  try { findSecrets(out, { path: where.path || '', lang: where.lang, category: where.category }, flagged); } catch {}
  if (!flagged.length) return out;
  const lines = out.split('\n');
  for (const { line } of flagged) {
    const i = line - 1;
    if (lines[i] == null || lines[i].includes(HIDDEN)) continue;
    lines[i] = lines[i].replace(/(["'`])[^"'`\n]*\1/g, `$1${HIDDEN}$1`).replace(/^(\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*[:=]\s*)([^\s#'"`].*)$/, `$1${HIDDEN}`);
  }
  return lines.join('\n');
}
