# What OpenCode does over the Agent Client Protocol

Research for [#1248](https://github.com/JesusFilm/phoebe/issues/1248), which adds an Agent Client
Protocol (ACP) client driver with OpenCode as its first provider. Recorded 2026-12-28 by driving
`opencode acp` from the npm package `opencode-ai` at version 1.19.6 on a Linux machine, with a
throwaway client script and a local HTTP MCP server. The protocol facts come from the
[ACP schema](https://agentclientprotocol.com/protocol/schema) and
[OpenCode's ACP page](https://opencode.ai/docs/acp/), both read the same day.

Two limits on what this shows. The first two prompts ran on `opencode/big-pickle`, one of the
free models OpenCode hosts, because no Anthropic key was available. A third prompt, recorded later
the same day, ran on `anthropic/claude-sonnet-5-6` with a real key. And nothing ran in Phoebe's
container: no unit, no unit tools, no real worktree.

## Short answers

1. **Unit tools reach the agent.** An HTTP MCP server passed on `session/new`, with an
   `Authorization` header, received `initialize`, `tools/list` and `tools/call`, each carrying the
   header. The agent names the tool `<server>_<tool>`, so `phoebe_ping` on the server `phoebe`
   arrived as `phoebe_phoebe_ping`.
2. **A session continues in a new process.** A second `opencode acp` process, started on a copy of
   the first one's data folder, took `session/resume` with the old session id and answered from
   the earlier turn. The session is in `$XDG_DATA_HOME/opencode`, in `opencode.db`. A copy of that
   folder alone, with no config, state or cache folder beside it, was enough to open the session.
3. **A key in the environment enables that vendor's models, with no sign-in call.** With no key,
   `session/new` offered 9 models, all under `opencode/`. With `ANTHROPIC_API_KEY` set to an
   invented value it offered 28, including `anthropic/claude-sonnet-5-6`, and
   `session/set_config_option` accepted that model. No prompt was sent on the invented key. The
   third run, with a real key in the environment and new, empty OpenCode folders, ended in
   `end_turn` on that model.
4. **With no OpenCode config, every session here started on a free hosted model until the client
   set one.** The model after `session/new` was `opencode/big-pickle` in all four sessions, with
   and without a key. OpenCode's page says a new session uses "the directory's default model", so
   a repository's own OpenCode config can name another. That was not tried. A model the agent does
   not offer is refused with `-32602` and the message `model not found`.
5. **Effort is a second option that appears once the model has one.** After the model was set to
   `anthropic/claude-sonnet-5-6`, the reply held an option with the id `effort` and the category
   `thought_level`, with the values `low`, `medium`, `high`, `xhigh`, `max` and `default`.
   `opencode/big-pickle` has no such option.
6. **Usage comes twice, and the token counts cover one model call.** The `session/prompt` result
   has `usage` with `inputTokens`, `outputTokens`, `totalTokens`, `thoughtTokens`,
   `cachedReadTokens` and, on the Anthropic model, `cachedWriteTokens`. In the third run those
   counts are the last of the turn's three model calls, not their sum. A `usage_update` before it
   has `used`, `size` and `cost` as an amount and a currency, and that cost is the sum for all
   three calls.
7. **Nothing asked for approval.** Two shell commands and a file write ran in the default `build`
   mode with no `session/request_permission`. The other mode, `plan`, "Disallows all edit tools".
8. **A shell call is retitled.** A `tool_call` for a shell command is announced with the title
   `bash`. Its later `tool_call_update` messages carry the command text as the title. A file write
   is announced as `write` and ends with the file's name as its title.
9. **It reads the home folder.** `available_commands_update` listed 16 commands, among them skills
   from the home directory of the user it ran as. With an empty home folder it listed 3.
10. **It exits when stdin closes**, with status 0, as its docs say.

## The first run

Lines starting `>` were sent by the client and lines starting `<` by OpenCode. Long strings and
lists are cut, the thought chunks are counted and left out, one `config_option_update` that
repeats the option list is left out, and repeated identical updates are shown once. The working
directory, the MCP server's port and every session, message and tool call id are replaced.

```text
> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"phoebe-probe","version":"0"}}}
< {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true,"sse":true},"promptCapabilities":{"embeddedContext":true,"image":true},"sessionCapabilities":{"close":{},"fork":{},"list":{},"resume":{}}},"authMethods":[{"description":"Run `opencode auth login` in the terminal","name":"Login with opencode","id":"opencode-login"}],"agentInfo":{"name":"OpenCode","version":"1.19.6"}}}
> {"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/work","mcpServers":[{"type":"http","name":"phoebe","url":"http://127.0.0.1:<port>/mcp","headers":[{"name":"Authorization","value":"Bearer probe-token"}]}]}}
< {"jsonrpc":"2.0","id":2,"result":{"sessionId":"ses_<id>","configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"opencode/big-pickle","options":[{"value":"opencode/big-pickle","name":"OpenCode/Big Pickle"},{"value":"opencode/deepseek-v4.1-flash-free","name":"OpenCode/DeepSeek V4.1 Flash 1214 Free"},"(7 more)"]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}
> {"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"ses_<id>","configId":"model","value":"opencode/big-pickle"}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"available_commands_update","availableCommands":"(16 commands)"}}}
< {"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"opencode/big-pickle","options":[{"value":"opencode/big-pickle","name":"OpenCode/Big Pickle"},{"value":"opencode/deepseek-v4.1-flash-free","name":"OpenCode/DeepSeek V4.1 Flash 1214 Free"},"(7 more)"]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}
> {"jsonrpc":"2.0","id":4,"method":"session/prompt","params":{"sessionId":"ses_<id>","prompt":[{"type":"text","text":"Call the phoebe_ping tool from the phoebe MCP server. Write the exact text it returns into a new file named he…"}]}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call","toolCallId":"call-1","title":"phoebe_phoebe_ping","kind":"other","status":"pending","locations":[],"rawInput":{}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","status":"in_progress","kind":"other","title":"phoebe_phoebe_ping","locations":[],"rawInput":{}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"pong-7391"}}],"rawOutput":{"output":"pong-7391","metadata":{"truncated":false}}}}}
   (80 agent_thought_chunk updates)
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call","toolCallId":"call-2","title":"bash","kind":"execute","status":"pending","locations":[{"path":"/work"}],"rawInput":{"cwd":"/work"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-2","status":"in_progress","kind":"execute","title":"pwd","locations":[{"path":"/work"}],"rawInput":{"command":"pwd","cwd":"/work"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-2","status":"in_progress","kind":"execute","title":"pwd","locations":[{"path":"/work"}],"rawInput":{"command":"pwd","cwd":"/work"},"content":[{"type":"content","content":{"type":"text","text":"/work\n"}}]}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-2","status":"completed","title":"pwd","content":[{"type":"content","content":{"type":"text","text":"/work\n"}}],"rawOutput":{"output":"/work\n","metadata":{"output":"/work\n","exit":0,"truncated":false}}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call","toolCallId":"call-3","title":"bash","kind":"execute","status":"pending","locations":[{"path":"/work"}],"rawInput":{"cwd":"/work"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-3","status":"in_progress","kind":"execute","title":"cat > /work/hello.txt <<'EOF'\npong-7391\nEOF","locations":[{"path":"/work"}],"rawInput":{"command":"cat > /work/hello.txt <<'EOF'\npong-7391\nEOF","cwd":"/work"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-3","status":"completed","title":"cat > /work/hello.txt <<'EOF'\npong-7391\nEOF","content":[{"type":"content","content":{"type":"text","text":"(no output)"}}],"rawOutput":{"output":"(no output)","metadata":{"output":"(no output)","exit":0,"truncated":false}}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"agent_message_chunk","messageId":"msg_<id>","content":{"type":"text","text":"done"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"usage_update","used":10332,"size":200000,"cost":{"amount":0,"currency":"USD"}}}}
< {"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn","usage":{"inputTokens":92,"outputTokens":12,"totalTokens":10354,"thoughtTokens":10,"cachedReadTokens":10240},"_meta":{}}}
```

## The second run, in a new process

Started on a copy of the first run's XDG folders, with the same working directory.

```text
> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"phoebe-probe","version":"0"}}}
< {"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"mcpCapabilities":{"http":true,"sse":true},"promptCapabilities":{"embeddedContext":true,"image":true},"sessionCapabilities":{"close":{},"fork":{},"list":{},"resume":{}}},"authMethods":[{"description":"Run `opencode auth login` in the terminal","name":"Login with opencode","id":"opencode-login"}],"agentInfo":{"name":"OpenCode","version":"1.19.6"}}}
> {"jsonrpc":"2.0","id":2,"method":"session/resume","params":{"sessionId":"ses_<id>","cwd":"/work","mcpServers":[{"type":"http","name":"phoebe","url":"http://127.0.0.1:<port>/mcp","headers":[{"name":"Authorization","value":"Bearer probe-token"}]}]}}
< {"jsonrpc":"2.0","id":2,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"opencode/big-pickle","options":[{"value":"opencode/big-pickle","name":"OpenCode/Big Pickle"},{"value":"opencode/deepseek-v4.1-flash-free","name":"OpenCode/DeepSeek V4.1 Flash 1214 Free"},"(7 more)"]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}
> {"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"ses_<id>","prompt":[{"type":"text","text":"Without calling any tool, reply with only the exact text the phoebe_ping tool returned earlier in this convers…"}]}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"available_commands_update","availableCommands":"(16 commands)"}}}
   (64 agent_thought_chunk updates)
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"agent_message_chunk","messageId":"msg_<id>","content":{"type":"text","text":"pong-7391"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"usage_update","used":10371,"size":200000,"cost":{"amount":0,"currency":"USD"}}}}
< {"jsonrpc":"2.0","id":3,"result":{"stopReason":"end_turn","usage":{"inputTokens":131,"outputTokens":15,"totalTokens":10467,"thoughtTokens":81,"cachedReadTokens":10240},"_meta":{}}}
```

## Setting the model and the effort

From a session started with `ANTHROPIC_API_KEY` set to an invented value. The model list is counted.

```text
> {"jsonrpc":"2.0","id":3,"method":"session/set_config_option","params":{"sessionId":"ses_<id>","configId":"model","value":"anthropic/claude-sonnet-5-6"}}
< {"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"anthropic/claude-sonnet-5-6","options":"(28 models)"},{"id":"effort","name":"Effort","description":"Available effort levels for this model","category":"thought_level","type":"select","currentValue":"low","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"},{"value":"xhigh","name":"Xhigh"},{"value":"max","name":"Max"},{"value":"default","name":"Default"}]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}
> {"jsonrpc":"2.0","id":4,"method":"session/set_config_option","params":{"sessionId":"ses_<id>","configId":"effort","value":"high"}}
< {"jsonrpc":"2.0","id":4,"result":{"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"anthropic/claude-sonnet-5-6","options":"(28 models)"},{"id":"effort","name":"Effort","description":"Available effort levels for this model","category":"thought_level","type":"select","currentValue":"high","options":[{"value":"low","name":"Low"},{"value":"medium","name":"Medium"},{"value":"high","name":"High"},{"value":"xhigh","name":"Xhigh"},{"value":"max","name":"Max"},{"value":"default","name":"Default"}]},{"id":"mode","name":"Session Mode","category":"mode","type":"select","currentValue":"build","options":[{"value":"build","name":"build","description":"The default agent. Executes tools based on configured permissions."},{"value":"plan","name":"plan","description":"Plan mode. Disallows all edit tools."}]}]}}
```

The refusal for a model that is not offered, from a session with no key:

```text
< {"jsonrpc":"2.0","id":3,"error":{"code":-32602,"message":"Invalid params: model not found: anthropic/claude-sonnet-5-6","data":{"providerId":"anthropic","modelId":"anthropic/claude-sonnet-5-6"}}}
```

## The third run, on a real Anthropic key

Started in an environment that held only `PATH`, a `HOME` with no OpenCode files in it,
`OPENCODE_DISABLE_AUTOUPDATE`, four new XDG folders and `ANTHROPIC_API_KEY`. The client set the
model to `anthropic/claude-sonnet-5-6` and the effort to `low`, then sent one prompt. The lines
below start at the prompt.

```text
> {"jsonrpc":"2.0","id":5,"method":"session/prompt","params":{"sessionId":"ses_<id>","prompt":[{"type":"text","text":"Call the phoebe ping tool once, then write the word it returns into a file named pong.txt in the current direc…"}]}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call","toolCallId":"call-1","title":"phoebe_phoebe_ping","kind":"other","status":"pending","locations":[],"rawInput":{}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","status":"in_progress","kind":"other","title":"phoebe_phoebe_ping","locations":[],"rawInput":{}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-1","status":"completed","content":[{"type":"content","content":{"type":"text","text":"pong-7391"}}],"rawOutput":{"output":"pong-7391","metadata":{"truncated":false}}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call","toolCallId":"call-2","title":"write","kind":"edit","status":"pending","locations":[],"rawInput":{}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-2","status":"in_progress","kind":"edit","title":"write","locations":[{"path":"/work/pong.txt"}],"rawInput":{"filePath":"/work/pong.txt","content":"pong-7391"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-2","status":"completed","title":"pong.txt","content":[{"type":"content","content":{"type":"text","text":"Wrote file successfully."}}],"rawOutput":{"output":"Wrote file successfully.","metadata":{"diagnostics":{},"filepath":"/work/pong.txt","exists":false,"truncated":false}}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"agent_message_chunk","messageId":"msg_<id>","content":{"type":"text","text":"pong-7391"}}}}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"ses_<id>","update":{"sessionUpdate":"usage_update","used":10781,"size":1000000,"cost":{"amount":0.0304824,"currency":"USD"}}}}
< {"jsonrpc":"2.0","id":5,"result":{"stopReason":"end_turn","usage":{"inputTokens":2,"outputTokens":7,"totalTokens":10788,"cachedReadTokens":10668,"cachedWriteTokens":111},"_meta":{}}}
```

`opencode export <session id>`, run after the prompt with no key, prints OpenCode's own record of
the session. It has three assistant messages, one for each model call:

| Model call               | Input | Output | Cache read | Cache write | Cost in dollars |
| ------------------------ | ----: | -----: | ---------: | ----------: | --------------: |
| 1, ends in the ping call |     4 |     35 |          0 |       10621 |       0.0269105 |
| 2, ends in the write     |     2 |     97 |      10621 |          47 |       0.0021536 |
| 3, the reply             |     2 |      7 |      10668 |         111 |       0.0014183 |
| Sum                      |     8 |    139 |      21289 |       10779 |       0.0304824 |

The prompt result's `usage` is the third row. The cost in `usage_update` is the sum. `used` is
10781, the third row's total of 10788 less its 7 output tokens. So in this run a client on ACP
gets the turn's cost and not the turn's token counts. The run is one prompt in a new session, so
the session's cost and the turn's cost are the same figure. After `session/resume` they may
differ, and that is not recorded here. The session's totals are in the export, as `info.tokens`
and `info.cost`, and in the `session` row of `opencode.db`.

OpenCode's `inputTokens` leaves out cached tokens: 2, beside 10668 read from the cache.

## What `opencode export` leaves out

Checked on 2026-12-29 with the `opencode-linux-x64` 1.19.6 binary, no key and an invented session
loaded with `opencode import`:

- **A long export is cut off on a pipe, with exit status 0.** A session with 400 assistant messages
  exports as 16 MB of JSON. Read through a pipe, 131,404 and 168,853 characters arrived in two
  runs, and neither parsed. With a file as stdout, all of it arrived in three runs out of three.
  `src/cli/cmd/export.ts` writes the JSON to stdout, and `src/index.ts` then calls `process.exit()`.
- **A subagent's usage is not in it.** In the source at tag `v1.19.6`, the `task` tool creates a
  session whose `parentID` is the caller's, and each model call is added to the totals of its own
  session. The cost in `usage_update` is summed from the parent's messages, so it leaves the
  subagent out as well. No subagent was run here.
- **The command loads the OpenCode config and plugins of the folder it runs in**, from the same
  source (`src/cli/effect-cmd.ts`).

## What the protocol says beyond the recording

- `session/resume` is gated by `sessionCapabilities.resume` and does not replay the history.
  `session/load` is gated by `loadSession` and replays it as `session/update` messages first.
- An HTTP MCP server is allowed only when the agent advertises `mcpCapabilities.http`. Its
  `headers` field is a list of `{ name, value }`. Every agent must accept a stdio server.
- A permission request carries options of the kinds `allow_once`, `allow_always`, `reject_once`
  and `reject_always`. The outcome is nested in the JSON-RPC result: the client answers with the
  result `{ outcome: { outcome: "selected", optionId } }` or
  `{ outcome: { outcome: "cancelled" } }`.
- The option categories are `mode`, `model`, `model_config`, `speed`, `thought_level` and `other`.
  The schema says a category "MUST NOT be required for correctness".
- Neither schema file in the ACP release `schema-v1.39.1` has a `usage` field on the
  `session/prompt` result, so the protocol does not say what OpenCode's field covers. The unstable
  file has a `Usage` type whose `inputTokens` counts cached tokens, and a `cumulativeUsage` field
  on `usage_update` for the session's running token total. OpenCode sent no `cumulativeUsage`.
- The schema calls the cost in `usage_update` the "Cumulative session cost".
- OpenCode's page says a session runs one prompt at a time, that it uses "the provider credentials
  it already has", and that client-supplied MCP servers are added "for the life of the
  `opencode acp` process".
- OpenCode's page says the servers in the directory's own configuration are used as well, so a
  client cannot limit a session to the servers it passes.

## Unknowns

- Whether the cost in `usage_update` after `session/resume` counts the turns before it. The schema
  says it is the session's cost. The one resumed run here cost nothing, so it does not show.
- Whether a later OpenCode sends the turn's token counts. 1.19.6 was the newest version on npm on
  the day.
- Whether a session resumes when the working directory's path differs from the one it was made
  in. OpenCode's page says the client must pass the session's directory "or another directory of
  the same project". Both runs here used the same path.
- Which model a session starts on when the repository's OpenCode config sets a default, and
  whether `session/set_config_option` still overrides it. The schema gives no reason it would not.
- What OpenCode does when the MCP server is unreachable at `session/new`.
- Whether any tool in `build` mode ever asks for permission. None did here.
- How OpenCode behaves when its process is killed in the middle of a turn, and whether the session
  still resumes afterwards.
