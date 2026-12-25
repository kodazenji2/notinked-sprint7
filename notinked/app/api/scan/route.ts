
import { NextRequest, NextResponse } from "next/server";
import { randomUUID } from "crypto";
import { isAddress } from "viem";
import { scanWalletApprovals } from "@/lib/scanWallet";
import { withCache } from "@/lib/cache";
import {
  acquireWalletScanLock,
  releaseWalletScanLock,
} from "@/lib/walletScanStore";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(req: NextRequest) {
  let lockId: string | null = null;
  let wallet = "";

  try {
    const body = await req.json();

    if (typeof body.wallet !== "string" || !isAddress(body.wallet)) {
      return NextResponse.json(
        { error: "Enter a valid wallet address" },
        { status: 400 }
      );
    }

    wallet = body.wallet.toLowerCase();

    lockId = randomUUID();

    const locked = await acquireWalletScanLock(wallet, lockId);

    if (!locked) {
      return NextResponse.json(
        {
          error: "This wallet is currently being scanned. Please retry shortly.",
          scanning: true,
        },
        {
          status: 202,
          headers: { "Retry-After": "5" },
        }
      );
    }

    const result = await withCache(
      `scan:v2:${wallet}`,
      60,
      () => scanWalletApprovals(wallet)
    );

    return NextResponse.json(result);
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Scan failed";

    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  } finally {
    if (lockId && wallet) {
      await releaseWalletScanLock(wallet, lockId).catch(() => {});
    }
  }
}
