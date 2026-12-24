
const BASE_URL = "https://api.blockscout.com/57073/api/v2";

export async function blockscoutGet<T>(path: string): Promise<T> {
  const apiKey = process.env.BLOCKSCOUT_API_KEY;

  if (!apiKey) {
    throw new Error("Missing BLOCKSCOUT_API_KEY");
  }

  const response = await fetch(`${BASE_URL}${path}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });

  const body = await response.text();

  if (!response.ok) {
    throw new Error(
      `Blockscout API error ${response.status}: ${body.slice(0, 300)}`
    );
  }

  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error("Blockscout returned invalid JSON");
  }
}
