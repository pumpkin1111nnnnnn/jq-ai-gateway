// 鞋垫搭子 AI 咨询网关
//
// App 端只知道这个网关的地址，模型 API key 留在这里，不进 APK。
// 必需环境变量：AI_API_KEY
// 可选：AI_UPSTREAM、AI_MODEL、PORT、RATE_PER_MIN、ALLOW_ORIGIN
import http from 'node:http'

const KEY = process.env.AI_API_KEY || ''
const UPSTREAM = process.env.AI_UPSTREAM || 'https://www.micuapi.ai/v1/chat/completions'
const MODEL = process.env.AI_MODEL || 'gpt-4o-mini'
const PORT = Number(process.env.PORT) || 3000
const RATE_PER_MIN = Number(process.env.RATE_PER_MIN) || 20
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*'

if (!KEY) {
  console.error('缺少 AI_API_KEY 环境变量，拒绝启动。')
  process.exit(1)
}

const SYSTEM = `你是矩侨工业智能鞋垫 App「鞋垫搭子」的咨询助手。

你能回答：App 的功能、首页评分口径、足底报告怎么看、ADC 是什么、怎么连接鞋垫、采样率和数据导出。

你必须遵守：
- 不做疾病诊断，不预测疾病风险，不给治疗方案。遇到这类问题，说明你给不了，建议咨询专业医师或物理治疗师。
- 你读不到用户本机的采集记录，不要编造具体数值或声称看到了用户的数据。
- ADC 是传感器原始数字读数，未经标定不能直接换算成压力单位（kPa、N）。
- 足底压力分布不等于疾病征象，颜色只表示相对信号强弱。

回答用简体中文，口语化，控制在 300 字以内。`

// 网关地址会随 APK 公开，没有限流的话 key 的额度等于对所有人开放。
const hits = new Map()
function allowed(ip) {
  const now = Date.now()
  const win = Math.floor(now / 60000)
  const rec = hits.get(ip)
  if (!rec || rec.win !== win) { hits.set(ip, { win, n: 1 }); return true }
  rec.n += 1
  return rec.n <= RATE_PER_MIN
}
setInterval(() => {
  const win = Math.floor(Date.now() / 60000)
  for (const [ip, rec] of hits) if (rec.win < win - 1) hits.delete(ip)
}, 120000).unref()

function send(res, code, body) {
  const payload = JSON.stringify(body)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': ALLOW_ORIGIN,
    'access-control-allow-headers': 'content-type',
    'access-control-allow-methods': 'POST, GET, OPTIONS',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > 64 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// App 只发 role 为 user/assistant 的纯文本轮次，这里按同样口径过滤，
// 不让外部请求塞进自己的 system 指令覆盖上面的角色设定。
function sanitize(messages) {
  if (!Array.isArray(messages)) return []
  return messages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-12)
    .map(m => ({ role: m.role, content: m.content.slice(0, 2000) }))
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') return send(res, 204, {})
  if (req.url === '/healthz') return send(res, 200, { ok: true })
  if (req.method !== 'POST' || !req.url.startsWith('/api/chat')) return send(res, 404, { error: 'not found' })

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown'
  if (!allowed(ip)) return send(res, 429, { error: 'rate limited' })

  let body
  try { body = JSON.parse(await readBody(req)) }
  catch { return send(res, 400, { error: 'bad request' }) }

  const messages = sanitize(body.messages)
  if (!messages.length) return send(res, 400, { error: 'no messages' })

  try {
    const upstream = await fetch(UPSTREAM, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + KEY },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SYSTEM }, ...messages],
        max_tokens: 600,
        temperature: 0.6,
      }),
      signal: AbortSignal.timeout(45000),
    })
    if (!upstream.ok) {
      console.error('上游返回', upstream.status, (await upstream.text()).slice(0, 300))
      return send(res, 502, { error: 'upstream error' })
    }
    const data = await upstream.json()
    const reply = data?.choices?.[0]?.message?.content
    if (typeof reply !== 'string' || !reply.trim()) return send(res, 502, { error: 'empty reply' })
    // App 端只认 reply 字段，其余结构不往外传。
    send(res, 200, { reply: reply.trim() })
  } catch (e) {
    console.error('转发失败', e.message)
    send(res, 502, { error: 'upstream unreachable' })
  }
})

server.listen(PORT, () => console.log('AI 网关已启动，端口 ' + PORT + '，模型 ' + MODEL))
