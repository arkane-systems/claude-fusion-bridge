# claude-fusion-bridge

A Claude Desktop extension for working in [Autodesk Fusion](https://www.autodesk.com/products/fusion-360),
without needing Fusion to be running when Claude starts.

Fusion has its own MCP server, which exists only while Fusion is open. The official Autodesk Fusion
extension connects to it as soon as Claude loads, and exits if Fusion isn't there. You then have to turn
the extension off and on again before you can use it. This extension replaces it:

- **Claude can start without Fusion.** The bridge connects on the first request that needs Fusion.
- **It reconnects by itself** when Fusion is closed and reopened.
- **Errors say what's wrong**, such as Fusion not running or its MCP server being turned off, so that
  Claude can fix the problem or tell you how to.
- **Claude can start Fusion** when you ask for something that needs it.

This is an unofficial project. It is not affiliated with or endorsed by Autodesk.

## Install

1. In Fusion, turn on the MCP server under **Preferences > General > API > Fusion MCP Server**.
2. In Claude Desktop, turn off the **Autodesk Fusion** extension if you have it. Otherwise Claude sees every
   Fusion tool twice.
3. Download the `.mcpb` file from the [latest release](https://github.com/arkane-systems/claude-fusion-bridge/releases/latest)
   and open it with Claude Desktop.
4. Restart Claude Desktop once after you have first used the extension with Fusion open. The bridge learns Fusion's
   tools from Fusion itself and remembers them, but Claude Desktop reads the list only when it starts. Until then,
   Claude uses Fusion through two stand-in tools.

If Fusion uses a port other than 27182, set it in the extension's settings.

It supports Windows and macOS. The macOS support for detecting and starting Fusion has not been tested on a Mac
with Fusion; reports are welcome.

## Tools

All of Fusion's own tools and resources are passed through unchanged. The bridge adds these:

| Tool | What it does |
|---|---|
| `fusion_status` | Checks whether Fusion is running and reachable, and refreshes the list of tools. Never starts Fusion. |
| `fusion_launch` | Starts Fusion and waits up to 50 seconds for its MCP server. |
| `fusion_tools`, `fusion_call` | Describe and call Fusion's tools by name. Listed only until the bridge has learned Fusion's own tools. |

## How it works

Claude talks to the bridge over stdio, and the bridge talks to Fusion at `http://127.0.0.1:27182/mcp`. It has no
dependencies beyond Node.js, which Claude Desktop provides, and it makes no other network connections.

**Tool list.** Fusion's tool and resource lists are saved in `claude-fusion-bridge/catalogue.json`, in your user
cache folder (`%LOCALAPPDATA%` on Windows, `~/Library/Caches` on macOS). Claude gets the saved lists while Fusion
is closed. They are refreshed whenever Fusion is reachable, so a Fusion update brings its new tools with it. Claude
Desktop shows them after its next restart.

**Retries.** A request is sent again only when Fusion certainly didn't run it, which is the case when a restarted
Fusion refuses the old session. If the connection fails after a request was sent, the bridge reports that the
outcome is unknown and doesn't retry, because repeating a modelling command could apply it twice.

## Development

You need Node.js 18 or later. There is nothing to install.

| Command | What it does |
|---|---|
| `npm test` | Runs the tests against an imitation of Fusion's server |
| `npm run smoke` | Runs a read-only check against a running Fusion |
| `npm run pack` | Builds `dist/claude-fusion-bridge-<version>.mcpb` |

When changing the version, update both `manifest.json` and `package.json`.

## Licence

[MIT](LICENSE)
