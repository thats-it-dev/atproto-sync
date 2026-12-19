/**
 * Public-note state lives in frontmatter (`notesky_public: true`) so it is
 * visible in the editor and survives without the sync index. Pure string
 * handling — no YAML library, no Obsidian imports.
 */

const PUBLIC_KEY = 'notesky_public';
const SLUG_KEY = 'notesky_slug';

/** Safe URL/YAML slug: ASCII alphanumeric start, then alphanumeric, hyphen, underscore. */
export const VALID_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,127}$/i;

export function validateSlug(slug: string): string {
  if (!VALID_SLUG_RE.test(slug)) {
    throw new Error(
      `Invalid slug "${slug.replace(/[\r\n]/g, ' ')}": must be 1-128 ASCII letters, numbers, hyphens, or underscores.`
    );
  }
  return slug;
}

const EMPTY_FM_RE = /^(\uFEFF?)---[ \t]*(\r?\n)---[ \t]*(?:\r?\n|$)/;
const FM_RE = /^(\uFEFF?)---[ \t]*(\r?\n)([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

function detectEol(content: string): '\r\n' | '\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function splitFrontmatter(content: string): {
  bom: string;
  eol: '\r\n' | '\n';
  fm: string[] | null;
  body: string;
} {
  const emptyMatch = content.match(EMPTY_FM_RE);
  if (emptyMatch) {
    const eol = emptyMatch[2] === '\r\n' ? '\r\n' : '\n';
    return { bom: emptyMatch[1], eol, fm: [], body: content.slice(emptyMatch[0].length) };
  }
  const m = content.match(FM_RE);
  if (!m) {
    const bom = content.startsWith('\uFEFF') ? '\uFEFF' : '';
    return { bom, eol: detectEol(content), fm: null, body: bom ? content.slice(1) : content };
  }
  const eol = m[2] === '\r\n' ? '\r\n' : '\n';
  const fm = m[3] === '' ? [] : m[3].split(/\r?\n/);
  return { bom: m[1], eol, fm, body: content.slice(m[0].length) };
}

function joinFrontmatter(bom: string, eol: '\r\n' | '\n', fm: string[], body: string): string {
  if (fm.length === 0) return bom + body.replace(/^\r?\n/, '');
  const sep = body.startsWith('\r\n') || body.startsWith('\n') ? body : `${eol}${body}`;
  return `${bom}---${eol}${fm.join(eol)}${eol}---${eol}${sep}`;
}

function stripYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const quote = trimmed[0];
    if ((quote === '"' || quote === "'") && trimmed.endsWith(quote)) {
      return trimmed.slice(1, -1).trim();
    }
    if (quote === '"' || quote === "'") {
      const end = trimmed.indexOf(quote, 1);
      if (end !== -1) return trimmed.slice(1, end).trim();
    }
  }
  const commentIdx = trimmed.search(/\s+#/);
  return (commentIdx === -1 ? trimmed : trimmed.slice(0, commentIdx)).trim();
}

export function isPublicNote(content: string): boolean {
  const { fm } = splitFrontmatter(content);
  if (fm === null) return false;
  let result = false;
  for (const line of fm) {
    if (line.startsWith(`${PUBLIC_KEY}:`)) {
      result = stripYamlScalar(line.slice(PUBLIC_KEY.length + 1)).toLowerCase() === 'true';
    }
  }
  return result;
}

export function getPublicSlug(content: string): string | undefined {
  const { fm } = splitFrontmatter(content);
  if (!fm) return undefined;
  let result: string | undefined;
  for (const line of fm) {
    if (line.startsWith(`${SLUG_KEY}:`)) {
      const value = stripYamlScalar(line.slice(SLUG_KEY.length + 1));
      result = value || undefined;
    }
  }
  return result;
}

export function setPublicFlag(content: string, slug?: string): string {
  const existingSlug = slug === undefined ? getPublicSlug(content) : undefined;
  const effectiveSlug = slug !== undefined ? (slug === '' ? undefined : validateSlug(slug)) : existingSlug;
  const { bom, eol, fm, body } = splitFrontmatter(content);
  const lines = (fm ?? []).filter(
    (l) => !l.startsWith(`${PUBLIC_KEY}:`) && !l.startsWith(`${SLUG_KEY}:`)
  );
  lines.push(`${PUBLIC_KEY}: true`);
  if (effectiveSlug) lines.push(`${SLUG_KEY}: ${effectiveSlug}`);
  return joinFrontmatter(bom, eol, lines, fm === null ? `${eol}${body}` : body);
}

export function removePublicFlag(content: string): string {
  const { bom, eol, fm, body } = splitFrontmatter(content);
  if (fm === null) return content;
  const lines = fm.filter(
    (l) => !l.startsWith(`${PUBLIC_KEY}:`) && !l.startsWith(`${SLUG_KEY}:`)
  );
  return joinFrontmatter(bom, eol, lines, body);
}

/**
 * Strip frontmatter, fenced code blocks, inline code spans, HTML comments, and
 * Obsidian %%...%% comments so example syntax or commented-out embeds are never
 * mistaken for real embeds.
 */
function stripNonEmbedMarkdown(markdown: string): string {
  const { body } = splitFrontmatter(markdown);
  // Remove fenced code blocks (``` or ~~~) line by line so mismatched fences don't backtrack.
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let fenceChar: '`' | '~' | null = null;
  let fenceLen = 0;
  for (const line of lines) {
    const open = line.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
    if (fenceChar === null) {
      if (open) {
        fenceChar = open[1][0] as '`' | '~';
        fenceLen = open[1].length;
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(`^[ \\t]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  let text = kept.join('\n');
  // Strip HTML comments and Obsidian comments.
  text = text.replace(/<!--[\s\S]*?-->/g, '');
  text = text.replace(/%%[\s\S]*?%%/g, '');
  // Strip inline code spans (`...`, ``...``, etc.).
  text = text.replace(/(`+)[\s\S]*?\1/g, '');
  return text;
}

function cleanMarkdownTarget(raw: string): string | null {
  let target = raw.trim();
  if (!target) return null;
  if (target.startsWith('<')) {
    const end = target.indexOf('>');
    if (end === -1) return null;
    target = target.slice(1, end).trim();
  } else {
    // Strip optional title after whitespace: path/img.png "title" or 'title'
    const titleMatch = target.match(/^(\S+)\s+(?:"[^"]*"|'[^']*'|\([^)]*\))$/);
    if (titleMatch) target = titleMatch[1];
  }
  // Skip absolute URLs (http:, https:, data:, etc.) and protocol-relative //host/...
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return null;
  // Strip fragment / query (#page=2, ?foo=bar)
  target = target.split(/[?#]/, 1)[0].trim();
  if (!target) return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    // Leave malformed percent-sequences as-is.
  }
  return target || null;
}

/** Vault-internal embed targets: ![[target]] and ![alt](relative/path). */
export function extractEmbedTargets(markdown: string): string[] {
  const cleaned = stripNonEmbedMarkdown(markdown);
  const out: string[] = [];
  for (const m of cleaned.matchAll(/!\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g)) {
    const raw = m[1].split('#', 1)[0].trim();
    if (raw) out.push(raw);
  }
  // Match ![alt](dest), permitting one level of balanced parentheses in filenames like foo_(1).png.
  for (const m of cleaned.matchAll(/!\[[^\]]*\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g)) {
    const target = cleanMarkdownTarget(m[1]);
    if (target) out.push(target);
  }
  return out;
}
