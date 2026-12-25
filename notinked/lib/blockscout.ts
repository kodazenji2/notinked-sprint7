
import { randomUUID } from "crypto";
import { redis } from "./redisClient";

const BLOCKSCOUT_BASE =
  "https://api.blockscout.com/57073/api/v2";

const BLOCKSCOUT_RPC_BASE =
  "https://api.blockscout.com/v2/api";

// Shared across all users and Vercel instances.
const GLOBAL_LIMIT_KEY =
  "ink:57073:blockscout:global-rate-limit";

const GLOBAL_REQUEST_LIMIT = 4;
const GLOBAL_WINDOW_MS = 1000;

const MAX_RETRIES = 5;

function getHeaders(): HeadersInit {
  const apiKey = process.env.BLOCKSCOUT_API_KEY;

  if (!apiKey) {
    throw new Error("Missing BLOCKSCOUT_API_KEY");
  }

  return {
    Authorization: `Bearer ${apiKey}`,
    Accept: "application/json",
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Atomically reserves a global Blockscout request slot.
 *
 * Redis sorted-set sliding window:
 * - Maximum 4 requests in any rolling 1-second window.
 * - Shared across all wallets and Vercel instances.
 * - Every retry must reserve another slot.
 */
const RATE_LIMIT_SCRIPT = `
  local now = tonumber(ARGV[1])
  local window = tonumber(ARGV[2])
  local limit = tonumber(ARGV[3])
  local member = ARGV[4]

  redis.call(
    "ZREMRANGEBYSCORE",
    KEYS[1],
    "-inf",
    now - window
  )

  local count = redis.call("ZCARD", KEYS[1])

  if count < limit then
    redis.call(
      "ZADD",
      KEYS[1],
      now,
      member
    )

    redis.call(
      "PEXPIRE",
      KEYS[1],
      window * 2
    )

    return {1, 0}
  end

  local oldest = redis.call(
    "ZRANGE",
    KEYS[1],
    0,
    0,
    "WITHSCORES"
  )

  local wait = 100

  if oldest[2] then
    wait = tonumber(oldest[2]) + window - now
  end

  if wait < 1 then
    wait = 1
  end

  return {0, wait}
`;

async function acquireGlobalRequestSlot(): Promise<void> {
  const member = randomUUID();

  while (true) {
    const now = Date.now();

    const result = await redis.eval<string[], number[]>(
      RATE_LIMIT_SCRIPT,
      [GLOBAL_LIMIT_KEY],
      [
        String(now),
        String(GLOBAL_WINDOW_MS),
        String(GLOBAL_REQUEST_LIMIT),
        member,
      ]
    );

    if (
      Array.isArray(result) &&
      Number(result[0]) === 1
    ) {
      return;
    }

    const waitMs =
      Array.isArray(result)
        ? Number(result[1])
        : 250;

    await sleep(
      Math.min(Math.max(waitMs, 100), 1000) +
      Math.floor(Math.random() * 100)
    );
  }
}

function getRetryDelay(
  response: Response,
  attempt: number
): number {
  const retryAfter =
    response.headers.get("retry-after");

  if (retryAfter) {
    const seconds = Number(retryAfter);

    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1000;
    }

    const date = Date.parse(retryAfter);

    if (Number.isFinite(date)) {
      return Math.max(0, date - Date.now());
    }
  }

  return Math.min(
    1000 * 2 ** attempt,
    30_000
  ) + Math.floor(Math.random() * 500);
}

async function blockscoutRequest(
  url: string,
  timeoutMs: number,
  retryTimeouts = true
): Promise<Response> {
  for (
    let attempt = 0;
    attempt <= MAX_RETRIES;
    attempt++
  ) {
    // Reserve a shared Redis slot before EVERY HTTP attempt.
    await acquireGlobalRequestSlot();

    let response: Response;

    try {
      response = await fetch(url, {
        headers: getHeaders(),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // A log search that timed out is retried by the caller with a
      // smaller block range, not by repeating the same heavy query.
      const timedOut =
        error instanceof Error && error.name === "TimeoutError";

      if (attempt === MAX_RETRIES || (timedOut && !retryTimeouts)) {
        throw error;
      }

      await sleep(
        Math.min(
          1000 * 2 ** attempt,
          30_000
        ) + Math.floor(Math.random() * 500)
      );

      continue;
    }

    // A gateway timeout on a log search also means: use a smaller range.
    if (!retryTimeouts && response.status === 504) {
      return response;
    }

    // Successful responses and ordinary client errors
    // are returned to the calling function.
    if (
      response.status !== 429 &&
      response.status < 500
    ) {
      return response;
    }

    if (attempt === MAX_RETRIES) {
      return response;
    }

    await sleep(
      getRetryDelay(response, attempt)
    );
  }

  throw new Error(
    "Blockscout request retries exhausted."
  );
}

export async function blockscoutFetch(
  path: string
): Promise<Response> {
  return blockscoutRequest(
    `${BLOCKSCOUT_BASE}${path}`,
    20_000
  );
}

export async function blockscoutLogsFetch(
  params: Record<string, string>
): Promise<Response> {
  const url = new URL(BLOCKSCOUT_RPC_BASE);

  url.searchParams.set("chain_id", "57073");

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  return blockscoutRequest(
    url.toString(),
    30_000,
    false
  );
}
