
import { redis } from "./redisClient";

export interface WalletScanRecord {
  wallet: string;
  chainId: 57073;
  startBlock: number;
  approvalCursor: number;
  operatorCursor: number;
  latestBlock: number;
  approvalLogs: unknown[];
  operatorLogs: unknown[];
  updatedAt: number;
}

const PREFIX = "ink:57073:wallet:";

export function walletScanKey(wallet: string): string {
  return `${PREFIX}${wallet.toLowerCase()}`;
}

export async function getWalletScan(
  wallet: string
): Promise<WalletScanRecord | null> {
  return await redis.get<WalletScanRecord>(
    walletScanKey(wallet)
  );
}

export async function saveWalletScan(
  record: WalletScanRecord
): Promise<void> {
  await redis.set(
    walletScanKey(record.wallet),
    record
  );
}

export async function acquireWalletScanLock(
  wallet: string,
  lockId: string
): Promise<boolean> {
  const result = await redis.set(
    `${walletScanKey(wallet)}:lock`,
    lockId,
    { nx: true, ex: 180 }
  );

  return result === "OK";
}

export async function releaseWalletScanLock(
  wallet: string,
  lockId: string
): Promise<void> {
  await redis.eval(
    `if redis.call("GET", KEYS[1]) == ARGV[1] then
       return redis.call("DEL", KEYS[1])
     end
     return 0`,
    [`${walletScanKey(wallet)}:lock`],
    [lockId]
  );
}
