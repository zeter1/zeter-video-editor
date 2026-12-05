import { describe, expect, it } from "vitest";
import { ownedProcessTree, sameProcess, type ProcessEntry } from "../e2e/process-ownership";

const entry = (pid: number, parentPid: number, createdAt: string): ProcessEntry => ({ pid, parentPid, createdAt });

describe("Windows native E2E process ownership", () => {
  it("does not mistake an older process with a reused parent PID and its subtree for owned children", () => {
    const root = entry(10, 99, "639320000000000100");
    const realChild = entry(11, 10, "639320000000000110");
    const realGrandchild = entry(12, 11, "639320000000000120");
    const staleChild = entry(20, 10, "639320000000000090");
    const unrelated = entry(21, 20, "639320000000000130");
    const staleGrandchild = entry(22, 11, "639320000000000105");
    expect(ownedProcessTree([unrelated, staleGrandchild, realGrandchild, staleChild, root, realChild], root))
      .toEqual([root, realChild, realGrandchild]);
  });

  it("rejects a reused root PID even when the new process has children", () => {
    const root = entry(10, 99, "639320000000000100");
    expect(ownedProcessTree([entry(10, 99, "639320000000000110"), entry(11, 10, "639320000000000120")], root)).toEqual([]);
  });

  it("treats a new process with the same PID as distinct when waiting for shutdown", () => {
    expect(sameProcess(entry(10, 99, "639320000000000100"), entry(10, 99, "639320000000000110"))).toBe(false);
    expect(sameProcess(entry(10, 99, "639320000000000100"), entry(10, 99, "639320000000000100"))).toBe(true);
    expect(sameProcess(entry(10, 99, "639320000000000100"), entry(11, 99, "639320000000000100"))).toBe(false);
  });
});
