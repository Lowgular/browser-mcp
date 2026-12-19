# Connecting an agent

browser-mcp is an MCP server over Streamable HTTP at `http://127.0.0.1:9333/mcp`. Any client that speaks
MCP over HTTP can use it; there is nothing to install on the client's side.

**Claude Code**

```sh
claude mcp add --transport http browser-mcp http://127.0.0.1:9333/mcp
```

or, for everyone who opens the project, a `.mcp.json` in its root:

```json
{
  "mcpServers": {
    "browser-mcp": { "type": "http", "url": "http://127.0.0.1:9333/mcp" }
  }
}
```

**Other clients** (Cursor, Codex, Gemini CLI, Antigravity, OpenCode, …) take the same address in their own
MCP settings, as an HTTP (or "streamable HTTP") server. A client that only starts servers as a process can
reach it through a bridge such as `npx mcp-remote http://127.0.0.1:9333/mcp`.

## What to tell the agent

The server introduces its tools itself. What it cannot know is your project:

- the address of the app as the browser sees it (`http://localhost:3000`, or
  `http://host.docker.internal:3000` from the Docker browser);
- how to sign in, if there is a sign-in;
- when you expect it to look: "after changing the UI, open the page and take a screenshot before you say it
  is done" is usually the sentence that matters.
