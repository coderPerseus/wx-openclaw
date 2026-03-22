import "dotenv/config";
import { login, start } from "weixin-agent-sdk";
import OpenAI from "openai";
import { execSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";

const client = new OpenAI({
  apiKey: process.env.LLM_API_KEY,
  baseURL: process.env.LLM_BASE_URL || "https://api.moonshot.cn/v1",
});

const MODEL = process.env.LLM_MODEL || "kimi-k2.5";

const SYSTEM_PROMPT = `你是一个运行在用户 macOS 电脑上的 AI 助手。
你可以搜索文件、查看目录、读取文件内容，并将文件发送给用户。
用户主目录：${os.homedir()}

重要：
- 当用户要求找文件时，先用 search_files 搜索，找到后告知用户并询问是否需要发送
- 当用户确认要某个文件时，用 send_file 发送
- 只访问用户主目录下的文件`;

// --- Tool definitions ---

const tools = [
  {
    type: "function",
    function: {
      name: "search_files",
      description: "按文件名关键词搜索电脑上的文件（使用 macOS Spotlight）",
      parameters: {
        type: "object",
        properties: {
          keyword: { type: "string", description: "文件名关键词" },
          directory: { type: "string", description: "限定搜索目录（可选，默认主目录）" },
        },
        required: ["keyword"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "列出指定目录下的文件和子目录",
      parameters: {
        type: "object",
        properties: {
          directory: { type: "string", description: "目录绝对路径" },
        },
        required: ["directory"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读取文本文件的内容（仅限文本文件）",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件绝对路径" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_file",
      description: "将文件发送给用户（通过微信）",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "要发送的文件绝对路径" },
        },
        required: ["path"],
      },
    },
  },
];

// --- Tool execution ---

async function executeTool(name, args) {
  switch (name) {
    case "search_files": {
      const { keyword, directory } = args;
      const dir = directory || os.homedir();
      const cmd = `mdfind -name ${JSON.stringify(keyword)} -onlyin ${JSON.stringify(dir)} | head -20`;
      const result = execSync(cmd, { encoding: "utf-8", timeout: 10000 }).trim();
      return result || "未找到匹配的文件";
    }
    case "list_directory": {
      const entries = await fs.readdir(args.directory, { withFileTypes: true });
      return entries
        .slice(0, 50)
        .map((e) => `${e.isDirectory() ? "[DIR]" : "[FILE]"} ${e.name}`)
        .join("\n");
    }
    case "read_file": {
      const content = await fs.readFile(args.path, "utf-8");
      if (content.length > 4000) return content.slice(0, 4000) + "\n...(截断)";
      return content;
    }
    case "send_file": {
      await fs.access(args.path);
      return `文件已准备发送: ${args.path}`;
    }
    default:
      return `未知工具: ${name}`;
  }
}

// --- Agent with tool calling loop ---

const conversations = new Map();
const MAX_TOOL_ROUNDS = 10;

const agent = {
  async chat(req) {
    if (!req.text) return { text: "" };

    const history = conversations.get(req.conversationId) ?? [];
    if (history.length === 0) {
      history.push({ role: "system", content: SYSTEM_PROMPT });
    }
    history.push({ role: "user", content: req.text });

    console.log(`\n[微信] ${req.conversationId}: ${req.text}`);

    let mediaToSend = null;

    try {
      for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
        const completion = await client.chat.completions.create({
          model: MODEL,
          messages: history,
          tools,
        });

        const choice = completion.choices[0];
        const msg = choice.message;
        history.push(msg);

        // No tool calls — final response
        if (!msg.tool_calls?.length) {
          const reply = msg.content || "";
          conversations.set(req.conversationId, history);
          console.log(`[AI] ${reply.slice(0, 200)}`);

          if (mediaToSend) {
            return { text: reply, media: { url: mediaToSend } };
          }
          return { text: reply };
        }

        // Execute each tool call
        for (const toolCall of msg.tool_calls) {
          const fnName = toolCall.function.name;
          const fnArgs = JSON.parse(toolCall.function.arguments);
          console.log(`[Tool] ${fnName}(${JSON.stringify(fnArgs)})`);

          try {
            const result = await executeTool(fnName, fnArgs);
            console.log(`[Tool] -> ${result.slice(0, 200)}`);

            if (fnName === "send_file") {
              mediaToSend = fnArgs.path;
            }

            history.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: result,
            });
          } catch (err) {
            console.log(`[Tool] ERROR: ${err.message}`);
            history.push({
              role: "tool",
              tool_call_id: toolCall.id,
              content: `执行失败: ${err.message}`,
            });
          }
        }
      }

      conversations.set(req.conversationId, history);
      return { text: "处理步骤过多，请简化请求后重试" };
    } catch (err) {
      console.error("[LLM error]", err.message);
      return { text: "AI 处理出错，请稍后再试" };
    }
  },
};

await login();
await start(agent);
