import { NextRequest, NextResponse } from "next/server";
import { checkMessageForScam, extractAddresses } from "@/lib/groqClient";
import { checkContract, type ContractCheckResult } from "@/lib/checkContract";
import { checkAndIncrement } from "@/lib/rateLimit";
import { verifyTurnstile } from "@/lib/turnstile";

export async function POST(req: NextRequest) {
  try {
    const { text, turnstileToken } = await req.json();

    if (!text || typeof text !== "string" || text.trim().length === 0) {
      return NextResponse.json({ error: "Missing message text" }, { status: 400 });
    }

    const ip =
      req.headers.get("x-real-ip") ??
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
      "unknown";

    const human = await verifyTurnstile(turnstileToken, ip);
    if (!human) {
      return NextResponse.json(
        { error: "Verification failed. Refresh and try again." },
        { status: 403 }
      );
    }

    const limit = await checkAndIncrement(`ip:${ip}`, false);

    if (!limit.allowed) {
      return NextResponse.json(
        {
          error: "Daily check limit reached",
          limit: limit.limit,
          remaining: 0,
          resetsAt: limit.resetsAt,
        },
        { status: 429 }
      );
    }

    const mentionedAddresses = (
      await Promise.all(
        extractAddresses(text).map(async (address) => {
          try {
            return await checkContract(address);
          } catch {
            return null;
          }
        })
      )
    ).filter((entry): entry is ContractCheckResult => entry !== null);

    const result = await checkMessageForScam(
      text,
      mentionedAddresses.flatMap((entry) => [entry.address, ...entry.reasons])
    );

    return NextResponse.json({
      ...result,
      mentionedAddresses,
      remaining: limit.remaining,
      limit: limit.limit,
      resetsAt: limit.resetsAt,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Scam check failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
