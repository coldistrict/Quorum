// Stands in for the local service, so a check can hold any state still, send
// events in any order, refuse requests and drop the connection.
import { createReadStream, existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import { outlineRun, type RunProjection } from "@collab/contracts";

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const types: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".json": "application/json",
};

export type Answer = { status?: number; body?: unknown; delay?: number } | undefined;

export async function mockService(options: { ui?: string; runs?: RunProjection[]; port?: number } = {}) {
  const ui = resolve(options.ui ?? "packages/ui/dist");
  const subscribers = new Set<ServerResponse>();
  const state = {
    runs: options.runs ?? [],
    system: { degraded: false, reason: null as string | null, serializeAgents: false, admitHeavyWork: true, lastSample: null as unknown, legacyTasksEnabled: false },
    uiState: {} as Record<string, unknown>,
    /** Every request with its body, in the order it arrived. */
    requests: [] as Array<{ method: string; path: string; body: any }>,
    /** Answers a request differently; return undefined for the usual reply. */
    answer: (async () => undefined) as (method: string, path: string, body: any) => Promise<Answer> | Answer,
    streams: true,
  };
  async function read(request: IncomingMessage) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  }
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Security-Policy", CSP);
    const path = new URL(request.url!, "http://localhost").pathname;
    const method = request.method!;
    const reply = (body: unknown, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      response.end(JSON.stringify(body));
    };
    const body = method === "POST" ? await read(request) : undefined;
    if (!path.startsWith("/assets/") && path !== "/") state.requests.push({ method, path, body });
    const special = await state.answer(method, path, body);
    if (special) {
      if (special.delay) await new Promise((done) => setTimeout(done, special.delay));
      if (special.body !== undefined || special.status) return reply(special.body ?? {}, special.status ?? 200);
    }
    if (path === "/bootstrap" || path === "/session/restore") return reply({ csrf: "token" });
    if (path === "/api/runs" && method === "GET") return reply(state.runs.map(outlineRun));
    if (path === "/api/system") return reply(state.system);
    if (path === "/api/projects") return reply([]);
    if (path === "/api/ui-state") {
      if (method === "POST") state.uiState = body;
      return reply(method === "POST" ? { saved: true } : state.uiState);
    }
    if (path.endsWith("/activity")) return reply({ entries: [], identity: {} });
    const one = path.match(/^\/api\/runs\/([^/]+)$/);
    if (one && method === "GET") {
      const run = state.runs.find((entry) => entry.runId === one[1]);
      return run ? reply(run) : reply({ error: "RUN_NOT_FOUND" }, 404);
    }
    if (path === "/api/events") {
      if (!state.streams) return reply({ error: "UNAVAILABLE" }, 503);
      response.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
      response.write("event: ready\ndata: {}\n\n");
      subscribers.add(response);
      request.on("close", () => subscribers.delete(response));
      return;
    }
    const file = path === "/" ? "index.html" : path.slice(1);
    const target = join(ui, file);
    if ((path === "/" || path.startsWith("/assets/")) && existsSync(target)) {
      response.writeHead(200, { "Content-Type": types[extname(target)] ?? "application/octet-stream" });
      return void createReadStream(target).pipe(response);
    }
    reply({ error: "NOT_FOUND" }, 404);
  });
  await new Promise<void>((done) => server.listen(options.port ?? 0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  const send = (event: string, data: unknown) => {
    for (const subscriber of subscribers) subscriber.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  return {
    state,
    port,
    url: `http://127.0.0.1:${port}/`,
    launchUrl: `http://127.0.0.1:${port}/#${"c".repeat(43)}`,
    send,
    /** Records a run and tells every open page about it. */
    publish(run: RunProjection) {
      state.runs = state.runs.some((entry) => entry.runId === run.runId)
        ? state.runs.map((entry) => (entry.runId === run.runId ? run : entry))
        : [run, ...state.runs];
      send("projection", run);
    },
    /** Ends every open event stream, as a stopped service would. */
    drop() {
      for (const subscriber of subscribers) subscriber.destroy();
      subscribers.clear();
    },
    async close() {
      for (const subscriber of subscribers) subscriber.destroy();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
