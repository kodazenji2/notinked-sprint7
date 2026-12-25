
import {
  BaseError,
  ContractFunctionRevertedError,
  isAddress,
  type Address,
} from "viem";
import { INK_CLIENT as client } from "./inkClient";
import { isKnownRisk } from "./riskRegistry";
import { checkContract } from "./checkContract";
import { blockscoutLogsFetch } from "./blockscout";
import {
  getWalletScan,
  saveWalletScan,
  type WalletScanRecord,
} from "./walletScanStore";

const APPROVAL_TOPIC0 =
  "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";

const APPROVAL_FOR_ALL_TOPIC0 =
  "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";

const ZERO_ADDRESS =
  "0x0000000000000000000000000000000000000000";

const MAX_UINT256 = (1n << 256n) - 1n;
const UNLIMITED_THRESHOLD = MAX_UINT256 / 2n;

const BLOCKSCOUT_LOG_LIMIT = 1000;
// Below this span a timeout is treated as a real failure.
const MIN_SPLIT_SPAN = 10_000n;
// Stop early enough to answer before the route's 300s limit.
const SCAN_TIME_BUDGET_MS = 230_000;
const VERIFY_CONCURRENCY = 8;
const REORG_OVERLAP_BLOCKS = 10n;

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

export interface UnverifiedApproval {
  kind: "erc20" | "nft-operator" | "nft-token";
  contractAddress: Address;
  spender: Address;
  tokenId?: string;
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
  unverified: UnverifiedApproval[];
  discoveryMethod: string;
  error?: string;
}

interface BlockscoutLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex?: string | number;
  index?: string | number;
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

