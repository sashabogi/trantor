import { expect, it } from "vitest";
import { createProjectLogoApi } from "./projectLogo";

it("revalidates the saved representation and accepts older hub responses", async () => {
  const paths: string[] = [];
  let response = JSON.stringify({ logo: { data: "cGljdHVyZQ==", hash: "picture", mode: "found", source: "app/icon.png" }, etag: "revision" });
  const api = createProjectLogoApi(async (_method, path) => { paths.push(path); return JSON.parse(response); });
  const first = await api.get("orchard");
  response = JSON.stringify({ unchanged: true, etag: "revision" });
  expect(await api.get("orchard", first)).toEqual(first);
  expect(paths[1]).toBe("/project-logo?project=orchard&etag=revision");
  // An older hub ignores the query validator and returns its normal complete picture.
  response = JSON.stringify({ logo: { ...first, hash: "older-hub-picture", etag: undefined } });
  expect((await api.get("orchard", first))?.hash).toBe("older-hub-picture");
});

it("a save retains its etag for the next hub-only refresh", async () => {
  const logo = { data: "cGljdHVyZQ==", hash: "picture", mode: "found" as const, source: "app/icon.png" };
  const api = createProjectLogoApi(async () => JSON.parse(JSON.stringify({ logo, etag: "saved-revision" })));
  expect((await api.set("orchard", logo))?.etag).toBe("saved-revision");
});
