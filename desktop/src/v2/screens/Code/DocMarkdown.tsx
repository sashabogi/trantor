// The document preview's markdown (#14631): the chat parser's blocks plus two document-only
// powers — inline images, and raw HTML blocks. The platform parser (DOMParser) shapes the tree,
// an allowlist walk rebuilds it as React elements (never dangerouslySetInnerHTML), and attrs pass
// a small contract with http(s)-only URLs — script bodies never reach the DOM.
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
type ImagePolicy = "default" | "lazyHttps";

function decodeEntities(text: string): string {
  const parsed = new DOMParser().parseFromString(`<span>${text.replace(/</g, "&lt;")}</span>`, "text/html");
  return parsed.querySelector("span")?.textContent ?? text;
}

/** http(s) anywhere; an image may also be a base64 data: URL unless lazy HTTPS was requested. */
function safeUrl(url: string, image: boolean, imagePolicy: ImagePolicy): string | null {
  const u = decodeEntities(url).trim();
  if (image && imagePolicy === "lazyHttps") return /^https:\/\//i.test(u) ? u : null;
  if (/^https?:\/\//i.test(u)) return u;
  if (image && IMG_DATA_RE.test(u)) return u;
  return null;
}

const LINK_CLASS = "text-[var(--v2-link)] underline underline-offset-2";

function renderDocInline(nodes: DocInline[], imagePolicy: ImagePolicy): ReactNode {
  return nodes.map((n, k) => {
    switch (n.t) {
      case "code":
        return <code key={k}>{n.s}</code>;
      case "strong":
        return <strong key={k}>{renderDocInline(n.c, imagePolicy)}</strong>;
      case "em":
        return <em key={k}>{renderDocInline(n.c, imagePolicy)}</em>;
      case "img": {
        const src = safeUrl(n.src, true, imagePolicy);
        const alt = decodeEntities(n.alt);
        return src ? <img key={k} src={src} alt={alt} loading={imagePolicy === "lazyHttps" ? "lazy" : undefined} className="inline max-w-full" /> : (alt || null);
      }
      case "a": {
        const href = safeUrl(n.href, false, imagePolicy);
        if (!href) return renderDocInline(n.c, imagePolicy);
        return (
          <a key={k} href={href} className={LINK_CLASS}
            onClick={(e: MouseEvent) => { e.preventDefault(); void openUrl(href).catch(() => {}); }}>
            {renderDocInline(n.c, imagePolicy)}
          </a>
        );
      }
      default:
        return decodeEntities(n.s);
    }
  });
}

const inlineText = (s: string, imagePolicy: ImagePolicy): ReactNode => renderDocInline(docInline(s), imagePolicy);

// ---- html blocks ----------------------------------------------------------------
// These lose their content too: script/style bodies are code, the rest can trick a layout.
const DROPPED_WITH_CONTENT = new Set(["script", "style", "iframe", "object", "embed", "noscript", "template"]);
const ALLOWED_TAGS = new Set(["a", "b", "blockquote", "br", "center", "code", "dd", "details", "div", "dl", "dt",
  "em", "figcaption", "figure", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "li", "mark", "ol", "p",
  "pre", "s", "small", "span", "strong", "sub", "sup", "summary", "table", "tbody", "td", "tfoot", "th", "thead",
  "tr", "u", "ul"]);

// The attr contract: only these are read off a parsed element, so on*, style, class and id can
// never ride along; href/src must additionally pass the scheme check.
const ALLOWED_ATTRS = ["align", "alt", "colspan", "dir", "height", "href", "lang", "rowspan", "src", "title", "width"] as const;
type SafeProps = Partial<Record<(typeof ALLOWED_ATTRS)[number], string>> & {
  key?: number;
  loading?: "lazy";
  onClick?: (e: MouseEvent) => void;
};

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;

// A non-html block stands in as <mdblk data-i="n"> in the document-level parse. An injected
// <mdblk> written by the document's author can at worst re-render a block elsewhere — block
// content is sanitized on the same terms wherever it lands.
const MD_BLOCK = "mdblk";

/** A parsed element's allowlisted attrs; an <a> opens through the shell opener, not the webview. */
function safeProps(el: Element, tag: string, key: number, imagePolicy: ImagePolicy): SafeProps {
  const props: SafeProps = { key };
  for (const name of ALLOWED_ATTRS) {
    const value = el.getAttribute(name);
    if (value === null || value === "") continue;
    if (name === "href" || name === "src") {
      const safe = safeUrl(value, name === "src", imagePolicy);
      if (!safe) continue;
      props[name] = safe;
      continue;
    }
    props[name] = value;
  }
  if (tag === "img" && imagePolicy === "lazyHttps") props.loading = "lazy";
  if (tag === "a" && props.href) {
    const href = props.href;
    props.onClick = (e: MouseEvent) => { e.preventDefault(); void openUrl(href).catch(() => {}); };
  }
  return props;
}

/** One sanitized node: text becomes a string (React escapes it), a dropped tag vanishes with its
 *  subtree, any other disallowed tag collapses to its children, and an allowed tag keeps only
 *  its allowlisted attrs. */
function sanitizeNode(node: Node, md: Block[], key: number, imagePolicy: ImagePolicy): ReactNode {
  if (node.nodeType === TEXT_NODE) {
    const s = node.textContent ?? "";
    return s.trim() ? s : null;
  }
  if (node.nodeType !== ELEMENT_NODE) return null;
  // SAFETY: nodeType 1 is an Element per the DOM spec; TS cannot narrow Node by nodeType.
  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (tag === MD_BLOCK) {
    const i = Number(el.getAttribute("data-i"));
    return Number.isInteger(i) && i >= 0 && i < md.length ? renderBlock(md[i], key, imagePolicy) : null;
  }
  if (DROPPED_WITH_CONTENT.has(tag)) return null;
  const children = walkChildNodes(el.childNodes, md, imagePolicy);
  return ALLOWED_TAGS.has(tag) ? createElement(tag, safeProps(el, tag, key, imagePolicy), ...children) : children;
}

function walkChildNodes(nodes: ArrayLike<Node>, md: Block[], imagePolicy: ImagePolicy): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const node = sanitizeNode(nodes[i], md, i, imagePolicy);
    if (node !== null) out.push(node);
  }
  return out;
}

