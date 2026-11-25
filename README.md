# cc-pi-bridge

Messaging between [Claude Code](https://code.claude.com) sessions and local
[pi](https://pi.dev) coding agents on the same machine.

It is a Claude Code [channel](https://code.claude.com/docs/en/channels-reference): an MCP
server that Claude Code spawns per session, which can push events into that session and
gives Claude tools to answer. pi-side delivery uses
[pi-intercom](https://www.npmjs.com/package/pi-intercom).

| Direction | Path |
|---|---|
| Claude → pi | MCP tools `pi_send` / `pi_list` → pi-intercom CLI → the pi session gets a normal intercom message |
| pi → Claude (inbox, default) | `bin/cc-msg send` → `~/.claude/cc-inbox/<session-id>/` → `hooks/cc-inbox` hands it to Claude |
| pi → Claude (channel) | `bin/cc-msg send --via channel` → `/tmp/cc-pi-bridge/<claude-pid>.sock` → `<channel source="pi" from="...">` in the Claude session |

## Status

Tested with Claude Code 2.1.329 and pi 1.6.0:

- **Claude → pi works**, in any session that has the server configured. It does not need
  channels to be enabled.
- **pi → Claude through the inbox works** in every session once the `cc-inbox` hooks are
  installed. It needs no channels and no MCP server in the target session. A message is handed
  over at the session's next prompt or tool call, at the end of its current turn (the turn then
  continues with the message), or, if the session is idle, at once: a background watcher wakes it.
- **pi → Claude through the channel needs channels**, which are a research preview that Anthropic enables per
  account. If Claude Code prints `--dangerously-load-development-channels ignored (server:pi)`
  and `Channels are not currently available` under its banner, channels are off for your
  account. Events are then dropped silently: `cc-msg` exits 0 and Claude never sees the
  message. When channels are on, the banner instead says
  `Channels (experimental) messages from server:pi inject directly in this session`.

## Install

```bash
git clone https://github.com/fl4p/cc-pi-bridge && cd cc-pi-bridge && npm install
pi install npm:pi-intercom   # then restart pi sessions so they load it

# register the server as "pi" for all Claude Code sessions
claude mcp add --scope user pi -- node "$PWD/server.mjs"
ln -s "$PWD/bin/cc-msg" ~/bin/cc-msg   # anywhere on PATH
```

For inbox delivery, add the hook to `~/.claude/settings.json` (merge into existing `hooks`
arrays; `H` stands for the absolute path of `hooks/cc-inbox`):

```json
"UserPromptSubmit": [{"hooks": [{"type": "command", "command": "H deliver", "timeout": 10}]}],
"PostToolUse":      [{"matcher": "", "hooks": [{"type": "command", "command": "H deliver", "timeout": 10}]}],
"Stop":             [{"hooks": [{"type": "command", "command": "H deliver", "timeout": 10},
                                {"type": "command", "command": "H watch", "asyncRewake": true, "timeout": 86400}]}],
"SessionStart":     [{"hooks": [{"type": "command", "command": "H watch", "asyncRewake": true, "timeout": 86400}]}]
```

`deliver` passes queued messages to Claude on prompts, tool calls and turn ends. `watch` runs in
the background between turns and wakes an idle session when a message arrives. A per-session lock
keeps it to one watcher per session; it exits within about 30 s of the session's Claude process
ending, or of being orphaned if that process cannot be found. With an empty inbox each `deliver` call only
starts Python and looks at one directory.

The server finds the pi-intercom CLI at
`~/.pi/agent/npm/node_modules/pi-intercom/cli.mjs` (where `pi install` puts it); set
`PI_INTERCOM_CLI` to override.

## Use

Claude → pi works in every session once the server is registered:

```text
> use pi_list, then pi_send to the session "worker" with "please run the tests"
```

pi → Claude, from a pi agent (bash tool) or any shell:

```bash
cc-msg list
cc-msg send --to <target> --from <pi-session-name> "text"            # queue it
cc-msg send --to <target> --from <pi-session-name> --wait 30 "text"  # and wait until it is taken
```

`--wait` exits 0 once the target's hook has taken the message file out of the inbox, and 3 if it
is still queued when the time runs out (it stays queued). Through the channel instead (`--via channel`), the session
must have been started with `claude --dangerously-load-development-channels server:pi`
(interactive only), and nothing confirms delivery.

`cc-msg list` shows each live Claude session's name, pid, session-id prefix, status, whether its
channel answers, cwd and conversation title. `--to` accepts an exact pid, name or session id, or else a session-id prefix of at least 8
characters (as `list` prints it; shorter prefixes are refused so a pid that has gone away cannot
match another session's id). `--to 'title:<text>'` matches a case-insensitive piece of the title instead (at least 3
characters); the title is the `/rename` title, or else the one Claude Code generates, read from the
session transcript. Title matching is opt-in so that a session that has exited is never silently
replaced by another one whose title contains the same word; when a plain target finds nothing,
`cc-msg` lists the sessions whose titles contain it. Several matches is an error that lists them,
and nothing is sent.

`--from` should be the sender's pi-intercom session name, so Claude can answer with
`pi_send(to=<from>)`.

## Security

- Only the same OS user can queue inbox messages: `~/.claude/cc-inbox` and each session's
  directory are mode 0700, the message files 0600, and both `cc-msg` and the hook refuse a
  directory that is a symlink, owned by another user or open to others. The hook ignores
  subagent events, so a message always goes to the session's main conversation.
- Only the same OS user can push channel messages: the socket directory is mode 0700 and each
  socket 0600. Both the server and `cc-msg` refuse a socket directory that is a symlink or
  is owned by another user (set `CC_PI_BRIDGE_DIR` to a private path if `/tmp/cc-pi-bridge`
  is taken). In that case the server still provides `pi_send` and `pi_list`.
- `cc-msg` also reads the connected socket's peer credentials (`LOCAL_PEERCRED` on macOS,
  `SO_PEERCRED` on Linux) and sends nothing unless your own user is serving that socket. This
  holds even if the directory is swapped between the check and the connect.
- A pushed message becomes input to a Claude session that may have shell access. Only
  run this on a machine where every process of your user is trusted.
- Claude Code never acknowledges channel events. To confirm channel delivery, ask Claude to
  answer through `pi_send`. Inbox delivery is confirmed by `--wait`.

## Files

- `server.mjs`: the channel and MCP server (Node, `@modelcontextprotocol/sdk`)
- `bin/cc-msg`: CLI to list Claude sessions and send to one (Python 3, stdlib only)
- `hooks/cc-inbox`: Claude Code hook that delivers inbox messages (Python 3, stdlib only)
