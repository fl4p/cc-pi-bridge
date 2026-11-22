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
    if (typeof args.to !== 'string' || !args.to.trim() || typeof args.text !== 'string' || !args.text.trim()) {
      return { content: [{ type: 'text', text: 'pi_send needs non-empty "to" and "text"' }], isError: true }
    }
    const r = await intercom(['send', '--to', String(args.to), '--text', String(args.text), '--name', claudeName()])
    return { content: [{ type: 'text', text: r.ok ? `sent to ${args.to}` : `send failed: ${r.out}` }], isError: !r.ok }
  }
  throw new Error(`unknown tool: ${name}`)
})

await mcp.connect(new StdioServerTransport())

// ---- inbound socket: pi -> this Claude session -------------------------------------
// The sender gate is the directory: it must be a real directory owned by us, mode 0700.
// If it is not (e.g. another user created /tmp/cc-pi-bridge first), skip the socket and
// keep serving the pi_send/pi_list tools.
function ensurePrivateDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch (e) { return `mkdir failed: ${e.message}` }
  const st = fs.lstatSync(dir)
  if (st.isSymbolicLink() || !st.isDirectory()) return 'not a real directory'
  if (st.uid !== process.getuid()) return `owned by uid ${st.uid}, not ${process.getuid()}`
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700)
  return null
}

let ownInode = null // unlink the socket on exit only if it is still ours

function sendLine(sock, obj) { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n') }

async function handleLine(sock, line) {
  let msg
  try { msg = JSON.parse(line) } catch { return sendLine(sock, { ok: false, error: 'bad json' }) }
  if (msg.type === 'ping') return sendLine(sock, { ok: true, claude_pid: CLAUDE_PID, name: claudeName() })
  if (typeof msg.text !== 'string' || !msg.text.trim()) return sendLine(sock, { ok: false, error: 'text required' })
  const from = typeof msg.from === 'string' && /^[\w.:@-]{1,80}$/.test(msg.from) ? msg.from : 'unknown-pi'
  try {
    await mcp.notification({
      method: 'notifications/claude/channel',
      params: { content: msg.text, meta: { from, sent_at: new Date().toISOString() } },
    })
  } catch (e) {
    return sendLine(sock, { ok: false, error: `notification failed: ${e.message}` })
  }
  // Written to Claude Code's stdin pipe; Claude Code does not ack channel events.
  sendLine(sock, { ok: true, delivered: 'written_to_session' })
}

const dirProblem = ensurePrivateDir(SOCK_DIR)
if (dirProblem) {
  log(`not listening: ${SOCK_DIR} ${dirProblem}; pi -> Claude disabled, pi_send still works`)
} else {
  // Bind under a private temporary name, record that socket's inode, then rename it over the
  // session path in one atomic step. Newest instance wins, and each instance knows exactly
  // which socket is its own even when two start at once.
  const tmpPath = path.join(SOCK_DIR, `${CLAUDE_PID}.${process.pid}.tmp`)
  try { fs.unlinkSync(tmpPath) } catch {}
  const server = net.createServer((sock) => {
    let buf = ''
    let chain = Promise.resolve() // handle lines one at a time, in order
    sock.setEncoding('utf8')
    sock.on('error', () => {})
    const tooLong = () => {
      buf = ''
      sendLine(sock, { ok: false, error: 'line too long' })
      sock.destroy()
    }
    sock.on('data', (chunk) => {
      buf += chunk
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) { // the limit applies per line, not per read
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1)
        if (Buffer.byteLength(line) > MAX_LINE) return tooLong()
        chain = chain.then(() => handleLine(sock, line)).catch((e) => log(`line failed: ${e.message}`))
      }
      if (Buffer.byteLength(buf) > MAX_LINE) tooLong() // unfinished line already over the limit
    })
  })
  server.on('error', (e) => log(`socket server error: ${e.message}; pi -> Claude disabled, pi_send still works`))
  server.listen(tmpPath, () => {
    try {
      fs.chmodSync(tmpPath, 0o600)
      ownInode = fs.statSync(tmpPath).ino
      fs.renameSync(tmpPath, SOCK_PATH)
      log(`listening on ${SOCK_PATH}`)
    } catch (e) {
      log(`could not publish ${SOCK_PATH}: ${e.message}; pi -> Claude disabled, pi_send still works`)
      try { fs.unlinkSync(tmpPath) } catch {}
      ownInode = null
    }
  })
}

const cleanup = () => {
  try { if (ownInode !== null && fs.statSync(SOCK_PATH).ino === ownInode) fs.unlinkSync(SOCK_PATH) } catch {}
  process.exit(0)
}
process.stdin.on('close', cleanup) // Claude Code exited
process.on('SIGTERM', cleanup)
process.on('SIGINT', cleanup)
