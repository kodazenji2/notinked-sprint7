
import { isAddress, type Address } from "viem";
import { INK_CLIENT as client } from "./inkClient";
import { isKnownRisk } from "./riskRegistry";
import { checkContract } from "./checkContract";
import { blockscoutLogsFetch } from "./blockscout";

const APPROVAL_TOPIC0 =
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";

const APPROVAL_FOR_ALL_TOPIC0 =
  "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";

const ZERO_ADDRESS =
  "0x0000000000000000000000000000000000000000";

const MAX_UINT256 = (1n << 256n) - 1n;
const UNLIMITED_THRESHOLD = MAX_UINT256 / 2n;

const BLOCKSCOUT_LOG_LIMIT = 1000;
const INITIAL_BLOCK_RANGE = 100_000n;

const ERC20_ALLOWANCE_ABI = [
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

const ERC721_OWNER_OF_ABI = [
  {
    type: "function",
    name: "ownerOf",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

const ERC721_GET_APPROVED_ABI = [
  {
    type: "function",
    name: "getApproved",
    stateMutability: "view",
    inputs: [{ name: "tokenId", type: "uint256" }],
    outputs: [{ name: "", type: "address" }],
  },
] as const;

const ERC721_IS_APPROVED_FOR_ALL_ABI = [
  {
    type: "function",
    name: "isApprovedForAll",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "operator", type: "address" },
    ],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export type ApprovalRisk = "red" | "yellow" | "green";

export interface ApprovalResult {
  spender: Address;
  tokenAddress: Address;
  currentAllowance: string;
  isUnlimited: boolean;
  isKnownRisk: boolean;
  risk: ApprovalRisk;
  reason: string;
  lastApprovalTxHash: string;
  lastApprovalBlock: number;
}

export interface NftApprovalResult {
  operator: Address;
  collectionAddress: Address;
  approved: boolean;
  isKnownRisk: boolean;
  risk: ApprovalRisk;
  reason: string;
  lastApprovalTxHash: string;
  lastApprovalBlock: number;
}

export interface NftTokenApprovalResult {
  approved: Address;
  collectionAddress: Address;
  tokenId: string;
  isKnownRisk: boolean;
  risk: ApprovalRisk;
  reason: string;
  lastApprovalTxHash: string;
  lastApprovalBlock: number;
}

export interface ScanResult {
  wallet: Address;
  approvals: ApprovalResult[];
  nftApprovals: NftApprovalResult[];
  nftTokenApprovals: NftTokenApprovalResult[];
  historicalApprovalCount: number;
  historicalNftApprovalCount: number;
  historicalNftTokenApprovalCount: number;
  discoveryMethod: string;
  error?: string;
}

interface BlockscoutLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex?: string;
}

interface DiscoveredLog {
  address: Address;
  spender: Address;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

interface DiscoveredNftTokenLog {
  address: Address;
  approved: Address;
  tokenId: bigint;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

interface DiscoveredNftOperatorLog {
  address: Address;
  operator: Address;
  approved: boolean;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
}

function addressTopic(address: Address): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, "0")}`;
}

function addressFromTopic(topic: string): Address {
  return `0x${topic.slice(-40)}` as Address;
}

function parseBlockNumber(value: string): number {
  return Number(BigInt(value));
}

function parseLogIndex(log: BlockscoutLog, fallback: number): number {
  if (!log.logIndex) return fallback;

  try {
    return Number(BigInt(log.logIndex));
  } catch {
    return fallback;
  }
}

function sortByEventOrder<
  T extends { blockNumber: number; logIndex: number }
>(logs: T[]): T[] {
  return [...logs].sort((a, b) => {
    if (a.blockNumber !== b.blockNumber) {
      return a.blockNumber - b.blockNumber;
    }

    return a.logIndex - b.logIndex;
  });
}

function getScanStartBlock(): bigint {
  const configured = process.env.INK_APPROVAL_SCAN_START_BLOCK;

  if (!configured) return 3_000_000n;

  try {
    const value = BigInt(configured);

    if (value < 0n) {
      throw new Error("INK_APPROVAL_SCAN_START_BLOCK cannot be negative.");
    }

    return value;
  } catch {
    throw new Error(
      "INK_APPROVAL_SCAN_START_BLOCK must be a valid block number."
    );
  }
}
function isNoLogsResponse(data: {
  status?: string;
  message?: string;
  result?: unknown;
}): boolean {
  const result = String(data.result ?? "").toLowerCase();
  const message = String(data.message ?? "").toLowerCase();

  const noLogsPatterns = [
    "no logs found",
    "no records found",
    "no transactions found",
    "no records",
  ];

  return noLogsPatterns.some(
    (pattern) =>
      result.includes(pattern) || message.includes(pattern)
  );
}

/**
 * Fetch one Blockscout logs range.
 *
 * Blockscout's logs endpoint has a 1,000-log response limit.
 * A full response is split into smaller block ranges.
 * If one individual block still reaches the limit, scanning fails
 * instead of silently returning incomplete history.
 */
async function fetchLogsRange(
  wallet: Address,
  topic0: string,
  fromBlock: bigint,
  toBlock: bigint
): Promise<BlockscoutLog[]> {
  const params: Record<string, string> = {
    module: "logs",
    action: "getLogs",
    fromBlock: fromBlock.toString(),
    toBlock: toBlock.toString(),
    topic0,
    topic1: addressTopic(wallet),
    topic0_1_opr: "and",
  };

  const response = await blockscoutLogsFetch(params);

  if (!response.ok) {
    throw new Error(
      `Blockscout logs request failed (${response.status}) for blocks ${fromBlock}-${toBlock}.`
    );
  }

  const data = (await response.json()) as {
    status?: string;
    message?: string;
    result?: unknown;
  };

  if (!Array.isArray(data.result)) {
    if (isNoLogsResponse(data)) return [];

    throw new Error(
      `Unexpected Blockscout logs response for blocks ${fromBlock}-${toBlock}: ${JSON.stringify(data).slice(0, 500)}`
    );
  }

  const logs = data.result as BlockscoutLog[];

  if (data.status === "0" && logs.length === 0) {
    if (isNoLogsResponse(data)) return [];

    throw new Error(
      `Blockscout returned status 0: ${String(data.message ?? data.result)}`
    );
  }

  if (logs.length < BLOCKSCOUT_LOG_LIMIT) {
    return logs;
  }

  if (fromBlock === toBlock) {
    throw new Error(
      `Blockscout returned ${BLOCKSCOUT_LOG_LIMIT} or more logs for block ${fromBlock}. Results may be truncated; approval discovery cannot be marked complete.`
    );
  }

  const midpoint = (fromBlock + toBlock) / 2n;

  const firstHalf = await fetchLogsRange(
    wallet,
    topic0,
    fromBlock,
    midpoint
  );

  const secondHalf = await fetchLogsRange(
    wallet,
    topic0,
    midpoint + 1n,
    toBlock
  );

  return [...firstHalf, ...secondHalf];
}

/**
 * Scan historical logs in block ranges.
 * Ranges are processed sequentially to avoid unnecessary API bursts.
 */
async function discoverHistoricalLogs(
  wallet: Address,
  topic0: string,
  latestBlock: bigint
): Promise<BlockscoutLog[]> {
  const startBlock = getScanStartBlock();

  if (startBlock > latestBlock) return [];

  const allLogs: BlockscoutLog[] = [];

  let fromBlock = startBlock;

  while (fromBlock <= latestBlock) {
    const toBlock =
      fromBlock + INITIAL_BLOCK_RANGE - 1n > latestBlock
        ? latestBlock
        : fromBlock + INITIAL_BLOCK_RANGE - 1n;

    const rangeLogs = await fetchLogsRange(
      wallet,
      topic0,
      fromBlock,
      toBlock
    );

    allLogs.push(...rangeLogs);

    fromBlock = toBlock + 1n;
  }

  return allLogs;
}

function parseApprovalLogs(
  logs: BlockscoutLog[]
): {
  erc20: DiscoveredLog[];
  nftTokens: DiscoveredNftTokenLog[];
} {
  const erc20: DiscoveredLog[] = [];
  const nftTokens: DiscoveredNftTokenLog[] = [];

  logs.forEach((log, index) => {
    if (!log.address || !log.topics || log.topics.length < 3) {
      return;
    }

    if (!isAddress(log.address)) return;

    const collectionOrToken = log.address as Address;
    const blockNumber = parseBlockNumber(log.blockNumber);
    const logIndex = parseLogIndex(log, index);
    const transactionHash = log.transactionHash;

    // ERC20 Approval:
    // topic0 = event signature
    // topic1 = owner
    // topic2 = spender
    // data = allowance value
    if (log.topics.length === 3) {
      const spender = addressFromTopic(log.topics[2]);

      if (spender.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        return;
      }

      erc20.push({
        address: collectionOrToken,
        spender,
        blockNumber,
        transactionHash,
        logIndex,
      });

      return;
    }

    // ERC721 Approval:
    // topic0 = event signature
    // topic1 = owner
    // topic2 = approved address
    // topic3 = tokenId
    if (log.topics.length === 4) {
      const approved = addressFromTopic(log.topics[2]);

      let tokenId: bigint;

      try {
        tokenId = BigInt(log.topics[3]);
      } catch {
        return;
      }

      nftTokens.push({
        address: collectionOrToken,
        approved,
        tokenId,
        blockNumber,
        transactionHash,
        logIndex,
      });
    }
  });

  return {
    erc20: sortByEventOrder(erc20),
    nftTokens: sortByEventOrder(nftTokens),
  };
}

function parseApprovalForAllLogs(
  logs: BlockscoutLog[]
): DiscoveredNftOperatorLog[] {
  const parsed: DiscoveredNftOperatorLog[] = [];

  logs.forEach((log, index) => {
    if (
      !log.address ||
      !isAddress(log.address) ||
      !log.topics ||
      log.topics.length !== 3
    ) {
      return;
    }

    const approvedValue = log.data.toLowerCase();

    parsed.push({
      address: log.address as Address,
      operator: addressFromTopic(log.topics[2]),
      approved:
        approvedValue === "0x1" ||
        approvedValue === `0x${"0".repeat(63)}1`,
      blockNumber: parseBlockNumber(log.blockNumber),
      transactionHash: log.transactionHash,
      logIndex: parseLogIndex(log, index),
    });
  });

  return sortByEventOrder(parsed);
}

function latestErc20Pairs(logs: DiscoveredLog[]): DiscoveredLog[] {
  const latest = new Map<string, DiscoveredLog>();

  for (const log of logs) {
    const key =
      `${log.address.toLowerCase()}:${log.spender.toLowerCase()}`;

    const previous = latest.get(key);

    if (
      !previous ||
      log.blockNumber > previous.blockNumber ||
      (log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex)
    ) {
      latest.set(key, log);
    }
  }

  return [...latest.values()];
}

function latestNftTokenApprovals(
  logs: DiscoveredNftTokenLog[]
): DiscoveredNftTokenLog[] {
  const latest = new Map<string, DiscoveredNftTokenLog>();

  for (const log of logs) {
    const key =
      `${log.address.toLowerCase()}:${log.tokenId.toString()}`;

    const previous = latest.get(key);

    if (
      !previous ||
      log.blockNumber > previous.blockNumber ||
      (log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex)
    ) {
      latest.set(key, log);
    }
  }

  return [...latest.values()];
}

function latestNftOperators(
  logs: DiscoveredNftOperatorLog[]
): DiscoveredNftOperatorLog[] {
  const latest = new Map<string, DiscoveredNftOperatorLog>();

  for (const log of logs) {
    const key =
      `${log.address.toLowerCase()}:${log.operator.toLowerCase()}`;

    const previous = latest.get(key);

    if (
      !previous ||
      log.blockNumber > previous.blockNumber ||
      (log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex)
    ) {
      latest.set(key, log);
    }
  }

  return [...latest.values()];
}

function getRiskDetails(
  address: Address,
  contractResult?: unknown,
  unlimited = false
): {
  isKnownRisk: boolean;
  risk: ApprovalRisk;
  reason: string;
} {
  const known = Boolean(isKnownRisk(address));

  const result =
    contractResult && typeof contractResult === "object"
      ? (contractResult as Record<string, unknown>)
      : {};

  const resultRisk =
    typeof result.risk === "string"
      ? result.risk.toLowerCase()
      : "";

  const resultReason =
    typeof result.reason === "string"
      ? result.reason
      : "";

  if (known) {
    return {
      isKnownRisk: true,
      risk: "red",
      reason: resultReason || "This address is listed as a known risk.",
    };
  }

  if (resultRisk === "red") {
    return {
      isKnownRisk: false,
      risk: "red",
      reason: resultReason || "Contract risk check returned a red verdict.",
    };
  }

  if (unlimited) {
    return {
      isKnownRisk: false,
      risk: "yellow",
      reason: "Unlimited token allowance is active.",
    };
  }

  if (resultRisk === "yellow") {
    return {
      isKnownRisk: false,
      risk: "yellow",
      reason: resultReason || "Contract risk check returned a warning.",
    };
  }

  return {
    isKnownRisk: false,
    risk: "green",
    reason: resultReason || "No known risk was identified.",
  };
}

async function safelyCheckContract(
  address: Address
): Promise<unknown> {
  try {
    return await checkContract(address);
  } catch {
    return undefined;
  }
}

async function discoverAndVerifyErc20(
  wallet: Address,
  logs: DiscoveredLog[]
): Promise<ApprovalResult[]> {
  const pairs = latestErc20Pairs(logs);

  if (pairs.length === 0) return [];

  const allowanceResults = await client.multicall({
    contracts: pairs.map((pair) => ({
      address: pair.address,
      abi: ERC20_ALLOWANCE_ABI,
      functionName: "allowance" as const,
      args: [wallet, pair.spender] as const,
    })),
    allowFailure: true,
  });

  const active: Array<{
    pair: DiscoveredLog;
    allowance: bigint;
  }> = [];

  for (let i = 0; i < pairs.length; i++) {
    const result = allowanceResults[i];

    if (result.status !== "success") continue;

    const allowance = result.result as bigint;

    if (allowance === 0n) continue;

    active.push({
      pair: pairs[i],
      allowance,
    });
  }

  const spenderChecks = new Map<string, unknown>();

  await Promise.all(
    [...new Set(active.map((item) => item.pair.spender.toLowerCase()))]
      .map(async (spender) => {
        const address = spender as Address;
        spenderChecks.set(
          spender,
          await safelyCheckContract(address)
        );
      })
  );

  return active.map(({ pair, allowance }) => {
    const unlimited = allowance >= UNLIMITED_THRESHOLD;

    const riskDetails = getRiskDetails(
      pair.spender,
      spenderChecks.get(pair.spender.toLowerCase()),
      unlimited
    );

    return {
      spender: pair.spender,
      tokenAddress: pair.address,
      currentAllowance: allowance.toString(),
      isUnlimited: unlimited,
      isKnownRisk: riskDetails.isKnownRisk,
      risk: riskDetails.risk,
      reason: riskDetails.reason,
      lastApprovalTxHash: pair.transactionHash,
      lastApprovalBlock: pair.blockNumber,
    };
  });
}

async function discoverAndVerifyNftOperators(
  wallet: Address,
  logs: DiscoveredNftOperatorLog[]
): Promise<NftApprovalResult[]> {
  const latest = latestNftOperators(logs);

  if (latest.length === 0) return [];

  const verified: NftApprovalResult[] = [];

  const checks = await Promise.all(
    latest.map(async (item) => {
      if (!item.approved) return null;

      try {
        const approved = await client.readContract({
          address: item.address,
          abi: ERC721_IS_APPROVED_FOR_ALL_ABI,
          functionName: "isApprovedForAll",
          args: [wallet, item.operator],
        });

        if (!approved) return null;

        return item;
      } catch {
        return null;
      }
    })
  );

  const active = checks.filter(
    (item): item is DiscoveredNftOperatorLog => item !== null
  );

  const operatorChecks = new Map<string, unknown>();

  await Promise.all(
    [...new Set(active.map((item) => item.operator.toLowerCase()))]
      .map(async (operator) => {
        const address = operator as Address;

        operatorChecks.set(
          operator,
          await safelyCheckContract(address)
        );
      })
  );

  for (const item of active) {
    const riskDetails = getRiskDetails(
      item.operator,
      operatorChecks.get(item.operator.toLowerCase())
    );

    verified.push({
      operator: item.operator,
      collectionAddress: item.address,
      approved: true,
      isKnownRisk: riskDetails.isKnownRisk,
      risk: riskDetails.risk,
      reason: riskDetails.reason,
      lastApprovalTxHash: item.transactionHash,
      lastApprovalBlock: item.blockNumber,
    });
  }

  return verified;
}

async function discoverAndVerifyNftTokenApprovals(
  wallet: Address,
  logs: DiscoveredNftTokenLog[]
): Promise<NftTokenApprovalResult[]> {
  const latest = latestNftTokenApprovals(logs);

  if (latest.length === 0) return [];

  const verified = await Promise.all(
    latest.map(async (item) => {
      if (item.approved.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
        return null;
      }

      try {
        const [owner, approved] = await Promise.all([
          client.readContract({
            address: item.address,
            abi: ERC721_OWNER_OF_ABI,
            functionName: "ownerOf",
            args: [item.tokenId],
          }),
          client.readContract({
            address: item.address,
            abi: ERC721_GET_APPROVED_ABI,
            functionName: "getApproved",
            args: [item.tokenId],
          }),
        ]);

        if (owner.toLowerCase() !== wallet.toLowerCase()) {
          return null;
        }

        if (approved.toLowerCase() === ZERO_ADDRESS.toLowerCase()) {
          return null;
        }

        return {
          item,
          approved,
        };
      } catch {
        return null;
      }
    })
  );

  const active = verified.filter(
    (
      value
    ): value is {
      item: DiscoveredNftTokenLog;
      approved: Address;
    } => value !== null
  );

  const approvedChecks = new Map<string, unknown>();

  await Promise.all(
    [...new Set(active.map((item) => item.approved.toLowerCase()))]
      .map(async (approved) => {
        const address = approved as Address;

        approvedChecks.set(
          approved,
          await safelyCheckContract(address)
        );
      })
  );

  return active.map(({ item, approved }) => {
    const riskDetails = getRiskDetails(
      approved,
      approvedChecks.get(approved.toLowerCase())
    );

    return {
      approved,
      collectionAddress: item.address,
      tokenId: item.tokenId.toString(),
      isKnownRisk: riskDetails.isKnownRisk,
      risk: riskDetails.risk,
      reason: riskDetails.reason,
      lastApprovalTxHash: item.transactionHash,
      lastApprovalBlock: item.blockNumber,
    };
  });
}

export async function scanWalletApprovals(
  walletInput: string
): Promise<ScanResult> {
  if (!isAddress(walletInput)) {
    throw new Error("Invalid wallet address.");
  }

  const wallet = walletInput as Address;

  const latestBlock = await client.getBlockNumber();

  const startBlock = getScanStartBlock();

  if (startBlock > latestBlock) {
    return {
      wallet,
      approvals: [],
      nftApprovals: [],
      nftTokenApprovals: [],
      historicalApprovalCount: 0,
      historicalNftApprovalCount: 0,
      historicalNftTokenApprovalCount: 0,
      discoveryMethod: "Blockscout",
    };
  }

  // ERC20 Approval and individual ERC721 Approval share the same event topic.
  // The number of indexed topics distinguishes the two event types.
  const approvalLogs = await discoverHistoricalLogs(
    wallet,
    APPROVAL_TOPIC0,
    latestBlock
  );

  const parsedApprovals = parseApprovalLogs(approvalLogs);

  // ERC721 ApprovalForAll is a separate event.
  const nftOperatorLogs = await discoverHistoricalLogs(
    wallet,
    APPROVAL_FOR_ALL_TOPIC0,
    latestBlock
  );

  const parsedNftOperators =
    parseApprovalForAllLogs(nftOperatorLogs);

  const [approvals, nftApprovals, nftTokenApprovals] =
    await Promise.all([
      discoverAndVerifyErc20(wallet, parsedApprovals.erc20),
      discoverAndVerifyNftOperators(wallet, parsedNftOperators),
      discoverAndVerifyNftTokenApprovals(
        wallet,
        parsedApprovals.nftTokens
      ),
    ]);

  return {
    wallet,
    approvals,
    nftApprovals,
    nftTokenApprovals,
    historicalApprovalCount: parsedApprovals.erc20.length,
    historicalNftApprovalCount: parsedNftOperators.length,
    historicalNftTokenApprovalCount:
      parsedApprovals.nftTokens.length,
    discoveryMethod: "Blockscout historical logs + live Ink RPC verification",
  };
}