function parseLogIndex(
  log: BlockscoutLog,
  fallback: number
): number {
  const value = log.logIndex ?? log.index;

  if (value === undefined || value === null) {
    return fallback;
  }

  try {
    return Number(BigInt(value));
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
      throw new Error(
        "INK_APPROVAL_SCAN_START_BLOCK cannot be negative."
      );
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

  const patterns = [
    "no logs found",
    "no records found",
    "no transactions found",
    "no records",
  ];

  return patterns.some(
    (pattern) =>
      result.includes(pattern) || message.includes(pattern)
  );
}

class RangeTooHeavyError extends Error {}

/**
 * Makes one Blockscout logs request.
 */
async function requestLogs(
  wallet: Address,
  topic0: string,
  fromBlock: bigint,
  toBlock: bigint
): Promise<BlockscoutLog[]> {
  const range = `blocks ${fromBlock}-${toBlock}`;
  let response: Response;

  try {
    response = await blockscoutLogsFetch({
      module: "logs",
      action: "getLogs",
      fromBlock: fromBlock.toString(),
      toBlock: toBlock.toString(),
      topic0,
      topic1: addressTopic(wallet),
      topic0_1_opr: "and",
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new RangeTooHeavyError(`Blockscout timed out for ${range}.`);
    }
    throw error;
  }

  if (!response.ok) {
    const message = `Blockscout logs request failed (${response.status}) for ${range}.`;

    if ([408, 413, 500, 502, 504].includes(response.status)) {
      throw new RangeTooHeavyError(message);
    }
    throw new Error(message);
  }

  const data = (await response.json()) as {
    status?: string;
    message?: string;
    result?: unknown;
  };

  if (isNoLogsResponse(data)) return [];

  if (
    !Array.isArray(data.result) ||
    (data.status === "0" && data.result.length === 0)
  ) {
    const detail = JSON.stringify(data).slice(0, 300);
    const message = `Unexpected Blockscout response for ${range}: ${detail}`;

    if (/time(d)? ?out|range/i.test(detail)) {
      throw new RangeTooHeavyError(message);
    }
    throw new Error(message);
  }

  return data.result as BlockscoutLog[];
}

function isAscending(logs: BlockscoutLog[]): boolean {
  return logs.every(
    (log, i) =>
      i === 0 || BigInt(logs[i - 1].blockNumber) <= BigInt(log.blockNumber)
  );
}

/**
 * Converts previously stored Redis log data into valid Blockscout logs.
 */
function getStoredLogs(value: unknown[]): BlockscoutLog[] {
  return value.filter((item): item is BlockscoutLog => {
    if (typeof item !== "object" || item === null) {
      return false;
    }

    const log = item as Record<string, unknown>;

    return (
      typeof log.address === "string" &&
      Array.isArray(log.topics) &&
      typeof log.blockNumber === "string" &&
      typeof log.transactionHash === "string" &&
      typeof log.data === "string"
    );
  });
}

/**
 * Creates a stable identity for an individual event.
 */
function getStoredLogKey(log: BlockscoutLog): string {
  const index = log.logIndex ?? log.index ?? "";

  return [
    log.transactionHash.toLowerCase(),
    String(index).toLowerCase(),
    log.address.toLowerCase(),
    log.topics.join(":").toLowerCase(),
  ].join(":");
}

/**
 * Merges newly discovered logs with the existing Redis history.
 */
function mergeStoredLogs(
  existing: unknown[],
  incoming: BlockscoutLog[]
): BlockscoutLog[] {
  const merged = new Map<string, BlockscoutLog>();

  for (const log of getStoredLogs(existing)) {
    merged.set(getStoredLogKey(log), log);
  }

  for (const log of incoming) {
    merged.set(getStoredLogKey(log), log);
  }

  return [...merged.values()].sort((a, b) => {
    const blockDifference =
      Number(BigInt(a.blockNumber)) -
      Number(BigInt(b.blockNumber));

    if (blockDifference !== 0) {
      return blockDifference;
    }

    return (
      parseLogIndex(a, 0) -
      parseLogIndex(b, 0)
    );
  });
}

/**
 * Incremental historical scanner.
 *
 * Each successful range is saved together with its cursor.
 * If a later range fails, completed ranges remain saved.
 */
async function discoverIncrementalLogs(
  wallet: Address,
  topic0: string,
  latestBlock: bigint,
  record: WalletScanRecord,
  kind: "approval" | "operator",
  deadline: number
): Promise<BlockscoutLog[]> {
  const startBlock = BigInt(record.startBlock);

  const savedCursor = BigInt(
    kind === "approval"
      ? record.approvalCursor
      : record.operatorCursor
  );

  const cursor =
    savedCursor > latestBlock + 1n
      ? latestBlock + 1n
      : savedCursor;

  const overlapStart =
    cursor > startBlock + REORG_OVERLAP_BLOCKS
      ? cursor - REORG_OVERLAP_BLOCKS
      : startBlock;

  if (overlapStart > latestBlock) {
    const saved =
      kind === "approval"
        ? record.approvalLogs
        : record.operatorLogs;

    return getStoredLogs(saved).filter(
      (log) => BigInt(log.blockNumber) <= latestBlock
    );
  }

  // Ask for everything at once. Narrow the range only if Blockscout
  // cannot answer it, and continue from the last block if it is full.
  let fromBlock = overlapStart;
  let span = latestBlock - overlapStart + 1n;
  // Lowered after a timeout, so the same oversized query is not repeated.
  let maxSpan = span;

  while (fromBlock <= latestBlock) {
    if (Date.now() > deadline) {
      throw new Error(
        "The scan is not finished yet. Progress is saved; press Scan again to continue."
      );
    }

    const toBlock =
      fromBlock + span - 1n > latestBlock
        ? latestBlock
        : fromBlock + span - 1n;

    let logs: BlockscoutLog[];

    try {
      logs = await requestLogs(wallet, topic0, fromBlock, toBlock);
    } catch (error) {
      const size = toBlock - fromBlock + 1n;

      if (error instanceof RangeTooHeavyError && size > MIN_SPLIT_SPAN) {
        maxSpan = size / 2n;
        span = maxSpan;
        continue;
      }
      throw error;
    }

    let complete = logs;
    let next = toBlock + 1n;

    if (logs.length >= BLOCKSCOUT_LOG_LIMIT) {
      if (fromBlock === toBlock) {
        throw new Error(
          `Block ${fromBlock} has ${BLOCKSCOUT_LOG_LIMIT} or more matching logs. Results may be truncated.`
        );
      }

      const last = BigInt(logs[logs.length - 1].blockNumber);

      if (!isAscending(logs) || last < fromBlock) {
        // Order cannot be trusted, so halve the range instead.
        span = (toBlock - fromBlock + 1n) / 2n;
        continue;
      }

      if (last === fromBlock) {
        // One block fills the page. Query it alone to report it.
        span = 1n;
        continue;
      }

      // The last block may be cut off, so fetch it again.
      complete = logs.filter((log) => BigInt(log.blockNumber) < last);
      next = last;
    }

    const merged = mergeStoredLogs(
      kind === "approval" ? record.approvalLogs : record.operatorLogs,
      complete
    );

    if (kind === "approval") {
      record.approvalLogs = merged;
      record.approvalCursor = Number(next);
    } else {
      record.operatorLogs = merged;
      record.operatorCursor = Number(next);
    }

    record.latestBlock = Math.max(record.latestBlock, Number(latestBlock));
    record.updatedAt = Date.now();

    // One Redis SET saves the logs and their matching cursor together.
    await saveWalletScan(record);

    fromBlock = next;
    const rest = latestBlock - next + 1n;
    span = rest < maxSpan ? rest : maxSpan;
  }

  const saved =
    kind === "approval"
      ? record.approvalLogs
      : record.operatorLogs;

  return getStoredLogs(saved).filter(
    (log) => BigInt(log.blockNumber) <= latestBlock
  );
}

/**
 * Blockscout always returns four topics, padding unused ones with null.
 */
function realTopics(log: BlockscoutLog): string[] {
  return (log.topics ?? []).filter(
    (topic): topic is string => typeof topic === "string" && topic !== ""
  );
}

/**
 * Parses ERC20 Approval and ERC721 individual Approval events.
 */
function parseApprovalLogs(
  logs: BlockscoutLog[]
): {
  erc20: DiscoveredLog[];
  nftTokens: DiscoveredNftTokenLog[];
} {
  const erc20: DiscoveredLog[] = [];
  const nftTokens: DiscoveredNftTokenLog[] = [];

  logs.forEach((log, index) => {
    const topics = realTopics(log);

    if (
      !log.address ||
      topics.length < 3 ||
      !isAddress(log.address)
    ) {
      return;
    }

    const address = log.address as Address;
    const blockNumber = parseBlockNumber(log.blockNumber);
    const logIndex = parseLogIndex(log, index);
    const transactionHash = log.transactionHash;

    // ERC20 Approval:
    // topic1 = owner
    // topic2 = spender
    // data = allowance
    if (topics.length === 3) {
      const spender = addressFromTopic(topics[2]);

      erc20.push({
        address,
        spender,
        blockNumber,
        transactionHash,
        logIndex,
      });

      return;
    }

    // ERC721 Approval:
    // topic1 = owner
    // topic2 = approved address
    // topic3 = token ID
    if (topics.length === 4) {
      const approved = addressFromTopic(topics[2]);

      let tokenId: bigint;

      try {
        tokenId = BigInt(topics[3]);
      } catch {
        return;
      }

      nftTokens.push({
        address,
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

/**
 * Parses ERC721 ApprovalForAll events.
 */
function parseApprovalForAllLogs(
  logs: BlockscoutLog[]
): DiscoveredNftOperatorLog[] {
  const parsed: DiscoveredNftOperatorLog[] = [];

  logs.forEach((log, index) => {
    if (
      !log.address ||
      !isAddress(log.address) ||
      realTopics(log).length !== 3
    ) {
      return;
    }

    let approved: boolean;

    try {
      approved = BigInt(log.data) !== 0n;
    } catch {
      return;
    }

    parsed.push({
      address: log.address as Address,
      operator: addressFromTopic(realTopics(log)[2]),
      approved,
      blockNumber: parseBlockNumber(log.blockNumber),
      transactionHash: log.transactionHash,
      logIndex: parseLogIndex(log, index),
    });
  });

  return sortByEventOrder(parsed);
}

function latestErc20Pairs(
  logs: DiscoveredLog[]
): DiscoveredLog[] {
  const latest = new Map<string, DiscoveredLog>();

  for (const log of logs) {
    const key =
      `${log.address.toLowerCase()}:${log.spender.toLowerCase()}`;

    const previous = latest.get(key);

    if (
      !previous ||
      log.blockNumber > previous.blockNumber ||
      (
        log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex
      )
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
      (
        log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex
      )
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
      (
        log.blockNumber === previous.blockNumber &&
        log.logIndex >= previous.logIndex
      )
    ) {
      latest.set(key, log);
    }
  }

  return [...latest.values()];
}

async function mapLimited<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = [];

  for (let i = 0; i < items.length; i += VERIFY_CONCURRENCY) {
    results.push(
      ...(await Promise.all(
        items.slice(i, i + VERIFY_CONCURRENCY).map(worker)
      ))
    );
  }

  return results;
}

type RiskDetails = {
  isKnownRisk: boolean;
  risk: ApprovalRisk;
  reason: string;
};

async function getRiskDetails(
  address: Address,
  unlimited = false
): Promise<RiskDetails> {
  let entry: Awaited<ReturnType<typeof isKnownRisk>>;
  let check: Awaited<ReturnType<typeof checkContract>> | undefined;
  let failed = false;

  try {
    entry = await isKnownRisk(address);
  } catch {
    failed = true;
  }

  if (entry) {
    return { isKnownRisk: true, risk: "red", reason: entry.reason };
  }

  try {
    check = await checkContract(address);
  } catch {
    failed = true;
  }

  const reasons = check?.reasons?.join(" ") ?? "";

  if (check?.risk === "red") {
    return { isKnownRisk: false, risk: "red", reason: reasons };
  }

  if (unlimited) {
    return {
      isKnownRisk: false,
      risk: "yellow",
      reason: `Unlimited token allowance is active. ${reasons}`.trim(),
    };
  }

  if (failed || !check || check.incomplete) {
    return {
      isKnownRisk: false,
      risk: "yellow",
      reason: `The risk check could not be completed. ${reasons}`.trim(),
    };
  }

  return {
    isKnownRisk: false,
    risk: check.risk,
    reason: reasons || "No known risk was identified.",
  };
}

/** Looks up each distinct address once. */
function riskLookup() {
  const cache = new Map<string, Promise<RiskDetails>>();

  return (address: Address, unlimited = false) => {
    const key = `${address.toLowerCase()}:${unlimited}`;
    let found = cache.get(key);

    if (!found) {
      found = getRiskDetails(address, unlimited);
      cache.set(key, found);
    }

    return found;
  };
}

/** True only when the contract itself rejected the call. */
function isRevert(error: unknown): boolean {
  return (
    error instanceof BaseError &&
    error.walk((e) => e instanceof ContractFunctionRevertedError) !== null
  );
}

async function discoverAndVerifyErc20(
  wallet: Address,
  logs: DiscoveredLog[],
  unverified: UnverifiedApproval[]
): Promise<ApprovalResult[]> {
  const pairs = latestErc20Pairs(logs);

  if (pairs.length === 0) return [];

  const markUnverified = (pair: DiscoveredLog) =>
    unverified.push({
      kind: "erc20",
      contractAddress: pair.address,
      spender: pair.spender,
      lastApprovalTxHash: pair.transactionHash,
      lastApprovalBlock: pair.blockNumber,
    });

  let allowanceResults: Array<{ status: string; result?: unknown }>;

  try {
    allowanceResults = await client.multicall({
      contracts: pairs.map((pair) => ({
        address: pair.address,
        abi: ERC20_ALLOWANCE_ABI,
        functionName: "allowance" as const,
        args: [wallet, pair.spender] as const,
      })),
      allowFailure: true,
    });
  } catch {
    pairs.forEach(markUnverified);
    return [];
  }

  const active: Array<{ pair: DiscoveredLog; allowance: bigint }> = [];

  pairs.forEach((pair, i) => {
    const result = allowanceResults[i];

    if (result.status !== "success") {
      markUnverified(pair);
      return;
    }

    const allowance = result.result as bigint;

    if (allowance !== 0n) active.push({ pair, allowance });
  });

  const risk = riskLookup();

  return mapLimited(active, async ({ pair, allowance }) => {
    const unlimited = allowance >= UNLIMITED_THRESHOLD;

    return {
      spender: pair.spender,
      tokenAddress: pair.address,
      currentAllowance: allowance.toString(),
      isUnlimited: unlimited,
      ...(await risk(pair.spender, unlimited)),
      lastApprovalTxHash: pair.transactionHash,
      lastApprovalBlock: pair.blockNumber,
    };
  });
}

async function discoverAndVerifyNftOperators(
  wallet: Address,
  logs: DiscoveredNftOperatorLog[],
  unverified: UnverifiedApproval[]
): Promise<NftApprovalResult[]> {
  const latest = latestNftOperators(logs).filter((item) => item.approved);

  const checks = await mapLimited(latest, async (item) => {
    try {
      const approved = await client.readContract({
        address: item.address,
        abi: ERC721_IS_APPROVED_FOR_ALL_ABI,
        functionName: "isApprovedForAll",
        args: [wallet, item.operator],
      });

      return approved ? item : null;
    } catch {
      unverified.push({
        kind: "nft-operator",
        contractAddress: item.address,
        spender: item.operator,
        lastApprovalTxHash: item.transactionHash,
        lastApprovalBlock: item.blockNumber,
      });
      return null;
    }
  });

  const active = checks.filter(
    (item): item is DiscoveredNftOperatorLog => item !== null
  );
  const risk = riskLookup();

  return mapLimited(active, async (item) => ({
    operator: item.operator,
    collectionAddress: item.address,
    approved: true,
    ...(await risk(item.operator)),
    lastApprovalTxHash: item.transactionHash,
    lastApprovalBlock: item.blockNumber,
  }));
}

async function discoverAndVerifyNftTokenApprovals(
  wallet: Address,
  logs: DiscoveredNftTokenLog[],
  unverified: UnverifiedApproval[]
): Promise<NftTokenApprovalResult[]> {
  const latest = latestNftTokenApprovals(logs).filter(
    (item) => item.approved.toLowerCase() !== ZERO_ADDRESS
  );

  const verified = await mapLimited(latest, async (item) => {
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

      if (
        owner.toLowerCase() !== wallet.toLowerCase() ||
        approved.toLowerCase() === ZERO_ADDRESS
      ) {
        return null;
      }

      return { item, approved };
    } catch (error) {
      // A revert means the token no longer exists. Anything else is unknown.
      if (!isRevert(error)) {
        unverified.push({
          kind: "nft-token",
          contractAddress: item.address,
          spender: item.approved,
          tokenId: item.tokenId.toString(),
          lastApprovalTxHash: item.transactionHash,
          lastApprovalBlock: item.blockNumber,
        });
      }
      return null;
    }
  });

  const active = verified.filter(
    (value): value is { item: DiscoveredNftTokenLog; approved: Address } =>
      value !== null
  );
  const risk = riskLookup();

  return mapLimited(active, async ({ item, approved }) => ({
    approved,
    collectionAddress: item.address,
    tokenId: item.tokenId.toString(),
    ...(await risk(approved)),
    lastApprovalTxHash: item.transactionHash,
    lastApprovalBlock: item.blockNumber,
  }));
}

export async function scanWalletApprovals(
  walletInput: string
): Promise<ScanResult> {
  if (!isAddress(walletInput)) {
    throw new Error("Invalid wallet address.");
  }

  const wallet = walletInput as Address;
  const deadline = Date.now() + SCAN_TIME_BUDGET_MS;
  const latestBlock = await client.getBlockNumber();
  const configuredStartBlock = getScanStartBlock();

  if (configuredStartBlock > latestBlock) {
    return {
      wallet,
      approvals: [],
      nftApprovals: [],
      nftTokenApprovals: [],
      historicalApprovalCount: 0,
      historicalNftApprovalCount: 0,
      historicalNftTokenApprovalCount: 0,
      unverified: [],
      discoveryMethod: "Blockscout",
    };
  }

  let record = await getWalletScan(wallet);

  if (
    !record ||
    record.chainId !== 57073 ||
    record.wallet.toLowerCase() !== wallet.toLowerCase()
  ) {
    record = {
      wallet: wallet.toLowerCase(),
      chainId: 57073,
      startBlock: Number(configuredStartBlock),
      approvalCursor: Number(configuredStartBlock),
      operatorCursor: Number(configuredStartBlock),
      latestBlock: 0,
      approvalLogs: [],
      operatorLogs: [],
      updatedAt: Date.now(),
    };
  }

  // Validate the existing Redis checkpoint before using it.
  if (
    !Number.isSafeInteger(record.startBlock) ||
    !Number.isSafeInteger(record.approvalCursor) ||
    !Number.isSafeInteger(record.operatorCursor) ||
    !Number.isSafeInteger(record.latestBlock) ||
    record.startBlock < 0 ||
    record.approvalCursor < 0 ||
    record.operatorCursor < 0 ||
    record.latestBlock < 0 ||
    !Array.isArray(record.approvalLogs) ||
    !Array.isArray(record.operatorLogs)
  ) {
    throw new Error(
      "Saved wallet scan data is invalid. Historical scanning stopped to protect checkpoint integrity."
    );
  }

  // First: ERC20 Approval and ERC721 individual Approval.
  const approvalLogs = await discoverIncrementalLogs(
    wallet,
    APPROVAL_TOPIC0,
    latestBlock,
    record,
    "approval",
    deadline
  );

  const parsedApprovals =
    parseApprovalLogs(approvalLogs);

  // Second: ERC721 ApprovalForAll.
  const nftOperatorLogs =
    await discoverIncrementalLogs(
      wallet,
      APPROVAL_FOR_ALL_TOPIC0,
      latestBlock,
      record,
      "operator",
      deadline
    );

  const parsedNftOperators =
    parseApprovalForAllLogs(nftOperatorLogs);

  // Finally: verify current on-chain approval state.
  const unverified: UnverifiedApproval[] = [];

  const [
    approvals,
    nftApprovals,
    nftTokenApprovals,
  ] = await Promise.all([
    discoverAndVerifyErc20(
      wallet,
      parsedApprovals.erc20,
      unverified
    ),
    discoverAndVerifyNftOperators(
      wallet,
      parsedNftOperators,
      unverified
    ),
    discoverAndVerifyNftTokenApprovals(
      wallet,
      parsedApprovals.nftTokens,
      unverified
    ),
  ]);

  return {
    wallet,
    approvals,
    nftApprovals,
    nftTokenApprovals,
    historicalApprovalCount:
      parsedApprovals.erc20.length,
    historicalNftApprovalCount:
      parsedNftOperators.length,
    historicalNftTokenApprovalCount:
      parsedApprovals.nftTokens.length,
    unverified,
    discoveryMethod:
      "Redis incremental Blockscout history + live Ink RPC verification",
  };
}
