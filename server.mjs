// Critique Quest server — zero dependencies, Node 20+.
// ponytail: single in-memory session, restart wipes the board. Add SQLite when persistence matters.
import http from 'node:http'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const KEY = (process.env.OPENAI_API_KEY || '').trim()
const PORT = process.env.PORT || 4321

const initial = () => ({
  stage: 'upload', // upload -> generating -> critique -> summarizing -> challenges -> vote -> done
  original: null,
  mockup: null,
  mockupIsFallback: false,
  comments: [],   // {id, author, text, x, y}  x/y = % on mockup image
  challenges: [], // strings
  solutions: [],  // {id, author, text, votes: [author]}
  winner: null,   // solution id
  error: null,
  rev: 0,
})
let state = initial()
const bump = () => { state.rev++ }
const id = () => crypto.randomBytes(5).toString('hex')

// Original stays hidden until the reveal.
const publicState = () => ({
  ...state,
  original: ['vote', 'done'].includes(state.stage) ? state.original : null,
})

async function generateMockup() {
  state.stage = 'generating'; state.error = null; bump()
  try {
    if (!KEY) throw new Error('no-key')
    const [meta, b64] = state.original.split(',')
    const mime = (meta.match(/data:(.*?);/) || [])[1] || 'image/png'
    const fd = new FormData()
    fd.append('model', 'gpt-image-1')
    fd.append('image', new Blob([Buffer.from(b64, 'base64')], { type: mime }), mime.includes('png') ? 'ui.png' : 'ui.jpg')
    fd.append('prompt', 'Redesign this user interface as an alternative product concept. Keep the same content, sections and purpose, but change the visual design: different color palette, typography, spacing and component styling. Output a clean, realistic, high-fidelity software screenshot — no sketchiness, no hand-drawn style.')
    fd.append('size', '1024x1024')
    fd.append('quality', 'low')
    const r = await fetch('https://api.openai.com/v1/images/edits', {
      method: 'POST', headers: { Authorization: `Bearer ${KEY}` }, body: fd,
    })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error?.message || r.statusText)
    state.mockup = 'data:image/png;base64,' + j.data[0].b64_json
    state.mockupIsFallback = false
  } catch (e) {
    // ponytail: no key or API failure -> use the original with a client-side sketch filter so the session never stalls
    state.mockup = state.original
    state.mockupIsFallback = true
    if (String(e.message) !== 'no-key') state.error = 'OpenAI image error: ' + e.message
  }
  state.stage = 'critique'; bump()
}

async function rewrite(c) {
  try {
    if (!KEY) throw new Error('no-key')
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You rewrite blunt design critique comments to be playful, kind and constructive while keeping the author\'s core point intact. Reply with ONLY the rewritten comment, under 25 words.' },
          { role: 'user', content: c.text },
        ],
        temperature: 0.8,
      }),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error?.message || r.statusText)
    c.filtered = j.choices[0].message.content.trim().replace(/^["']|["']$/g, '')
  } catch {
    c.filtered = c.text // ponytail: rewrite failed -> raw doubles as filtered
  }
  bump()
}

async function summarize() {
  state.stage = 'summarizing'; state.error = null; bump()
  const list = state.comments.map(c => `- ${c.author}: ${c.text}`).join('\n')
  try {
    if (!KEY) throw new Error('no-key')
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        messages: [
          { role: 'system', content: 'You facilitate design critique workshops. Given icebreaker comments a team left on a mockup, distill them into 3-5 core design challenges phrased as short "How might we..." statements. Reply ONLY with a JSON array of strings, no markdown.' },
          { role: 'user', content: list || '(no comments left)' },
        ],
        temperature: 0.7,
      }),
    })
    const j = await r.json()
    if (!r.ok) throw new Error(j.error?.message || r.statusText)
    const txt = j.choices[0].message.content.replace(/```(json)?/g, '').trim()
    const arr = JSON.parse(txt)
    if (!Array.isArray(arr) || !arr.length) throw new Error('bad summary shape')
    state.challenges = arr.map(String).slice(0, 5)
  } catch (e) {
    // ponytail: naive fallback — one challenge per comment theme, capped at 4
    state.challenges = state.comments.slice(0, 4).map(c => `How might we address: “${c.text}”?`)
    if (!state.challenges.length) state.challenges = ['How might we make the first impression clearer?']
    if (String(e.message) !== 'no-key') state.error = 'OpenAI summary error: ' + e.message
  }
  state.stage = 'challenges'; bump()
}

const routes = {
  'GET /api/state': () => publicState(),
  'POST /api/upload': (b) => {
    if (!b.image?.startsWith('data:image/')) throw new Error('image required')
    state.original = b.image
    generateMockup() // async, clients see it land via polling
    return { ok: true }
  },
  'POST /api/comment': (b) => {
    if (!b.text?.trim()) throw new Error('text required')
    const c = { id: id(), author: b.author || 'anon', text: b.text.trim(), filtered: null, x: +b.x || 50, y: +b.y || 50 }
    state.comments.push(c)
    rewrite(c) // async, filtered version lands via polling
    bump(); return { ok: true }
  },
  'POST /api/summarize': () => { summarize(); return { ok: true } },
  'POST /api/advance': (b) => {
    if (!['critique', 'vote', 'done'].includes(b.to)) throw new Error('bad stage')
    state.stage = b.to; bump(); return { ok: true }
  },
  'POST /api/solution': (b) => {
    if (!b.text?.trim()) throw new Error('text required')
    state.solutions.push({ id: id(), author: b.author || 'anon', text: b.text.trim(), votes: [] })
    bump(); return { ok: true }
  },
  'POST /api/vote': (b) => {
    const s = state.solutions.find(s => s.id === b.id)
    if (!s) throw new Error('no such solution')
    const who = b.author || 'anon'
    s.votes = s.votes.includes(who) ? s.votes.filter(v => v !== who) : [...s.votes, who]
    bump(); return { ok: true }
  },
  'POST /api/winner': () => {
    const top = [...state.solutions].sort((a, b) => b.votes.length - a.votes.length)[0]
    if (!top) throw new Error('no solutions yet')
    state.winner = top.id; state.stage = 'done'; bump(); return { ok: true }
  },
  'POST /api/reset': () => { state = initial(); return { ok: true } },
}

const html = readFileSync(path.join(__dirname, 'public/index.html'))

http.createServer(async (req, res) => {
  const route = routes[`${req.method} ${req.url}`]
  if (!route) {
    res.writeHead(200, { 'content-type': 'text/html' }).end(html)
    return
  }
  try {
    let body = {}
    if (req.method === 'POST') {
      const chunks = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > 30e6) throw new Error('payload too large')
        chunks.push(c)
      }
      body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(route(body)))
  } catch (e) {
    res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: String(e.message) }))
  }
}).listen(PORT, () => {
  console.log(`Critique Quest → http://localhost:${PORT}  (OpenAI key ${KEY ? 'loaded' : 'MISSING — running in sketch-filter fallback mode'})`)
})
