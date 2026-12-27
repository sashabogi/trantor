// How many added machines still need something, for the Settings menu (#18502).
import { useEffect, useState } from "react";
import { machineApi } from "./api";
import { standing } from "./pageModel";

/** Reads each machine once. The Machines page reads them itself and reports its own count. */
export function useNotReady(pageOpen: boolean): [number, (count: number) => void] {
  const [count, setCount] = useState(0);
  const [skip] = useState(pageOpen);
  useEffect(() => {
    if (skip) return;
    let alive = true;
    const read = async () => {
      const { machines, local } = await machineApi.list();
      const shows = await Promise.allSettled(machines.filter(row => row.label !== local).map(row => machineApi.show(row.label)));
      if (alive) setCount(shows.filter(one => one.status === "fulfilled" && standing(one.value, false) === "not-ready").length);
    };
    // Without an answer the menu shows no number; the Machines page says what went wrong.
    void read().catch(() => {});
    return () => { alive = false; };
  }, [skip]);
  return [count, setCount];
}
