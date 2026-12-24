import { createPublicClient, fallback, http } from "viem";
import { ink } from "viem/chains";

// Server-only. Tries each RPC in order if one fails.
const key = process.env.NODEFLARE_API_KEY;

export const INK_CLIENT = createPublicClient({
  chain: ink,
  transport: fallback([
    ...(key ? [http(`https://rpc.nodeflare.app/ink/v1/${key}`)] : []),
    http("https://rpc-gel.inkonchain.com"),
    http("https://rpc-qnd.inkonchain.com"),
  ]),
});
