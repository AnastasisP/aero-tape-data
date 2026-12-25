// One chain's public endpoints as one viem transport: the first that answers is used, and one that refuses, fails or hangs goes last
// for five minutes. viem's own fallback asks a refusing first endpoint again on every request: 30 of the 97 requests for one wallet
// were refused, half of the time it took to show (2026-12-25). Shared by the page (personal/transport.ts) and the five-minute reader.
import { createTransport, http, shouldThrow } from "viem";

export const REST_MS = 5 * 60_000;

/**
 * @param {readonly string[]} urls
 * @param {() => number} now the clock, in ms
 * @param {number} [timeout] ms until an endpoint counts as hung
 * @returns {import("viem").Transport}
 */
export function steady(urls, now, timeout = 8_000) {
  /** @type {Map<string, number>} */
  const restUntil = new Map();
  /** @param {string} url */
  const rests = (url) => Number((restUntil.get(url) ?? 0) > now());
  return ({ chain }) => {
    const endpoints = urls.map((url) => ({ url, transport: http(url, { retryCount: 0, timeout })({ chain }) }));
    return createTransport({
      key: "steady",
      name: "Steady endpoints",
      type: "steady",
      retryCount: 2,
      retryDelay: 150,
      request: /** @type {import("viem").EIP1193RequestFn} */ (async (/** @type {any} */ args) => {
        /** @type {unknown} */
        let last;
        for (const { url, transport } of [...endpoints].sort((a, b) => rests(a.url) - rests(b.url))) {
          try {
            return await transport.request(args);
          } catch (error) {
            if (shouldThrow(/** @type {Error} */ (error))) throw error; // the call itself is refused by the contract: every endpoint says the same
            restUntil.set(url, now() + REST_MS);
            last = error;
          }
        }
        throw last;
      }),
    });
  };
}
