import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

const GLYPHS = /[▸▾⠿✓✔✕✖×●■☑☐↵⚠]/u;
const EMOJI = /\p{Extended_Pictographic}/u;
function hasIconText(value: string): boolean {
  // Bidirectional arrows can connect names in prose; a bare arrow still stands in for an icon.
  return GLYPHS.test(value) || EMOJI.test(value.replace(/[↔↕©®™]/g, "")) || /^\s*[↔↕]\s*$/.test(value);
}

function decoded(text: string): string {
  return text.replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (entity, digits: string) => {
    const code = digits[0].toLowerCase() === "x" ? parseInt(digits.slice(1), 16) : Number(digits);
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  }).replace(/&times;/g, "×");
}

export const noIconGlyphsRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "UI icons use the shared Lucide wrapper, never text glyphs or emoji." },
    messages: { glyph: "Use Icon with a Lucide glyph; keyboard symbols belong in Kbd.", direct: "Render Lucide icons through v2/ui/Icon." },
  },
  create(context) {
    const file = context.filename.replaceAll("\\", "/");
    if (!file.includes("desktop/src/") || /\.(test|spec)\./.test(file) || file.endsWith("/ui/Icon.tsx")) return {};
    const lucide = new Set<string>();
    function keyboard(node: ESTree.Node): boolean {
      for (let p = node.parent; p; p = p.parent) {
        if (p.type === "JSXElement" && p.openingElement.name.type === "JSXIdentifier" && /^(Kbd|kbd)$/.test(p.openingElement.name.name)) return true;
      }
      return false;
    }
    return {
      ImportDeclaration(node: ESTree.ImportDeclaration) {
        if (node.source.value === "lucide-react") for (const s of node.specifiers) lucide.add(s.local.name);
      },
      JSXOpeningElement(node: ESTree.JSXOpeningElement) {
        if (node.name.type === "JSXIdentifier" && lucide.has(node.name.name)) context.report({ node, messageId: "direct" });
      },
      JSXText(node: ESTree.JSXText) {
        if (hasIconText(decoded(node.value)) && !keyboard(node)) context.report({ node, messageId: "glyph" });
      },
      TemplateElement(node: ESTree.TemplateElement) {
        const value = node.value.cooked ?? node.value.raw;
        if (keyboard(node)) return;
        if (/[▸▾⠿✓✔✕✖●■☑☐↵]/u.test(value) || EMOJI.test(value.replace(/[↔↕©®™]/g, ""))) context.report({ node, messageId: "glyph" });
      },
      Literal(node: ESTree.Literal) {
        if (typeof node.value !== "string" || !hasIconText(node.value) || keyboard(node)) return;
        if (/^\s*[↔↕]\s*$/.test(node.value) && node.parent?.type === "CallExpression"
          && node.parent.callee.type === "MemberExpression" && node.parent.callee.property.type === "Identifier"
          && node.parent.callee.property.name === "join") return;
        // Mathematical prose ("10 × 20") is text, while a bare glyph is an icon even in a lookup table.
        if (/^[\s▸▾⠿✓✔✕✖×●■☑☐↵↔↕]+$/u.test(node.value) || EMOJI.test(node.value.replace(/[↔↕©®™]/g, ""))) context.report({ node, messageId: "glyph" });
      },
    };
  },
});
