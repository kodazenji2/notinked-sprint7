import { beforeEach, describe, expect, it, vi } from "vitest";
import { ContractFunctionRevertedError, BaseError } from "viem";

// Everything external is mocked: no real Redis, Blockscout or RPC.
const h = vi.hoisted(() => ({
  store: new Map<string, any>(),
  calls: [] as Array<{ topic0: string; from: number; to: number }>,
  approvals: [] as any[],
  operators: [] as any[],
  timeoutAbove: Infinity,
  status: 200,
  rpcDown: false,
  burnt: false,
  known: false,
}));

const addr = (c: string) => `0x${c.repeat(40)}`;
const WALLET = addr("a"), TOKEN = addr("b"), SPENDER = addr("c"), NFT = addr("d");
const APPROVAL = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
const FOR_ALL = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";
const HEAD = 64_000_000;
const pad = (a: string) => `0x${a.slice(2).padStart(64, "0")}`;

const log = (address: string, topics: (string | null)[], block: number, i = 0) => ({
  address,
  topics: [...topics, null, null, null, null].slice(0, 4),
  data: pad("0x1"),
  blockNumber: `0x${block.toString(16)}`,
  transactionHash: `0x${block.toString(16).padStart(60, "0")}${i.toString(16).padStart(4, "0")}`,
  logIndex: `0x${i.toString(16)}`,
});
const erc20 = (block: number, i = 0, spender = SPENDER) =>
  log(TOKEN, [APPROVAL, pad(WALLET), pad(spender)], block, i);

vi.mock("./redisClient", () => ({
  redis: {
    get: async (k: string) => h.store.get(k) ?? null,
    set: async (k: string, v: unknown) => (h.store.set(k, structuredClone(v)), "OK"),
  },
}));
vi.mock("./riskRegistry", () => ({
  isKnownRisk: async () => (h.known ? { reason: "Known drainer." } : undefined),
}));
vi.mock("./checkContract", () => ({
  checkContract: async () => ({ risk: "green", reasons: ["Verified contract."] }),
}));
vi.mock("./inkClient", () => ({
  INK_CLIENT: {
    getBlockNumber: async () => BigInt(HEAD),
    multicall: async ({ contracts }: any) =>
      contracts.map(() => (h.rpcDown ? { status: "failure" } : { status: "success", result: 5n })),
    readContract: async ({ functionName }: any) => {
      if (h.rpcDown) throw new Error("rpc down");
      if (h.burnt && functionName === "ownerOf") {
        throw new BaseError("call failed", {
          cause: new ContractFunctionRevertedError({ abi: [], functionName }),
        });
      }
      if (functionName === "ownerOf") return WALLET;
      if (functionName === "getApproved") return SPENDER;
      return true;
    },
  },
}));
vi.mock("./blockscout", () => ({
  blockscoutLogsFetch: async (p: any) => {
    const from = Number(p.fromBlock), to = Number(p.toBlock);
    h.calls.push({ topic0: p.topic0, from, to });
    if (to - from + 1 > h.timeoutAbove) throw new DOMException("slow", "TimeoutError");
    if (h.status !== 200) return new Response("{}", { status: h.status });
    const result = (p.topic0 === APPROVAL ? h.approvals : h.operators)
      .filter((l) => Number(l.blockNumber) >= from && Number(l.blockNumber) <= to)
      .slice(0, 1000);
    return new Response(
      JSON.stringify(
        result.length
          ? { status: "1", message: "OK", result }
          : { status: "0", message: "No logs found", result: [] }
      )
    );
  },
}));

import { scanWalletApprovals } from "./scanWallet";

const spenderN = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;

beforeEach(() => {
  h.store.clear();
  h.calls.length = 0;
  h.approvals = [erc20(5_000_000), log(NFT, [APPROVAL, pad(WALLET), pad(SPENDER), pad("0x7")], 6_000_000)];
  h.operators = [log(NFT, [FOR_ALL, pad(WALLET), pad(SPENDER)], 7_000_000)];
  h.timeoutAbove = Infinity;
  h.status = 200;
  h.rpcDown = h.burnt = h.known = false;
});

describe("scanWalletApprovals", () => {
  it("uses two requests and finds all three approval types", async () => {
    const r = await scanWalletApprovals(WALLET);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0]).toMatchObject({ from: 3_000_000, to: HEAD });
    expect([r.approvals.length, r.nftApprovals.length, r.nftTokenApprovals.length]).toEqual([1, 1, 1]);
    expect(r.approvals[0]).toMatchObject({ isKnownRisk: false, risk: "green", reason: "Verified contract." });
  });

  it("only reads recent blocks on a rescan", async () => {
    await scanWalletApprovals(WALLET);
    h.calls.length = 0;
    const r = await scanWalletApprovals(WALLET);
    expect(h.calls).toHaveLength(2);
    expect(h.calls[0].from).toBe(HEAD + 1 - 10);
    expect(r.approvals).toHaveLength(1);
  });

  it("continues past 1,000 logs without losing any", async () => {
    // Three logs per block, so a page boundary falls inside a block.
    h.approvals = Array.from({ length: 2500 }, (_, n) =>
      erc20(4_000_000 + Math.floor(n / 3), n % 3, spenderN(n + 1)));
    const r = await scanWalletApprovals(WALLET);
    expect(r.approvals).toHaveLength(2500);
    expect(h.calls.filter((c) => c.topic0 === APPROVAL)).toHaveLength(3);
  });

  it("fails loudly when one block holds 1,000 logs", async () => {
    h.approvals = Array.from({ length: 1001 }, (_, n) => erc20(4_000_000, n, spenderN(n + 1)));
    await expect(scanWalletApprovals(WALLET)).rejects.toThrow(/truncated/);
  });

  it("narrows the range on timeouts and still covers every block", async () => {
    h.timeoutAbove = 20_000_000;
    const r = await scanWalletApprovals(WALLET);
    expect([r.approvals.length, r.nftApprovals.length, r.nftTokenApprovals.length]).toEqual([1, 1, 1]);
    const record = [...h.store.values()][0];
    expect([record.approvalCursor, record.operatorCursor]).toEqual([HEAD + 1, HEAD + 1]);
  });

  it("does not advance the cursor on a 429", async () => {
    h.status = 429;
    await expect(scanWalletApprovals(WALLET)).rejects.toThrow(/429/);
    expect(h.store.size).toBe(0);
  });

  it("reports RPC failures as unverified, not revoked", async () => {
    h.rpcDown = true;
    const r = await scanWalletApprovals(WALLET);
    expect(r.unverified.map((u) => u.kind).sort()).toEqual(["erc20", "nft-operator", "nft-token"]);
  });

  it("treats a burnt NFT as inactive", async () => {
    h.burnt = true;
    const r = await scanWalletApprovals(WALLET);
    expect(r.nftTokenApprovals).toHaveLength(0);
    expect(r.unverified).toHaveLength(0);
  });

  it("flags a confirmed registry entry red", async () => {
    h.known = true;
    const r = await scanWalletApprovals(WALLET);
    expect(r.approvals[0]).toMatchObject({ isKnownRisk: true, risk: "red", reason: "Known drainer." });
  });
});
