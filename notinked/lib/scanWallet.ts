
import { isAddress, type Address } from "viem";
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
const INITIAL_BLOCK_RANGE = 100_000n;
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

/**
 * Fetches a Blockscout logs range.
 *
 * Ranges returning 1,000 or more logs are split recursively.
 * A single block returning 1,000 or more logs is treated as
 * incomplete and causes the scan to fail.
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
      `Unexpected Blockscout response for blocks ${fromBlock}-${toBlock}: ${JSON.stringify(data).slice(0, 500)}`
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
      `Blockscout returned ${BLOCKSCOUT_LOG_LIMIT} or more logs for block ${fromBlock}. Results may be truncated.`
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
  kind: "approval" | "operator"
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

  let fromBlock = overlapStart;

  while (fromBlock <= latestBlock) {
    const toBlock =
      fromBlock + INITIAL_BLOCK_RANGE - 1n > latestBlock
        ? latestBlock
        : fromBlock + INITIAL_BLOCK_RANGE - 1n;

    // Do not advance the cursor if this request fails.
    const rangeLogs = await fetchLogsRange(
      wallet,
      topic0,
      fromBlock,
      toBlock
    );

    // Read the latest saved array on every iteration.
    const savedLogs =
      kind === "approval"
        ? record.approvalLogs
        : record.operatorLogs;

    const merged = mergeStoredLogs(
      savedLogs,
      rangeLogs
    );

    if (kind === "approval") {
      record.approvalLogs = merged;
      record.approvalCursor = Number(toBlock + 1n);
    } else {
      record.operatorLogs = merged;
      record.operatorCursor = Number(toBlock + 1n);
    }

    record.latestBlock = Number(
      latestBlock > BigInt(record.latestBlock)
        ? latestBlock
        : BigInt(record.latestBlock)
    );

    // One Redis SET saves the logs and their matching cursor together.
    await saveWalletScan(record);

    fromBlock = toBlock + 1n;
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
    if (
      !log.address ||
      !log.topics ||
      log.topics.length < 3 ||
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
    if (log.topics.length === 3) {
      const spender = addressFromTopic(log.topics[2]);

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
    if (log.topics.length === 4) {
      const approved = addressFromTopic(log.topics[2]);

      let tokenId: bigint;

      try {
        tokenId = BigInt(log.topics[3]);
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
      !log.topics ||
      log.topics.length !== 3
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
      operator: addressFromTopic(log.topics[2]),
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
      reason:
        resultReason ||
        "This address is listed as a known risk.",
    };
  }

  if (resultRisk === "red") {
    return {
      isKnownRisk: false,
      risk: "red",
      reason:
        resultReason ||
        "Contract risk check returned a red verdict.",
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
      reason:
        resultReason ||
        "Contract risk check returned a warning.",
    };
  }

  return {
    isKnownRisk: false,
    risk: "green",
    reason:
      resultReason ||
      "No known risk was identified.",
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

    if (result.status !== "success") {
      continue;
    }

    const allowance = result.result as bigint;

    if (allowance === 0n) {
      continue;
    }

    active.push({
      pair: pairs[i],
      allowance,
    });
  }

  const spenderChecks = new Map<string, unknown>();

  await Promise.all(
    [
      ...new Set(
        active.map((item) =>
          item.pair.spender.toLowerCase()
        )
      ),
    ].map(async (spender) => {
      const address = spender as Address;

      spenderChecks.set(
        spender,
        await safelyCheckContract(address)
      );
    })
  );

  return active.map(({ pair, allowance }) => {
    const unlimited =
      allowance >= UNLIMITED_THRESHOLD;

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

  const checks = await Promise.all(
    latest.map(async (item) => {
      if (!item.approved) {
        return null;
      }

      try {
        const approved = await client.readContract({
          address: item.address,
          abi: ERC721_IS_APPROVED_FOR_ALL_ABI,
          functionName: "isApprovedForAll",
          args: [wallet, item.operator],
        });

        if (!approved) {
          return null;
        }

        return item;
      } catch {
        return null;
      }
    })
  );

  const active = checks.filter(
    (item): item is DiscoveredNftOperatorLog =>
      item !== null
  );

  const operatorChecks = new Map<string, unknown>();

  await Promise.all(
    [
      ...new Set(
        active.map((item) =>
          item.operator.toLowerCase()
        )
      ),
    ].map(async (operator) => {
      const address = operator as Address;

      operatorChecks.set(
        operator,
        await safelyCheckContract(address)
      );
    })
  );

  return active.map((item) => {
    const riskDetails = getRiskDetails(
      item.operator,
      operatorChecks.get(item.operator.toLowerCase())
    );

    return {
      operator: item.operator,
      collectionAddress: item.address,
      approved: true,
      isKnownRisk: riskDetails.isKnownRisk,
      risk: riskDetails.risk,
      reason: riskDetails.reason,
      lastApprovalTxHash: item.transactionHash,
      lastApprovalBlock: item.blockNumber,
    };
  });
}

async function discoverAndVerifyNftTokenApprovals(
  wallet: Address,
  logs: DiscoveredNftTokenLog[]
): Promise<NftTokenApprovalResult[]> {
  const latest = latestNftTokenApprovals(logs);

  if (latest.length === 0) return [];

  const verified = await Promise.all(
    latest.map(async (item) => {
      if (
        item.approved.toLowerCase() ===
        ZERO_ADDRESS.toLowerCase()
      ) {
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

        if (
          owner.toLowerCase() !== wallet.toLowerCase()
        ) {
          return null;
        }

        if (
          approved.toLowerCase() ===
          ZERO_ADDRESS.toLowerCase()
        ) {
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
    [
      ...new Set(
        active.map((item) =>
          item.approved.toLowerCase()
        )
      ),
    ].map(async (approved) => {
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
    "approval"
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
      "operator"
    );

  const parsedNftOperators =
    parseApprovalForAllLogs(nftOperatorLogs);

  // Finally: verify current on-chain approval state.
  const [
    approvals,
    nftApprovals,
    nftTokenApprovals,
  ] = await Promise.all([
    discoverAndVerifyErc20(
      wallet,
      parsedApprovals.erc20
    ),
    discoverAndVerifyNftOperators(
      wallet,
      parsedNftOperators
    ),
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
    historicalApprovalCount:
      parsedApprovals.erc20.length,
    historicalNftApprovalCount:
      parsedNftOperators.length,
    historicalNftTokenApprovalCount:
      parsedApprovals.nftTokens.length,
    discoveryMethod:
      "Redis incremental Blockscout history + live Ink RPC verification",
  };
}
