# What Pi does in JSON mode

Research for [#1251](https://github.com/JesusFilm/phoebe/issues/1251), which adds Pi as a provider
on a CLI driver. Recorded 2026-12-28 by running `pi` from the npm package
`@earendil-works/pi-coding-agent` at version 1.12.0 (MIT) on a Linux machine, with a local HTTP MCP
server. The quotes come from the docs bundled in that package: `json.md`, `mcp.md`, `security.md`
and `subscriptions.md`.

Two prompts ran on `anthropic/claude-sonnet-5-6` with a real Anthropic API key, for less than one
cent. Every run had an environment holding only `PATH`, `HOME`, Pi's own variables, the key and
the MCP token. Nothing ran in Phoebe's container: no unit, no unit tools, no real worktree.

## Short answers

1. **A throwaway config folder gives a run one MCP server.** `PI_CODING_AGENT_DIR` named an empty
   folder holding only `mcp.json`. Pi connected to the HTTP server in it and sent
   `Authorization: Bearer <token>`, with the token read from the environment variable the file
   names as `${PHOEBE_TOKEN}`. The server received `initialize`, `tools/list` and `tools/call`.
2. **`pi mcp list --json` checks the server with no model call.** It reported the server
   `connected` and listed its tool.
3. **The tool is named `mcp__<server>__<tool>`.** `phoebe_ping` on the server `phoebe` ran as
   `mcp__phoebe__phoebe_ping`. The server was set to `"exposure": "direct"`. Pi's default exposure
   is `codemode`, which was not tried.
4. **A session continues in a new process.** A second run, with a new home, a new config folder
   and a copy of the session folder, took `--session <id>` and answered from the first run. A
   session is one file in the `--session-dir` folder, named `<timestamp>_<id>.jsonl`.
5. **The session id is on the first line.** JSON mode starts with
   `{"type":"session","version":3,"id":…}`. A resumed run prints the same id.
6. **Usage is reported for each assistant message, not for the run.** Each assistant
   `message_end` carries `usage` with `input`, `output`, `cacheRead`, `cacheWrite`, `totalTokens`,
   `reasoning` and a `cost` in dollars. The three messages of the first run have to be added up.
   `totalFromProvider` was `false`: Pi worked the cost out from its own price list.
7. **Nothing asks for approval.** A file write ran with no prompt. Pi's docs say its tools "run
   with the permissions of the Pi process".
8. **`--no-approve` leaves out the repository's `.pi/` files.** The docs say project trust
   "controls whether Pi loads most settings and resources supplied by a working folder", and that
   context files such as `AGENTS.md` "load regardless of project trust". Both runs passed
   `--no-approve`. No run had a `.pi/` folder to ignore, so this rests on the docs.
9. **A run with no credential exits 1** and prints `No API key found for anthropic.` after the
   session line. `pi auth check --model <model> --json` prints
   `{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}` and exits
   1 in the same state, with no model call.
10. **Pi reads more than one variable for a vendor.** With `ANTHROPIC_AUTH_TOKEN` in the
    environment and no `ANTHROPIC_API_KEY`, `pi auth check` reported `ready` and a run sent that
    token to Anthropic. A driver has to pass Pi the one variable it means to.
11. **A refused key is an event, and the exit code is 1.** The assistant message ends with
    `"stopReason":"error"` and an `errorMessage` holding the API's reply.
12. **A run ends with `agent_settled`.** Pi's docs say `agent_end` "closes one low-level agent
    run" and that retries and follow-up work can continue after it, while `agent_settled` means
    nothing more will happen.

## The config folder

The whole of `mcp.json` for both runs:

```json
{
  "mcpServers": {
    "phoebe": {
      "url": "http://127.0.0.1:<port>/mcp",
      "headers": { "Authorization": "Bearer ${PHOEBE_TOKEN}" },
      "exposure": "direct"
    }
  }
}
```

Pi wrote `auth.json` and `models-store.json` beside it on first use.

## The first run

```text
pi -p --mode json --no-approve --model anthropic/claude-sonnet-5-6 --thinking low \
  --session-dir <folder> "<prompt>"
```

Standard input was closed. Long strings are cut, the system prompt is left out, most
`message_update` events are counted, and the session id, tool call ids and working directory are
replaced.

```text
{"type":"session","version":3,"id":"<session-id>","timestamp":"2026-12-28T22:27:16.474Z","cwd":"/work"}
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"system","content":"","sections":"(cut)"}}
{"type":"message_end","message":{"role":"system","content":"","sections":"(cut)"}}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"Call the phoebe_ping tool. Write the exact text it returns into a new file named…"}]}}
{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"Call the phoebe_ping tool. Write the exact text it returns into a new file named…"}]}}
{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending"}}
{"type":"message_update","usage":{"input":4,"output":32,"cacheRead":0,"cacheWrite":2496,"totalTokens":2532,"cost":{"input":0.000008,"output":0.00032,"cacheRead":0,"cacheWrite":0.00624,"total":0.006568,"totalFromProvider":false},"cacheWrite1h":0},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"id":"<call-1>","toolName":"mcp__phoebe__phoebe_ping"}}
   (2 more message_update events)
{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"<call-1>","name":"mcp__phoebe__phoebe_ping","arguments":{}}],"provider":"anthropic","model":"claude-sonnet-5-6","usage":{"input":4,"output":39,"cacheRead":0,"cacheWrite":2496,"totalTokens":2539,"cost":{"input":0.000008,"output":0.00039,"cacheRead":0,"cacheWrite":0.00624,"total":0.006638,"totalFromProvider":false},"cacheWrite1h":0,"reasoning":0},"stopReason":"toolUse","rawStopReason":"tool_use","thinkingLevel":"low"}}
{"type":"tool_execution_start","toolCallId":"<call-1>","toolName":"mcp__phoebe__phoebe_ping","args":{}}
{"type":"tool_execution_end","toolCallId":"<call-1>","toolName":"mcp__phoebe__phoebe_ping","result":{"content":[{"type":"text","text":"pong-7391"}],"details":{"server":"phoebe","tool":"phoebe_ping"},"structuredContent":{"content":[{"type":"text","text":"pong-7391"}]}},"isError":false,"durationMs":7}
{"type":"message_start","message":{"role":"toolResult","toolName":"mcp__phoebe__phoebe_ping","content":[{"type":"text","text":"pong-7391"}],"isError":false}}
{"type":"message_end","message":{"role":"toolResult","toolName":"mcp__phoebe__phoebe_ping","content":[{"type":"text","text":"pong-7391"}],"isError":false}}
{"type":"turn_end","message":{"role":"assistant","stopReason":"toolUse","usage":"(as in message_end)"},"toolResults":"(1)"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending"}}
{"type":"message_update","usage":{"input":2,"output":16,"cacheRead":2496,"cacheWrite":51,"totalTokens":2565,"cost":{"input":0.000004,"output":0.00016,"cacheRead":0.0002496,"cacheWrite":0.0001275,"total":0.0005411,"totalFromProvider":false},"cacheWrite1h":0},"assistantMessageEvent":{"type":"toolcall_start","contentIndex":0,"id":"<call-2>","toolName":"write"}}
   (7 more message_update events)
{"type":"message_end","message":{"role":"assistant","content":[{"type":"toolCall","id":"<call-2>","name":"write","arguments":{"path":"hello-pi.txt","content":"pong-7391"}}],"provider":"anthropic","model":"claude-sonnet-5-6","usage":{"input":2,"output":77,"cacheRead":2496,"cacheWrite":51,"totalTokens":2626,"cost":{"input":0.000004,"output":0.00077,"cacheRead":0.0002496,"cacheWrite":0.0001275,"total":0.0011511,"totalFromProvider":false},"cacheWrite1h":0,"reasoning":0},"stopReason":"toolUse","rawStopReason":"tool_use","thinkingLevel":"low"}}
{"type":"tool_execution_start","toolCallId":"<call-2>","toolName":"write","args":{"path":"hello-pi.txt","content":"pong-7391"}}
{"type":"tool_execution_end","toolCallId":"<call-2>","toolName":"write","result":{"content":[{"type":"text","text":"Successfully wrote to hello-pi.txt"}]},"isError":false,"durationMs":3}
{"type":"message_start","message":{"role":"toolResult","toolName":"write","content":[{"type":"text","text":"Successfully wrote to hello-pi.txt"}],"isError":false}}
{"type":"message_end","message":{"role":"toolResult","toolName":"write","content":[{"type":"text","text":"Successfully wrote to hello-pi.txt"}],"isError":false}}
{"type":"turn_end","message":{"role":"assistant","stopReason":"toolUse","usage":"(as in message_end)"},"toolResults":"(1)"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending"}}
   (3 more message_update events)
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"done"}],"provider":"anthropic","model":"claude-sonnet-5-6","usage":{"input":2,"output":3,"cacheRead":2547,"cacheWrite":98,"totalTokens":2650,"cost":{"input":0.000004,"output":0.00003,"cacheRead":0.0002547,"cacheWrite":0.000245,"total":0.0005337,"totalFromProvider":false},"cacheWrite1h":0,"reasoning":0},"stopReason":"stop","rawStopReason":"end_turn","thinkingLevel":"low"}}
{"type":"turn_end","message":{"role":"assistant","stopReason":"stop","usage":"(as in message_end)"},"toolResults":"(0)"}
{"type":"agent_end","messages":"(7 messages)","willRetry":false}
{"type":"agent_settled","aborted":false}
```

## The second run, in a new process

The same command with `--session <session-id>` added, a new home, a new config folder and a copy
of the first run's session folder.

```text
{"type":"session","version":3,"id":"<session-id>","timestamp":"2026-12-28T22:27:16.474Z","cwd":"/work"}
{"type":"agent_start"}
{"type":"turn_start"}
{"type":"message_start","message":{"role":"user","content":[{"type":"text","text":"Without calling any tool, reply with only the exact text the phoebe_ping tool re…"}]}}
{"type":"message_end","message":{"role":"user","content":[{"type":"text","text":"Without calling any tool, reply with only the exact text the phoebe_ping tool re…"}]}}
{"type":"message_start","message":{"role":"assistant","content":[],"stopReason":"pending"}}
{"type":"message_update","usage":{"input":4,"output":7,"cacheRead":2645,"cacheWrite":42,"totalTokens":2698,"cost":{"input":0.000008,"output":0.00007,"cacheRead":0.00026450000000000003,"cacheWrite":0.000105,"total":0.00044750000000000004,"totalFromProvider":false},"cacheWrite1h":0},"assistantMessageEvent":{"type":"text_start","contentIndex":0}}
   (2 more message_update events)
{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"pong-7391"}],"provider":"anthropic","model":"claude-sonnet-5-6","usage":{"input":4,"output":7,"cacheRead":2645,"cacheWrite":42,"totalTokens":2698,"cost":{"input":0.000008,"output":0.00007,"cacheRead":0.00026450000000000003,"cacheWrite":0.000105,"total":0.00044750000000000004,"totalFromProvider":false},"cacheWrite1h":0,"reasoning":0},"stopReason":"stop","rawStopReason":"end_turn","thinkingLevel":"low"}}
{"type":"turn_end","message":{"role":"assistant","stopReason":"stop","usage":"(as in message_end)"},"toolResults":"(0)"}
{"type":"agent_end","messages":"(2 messages)","willRetry":false}
{"type":"agent_settled","aborted":false}
```

## Unknowns

- Whether a run still resumes after its process is killed in the middle of a turn.
- What `codemode` exposure does to tool names and to the events a driver sees.
- Whether `--no-approve` keeps a repository's `.pi/mcp.json` out. The docs say so and no run here
  tested it.
- What Pi prints when the MCP server in `mcp.json` cannot be reached.
- Whether Pi's own update check or extension discovery reaches the network on a run. `--offline`
  and `--no-extensions` exist and were not used.
