import { expect, it } from "vitest";
import type { ConfigEntry } from "../../shared/api/config";
import { defaultSeatMachine, fallbackSentence } from "./seatMachine";

function reader(values: Record<string, string>) {
  const asked: string[] = [];
  const read = async (key: string): Promise<ConfigEntry> => {
    asked.push(key);
    return { key, type: "string", default: "", doc: "", value: values[key] ?? "", configured: key in values };
  };
  return { asked, read };
}

it("takes the project's own machine before the one for every project", async () => {
  const { read } = reader({ seatMachine: "buildbox", "projects.my.app.seatMachine": "studio" });
  expect(await defaultSeatMachine("my.app", "", read)).toEqual({ machine: "studio" });
  expect(await defaultSeatMachine("other", "", read)).toEqual({ machine: "buildbox" });
});
it("keeps a choice made in an older app only while no default is set, and passes it by name", async () => {
  expect(await defaultSeatMachine("app", "studio", reader({}).read)).toEqual({ machine: "studio", pass: "studio" });
  expect(await defaultSeatMachine("app", "studio", reader({ seatMachine: "here" }).read)).toEqual({ machine: "here" });
  expect(await defaultSeatMachine("app", "", reader({}).read)).toEqual({ machine: "" });
});
it.each([
  ["codex (SSH timed out (5 s))", "codex-2 started on this machine and not on the default machine: SSH timed out (5 s)"],
  ["projects.my.app.seatMachine names buildbox, which is not an added machine", "codex-2 started on this machine: the default machine buildbox has not been added in Settings, Machines"],
  ["the connection dropped.", "codex-2 started on this machine and not on the default machine: the connection dropped"],
])("says in one sentence why a seat started here: %s", (reason, sentence) => {
  expect(fallbackSentence("codex-2", reason)).toBe(`${sentence}.`);
});
