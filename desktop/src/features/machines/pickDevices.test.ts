import { expect, it } from "vitest";
import { pickDevices } from "./pickDevices";
import type { Machine, TailnetDevice } from "./api";

const device: TailnetDevice = { id: "node", host: "localhost", dns: "studio.tail.test.", ssh: "192.0.2.2", sshConfigHost: "studio-route", os: "macOS", online: true };
it.each(["worker@192.0.2.2", "worker@STUDIO.TAIL.TEST.", "studio-route"])("recognizes the saved route %s", ssh => {
  const machines: Machine[] = [{ label: "saved", name: "Saved", ssh }];
  expect(pickDevices([device], machines)[0]).toMatchObject({ host: "studio", added: true });
});
it("matches a device ID despite a changed address and keeps new devices ahead of saved ones", () => {
  const machines: Machine[] = [{ label: "saved", name: "Saved", ssh: "old-route", device: "node" }];
  const devices = [device, { ...device, id: "new", host: "Build computer", ssh: "192.0.2.3" }];
  expect(pickDevices(devices, machines).map(row => [row.id, row.added])).toEqual([["new", false], ["node", true]]);
});
it("allows only macOS and Linux and keeps an unrelated machine selectable", () => {
  const devices = ["macOS", "Linux", "linux", "iOS", "android", "windows", ""].map((os, index) => ({ ...device, id: String(index), os }));
  expect(pickDevices(devices, [{ label: "other", name: "Other", ssh: "192.0.2.9" }]).map(row => [row.os, row.added])).toEqual([["macOS", false], ["Linux", false], ["Linux", false]]);
});
