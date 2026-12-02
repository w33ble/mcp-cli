---
name: mcp-cli
description: |
  Interface for MCP (Model Context Protocol) servers through the `mcp-cli` command. Use when you need to interact with external tools, APIs, or data sources through MCP servers; run `mcp-cli` to see what is available.
metadata:
  version: '1.1.0'
---

# MCP-CLI

Access MCP servers through the command line. MCP enables interaction with external systems like GitHub, filesystems, databases, and APIs.

When asked to use this skill, run `mcp-cli` first to see which servers and tools are available.

## Commands

| Command                                         | Output                                                           |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| `mcp-cli`                                       | List all servers and tools                                       |
| `mcp-cli info <server>`                         | Show server tools and parameters                                 |
| `mcp-cli info <server> <tool>`                  | Get tool JSON schema                                             |
| `mcp-cli grep "<pattern>"`                      | Search tools by name                                             |
| `mcp-cli call <server> <tool>`                  | Call tool (reads JSON from stdin if no args)                     |
| `mcp-cli call <server> <tool> '<json>'`         | Call tool with arguments                                         |
| `mcp-cli auth <login\|logout\|status> <server>` | Manage OAuth tokens only (see [Authentication](#authentication)) |

**Both formats work:** `<server> <tool>` or `<server>/<tool>`

## Workflow

1. **Discover**: `mcp-cli` → see available servers
2. **Explore**: `mcp-cli info <server>` → see tools with parameters
3. **Inspect**: `mcp-cli info <server> <tool>` → get full JSON schema
4. **Execute**: `mcp-cli call <server> <tool> '<json>'` → run with arguments

## Authentication

`mcp-cli auth status <server>` reports only the OAuth token mcp-cli stores for that server. It says nothing about servers that authenticate any other way:

| Server config                                      | Auth                                            | `auth status`                                      |
| -------------------------------------------------- | ----------------------------------------------- | -------------------------------------------------- |
| `url` only, OAuth                                  | Browser login via `mcp-cli auth login <server>` | Meaningful: `not authenticated` → run `auth login` |
| `url` only, public (e.g. `deepwiki`)               | None                                            | Always `not authenticated`; **ignore it**          |
| `url` + `headers` (e.g. `Authorization`, API keys) | Static token injected from the config/env       | Always `not authenticated`; **ignore it**          |
| `command` (+ `env`)                                | stdio process; credentials via its env          | Not applicable (errors)                            |

Before reporting a server as unavailable, make one cheap read-only call (e.g. a `read`/`search`/`list` tool) and judge by its result. Inspect the config shape without printing secrets, using the config file mcp-cli resolves (see [config search order](#options)):

```bash
jq -c '.mcpServers | to_entries[] | {name: .key, keys: (.value | keys), headers: ((.value.headers // {}) | keys)}' <config-file>
```

### OAuth login

When a command fails with `AUTH_ERROR` (exit code `4`):

1. Run `mcp-cli auth login <server>`, passing the same `-c <path>` option if the original command used one.
2. Capture the authorization URL printed to stderr.
3. Show the complete URL to the user and ask them to open it and authenticate.
4. Keep the login process running while the user completes authentication; it is waiting for the loopback callback.
5. Only report success after the command exits successfully.
6. Retry the original command.

Do not open the URL silently or claim authentication succeeded merely because a URL was printed. The callback uses a temporary loopback port, so use the URL exactly as printed.

## Examples

```bash
# List all servers
mcp-cli

# With descriptions
mcp-cli -d

# See server tools
mcp-cli info filesystem

# Get tool schema (both formats work)
mcp-cli info filesystem read_file
mcp-cli info filesystem/read_file

# Call tool
mcp-cli call filesystem read_file '{"path": "./README.md"}'

# Pipe from stdin (no '-' needed!)
cat args.json | mcp-cli call filesystem read_file

# Search for tools
mcp-cli grep "*file*"

# Output is raw text (pipe-friendly)
mcp-cli call filesystem read_file '{"path": "./file"}' | head -10
```

## Advanced Chaining

```bash
# Chain: search files → read first match
mcp-cli call filesystem search_files '{"path": ".", "pattern": "*.md"}' \
  | head -1 \
  | xargs -I {} mcp-cli call filesystem read_file '{"path": "{}"}'

# Loop: process multiple files
mcp-cli call filesystem list_directory '{"path": "./src"}' \
  | while read f; do mcp-cli call filesystem read_file "{\"path\": \"$f\"}"; done

# Conditional: check before reading
mcp-cli call filesystem list_directory '{"path": "."}' \
  | grep -q "README" \
  && mcp-cli call filesystem read_file '{"path": "./README.md"}'

# Multi-server aggregation
{
  mcp-cli call github search_repositories '{"query": "mcp", "per_page": 3}'
  mcp-cli call filesystem list_directory '{"path": "."}'
}

# Save to file
mcp-cli call github get_file_contents '{"owner": "x", "repo": "y", "path": "z"}' > output.txt
```

**Note:** `call` outputs raw text content directly (no jq needed for text extraction)

## Options

| Flag        | Purpose              |
| ----------- | -------------------- |
| `-d`        | Include descriptions |
| `-c <path>` | Specify config file  |
| `--version` | Show the CLI version |

The config search order is:

1. `-c/--config` or `MCP_CONFIG_PATH`
2. `./mcp_servers.json`
3. `~/.mcp_servers.json`
4. `~/.config/mcp/mcp_servers.json`

### Environment Variables

| Variable             | Description                                                                      | Default         |
| -------------------- | -------------------------------------------------------------------------------- | --------------- |
| `MCP_CONFIG_PATH`    | Path to config file                                                              | (none)          |
| `MCP_DEBUG`          | Enable debug output                                                              | `false`         |
| `NO_COLOR`           | Disable colored output                                                           | (unset)         |
| `MCP_TIMEOUT`        | Request timeout (seconds). Honored on both direct and daemon-cached connections. | `1800` (30 min) |
| `MCP_CONCURRENCY`    | Servers processed in parallel (not a limit on total)                             | `5`             |
| `MCP_MAX_RETRIES`    | Retry attempts for transient errors (0 = disable)                                | `3`             |
| `MCP_RETRY_DELAY`    | Base retry delay (milliseconds)                                                  | `1000`          |
| `MCP_STRICT_ENV`     | Error on missing `${VAR}` in config                                              | `true`          |
| `MCP_NO_DAEMON`      | Set to `1` to disable connection caching (force fresh connections)               | (daemon on)     |
| `MCP_DAEMON_TIMEOUT` | Idle timeout for cached connections (seconds)                                    | `60`            |

## Common Errors

| Wrong Command                    | Error              | Fix                                                                  |
| -------------------------------- | ------------------ | -------------------------------------------------------------------- |
| `mcp-cli server tool`            | AMBIGUOUS_COMMAND  | Use `call server tool` or `info server tool`                         |
| `mcp-cli run server tool`        | UNKNOWN_SUBCOMMAND | Use `call` instead of `run`                                          |
| `mcp-cli list`                   | UNKNOWN_SUBCOMMAND | Use `info` instead of `list`                                         |
| `mcp-cli call server`            | MISSING_ARGUMENT   | Add tool name                                                        |
| `mcp-cli call server tool {bad}` | INVALID_JSON       | Use valid JSON with quotes                                           |
| `mcp-cli info server` (HTTP)     | AUTH_ERROR         | Run `mcp-cli auth login server` and show the URL to the user (above) |

## Exit Codes

- `0`: Success
- `1`: Client error (bad args, missing config)
- `2`: Server error (tool failed)
- `3`: Network error
- `4`: Authentication error (run the OAuth login flow)
