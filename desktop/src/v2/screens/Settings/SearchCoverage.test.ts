import { describe, expect, it } from "vitest";
import { CONFIG_SCHEMA } from "../../../../../lib/config-schema.mjs";
import { filterSections, SECTIONS } from "./sections";

const found = (query: string) => filterSections(query).map(section => section.id);

describe("search finds every setting", () => {
  it.each(CONFIG_SCHEMA.map(row => [row.key, row] as const))("%s by key, label and section name", (key, row) => {
    const section = SECTIONS.find(candidate => candidate.id === row.section);
    expect(section, `${key} names no Settings page`).toBeDefined();
    expect(row.label, `${key} has no label`).toBeTruthy();
    for (const query of [key, row.label ?? "", section?.label ?? ""]) expect(found(query), query).toContain(row.section);
  });
});
