// The document preview's markdown (#14631): the chat parser's blocks plus two document-only
// powers — inline images, and raw HTML blocks rebuilt as React elements from an allowlist.
// Nothing raw reaches the DOM: script/style bodies vanish, on* handlers, style, id and class
// never pass the attr allowlist, and a URL must be http(s) (an image may be a base64 data: URL).
import { createElement, type MouseEvent, type ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { parseBlocks, type Block, type ListItem } from "../../../features/chat/MarkdownText";

// ---- inline --------------------------------------------------------------------
type DocInline =
  | { t: "text"; s: string }
  | { t: "code"; s: string }
  | { t: "strong"; c: DocInline[] }
  | { t: "em"; c: DocInline[] }
  | { t: "a"; href: string; c: DocInline[] }
  | { t: "img"; alt: string; src: string };

const INLINE_MAX_DEPTH = 16;

/** The `]` that closes the bracket run opened at index 0, counting nesting; -1 when unclosed. */
function closeBracket(rest: string): number {
  let depth = 0;
  for (let j = 0; j < rest.length; j++) {
    if (rest[j] === "[") depth++;
    else if (rest[j] === "]") { depth--; if (depth === 0) return j; }
  }
  return -1;
}

/** Split one run into inline tokens. Unlike the chat's, a link label nests (an image inside a
 *  link badge) and images and non-web hrefs are emitted — the render layer sanitizes. */
function docInline(text: string, depth = 0): DocInline[] {
  if (depth >= INLINE_MAX_DEPTH) return [{ t: "text", s: text }];
  const out: DocInline[] = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    if (rest.startsWith("![")) {
      const close = rest.indexOf("]");
      const paren = close > -1 ? rest.indexOf(")", close) : -1;
      if (close > -1 && paren > -1) {
        out.push({ t: "img", alt: rest.slice(2, close), src: rest.slice(close + 2, paren) });
        i += paren + 1;
        continue;
      }
    }
    if (rest.startsWith("[")) {
      const close = closeBracket(rest);
      if (close > 0 && rest[close + 1] === "(") {
        const paren = rest.indexOf(")", close + 2);
        if (paren > -1) {
          out.push({ t: "a", href: rest.slice(close + 2, paren), c: docInline(rest.slice(1, close), depth + 1) });
          i += paren + 1;
          continue;
        }
      }
    }
    if (rest.startsWith("**")) {
      const close = rest.indexOf("**", 2);
      if (close > -1) {
        out.push({ t: "strong", c: docInline(rest.slice(2, close), depth + 1) });
        i += close + 2;
        continue;
      }
    }
    if (rest.startsWith("*")) {
      const close = rest.indexOf("*", 1);
      if (close > -1 && rest[close + 1] !== "*") {
        out.push({ t: "em", c: docInline(rest.slice(1, close), depth + 1) });
        i += close + 1;
        continue;
      }
    }
    if (rest.startsWith("`")) {
      const close = rest.indexOf("`", 1);
      if (close > -1) {
        out.push({ t: "code", s: rest.slice(1, close) });
        i += close + 1;
        continue;
      }
    }
    let end = rest.length;
    for (let j = 1; j < rest.length; j++) {
      const c = rest[j];
      if (c === "*" || c === "`" || c === "[" || (c === "!" && rest[j + 1] === "[")) { end = j; break; }
    }
    out.push({ t: "text", s: rest.slice(0, end) });
    i += end;
  }
  return out;
}

const IMG_DATA_RE = /^data:image\/(png|gif|jpe?g|webp|avif|bmp);base64,/i;

/** http(s) anywhere; an image may also be a base64 data: URL — an svg data URL can carry script. */
function safeUrl(url: string, image: boolean): string | null {
  const u = url.trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (image && IMG_DATA_RE.test(u)) return u;
  return null;
}

const LINK_CLASS = "text-[var(--v2-link)] underline underline-offset-2";

function renderDocInline(nodes: DocInline[]): ReactNode {
  return nodes.map((n, k) => {
    switch (n.t) {
      case "code":
        return <code key={k}>{n.s}</code>;
      case "strong":
        return <strong key={k}>{renderDocInline(n.c)}</strong>;
      case "em":
        return <em key={k}>{renderDocInline(n.c)}</em>;
      case "img": {
        const src = safeUrl(n.src, true);
        return src ? <img key={k} src={src} alt={n.alt} className="inline max-w-full" /> : (n.alt || null);
      }
      case "a": {
        const href = safeUrl(n.href, false);
        if (!href) return renderDocInline(n.c);
        return (
          <a key={k} href={href} className={LINK_CLASS}
            onClick={(e: MouseEvent) => { e.preventDefault(); void openUrl(href).catch(() => {}); }}>
            {renderDocInline(n.c)}
          </a>
        );
      }
      default:
        return n.s;
    }
  });
}

