// SPDX-License-Identifier: Apache-2.0

/**
 * The site's side of the signer socket (<NAMESPACE>_SALE_SOCKET, signer/env.ts): one JSON request, one JSON answer. The site has no
 * key and no way to make the signer sign anything; it can ask for the status, the feed, a template, and the state
 * of a commitment. The signer also answers the read-only `commitments` method (pins-sale-commitments/1), which
 * lists commitments, outcomes or items for an operator view; a caller may pass it as the method too.
 */
import { createConnection } from "node:net";
import { envName } from "../signer/env.ts";

export class SignerUnavailable extends Error {}
export class SignerRefusal extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

export type SignerCall = <T>(method: "status" | "feed" | "template" | "commitment" | "commitments", params?: Record<string, unknown>) => Promise<T>;

const MAX_ANSWER = 64 * 1024 * 1024;

export function signerClient(socketPath: string | undefined, timeoutMs = 20_000): SignerCall {
  return <T>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((resolve, reject) => {
      if (!socketPath) {
        reject(new SignerUnavailable(`${envName("SALE_SOCKET")} is not set`));
        return;
      }
      const socket = createConnection(socketPath);
      let buffer = "";
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new SignerUnavailable("the signer did not answer in time"));
      }, timeoutMs);
      socket.setEncoding("utf8");
      socket.on("connect", () => socket.write(`${JSON.stringify({ id: 1, method, params })}\n`));
      socket.on("data", (chunk: string) => {
        buffer += chunk;
        if (buffer.length > MAX_ANSWER) {
          socket.destroy();
          clearTimeout(timer);
          reject(new SignerUnavailable("the signer's answer is too large"));
          return;
        }
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        clearTimeout(timer);
        socket.end();
        let answer: { ok?: boolean; result?: T; code?: string; error?: string };
        try {
          answer = JSON.parse(buffer.slice(0, newline));
        } catch {
          reject(new SignerUnavailable("the signer's answer is not JSON"));
          return;
        }
        if (answer.ok) resolve(answer.result as T);
        else if (answer.code === "internal") reject(new SignerUnavailable(answer.error ?? "signer error"));
        else reject(new SignerRefusal(answer.code ?? "refused", answer.error ?? "refused"));
      });
      socket.on("error", () => {
        clearTimeout(timer);
        reject(new SignerUnavailable("the signer is not reachable"));
      });
    });
}
