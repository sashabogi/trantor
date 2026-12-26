import type { Machine, TailnetDevice } from "./api";

export type PickDevice = TailnetDevice & { added: boolean };
function address(route: string): string { return route.slice(route.lastIndexOf("@") + 1).toLowerCase().replace(/\.$/, ""); }
export function pickDevices(devices: TailnetDevice[], machines: Machine[]): PickDevice[] {
  return devices.filter(row => ["macos", "linux"].includes(row.os.toLowerCase())).map(row => {
    const host = row.host.toLowerCase() === "localhost" ? row.dns?.split(".")[0] || row.host : row.host;
    const addresses = [row.ssh, row.dns, row.sshConfigHost].flatMap(value => value ? [address(value)] : []);
    const added = machines.some(machine => machine.device === row.id || addresses.includes(address(machine.ssh)));
    return { ...row, host, os: row.os.toLowerCase() === "macos" ? "macOS" : "Linux", added };
  }).sort((a, b) => Number(a.added) - Number(b.added));
}
