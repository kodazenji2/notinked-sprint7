
import { NextResponse } from "next/server";
import { blockscoutGet } from "@/lib/blockscout";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const address = "0xF20d1f7aD67AA56eA9f7849924F471d0625366A0";

    const data = await blockscoutGet<{
      hash: string;
      is_contract: boolean;
      is_verified: boolean;
      creator_address_hash?: string;
      creation_transaction_hash?: string;
    }>(`/addresses/${address}`);

    return NextResponse.json({
      success: true,
      chainId: 57073,
      address: data.hash,
      isContract: data.is_contract,
      isVerified: data.is_verified,
      creator: data.creator_address_hash,
      creationTransaction: data.creation_transaction_hash,
    });
  } catch (error) {
    return NextResponse.json({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }, { status: 502 });
  }
}
