
const BLOCKSCOUT_BASE = "https://api.blockscout.com/57073/api/v2";
const BLOCKSCOUT_RPC_BASE = "https://api.blockscout.com/v2/api";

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

export async function blockscoutFetch(
  path: string
): Promise<Response> {
  return fetch(`${BLOCKSCOUT_BASE}${path}`, {
    headers: getHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
}

export async function blockscoutLogsFetch(
  params: Record<string, string>
): Promise<Response> {
  const url = new URL(BLOCKSCOUT_RPC_BASE);

  url.searchParams.set("chain_id", "57073");

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, value);
  }

  return fetch(url.toString(), {
    headers: getHeaders(),
    cache: "no-store",
    signal: AbortSignal.timeout(30000),
  });
}