const inlineText = (s: string): ReactNode => renderDocInline(docInline(s));

// ---- html blocks ----------------------------------------------------------------
type HtmlTag = { name: string; closing: boolean; selfClosing: boolean; attrs: Record<string, string> };
type HtmlItem = { kind: "tag"; tag: HtmlTag } | { kind: "text"; s: string };

// These lose their content too: script/style bodies are code, the rest can trick a layout.
const DROPPED_WITH_CONTENT = new Set(["script", "style", "iframe", "object", "embed", "noscript", "template"]);
const ALLOWED_TAGS = new Set(["a", "b", "blockquote", "br", "center", "code", "dd", "details", "div", "dl", "dt",
  "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "li", "mark", "ol", "p",
  "pre", "s", "small", "span", "strong", "sub", "sup", "summary", "table", "tbody", "td", "tfoot", "th", "thead",
  "tr", "u", "ul"]);
const VOID_TAGS = new Set(["br", "hr", "img"]);

/** The element props a sanitized tag may carry: the attribute allowlist as an owner contract. */
type SafeProps = {
  key?: number; align?: string; alt?: string; title?: string; width?: string; height?: string;
  dir?: string; lang?: string; colspan?: string; rowspan?: string; href?: string; src?: string;
  onClick?: (e: MouseEvent) => void;
};

const ATTR_NAME_RE = /^[a-zA-Z-]+/;

/** Parses the tag starting at `<`; null when malformed, so the `<` renders as text instead. */
function scanTag(text: string, at: number): { tag: HtmlTag; end: number } | null {
  let i = at + 1;
  let closing = false;
  if (text[i] === "/") { closing = true; i++; }
  const name = /^[a-zA-Z][a-zA-Z0-9-]*/.exec(text.slice(i))?.[0];
  if (!name) return null;
  i += name.length;
  const attrs: Record<string, string> = {};
  let selfClosing = false;
  let closed = false;
  while (i < text.length) {
    while (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r") i++;
    if (text[i] === ">") { closed = true; i++; break; }
    if (text[i] === "/" && text[i + 1] === ">") { selfClosing = true; closed = true; i += 2; break; }
    const attr = ATTR_NAME_RE.exec(text.slice(i))?.[0];
    if (!attr) return null;
    i += attr.length;
    let value = "";
    if (text[i] === "=") {
      i++;
      const q = text[i];
      if (q === '"' || q === "'") {
        const quote = text.indexOf(q, i + 1);
        if (quote < 0) return null;
        value = text.slice(i + 1, quote);
        i = quote + 1;
      } else {
        const run = /^[^\s>]+/.exec(text.slice(i))?.[0] ?? "";
        value = run;
        i += run.length;
      }
    }
    attrs[attr.toLowerCase()] = value;
  }
  if (!closed) return null;
  return { tag: { name: name.toLowerCase(), closing, selfClosing, attrs }, end: i };
}

/** One pass over an HTML block: tags become typed tokens, dropped-with-content tags vanish whole. */
function scanHtml(text: string): HtmlItem[] {
  const out: HtmlItem[] = [];
  const pushText = (s: string) => {
    if (!s) return;
    const last = out[out.length - 1];
    if (last?.kind === "text") last.s += s;
    else out.push({ kind: "text", s });
  };
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf("<", i);
    if (open < 0) { pushText(text.slice(i)); break; }
    if (open > i) pushText(text.slice(i, open));
    const scanned = scanTag(text, open);
    if (!scanned) { pushText("<"); i = open + 1; continue; }
    const { tag, end } = scanned;
    if (DROPPED_WITH_CONTENT.has(tag.name)) {
      const closer = new RegExp(`</\\s*${tag.name}\\s*>`, "i").exec(text.slice(end));
      i = closer ? end + closer.index + closer[0].length : text.length;
      continue;
    }
    out.push({ kind: "tag", tag });
    i = end;
  }
  return out;
}

/** A tag's React element: an allowed tag keeps its allowlisted attrs (URLs scheme-checked), any
 *  other collapses to its children — the allowlist is the sanitizer, not a pass after it. */
