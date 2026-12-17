import fs from "node:fs";
import readline from "node:readline";

const args = process.argv.slice(2);
const modeFile = process.env.MOCK_AGY_MODE_FILE || "";
const getMode = () => {
  try {
    return fs.readFileSync(modeFile, "utf8").trim() || "ok";
  } catch {
    return "ok";
  }
};

const cmd = args[0] || "";
const sub = args[1] || "";

if (cmd === "login" && sub === "--status") {
  if (getMode() === "need_login") {
    console.log("Not signed in.");
    process.exit(1);
  }
  console.log("Signed in as e2e@example.com (Google OAuth).");
  process.exit(0);
}

if (cmd === "mcp") {
  if (sub === "list") {
    console.log("browser  mock  enabled");
  }
  process.exit(0);
}

if (cmd === "acp") {
  if (getMode() === "crash") {
    process.stderr.write("Simulated agy crash\n");
    process.exit(1);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

  rl.on("line", (line) => {
    const t = line.trim();
    if (!t) return;
    let m;
    try { m = JSON.parse(t); } catch { return; }

    if (m.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { protocolVersion: 1, agentCapabilities: {} },
      });
    } else if (m.method === "session/new") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          sessionId: "e2e-session-1",
          configOptions: [
            {
              id: "model",
              currentValue: "claude-sonnet-5-5",
              options: [{ value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" }],
            },
            {
              id: "thought_level",
              currentValue: "medium",
              options: [
                { value: "low", name: "Low" },
                { value: "medium", name: "Medium" },
              ],
            },
          ],
        },
      });
    } else if (m.method === "session/set_config_option" || m.method === "session/set_mode") {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    } else if (m.method === "session/prompt") {
      const textBlock = (m.params?.prompt || []).find((b) => b.type === "text")?.text || "";
      const sid = m.params?.sessionId || "e2e-session-1";
      let reply = "Hello from mock agy E2E!";
      if (textBlock.trim().startsWith("/usage")) {
        reply = [
          "### Session",
          "- Context: 1200 / 1048576 tokens (0.1%)",
          "- Total tokens: 1200",
          "",
          "### Quota",
          "- **Gemini Models**",
          "  - Weekly Limit Remaining: 80% (resets 2026-12-21 09:18 UTC)",
          "  - Five Hour Limit Remaining: 95% (resets 2026-12-17 17:18 UTC)",
          "- **Claude and GPT models**",
          "  - Weekly Limit Remaining: 90% (resets 2026-12-24 12:00 UTC)",
          "  - Five Hour Limit Remaining: 88% (resets 2026-12-17 17:00 UTC)",
        ].join("\n");
      }
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: reply },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { stopReason: "end_turn" },
      });
    } else if (m.id !== undefined) {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
  });
}