// ---- the rendered tree ------------------------------------------------------------
/** The whole document in one platform parse: each html block contributes its raw text, every
 *  other block an <mdblk> placeholder, so DOMParser pairs a <div> opened in one block with its
 *  close in a later one — exactly how a browser reads the file. */
function renderDocument(text: string, imagePolicy: ImagePolicy): ReactNode[] {
  const blocks = parseBlocks(text);
  const md: Block[] = [];
  let html = "";
  for (const b of blocks) {
    if (b.kind === "html") html += b.text;
    else { html += `<${MD_BLOCK} data-i="${md.length}"></${MD_BLOCK}>`; md.push(b); }
  }
  if (!html) return blocks.map((block, key) => renderBlock(block, key, imagePolicy));
  return walkChildNodes(new DOMParser().parseFromString(html, "text/html").body.childNodes, md, imagePolicy);
}

function renderBlock(b: Block, k: number, imagePolicy: ImagePolicy): ReactNode {
  switch (b.kind) {
    case "p":
      return <p key={k}>{inlineText(b.text, imagePolicy)}</p>;
    case "h":
      return <p key={k} className="font-semibold">{inlineText(b.text, imagePolicy)}</p>;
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
        <ol key={k} className="list-decimal space-y-0.5 pl-5">{b.items.map((item, key) => renderItem(item, key, imagePolicy))}</ol>
      ) : (
        <ul key={k} className="list-disc space-y-0.5 pl-5">{b.items.map((item, key) => renderItem(item, key, imagePolicy))}</ul>
      );
    case "html":
      // Deep-indented html inside a list item is not part of the document-level join above; it
      // gets its own sanitized walk (no placeholders exist inside a single block's html).
      return walkChildNodes(new DOMParser().parseFromString(b.text, "text/html").body.childNodes, [], imagePolicy);
  }
}

function renderItem(item: ListItem, k: number, imagePolicy: ImagePolicy): ReactNode {
  return (
    <li key={k}>
      {inlineText(item.text, imagePolicy)}
      {item.children.length > 0 && <div className="mt-0.5">{item.children.map((block, key) => renderBlock(block, key, imagePolicy))}</div>}
    </li>
  );
}

/** A markdown document with sanitized HTML blocks and inline images; never dangerouslySetInnerHTML. */
export function DocMarkdown({ text, imagePolicy = "default" }: { text: string; imagePolicy?: ImagePolicy }) {
  return <div className="space-y-1.5">{renderDocument(text, imagePolicy)}</div>;
}
