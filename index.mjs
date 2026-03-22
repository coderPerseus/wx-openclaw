import { login, start } from "weixin-agent-sdk";
import { AcpAgent } from "weixin-acp";
import { resolve } from "node:path";

const agent = new AcpAgent({
  command: resolve("node_modules/.bin/claude-agent-acp"),
  env: {
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  },
});

const ac = new AbortController();

process.on("SIGINT", () => {
  console.log("\n正在停止...");
  agent.dispose();
  ac.abort();
});

await login();
await start(agent, { abortSignal: ac.signal });