function tagElement(tag: HtmlTag, children: ReactNode, key: number): ReactNode {
  if (!ALLOWED_TAGS.has(tag.name)) return children;
  const props: SafeProps = { key };
  for (const [name, value] of Object.entries(tag.attrs)) {
    switch (name) {
      case "href":
      case "src": {
        const url = safeUrl(value, name === "src");
        if (url) props[name] = url;
        break;
      }
      case "align":
      case "alt":
      case "title":
      case "width":
      case "height":
      case "dir":
      case "lang":
      case "colspan":
      case "rowspan":
        props[name] = value;
        break;
    }
  }
  if (tag.name === "a" && props.href) {
    const href = props.href;
    props.onClick = (e: MouseEvent) => { e.preventDefault(); void openUrl(href).catch(() => {}); };
  }
  return createElement(tag.name, props, children);
}

// ---- the rendered tree ------------------------------------------------------------
type Item =
  | { kind: "block"; block: Block }
  | { kind: "text"; s: string }
  | { kind: "open"; tag: HtmlTag }
  | { kind: "close"; tag: HtmlTag }
  | { kind: "void"; tag: HtmlTag };

/** Blocks plus html tokens flattened in document order, so an open tag can pair with a close
 *  that sits in a later block — exactly how a browser pairs the README's <div> and </div>. */
function flatten(blocks: Block[]): Item[] {
  const out: Item[] = [];
  for (const b of blocks) {
    if (b.kind !== "html") { out.push({ kind: "block", block: b }); continue; }
    for (const item of scanHtml(b.text)) {
      if (item.kind === "text") { out.push(item); continue; }
      const tag = item.tag;
      if (VOID_TAGS.has(tag.name) || tag.selfClosing) out.push({ kind: "void", tag });
      else if (tag.closing) out.push({ kind: "close", tag });
      else out.push({ kind: "open", tag });
    }
  }
  return out;
}

function renderItems(items: Item[]): ReactNode[] {
  const out: ReactNode[] = [];
  let i = 0;
  let n = 0;
  while (i < items.length) {
    const it = items[i];
    if (it.kind === "open") {
      let depth = 0;
      let end = items.length;
      let closed = false;
      for (let j = i + 1; j < items.length; j++) {
        const t = items[j];
        if (t.kind === "open" && t.tag.name === it.tag.name) depth++;
        else if (t.kind === "close" && t.tag.name === it.tag.name) {
          if (depth === 0) { end = j; closed = true; break; }
          depth--;
        }
      }
      out.push(tagElement(it.tag, renderItems(items.slice(i + 1, end)), n++));
      i = closed ? end + 1 : end;
      continue;
    }
    if (it.kind === "close") { i++; continue; }
    if (it.kind === "void") { out.push(tagElement(it.tag, null, n++)); i++; continue; }
    if (it.kind === "text") { if (it.s.trim()) out.push(it.s); i++; continue; }
    out.push(renderBlock(it.block, n++));
    i++;
  }
  return out;
}

function renderBlock(b: Block, k: number): ReactNode {
  switch (b.kind) {
    case "p":
      return <p key={k}>{inlineText(b.text)}</p>;
    case "h":
      return <p key={k} className="font-semibold">{inlineText(b.text)}</p>;
    case "code":
      return (
        <pre key={k} className="v2-mono overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-[var(--v2-sunken)] px-2.5 py-2 leading-relaxed text-[var(--v2-text-2)]">
          {b.text}
        </pre>
      );
    case "table":
      return (
        <pre key={k} className="v2-mono overflow-x-auto whitespace-pre rounded-md bg-[var(--v2-sunken)] px-2.5 py-2 leading-relaxed text-[var(--v2-muted)]">
          {b.text}
        </pre>
      );
    case "list":
      return b.ordered ? (
        <ol key={k} className="list-decimal space-y-0.5 pl-5">{b.items.map(renderItem)}</ol>
      ) : (
        <ul key={k} className="list-disc space-y-0.5 pl-5">{b.items.map(renderItem)}</ul>
      );
    case "html":
      return renderItems(flatten([b]));
  }
}

function renderItem(item: ListItem, k: number): ReactNode {
  return (
    <li key={k}>
      {inlineText(item.text)}
      {item.children.length > 0 && <div className="mt-0.5">{item.children.map(renderBlock)}</div>}
    </li>
  );
}

/** A markdown document with sanitized HTML blocks and inline images; never dangerouslySetInnerHTML. */
export function DocMarkdown({ text }: { text: string }) {
  return <div className="space-y-1.5">{renderItems(flatten(parseBlocks(text)))}</div>;
}
