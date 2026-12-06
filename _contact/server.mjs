// Contact form endpoint: POST /api/contact {name, email, message, company} -> one email to me via Resend.
// No dependencies (Node 22). Runs next to the nginx proxy in the Coolify `phuong-portfolio` service.
// Env: RESEND_API_KEY (required), CONTACT_TO, CONTACT_FROM, ALLOWED_ORIGINS (comma list), PORT.
import http from 'node:http'

const MAX_BODY = 10_000 // bytes
const LIMITS = { name: [1, 100], email: [3, 200], message: [10, 5000] }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PER_IP = [{ max: 3, ms: 10 * 60_000 }, { max: 10, ms: 24 * 3600_000 }]
const GLOBAL_PER_DAY = 100

export function config(env = process.env) {
  return {
    apiKey: env.RESEND_API_KEY || '',
    to: env.CONTACT_TO || 'phuongnh2498@gmail.com',
    from: env.CONTACT_FROM || 'Portfolio <onboarding@resend.dev>',
    origins: (env.ALLOWED_ORIGINS || 'https://portfolio.phuong.io,https://phuongnh2498.github.io')
      .split(',').map((s) => s.trim()).filter(Boolean),
  }
}

// ---------- validation ----------
export function validate(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid' }
  const out = {}
  for (const [k, [min, max]] of Object.entries(LIMITS)) {
    const v = typeof body[k] === 'string' ? body[k].trim() : ''
    if (v.length < min || v.length > max) return { error: `invalid ${k}` }
    out[k] = v
  }
  if (!EMAIL_RE.test(out.email) || /[\r\n]/.test(out.email)) return { error: 'invalid email' }
  // Name goes into the subject line: no line breaks or control characters.
  out.name = out.name.replace(/[\u0000-\u001f\u007f]+/g, ' ')
  out.bot = typeof body.company === 'string' && body.company.trim() !== ''
  return { data: out }
}

// ---------- rate limiting (in memory; one container, resets on restart) ----------
export function createLimiter(now = () => Date.now()) {
  const hits = new Map() // ip -> timestamps
  let day = { start: now(), count: 0 }
  return {
    allow(ip) {
      const t = now()
      if (t - day.start > 24 * 3600_000) day = { start: t, count: 0 }
      if (day.count >= GLOBAL_PER_DAY) return false
      const list = (hits.get(ip) || []).filter((x) => t - x < PER_IP[1].ms)
      for (const { max, ms } of PER_IP) if (list.filter((x) => t - x < ms).length >= max) return false
      list.push(t)
      hits.set(ip, list)
      day.count++
      if (hits.size > 10_000) hits.clear() // memory guard
      return true
    },
  }
}

// ---------- sending ----------
export async function sendMail(cfg, { name, email, message }, fetchImpl = fetch) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10_000)
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${cfg.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: cfg.from,
        to: [cfg.to],
        reply_to: email,
        subject: `Portfolio: message from ${name}`,
        text: `${message}\n\n— ${name} <${email}>`,
      }),
      signal: ctrl.signal,
    })
    if (!res.ok) throw new Error(`resend ${res.status}: ${(await res.text()).slice(0, 300)}`)
  } finally {
    clearTimeout(timer)
  }
}

// ---------- HTTP ----------
function clientIp(req) {
  // Cloudflare sets CF-Connecting-IP; nginx passes it through.
  return String(req.headers['cf-connecting-ip'] || req.headers['x-real-ip'] || req.socket.remoteAddress || '?')
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy() }
      else chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

export function createHandler({ cfg = config(), limiter = createLimiter(), send = sendMail, log = console } = {}) {
  return async function handle(req, res) {
    const origin = req.headers.origin
    const allowed = origin && cfg.origins.includes(origin)
    const reply = (status, body) => {
      const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      if (allowed) Object.assign(headers, { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' })
      res.writeHead(status, headers)
      res.end(JSON.stringify(body))
    }

    if (req.url === '/health') return reply(200, { ok: true })
    if (req.url !== '/api/contact') return reply(404, { error: 'not found' })
    if (req.method === 'OPTIONS') {
      if (!allowed) return reply(403, { error: 'forbidden' })
      res.writeHead(204, {
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Max-Age': '86400',
        Vary: 'Origin',
      })
      return res.end()
    }
    if (req.method !== 'POST') return reply(405, { error: 'method not allowed' })
    if (!allowed) return reply(403, { error: 'forbidden' })
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return reply(415, { error: 'json only' })
    if (Number(req.headers['content-length'] || 0) > MAX_BODY) return reply(413, { error: 'too large' })

    let body
    try {
      body = JSON.parse(await readBody(req))
    } catch (e) {
      return reply(e.status || 400, { error: e.status ? 'too large' : 'bad json' })
    }
    const { data, error } = validate(body)
    if (error) return reply(400, { error })
    if (data.bot) return reply(200, { ok: true }) // pretend success, send nothing

    const ip = clientIp(req)
    if (!limiter.allow(ip)) return reply(429, { error: 'too many messages' })
    if (!cfg.apiKey) { log.error('contact: RESEND_API_KEY missing'); return reply(503, { error: 'unavailable' }) }

    try {
      await send(cfg, data)
      log.info(`contact: sent from ${ip}`)
      return reply(200, { ok: true })
    } catch (e) {
      log.error(`contact: send failed from ${ip}: ${e.message}`)
      return reply(502, { error: 'send failed' })
    }
  }
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const cfg = config()
  if (!cfg.apiKey) console.error('contact: RESEND_API_KEY is not set; requests will get 503')
  const server = http.createServer(createHandler({ cfg }))
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  server.listen(Number(process.env.PORT || 8080), () => console.log(`contact: listening on ${server.address().port}`))
}
