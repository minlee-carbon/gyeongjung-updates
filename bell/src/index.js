/* 경중일기 새 기록 알림.
   5분마다 이미 공개된 기록 목록을 읽어, 처음 보는 영상 기록이 있을 때만 알린다. 앱이 '올렸다'고 말한 것이 아니라 독자에게 실제로 보이는 것을 기준으로 한다.
   바깥에서 알림을 보내라고 시킬 수 있는 길은 없다. 구독 주소와 열쇠는 이 안에만 있고, 누가 언제 보았는지는 적지 않는다. */
import { DurableObject } from 'cloudflare:workers'
import { buildPushPayload } from '@block65/webcrypto-web-push'

const MAX = 500, BATCH = 35, GAP = 60 * 60e3, FRESH = 7 * 86400e3, TRIES = 5
const b64 = b => btoa(String.fromCharCode(...new Uint8Array(b))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
const hash = async t => b64(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t))).slice(0, 32)
const say = (o, status = 200) => Response.json(o, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } })
/** 실제 알림 회사의 주소로만 보낸다. 엉뚱한 서버를 부르게 만드는 구독은 받지 않는다. */
const HOSTS = [/^fcm\.googleapis\.com$/, /^([a-z0-9-]+\.)*push\.apple\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^([a-z0-9-]+\.)+notify\.windows\.com$/]
export function clean(s) {
  try {
    const u = new URL(s?.endpoint), k = s.keys
    if (u.protocol !== 'https:' || u.port || u.username || s.endpoint.length > 1000 || !HOSTS.some(r => r.test(u.hostname))) return null
    if (!/^[A-Za-z0-9_-]{87}=?$/.test(k?.p256dh) || !/^[A-Za-z0-9_-]{22}={0,2}$/.test(k?.auth)) return null
    return { endpoint: u.href, expirationTime: null, keys: { p256dh: k.p256dh, auth: k.auth } }
  } catch { return null }
}

