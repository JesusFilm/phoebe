# How Antigravity and Grok sign in over the Agent Client Protocol

Research for [#1249](https://github.com/JesusFilm/phoebe/issues/1249) and
[#1250](https://github.com/JesusFilm/phoebe/issues/1250), which add Antigravity and Grok as
providers. Recorded 2026-12-28 by driving `agy acp` (Antigravity CLI 1.5.28) and
`grok agent stdio` (Grok 1.0.116) on a Linux machine with a throwaway Agent Client Protocol (ACP)
client and a local HTTP MCP server. The doc facts come from Antigravity's
[CLI reference](https://antigravity.google/docs/cli/reference/) and its
[authentication page](https://antigravity.google/docs/install?tab=cli), read the same day.

No prompt was sent to either agent. Every key was invented, so nothing here shows a model call
working. Each run had an empty home folder, as a new container would, unless it says otherwise.

## Short answers

1. **Antigravity refuses `session/new` until the client calls `authenticate`.** With
   `GEMINI_API_KEY` set and no `authenticate` call, `session/new` fails with `-32000`
   `Authentication required`.
2. **`authenticate` with the method `gemini-api-key` reads `GEMINI_API_KEY` from the
   environment.** The call returned an empty result and `session/new` then opened a session. With
   the variable unset the call fails with `-32602` and the message "GEMINI_API_KEY is not set;
   pass an API key in _meta.apiKey or set the GEMINI_API_KEY environment variable."
3. **Antigravity does not check the key at sign-in.** The invented key was accepted. Its
   authentication page says of the CLI that "A bad key shows up as a generic model error on the
   first conversation".
4. **Antigravity takes the unit tools' transport.** It advertises MCP over HTTP, and after
   `session/new` the local server received `server/discover`, `initialize` and `tools/list`, each
   with the bearer header. The server answered `server/discover` with "method not found" and
   Antigravity carried on.
5. **Antigravity's options.** The `model` option listed 8 models and started on `gemini-3.1-pro`.
   The `thought_level` option listed `low` and `high` for that model. The session also lists
   models with the level in the name, such as `gemini-4-neon-xhigh`, so other models offer other
   levels. The `mode` option listed `default`, `accept-edits` and `plan`, and `default` is
   described as "Ask before edits and commands, per your permission settings."
6. **Antigravity keeps sessions under the home folder.** The run wrote
   `~/.gemini/antigravity-cli/conversations/<session-id>.db` and a folder of the same name under
   `brain/`. The CLI reference lists no setting or variable that moves them.
7. **Antigravity publishes each version as a tarball.** Homebrew's cask downloads
   `https://storage.googleapis.com/antigravity-public/antigravity-cli/<version>-<build>/linux-x64/cli_linux_x64.tar.gz`
   and carries its SHA-256, so an image can pin a version by digest.
8. **Grok refuses `session/new` too, and offers one sign-in method.** The error is `-32000`
   `Authentication required` with the data "no auth method id provided". The only method in
   `authMethods` is `grok.com`, "Sign in with Grok". It was the same with `XAI_API_KEY` set to an
   invented value, and the same from a home folder that has Grok's config in it but no sign-in.
9. **Grok's `authenticate` call waits for a browser.** Called with `grok.com`, no display and an
   invented key in the environment, it had not answered after 45 seconds.
10. **Grok's one-shot mode treated an invented key as no key.** `grok -p` with `XAI_API_KEY` set
    to an invented value, in xAI's `xai-` format or not, printed "Not signed in" and named two
    ways out: `grok login --device-code`, or setting `XAI_API_KEY`. Either Grok checks the key
    with xAI before using it, or this build does not read the variable. An invented key cannot
    tell the two apart.

## The Antigravity exchange

Lines starting `>` were sent by the client and lines starting `<` by Antigravity. Long strings and
lists are cut, and the working directory, the port and the session id are replaced.

```text
> {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false},"clientInfo":{"name":"phoebe-probe","version":"0"}}}
< {"jsonrpc":"2.0","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"load_session":true,"promptCapabilities":{"image":true,"audio":true,"embeddedContext":true},"sessionCapabilities":{"resume":{},"close":{},"load":{},"list":{},"additionalDirectories":{},"fork":{}},"session_capabilities":{"resume":{},"close":{},"load":{},"list":{},"additionalDirectories":{},"fork":{}},"mcpCapabilities":{"http":true},"mcp_capabilities":{"http":true},"auth":{"logout":{}},"_meta":{"antigravity":{"tier":true,"systemPrompt":{"append":true},"autoReview":true}}},"agentInfo":{"name":"Antigravity ACP Server","version":"1.5.28"},"authMethods":[{"id":"oauth-personal","name":"Log in with Google","description":"Log in with your Google account"},{"id":"oauth-business","name":"Log in with Gemini Enterprise","description":"Log in with your Gemini Enterprise account"},"(2 more)"]},"id":1}
> {"jsonrpc":"2.0","id":2,"method":"authenticate","params":{"methodId":"gemini-api-key"}}
< {"jsonrpc":"2.0","result":{},"id":2}
> {"jsonrpc":"2.0","id":3,"method":"session/new","params":{"cwd":"/work","mcpServers":[{"type":"http","name":"phoebe","url":"http://127.0.0.1:<port>/mcp","headers":[{"name":"Authorization","value":"Bearer probe-token"}]}]}}
< {"jsonrpc":"2.0","result":{"sessionId":"<session-id>","models":{"availableModels":[{"modelId":"gemini-4-neon-high","name":"Gemini 4 Neon (High)"},{"modelId":"gemini-4-neon-xhigh","name":"Gemini 4 Neon (XHigh)"},"(23 more)"],"currentModelId":"gemini-3.1-pro-low"},"modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Default","description":"Ask before edits and commands, per your permission settings."},{"id":"accept-edits","name":"Accept edits","description":"Approve file edits in the workspace without asking."},{"id":"plan","name":"Plan","description":"Plan carefully before executing a task."}]},"configOptions":[{"id":"model","name":"Model","category":"model","type":"select","currentValue":"gemini-3.1-pro","options":[{"value":"gemini-4-neon","name":"Gemini 4 Neon"},{"value":"gemini-4-carbon","name":"Gemini 4 Carbon"},"(6 more)"]},{"id":"thought_level","name":"Thinking Level","category":"thought_level","type":"select","currentValue":"low","options":[{"value":"low","name":"Low"},{"value":"high","name":"High"}]},{"id":"mode","name":"Mode","category":"mode","type":"select","currentValue":"default","options":[{"value":"default","name":"Default","description":"Ask before edits and commands, per your permission settings."},{"value":"accept-edits","name":"Accept edits","description":"Approve file edits in the workspace without asking."},{"value":"plan","name":"Plan","description":"Plan carefully before executing a task."}]}]},"id":3}
< {"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"<session-id>","update":{"sessionUpdate":"usage_update","used":0,"size":1048576}}}
```

## What this means for the two issues

- **#1249.** Antigravity fits the ACP driver from #1248 with one addition: a sign-in step, where
  the driver calls `authenticate` with a method the provider names. A key in the environment is
  enough, so it can run in a container.
- **#1250.** Grok does not fit yet. Over ACP it has no key method. Whether a real `XAI_API_KEY`
  signs in its one-shot mode, or opens an ACP session without `authenticate`, needs a real key.
  The other route is `grok login --device-code` run once by a person, with the sign-in kept on
  the data volume.

## Unknowns

- Whether an Antigravity prompt works on a real Gemini key after this sign-in.
- Whether Antigravity asks for permission in `default` mode, and for what.
- What usage Antigravity reports. One `usage_update` arrived at `session/new`, with `used` and
  `size` and no cost.
- Whether an Antigravity session resumes in a new process from a copy of its two session paths.
- Everything about Grok past sign-in.
