import { createServer, Server } from "http";

// config.ts pulls in the client package, whose GraphQL files jest cannot load
jest.mock("@owneraio/finp2p-client", () => ({}));

import { createJsonProvider } from "../src/config";
import { pooledSigner, resetSignerPool } from "../src/integrations/signer-pool";

describe("nonce reads after a reset", () => {
  let server: Server;
  let url: string;
  let chainNonce = 0;
  let nonceReads = 0;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const parsed = JSON.parse(body);
        const answer = (r: any) => {
          if (r.method === "eth_getTransactionCount") nonceReads++;
          const result = r.method === "eth_chainId" ? "0x7a69"
            : r.method === "eth_getTransactionCount" ? "0x" + chainNonce.toString(16)
              : null;
          return { jsonrpc: "2.0", id: r.id, result };
        };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map(answer) : answer(parsed)));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as any).port}`;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));
  afterEach(resetSignerPool);

  const readAfterReset = async (signer: any) => {
    chainNonce = 5;
    nonceReads = 0;
    expect(await signer.getNonce("pending")).toBe(5);
    chainNonce = 7;
    signer.reset();
    return signer.getNonce("pending");
  };

  test("the pooled signer reads the chain again right after a reset", async () => {
    const signer = pooledSigner(url, "0x" + "11".repeat(32));

    // the count after the reset, not a cached one, and both reads reached the node
    expect(await readAfterReset(signer)).toBe(7);
    expect(nonceReads).toBe(2);
  });

  test("the operator signer reads the chain again right after a reset", async () => {
    const { signer } = createJsonProvider("0x" + "11".repeat(32), url);

    // the count after the reset, not a cached one, and both reads reached the node
    expect(await readAfterReset(signer)).toBe(7);
    expect(nonceReads).toBe(2);
  });
});