export class Bell extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.sql = ctx.storage.sql; this.hits = []
    this.sql.exec(`CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS sub(id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'each', tested INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS rec(id TEXT PRIMARY KEY, at INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS out(n INTEGER PRIMARY KEY AUTOINCREMENT, sub TEXT NOT NULL, msg TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`)
  }
  get(k) { return this.sql.exec('SELECT v FROM kv WHERE k=?', k).toArray()[0]?.v ?? null }
  set(k, v) { this.sql.exec('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v', k, String(v)) }
  /** 알림을 보내는 서버임을 증명하는 열쇠. 처음 한 번 만들고 바꾸지 않는다. 바꾸면 모든 구독이 끊긴다. */
  async keys() {
    if (this.pair) return this.pair
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.get('key')) { const p = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']); this.set('key', JSON.stringify({ publicKey: b64(await crypto.subtle.exportKey('raw', p.publicKey)), privateKey: (await crypto.subtle.exportKey('jwk', p.privateKey)).d })) }
      return this.pair = { subject: this.env.OPEN, ...JSON.parse(this.get('key')) }
    })
  }
  busy() { const t = Date.now(); this.hits = this.hits.filter(x => t - x < 60e3); this.hits.push(t); return this.hits.length > 60 }
  async publicKey() { return (await this.keys()).publicKey }
  async on(s) {
    if (this.busy()) return 429; const v = clean(s); if (!v) return 400; const id = await hash(v.endpoint)
    const had = this.sql.exec('SELECT 1 FROM sub WHERE id=?', id).toArray().length; if (!had && this.sql.exec('SELECT count(*) n FROM sub').one().n >= MAX) return 503
    this.sql.exec("INSERT INTO sub(id,data,at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data", id, JSON.stringify(v), Date.now()); return 200
  }
  async off(e) { if (this.busy()) return 429; if (typeof e !== 'string') return 400; const id = await hash(e); this.drop(id); return 200 }
  async has(e) { return typeof e === 'string' && this.sql.exec('SELECT 1 FROM sub WHERE id=?', await hash(e)).toArray().length > 0 }
  drop(id) { this.sql.exec('DELETE FROM sub WHERE id=?', id); this.sql.exec('DELETE FROM out WHERE sub=?', id) }
  /** 시험 알림. 자기 구독 주소를 아는 기기만, 그 기기에만 보낼 수 있다. */
  async test(e) {
    if (this.busy()) return 429; if (typeof e !== 'string') return 400; const r = this.sql.exec('SELECT id,data,tested FROM sub WHERE id=?', await hash(e)).toArray()[0]; if (!r) return 404
    if (Date.now() - r.tested < 20e3) return 429; this.sql.exec('UPDATE sub SET tested=? WHERE id=?', Date.now(), r.id)
    const c = await this.send(r.data, { body: '알림이 잘 도착했습니다. 새 기록이 올라오면 이렇게 알려 드립니다.', url: '/#/', tag: 'test' }); if (c === 404 || c === 410) this.drop(r.id); return c >= 200 && c < 300 ? 200 : 502
  }
  async send(data, msg) {
    const s = JSON.parse(data); if (!clean(s)) return 410
    try { const p = await buildPushPayload({ data: JSON.stringify({ title: '경중일기', ...msg }), options: { ttl: 3 * 86400, urgency: 'high' } }, s, await this.keys()); const r = await fetch(s.endpoint, { ...p, redirect: 'manual' }); await r.body?.cancel(); return r.status } catch { return 0 }
  }
  /** 공개된 목록을 읽어 새 영상 기록을 찾고, 보낼 것을 만든다 */
  async look(now = Date.now()) {
    const r = await fetch(`${this.env.FROM}/data/list.json`, { cf: { cacheTtl: 0 }, headers: { 'cache-control': 'no-cache' } }); if (!r.ok) return; const l = await r.json(); if (!Array.isArray(l?.recs)) return
    const known = new Map(this.sql.exec('SELECT id,state FROM rec').toArray().map(x => [x.id, x.state])), mark = (id, state) => this.sql.exec('INSERT INTO rec(id,at,state) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state', id, now, state)
    // 처음 켜졌을 때 이미 공개되어 있던 기록은 알리지 않는다
    if (!this.get('began')) { for (const x of l.recs) mark(x.id, 'old'); this.set('began', now); return }
    const seen = new Set(l.recs.map(x => x.id)); for (const [id, st] of known) if (st === 'wait' && !seen.has(id)) mark(id, 'gone') // 알리기 전에 철회했다
    const fresh = l.recs.filter(x => typeof x.id === 'string' && /^[\w-]{1,64}$/.test(x.id) && (!known.has(x.id) || known.get(x.id) === 'wait' || known.get(x.id) === 'gone')), years = new Map(); let ready = []
    for (const x of fresh.slice(0, 30)) {
      if (x.pre) { mark(x.id, 'old'); continue } // 정식 시작 이전 기록은 나중에 공개해도 알리지 않는다
      const y = String(x.first || x.date).slice(0, 10); if (now - Date.parse(y + 'T00:00:00+09:00') > FRESH) { mark(x.id, 'old'); continue } // 예전에 공개했던 것을 한꺼번에 되살린 경우
      const k = String(x.date).slice(0, 4); if (!/^\d{4}$/.test(k)) continue; if (!years.has(k)) years.set(k, await fetch(`${this.env.FROM}/data/${k}.json`, { cf: { cacheTtl: 0 } }).then(r => r.ok ? r.json() : null, () => null))
      const d = years.get(k)?.[x.id]; if (!d) continue; if (!d.tube) { mark(x.id, 'text'); continue } // 글만 공개한 기록은 알리지 않는다
      mark(x.id, 'wait'); ready.push(x)
    }
    if (!ready.length || now - Number(this.get('last') || 0) < GAP) return // 잇달아 공개하면 한 시간 동안 모아 한 번에 알린다
    // 언제나 영상 하나를 가리킨다. 여러 개면 가장 최근에 찍은 것으로. 알림마다 이름이 달라 예전 알림을 눌러도 그 영상으로 간다
    ready.sort((a, b) => (b.at || Date.parse(b.date)) - (a.at || Date.parse(a.date))); const id = ready[0].id
    const msg = JSON.stringify({ body: ready.length === 1 ? '새로운 영상 기록이 올라왔습니다.' : `새로운 영상 기록 ${ready.length}개가 올라왔습니다.`, url: `/#/r/${id}`, id, tag: 'r-' + id })
    // 보냈다는 표시와 보낼 목록을 한 번에 적는다. 도중에 멈춰도 두 번 보내지 않는다
    this.ctx.storage.transactionSync(() => { for (const x of ready) mark(x.id, 'sent'); this.sql.exec("INSERT INTO out(sub,msg,at) SELECT id,?,? FROM sub WHERE mode='each'", msg, now); this.set('last', now) })
  }
  async flush(now = Date.now()) {
    this.sql.exec('DELETE FROM out WHERE at<? OR tries>=?', now - 86400e3, TRIES)
    for (const o of this.sql.exec('SELECT o.n,o.sub,o.msg,s.data FROM out o JOIN sub s ON s.id=o.sub ORDER BY o.tries,o.n LIMIT ?', BATCH).toArray()) {
      this.sql.exec('UPDATE out SET tries=tries+1 WHERE n=?', o.n); const c = await this.send(o.data, JSON.parse(o.msg))
      if (c === 404 || c === 410) this.drop(o.sub); else if (c >= 200 && c < 300 || c === 400 || c === 413) this.sql.exec('DELETE FROM out WHERE n=?', o.n)
    }
  }
  async tick() { if (this.on_) return; this.on_ = true; try { try { await this.look() } catch (e) { console.log('목록을 읽지 못함', e?.name) } await this.flush() } finally { this.on_ = false } }
}

const bell = env => env.BELL.get(env.BELL.idFromName('one'))
export default {
  async scheduled(_, env, ctx) { ctx.waitUntil(bell(env).tick()) },
  async fetch(req, env) {
    const p = new URL(req.url).pathname, b = bell(env)
    if (req.method === 'GET' && p === '/push/key') return say({ key: await b.publicKey() })
    if (req.method !== 'POST' || !/^\/push\/(on|off|has|test)$/.test(p)) return say({ error: '없는 주소입니다.' }, 404)
    if (req.headers.get('origin') !== env.OPEN) return say({ error: '경중일기에서만 쓸 수 있습니다.' }, 403)
    const t = await req.text(); if (t.length > 3000) return say({ error: '너무 깁니다.' }, 413); let o; try { o = JSON.parse(t) } catch { return say({ error: '알 수 없는 요청입니다.' }, 400) }
    if (p === '/push/has') return say({ on: await b.has(o?.endpoint) })
    const c = p === '/push/on' ? await b.on(o) : p === '/push/off' ? await b.off(o?.endpoint) : await b.test(o?.endpoint); return say({ ok: c === 200 }, c)
  }
}
