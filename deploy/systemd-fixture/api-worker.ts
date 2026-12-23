/** Background OS thread serving the HTTPS Infisical fixture while the main test thread runs synchronous SSH/Docker commands. */
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:https";
import { parentPort, workerData } from "node:worker_threads";

interface ApiWorkerData {
  certPath: string;
  keyPath: string;
  values: Record<string, string>;
  shared: Int32Array;
  requestsLogPath: string;
}

const data = workerData as ApiWorkerData;
const isAvailable = () => Atomics.load(data.shared, 0) === 1;

const server = createServer(
  { cert: readFileSync(data.certPath), key: readFileSync(data.keyPath) },
  (req, res) => {
    if (!isAvailable()) {
      res.statusCode = 503;
      res.end();
      return;
    }
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          if (
            req.url !== "/api/v1/auth/universal-auth/login" ||
            body?.clientId !== "fixture" ||
            body?.clientSecret !== "fixture-bootstrap" ||
            Object.keys(body).length !== 2
          ) {
            res.statusCode = 403;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.end('{"accessToken":"fixture-access","tokenType":"Bearer"}');
        } catch {
          res.statusCode = 400;
          res.end();
        }
      });
      return;
    }
    if (req.method === "GET") {
      const parsed = new URL(req.url ?? "/", "https://127.0.0.1");
      const query: Record<string, string[]> = {};
      for (const [k, v] of parsed.searchParams.entries()) {
        (query[k] ??= []).push(v);
      }
      const segs = parsed.pathname.split("/");
      const name = decodeURIComponent(segs[segs.length - 1] ?? "");
      appendFileSync(data.requestsLogPath, JSON.stringify([name, query]) + "\n");
      Atomics.add(data.shared, 1, 1);
      if (
        !isAvailable() ||
        req.headers.authorization !== "Bearer fixture-access" ||
        !Object.hasOwn(data.values, name) ||
        query.projectId?.[0] !== "fixture-project" ||
        query.environment?.[0] !== "fixture" ||
        query.secretPath?.[0] !== "/installation" ||
        query.includeImports?.[0] !== "false" ||
        query.expandSecretReferences?.[0] !== "false"
      ) {
        res.statusCode = 403;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          secret: {
            secretKey: name,
            secretPath: "/installation",
            environment: "fixture",
            workspace: "fixture-project",
            type: "shared",
            secretValueHidden: false,
            secretValue: data.values[name],
          },
        }),
      );
      return;
    }
    res.statusCode = 405;
    res.end();
  },
);

server.listen(0, "127.0.0.1", () => {
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  parentPort?.postMessage({ port });
});

parentPort?.on("message", msg => {
  if (msg === "close") {
    server.closeAllConnections?.();
    server.close(() => {
      parentPort?.postMessage("closed");
      process.exit(0);
    });
  }
});
