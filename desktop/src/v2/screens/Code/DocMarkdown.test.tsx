// @vitest-environment happy-dom
// #14631: the document markdown renders HTML blocks as sanitized React elements — the platform
// parser shapes the tree, the walk keeps allowlisted tags/attrs, scripts never reach the DOM.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocMarkdown } from "./DocMarkdown";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); });

const render = async (text: string) => {
  await act(async () => { root.render(<DocMarkdown text={text} />); });
};

describe("DocMarkdown html blocks", () => {
  it("pairs tags across blocks, so the README's <div align=center> wraps the markdown to its </div>", async () => {
    await render('<div align="center">\n\n```\nart\n```\n\n### Title\n\n</div>\n\nafter');
    expect(host.textContent).not.toContain("<div");
    expect(host.textContent).not.toContain("</div>");
    const centered = host.querySelector('[align="center"]');
    expect(centered?.textContent).toContain("art");
    expect(centered?.textContent).toContain("Title");
    expect(centered?.nextElementSibling?.textContent).toBe("after");
  });

  it("nests same-name tags by depth and keeps an unclosed tag from throwing", async () => {
    await render("<div>a<div>b</div>c</div>");
    const outer = host.firstElementChild?.firstElementChild;
    expect(outer?.textContent).toBe("abc");
    expect(outer?.querySelector("div")?.textContent).toBe("b");
    await render("<div>tail");
    expect(host.textContent).toContain("tail");
  });

  it("drops a script or style line whole, with its body", async () => {
    await render('para\n\n<script>window.x = 1</script>\n\n<style>a { color: red }</style>\n\nafter');
    expect(host.textContent).not.toContain("script");
    expect(host.textContent).not.toContain("window.x");
    expect(host.textContent).not.toContain("color: red");
    expect(host.textContent).toContain("para");
    expect(host.textContent).toContain("after");
  });

  it("strips on* handlers, style and class, and keeps only allowlisted attributes", async () => {
    await render('<div align="center" onclick="alert(1)" onmouseover="pwn()" style="position:fixed" class="x">text</div>');
    const div = host.querySelector('[align="center"]');
    expect(div?.getAttribute("align")).toBe("center");
    expect(div?.getAttribute("onclick")).toBeNull();
    expect(div?.getAttribute("onmouseover")).toBeNull();
    expect(div?.getAttribute("style")).toBeNull();
    expect(div?.getAttribute("class")).toBeNull();
    expect(div?.textContent).toBe("text");
  });

  it("keeps an http link a link, and drops javascript: and unknown-tag wrappers without losing text", async () => {
    await render('<p><a href="https://example.com">ok</a> <a href="javascript:alert(1)">bad</a> <marquee>loop</marquee></p>');
    const links = [...host.querySelectorAll("a")];
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute("href")).toBe("https://example.com");
    expect(links[1].hasAttribute("href")).toBe(false);
    expect(host.textContent).toContain("bad");
    expect(host.querySelector("marquee")).toBeNull();
    expect(host.textContent).toContain("loop");
  });

  it("renders a split <scr<script>ipt> payload with no script element and no handler", async () => {
    await render("<div>\n<scr<script>ipt>alert(1)</scr</script>ipt>\n</div>");
    expect(host.querySelector("script")).toBeNull();
    const attrs = [...host.querySelectorAll("*")].flatMap(el => [...el.attributes].map(a => a.name));
    expect(attrs.filter(name => name.startsWith("on"))).toEqual([]);
    expect(host.textContent).toContain("alert(1)");
    await render("<scr<script>ipt>alert(1)</scr</script>ipt>");
    expect(host.querySelector("script")).toBeNull();
  });

  it("renders an unclosed <div onclick=x>text with the handler gone and the text kept", async () => {
    await render("<div onclick=x>text");
    const div = host.firstElementChild?.firstElementChild;
    expect(div?.tagName).toBe("DIV");
    expect(div?.getAttribute("onclick")).toBeNull();
    expect(div?.textContent).toBe("text");
  });
});

describe("DocMarkdown inline images", () => {
  it("renders an image badge, including the image inside a link with a non-web href", async () => {
    await render("[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE) tail");
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://img.shields.io/badge/License-MIT-yellow.svg");
    expect(img?.getAttribute("alt")).toBe("License: MIT");
    expect(host.querySelector("a")).toBeNull();
    expect(host.textContent).not.toContain("![");
    expect(host.textContent).not.toContain("](");
    expect(host.textContent).toContain("tail");
  });

  it("drops images with relative, javascript: and svg-data sources, keeping the alt text", async () => {
    await render("![lost](./local.png) ![x](javascript:alert(1)) ![y](data:image/svg+xml;base64,PHN2Zz4=)");
    expect(host.querySelector("img")).toBeNull();
    expect(host.textContent).toContain("lost");
    expect(host.textContent).not.toContain("javascript:");
    expect(host.textContent).not.toContain("data:");
  });

  it("renders a base64 png data URL image", async () => {
    await render("![dot](data:image/png;base64,AAEC)");
    expect(host.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AAEC");
  });
});
