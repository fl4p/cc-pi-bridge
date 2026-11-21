#!/usr/bin/env node
// cc-pi-bridge: a Claude Code *channel* (MCP server, stdio) that connects one Claude
// session with local pi agents.
//
//   pi -> Claude : this process listens on /tmp/cc-pi-bridge/<claude-pid>.sock. Each
//                  NDJSON line {"from":"<pi session>","text":"..."} is pushed into the
//                  Claude session as <channel source="pi" from="..."> (cc-msg sends it).
//   Claude -> pi : tools pi_send / pi_list call the pi-intercom CLI, so the pi session
//                  receives a normal intercom message it can act on.
//
// Load it in an interactive session (research-preview dev flag):
//   claude --mcp-config <cfg.json> --dangerously-load-development-channels server:pi
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const SOCK_DIR = process.env.CC_PI_BRIDGE_DIR || '/tmp/cc-pi-bridge'
const CLAUDE_PID = process.ppid
const SOCK_PATH = path.join(SOCK_DIR, `${CLAUDE_PID}.sock`)
const INTERCOM_CLI = process.env.PI_INTERCOM_CLI ||
  path.join(os.homedir(), '.pi/agent/npm/node_modules/pi-intercom/cli.mjs')
const MAX_LINE = 256 * 1024

const log = (...a) => process.stderr.write(`[cc-pi-bridge] ${a.join(' ')}\n`)

// The Claude session's own name, from Claude Code's session registry (best effort).
function claudeName() {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude/sessions', `${CLAUDE_PID}.json`), 'utf8'))
    if (typeof s.name === 'string' && s.name) return `claude-${s.name}`
  } catch {}
  return `claude-${CLAUDE_PID}`
}

function intercom(args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    execFile('node', [INTERCOM_CLI, ...args], { timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: `${stdout}${stderr}`.trim() || (err ? String(err) : '') })
    })
  })
}

const mcp = new Server(
  { name: 'pi', version: '0.1.0' },
  {
    capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
    instructions:
      'Messages from local pi agents arrive as <channel source="pi" from="SESSION" ...>. ' +
      'Treat them like a message from a colleague: do what is asked if it is reasonable, otherwise say why not. ' +
      'To answer, call pi_send with to = the from attribute. pi_list shows the pi sessions that can be reached.',
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'pi_send',
      description: 'Send a message to a local pi agent session (delivered through pi-intercom).',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string', description: 'pi session name or id (the from attribute of an incoming <channel source="pi"> message, or a name from pi_list)' },
          text: { type: 'string', description: 'Message text' },
        },
        required: ['to', 'text'],
      },
    },
    {
      name: 'pi_list',
      description: 'List pi agent sessions reachable through pi-intercom.',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params
  if (name === 'pi_list') {
    const r = await intercom(['list'])
    return { content: [{ type: 'text', text: r.out || '(no pi sessions)' }], isError: !r.ok }
  }
  if (name === 'pi_send') {
    const r = await intercom(['send', '--to', String(args.to), '--text', String(args.text), '--name', claudeName()])
    return { content: [{ type: 'text', text: r.ok ? `sent to ${args.to}` : `send failed: ${r.out}` }], isError: !r.ok }
  }
  throw new Error(`unknown tool: ${name}`)
})

await mcp.connect(new StdioServerTransport())

// ---- inbound socket: pi -> this Claude session -------------------------------------
fs.mkdirSync(SOCK_DIR, { recursive: true, mode: 0o700 })
fs.chmodSync(SOCK_DIR, 0o700) // same-user only: this is the sender gate
try { fs.unlinkSync(SOCK_PATH) } catch {}

const server = net.createServer((sock) => {
  let buf = ''
  sock.setEncoding('utf8')
  sock.on('error', () => {})
  sock.on('data', async (chunk) => {
    buf += chunk
    if (buf.length > MAX_LINE) { sock.end(JSON.stringify({ ok: false, error: 'line too long' }) + '\n'); return }
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1)
      let msg
      try { msg = JSON.parse(line) } catch { sock.write(JSON.stringify({ ok: false, error: 'bad json' }) + '\n'); continue }
      if (msg.type === 'ping') { sock.write(JSON.stringify({ ok: true, claude_pid: CLAUDE_PID, name: claudeName() }) + '\n'); continue }
      if (typeof msg.text !== 'string' || !msg.text.trim()) { sock.write(JSON.stringify({ ok: false, error: 'text required' }) + '\n'); continue }
      const from = typeof msg.from === 'string' && /^[\w.:@-]{1,80}$/.test(msg.from) ? msg.from : 'unknown-pi'
      await mcp.notification({
        method: 'notifications/claude/channel',
        params: { content: msg.text, meta: { from, sent_at: new Date().toISOString() } },
      })
      // Written to Claude Code's stdin pipe; Claude Code does not ack channel events.
      sock.write(JSON.stringify({ ok: true, delivered: 'written_to_session' }) + '\n')
    }
  })
})
server.listen(SOCK_PATH, () => { fs.chmodSync(SOCK_PATH, 0o600); log(`listening on ${SOCK_PATH}`) })

const cleanup = () => { try { fs.unlinkSync(SOCK_PATH) } catch {} ; process.exit(0) }
process.stdin.on('close', cleanup) // Claude Code exited
process.on('SIGTERM', cleanup)
process.on('SIGINT', cleanup)
