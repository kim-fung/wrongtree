import { once } from "node:events";

type Dispatch = (command: string, args: string[]) => unknown;
type Id = string | number | null;

// March 2025 requires receiving JSON-RPC batches; we handle single frames.
const versions = ["2025-11-25", "2025-06-18", "2024-11-05"];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxBytes = 64 * 1024;

function tool(command: string, description: string, ...required: string[]) {
  const properties = Object.fromEntries(required.map(key => [key, { type: "string", pattern: uuid.source }]));
  return {
    command,
    definition: {
      name: `wrongtree_${command}`,
      description,
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
  };
}

const tools = [
  tool("list", "List configured checks for the current project."),
  tool("history", "List recorded results for the current project."),
  tool("inspect", "Read a recorded result by ID.", "id"),
  tool("compare", "Compare two recorded results in order.", "from", "to"),
  tool("recheck", "Compare recorded source with disk without running checks.", "id"),
];

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function error(id: Id, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function session(dispatch: Dispatch, version: string) {
  let state: "new" | "initializing" | "ready" = "new";
  return (message: unknown) => {
    if (!object(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return error(null, -32600, "Invalid request");
    }
    const { id, method, params = {} } = message;
    const extra = Object.keys(message).some(key => !["jsonrpc", "id", "method", "params"].includes(key));
    if (id === undefined) {
      if (!extra && method === "notifications/initialized" && state === "initializing" && object(params)) state = "ready";
      return;
    }
    if (extra || !(typeof id === "string" && id.length <= 256) && !(typeof id === "number" && Number.isSafeInteger(id))) {
      return error(null, -32600, "Invalid request");
    }
    const success = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const invalid = () => error(id, -32602, "Invalid parameters");
    if (!object(params)) return invalid();
    if (method === "ping") return success({});
    if (method === "initialize") {
      if (state !== "new") return error(id, -32600, "Already initialized");
      const { protocolVersion, capabilities, clientInfo } = params;
      if (typeof protocolVersion !== "string" || !object(capabilities) || !object(clientInfo) ||
          typeof clientInfo.name !== "string" || typeof clientInfo.version !== "string") return invalid();
      state = "initializing";
      return success({
        protocolVersion: versions.includes(protocolVersion) ? protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: "wrongtree", version },
      });
    }
    if (method !== "tools/list" && method !== "tools/call") return error(id, -32601, "Method not found");
    if (state !== "ready") return error(id, -32002, "Server not initialized");
    if (params._meta !== undefined && !object(params._meta)) return invalid();
    if (method === "tools/list") {
      if (Object.keys(params).some(key => key !== "_meta")) return invalid();
      return success({ tools: tools.map(tool => tool.definition) });
    }
    if (Object.keys(params).some(key => !["name", "arguments", "_meta"].includes(key))) return invalid();
    const entry = tools.find(tool => tool.definition.name === params.name);
    const { arguments: args = {} } = params;
    if (!entry || !object(args)) return invalid();
    const keys = entry.definition.inputSchema.required;
    if (Object.keys(args).length !== keys.length) return invalid();
    const values: string[] = [];
    for (const key of keys) {
      const value = args[key];
      if (typeof value !== "string" || !uuid.test(value)) return invalid();
      values.push(value);
    }
    try {
      const text = JSON.stringify(dispatch(entry.command, values));
      if (text !== undefined) return success({ content: [{ type: "text", text }] });
    } catch {
      // The dispatcher may throw errors containing local paths or raw data.
    }
    return success({ isError: true, content: [{ type: "text", text: "Unable to read project data." }] });
  };
}

export async function serveMcp(dispatch: Dispatch, version: string): Promise<void> {
  const handle = session(dispatch, version);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const line = Buffer.alloc(maxBytes);
  let size = 0;
  function respond() {
    if (size > maxBytes) return error(null, -32600, "Request too large");
    try {
      return handle(JSON.parse(decoder.decode(line.subarray(0, size))));
    } catch {
      return error(null, -32700, "Parse error");
    }
  }

  // Discard oversized frames through the next LF, even across stdin chunks.
  for await (const chunk of process.stdin) {
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      if (size + end - start <= maxBytes) chunk.copy(line, size, start, end);
      size = Math.min(maxBytes + 1, size + end - start);
      if (lf < 0) break;
      const response = respond();
      size = 0;
      start = lf + 1;
      if (response && !process.stdout.write(JSON.stringify(response) + "\n")) await once(process.stdout, "drain");
    }
  }
}
