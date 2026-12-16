// MCP over Streamable HTTP, stateless: one JSON-RPC request in, one JSON response out.
// Address: POST /mcp/<key>  (personal: memory, vault, agents, your positions)
//          POST /mcp/public (market tools only)
import { TOOLS } from "./tools.js";

const PROTOCOL = "2025-06-18";
const INSTRUCTIONS =
  "Sibilla mirrors Hyperliquid HIP-4 outcome markets as Yes/No markets on Robinhood Chain, paid in USDG. " +
  "Use list_markets, get_market, compare_odds, hedge, brief and closing_soon to read odds. " +
  "draft_trade prepares a trade and returns a link; the person signs it in their own wallet. Funds move only when the person signs in their own wallet. " +
  "Before drafting a trade, read the person's saved rules with memory_search and respect them.";

const rpc = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcErr = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

function toolList() {
  return TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
}

export async function callTool(env, name, args, ctx) {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { isError: true, content: [{ type: "text", text: `Unknown tool ${name}` }] };
  try {
    const out = await tool.run(env, args || {}, ctx);
    return { content: [{ type: "text", text: JSON.stringify(out, null, 1) }], structuredContent: out };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e.message || String(e) }] };
  }
}

async function handleOne(env, msg, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;
  switch (method) {
    case "initialize":
      return rpc(id, {
        protocolVersion: params?.protocolVersion || PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sibilla", title: "Sibilla terminal", version: "0.1.0" },
        instructions: INSTRUCTIONS,
      });
    case "notifications/initialized":
    case "notifications/cancelled":
      return null;
    case "ping":
      return rpc(id, {});
    case "tools/list":
      return rpc(id, { tools: toolList() });
    case "tools/call":
      return rpc(id, await callTool(env, params?.name, params?.arguments, ctx));
    default:
      return isNotification ? null : rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

export async function handleMcp(req, env, ctx) {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type, mcp-protocol-version, mcp-session-id, authorization",
    "access-control-allow-methods": "POST, GET, OPTIONS",
  };
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST JSON-RPC here. This server does not stream." }), {
      status: 405,
      headers: { ...cors, "content-type": "application/json", allow: "POST" },
    });
  }
  let body;
  try {
    body = await req.json();
  } catch (_) {
    return new Response(JSON.stringify(rpcErr(null, -32700, "Parse error")), { status: 400, headers: { ...cors, "content-type": "application/json" } });
  }
  const batch = Array.isArray(body);
  const replies = (await Promise.all((batch ? body : [body]).map((m) => handleOne(env, m, ctx)))).filter(Boolean);
  if (!replies.length) return new Response(null, { status: 202, headers: cors });
  return new Response(JSON.stringify(batch ? replies : replies[0]), { headers: { ...cors, "content-type": "application/json" } });
}
