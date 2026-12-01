// ================================================
//  VANGUARD MD — Pairing Site v14
//  MD | MAX | QR | QR-MAX
//  QR-MAX: QR capture + creds buffer (no DM)
//
//  REVISION:
//   • Waits for creds.json to be COMPLETE before exposing them.
//     Baileys writes `me.id` early and flips `registered: true`
//     a moment later — clients that consumed the buffer too soon
//     got "half creds" and had to heal them.
//   • Heals `registered: true` in-place if the flag is still
//     false after a grace period. Writes the healed copy back
//     to disk so downstream consumers always see valid creds.
//   • Hard-rejects creds missing me.id (pairing never completed).
//   • Fixed userJid construction (was doing a weird string
//     replace; now clean `phone@s.whatsapp.net`).
// ================================================
const express = require('express')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const QRCode = require('qrcode')
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  delay,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys')
const pino = require('pino')

const app = express()
const PORT = process.env.PORT || 3000

app.set('trust proxy', 1)
app.disable('x-powered-by')
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('X-Frame-Options', 'DENY')
  res.setHeader('Cache-Control', 'no-store')
  next()
})
app.use(express.json({ limit: '10kb' }))
app.use(express.static(path.join(__dirname, 'public')))

// Resolve a WhatsApp Web version from two independent sources.
// WhatsApp may rate-limit sw.js (HTTP 429), so use the WPPConnect
// version registry as a secondary source instead of Baileys' stale
// bundled default (which can be rejected with status 405).
let cachedWhatsAppWebVersion = null

function parseWhatsAppVersion(value) {
  const match = typeof value === 'string' ? value.match(/^2\.3000\.(\d+)(?:-[a-z0-9.]+)?$/i) : null
  if (!match) return null
  const revision = Number(match[1])
  return Number.isSafeInteger(revision) && revision > 0 ? [2, 3000, revision] : null
}

async function fetchCurrentWhatsAppWebVersion() {
  let primaryError = null

  try {
    const response = await fetch('https://web.whatsapp.com/sw.js', {
      headers: {
        'sec-fetch-site': 'none',
        'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`WhatsApp sw.js returned HTTP ${response.status}`)
    const body = await response.text()
    const markerIndex = body.indexOf('client_revision')
    const colonIndex = markerIndex >= 0 ? body.indexOf(':', markerIndex) : -1
    const revisionMatch = colonIndex >= 0 ? body.slice(colonIndex + 1).match(/[0-9]+/) : null
    const revision = revisionMatch?.[0] ? Number(revisionMatch[0]) : NaN
    if (!Number.isSafeInteger(revision) || revision <= 0) throw new Error('Could not parse a valid client_revision from WhatsApp sw.js')
    cachedWhatsAppWebVersion = [2, 3000, revision]
    console.log(`Resolved WhatsApp Web version from sw.js: ${cachedWhatsAppWebVersion.join('.')}`)
    return cachedWhatsAppWebVersion
  } catch (error) {
    primaryError = error
    console.warn(`Primary WhatsApp version lookup failed: ${error.message}`)
  }

  try {
    const response = await fetch('https://raw.githubusercontent.com/wppconnect-team/wa-version/main/versions.json', {
      headers: { 'user-agent': 'VANGUARD-MD-Pairing-Site/1.0' },
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) throw new Error(`WPPConnect version registry returned HTTP ${response.status}`)
    const registry = await response.json()
    const registryVersion = parseWhatsAppVersion(registry?.currentVersion)
    if (!registryVersion) throw new Error('WPPConnect registry did not contain a valid currentVersion')
    cachedWhatsAppWebVersion = registryVersion
    console.log(`Resolved WhatsApp Web version from WPPConnect registry: ${cachedWhatsAppWebVersion.join('.')}`)
    return cachedWhatsAppWebVersion
  } catch (fallbackError) {
    console.warn(`Secondary WhatsApp version lookup failed: ${fallbackError.message}`)
  }

  if (cachedWhatsAppWebVersion) {
    console.warn(`Both version sources failed; reusing last known version ${cachedWhatsAppWebVersion.join('.')}`)
    return cachedWhatsAppWebVersion
  }

  throw new Error(`Unable to resolve a current WhatsApp Web version (primary: ${primaryError?.message || 'unknown'}; registry: unavailable)`)
}

const activeSessions = new Map()
const sseClients = new Map()
const generationRequests = new Map()
const pendingSessions = new Set()
const MAX_ACTIVE_SESSIONS = 20
const GENERATION_LIMIT = 8
const GENERATION_WINDOW_MS = 60 * 1000

function allowGeneration(req, res, next) {
  const ip = req.ip || req.socket.remoteAddress || 'unknown'
  const now = Date.now()
  const entry = generationRequests.get(ip) || { count: 0, resetAt: now + GENERATION_WINDOW_MS }
  if (now >= entry.resetAt) { entry.count = 0; entry.resetAt = now + GENERATION_WINDOW_MS }
  entry.count += 1
  generationRequests.set(ip, entry)
  if (generationRequests.size > 5000) {
    for (const [key, value] of generationRequests) if (now >= value.resetAt) generationRequests.delete(key)
  }
  if (entry.count > GENERATION_LIMIT) return res.status(429).json({ error: 'Too many pairing requests. Please wait one minute and try again.' })
  if (activeSessions.size + pendingSessions.size >= MAX_ACTIVE_SESSIONS) return res.status(503).json({ error: 'Pairing capacity is temporarily full. Please try again later.' })
  next()
}
function newSessionId(prefix) { return `${prefix}-${crypto.randomBytes(32).toString('hex')}` }
function validSessionId(value) { return typeof value === 'string' && /^(pair|pairmax|pairqr|pairqrmax)-[a-f0-9]{64}$/.test(value) }

// ====================== SSE ======================
app.get('/events', (req, res) => {
  const sessionId = req.query.sessionId
  if (!validSessionId(sessionId)) return res.status(400).end()

  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders()

  if (!sseClients.has(sessionId)) sseClients.set(sessionId, [])
  sseClients.get(sessionId).push(res)

  // Replay a result if it was generated just before EventSource connected.
  const existingSession = activeSessions.get(sessionId)
  if (existingSession?.code) {
    res.write(`data: ${JSON.stringify({ code: existingSession.code })}\n\n`)
  } else if (existingSession?.paired) {
    res.write(`data: ${JSON.stringify({ status: 'paired' })}\n\n`)
  }

  const keepAlive = setInterval(() => res.write(': ping\n\n'), 20000)

  req.on('close', () => {
    clearInterval(keepAlive)
    const clients = sseClients.get(sessionId)
    if (clients) {
      const idx = clients.indexOf(res)
      if (idx > -1) clients.splice(idx, 1)
    }
  })
})

function sendToClients(sessionId, data) {
  const clients = sseClients.get(sessionId) || []
  clients.forEach(client => {
    try {
      client.write(`data: ${JSON.stringify(data)}\n\n`)
    } catch (_) {}
  })
}

// ====================== CREATE SESSION ID ======================
function createSessionId(credsPath) {
  if (!fs.existsSync(credsPath)) throw new Error('creds.json not found')
  const credsData = fs.readFileSync(credsPath)
  const base64Creds = credsData.toString('base64')
  return `VANGUARD-MD;;;${base64Creds}`
}

// ====================== QR → data URL ======================
async function renderQrDataUrl(rawQr) {
  return QRCode.toDataURL(rawQr, {
    errorCorrectionLevel: 'M',
    type: 'image/png',
    quality: 0.92,
    margin: 1,
    color: { dark: '#000000', light: '#FFFFFF' }
  })
}

// ====================== MODE HELPERS ======================
const isQrMode    = (mode) => mode === 'qr' || mode === 'qr-max'
const isDmMode    = (mode) => mode === 'md' || mode === 'qr'        // sends session ID via DM
const isCredsMode = (mode) => mode === 'max' || mode === 'qr-max'   // stores creds buffer for polling

// ====================== CREDS COMPLETENESS ======================
// Baileys produces `me.id` early but flips `registered: true` a
// beat later. A creds.json is only safe to export when BOTH are set.
function isCredsComplete(creds) {
  return Boolean(creds && creds.me && creds.me.id && creds.registered === true)
}

function isCredsUsable(creds) {
  // Identity alone is enough for Baileys to connect; `registered`
  // only guards the pair-prompt. If identity exists we can heal.
  return Boolean(creds && creds.me && creds.me.id)
}

// Read + heal creds.json. Returns parsed object or null.
// Writes the healed copy back to disk so future restarts are clean.
async function readAndHealCreds(credsPath, { maxWaitMs = 15000 } = {}) {
  const start = Date.now()
  let last = null

  while (Date.now() - start < maxWaitMs) {
    if (fs.existsSync(credsPath)) {
      try {
        last = JSON.parse(fs.readFileSync(credsPath, 'utf8'))
      } catch (_) { last = null }
    }

    // Fully complete — done immediately
    if (isCredsComplete(last)) return last

    // Identity present but flag missing — wait a bit longer in
    // case Baileys is about to flip it on its own.
    if (isCredsUsable(last) && Date.now() - start > 4000) {
      last.registered = true
      try { fs.writeFileSync(credsPath, JSON.stringify(last, null, 2)) } catch (_) {}
      return last
    }

    await delay(400)
  }

  // Timed out — if we at least have identity, heal and return.
  if (isCredsUsable(last)) {
    last.registered = true
    try { fs.writeFileSync(credsPath, JSON.stringify(last, null, 2)) } catch (_) {}
    return last
  }
  return null
}

// ====================== CORE PAIRING ======================
async function startPairingSession(sessionId, phone, mode, reconnectAttempts = 0) {
  // mode: 'md' | 'max' | 'qr' | 'qr-max'
  const sessionDir = path.join(__dirname, 'sessions', sessionId)
  if (!fs.existsSync(sessionDir)) fs.mkdirSync(sessionDir, { recursive: true })

  const { state, saveCreds } = await useMultiFileAuthState(sessionDir)
  // Resolve the live revision for every new socket rather than pinning
  // a static revision that may already have been rejected by WhatsApp.
  let version
  try {
    version = await fetchCurrentWhatsAppWebVersion()
    console.log(`[${sessionId}] Using WhatsApp Web version ${version.join('.')}`)
  } catch (error) {
    console.error(`[${sessionId}] Could not fetch live WhatsApp Web version: ${error.message}`)
    throw error
  }

  console.log(`[${sessionId}] 🚀 Starting socket (${mode} mode)${phone ? ' +' + phone : ''}`)

  const userJid = phone ? `${phone}@s.whatsapp.net` : null

  const sock = makeWASocket({
    ...(version ? { version } : {}),
    logger: pino({ level: process.env.BAILEYS_LOG_LEVEL || 'info' }),
    printQRInTerminal: false,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, pino({ level: process.env.BAILEYS_LOG_LEVEL || 'info' })),
    },
    // Match the current upstream Baileys macOS Chrome browser profile.
    browser: ['Mac OS', 'Chrome', '14.4.1'],
    markOnlineOnConnect: false,
    defaultQueryTimeoutMs: 60000,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 10000,
    syncFullHistory: false,
  })

  const session = {
    sock,
    phone,
    userJid,
    sessionDir,
    pairingRequested: false,
    paired: false,
    codeGenerated: false,
    reconnectAttempts,
    maxReconnects: 5,
    cleanupTimer: null,
    mode,
    credsReady: false,
    code: null,
    credsBuffer: null,
    qr: null,
    qrDataUrl: null,
    qrVersion: 0,
    reconnecting: false,
  }

  activeSessions.set(sessionId, session)
  pendingSessions.delete(sessionId)

  // Pairing-code generation is started only after Baileys reports
  // that its websocket is connecting. Calling requestPairingCode
  // on a fixed timer can race socket initialization and fail.
  let pairingCodeAttempts = 0
  let pairingCodeInFlight = false
  const requestPairingCode = async () => {
    if (isQrMode(mode) || session.pairingRequested || session.paired ||
        state.creds.registered || pairingCodeInFlight || session.codeGenerated) return
    pairingCodeInFlight = true
    pairingCodeAttempts += 1
    try {
      await delay(2500)
      // Do not ask a replaced/closed socket for a code. Its reconnect
      // handler owns the next attempt and will create a fresh socket.
      if (activeSessions.get(sessionId) !== session || session.paired ||
          state.creds.registered || session.codeGenerated) return
      let code = await sock.requestPairingCode(phone)
      if (!code) throw new Error('WhatsApp returned an empty pairing code')
      code = code.match(/.{1,4}/g)?.join('-') || code
      session.code = code
      session.codeGenerated = true
      session.pairingRequested = true
      console.log(`[${sessionId}] Pairing code generated successfully`)
      sendToClients(sessionId, { code })
    } catch (err) {
      console.error(`[${sessionId}] Pairing-code attempt ${pairingCodeAttempts} failed: ${err?.message || 'unknown error'}`)
      const socketClosed = /connection closed|websocket.*closed/i.test(err?.message || '')
      if (!socketClosed && pairingCodeAttempts < 3 &&
          activeSessions.get(sessionId) === session && !session.paired) {
        pairingCodeInFlight = false
        setTimeout(requestPairingCode, 2000)
        return
      }
      sendToClients(sessionId, { error: 'WhatsApp could not generate a pairing code. Check the number including country code and try again.' })
    } finally {
      if (pairingCodeAttempts >= 3 || session.codeGenerated) pairingCodeInFlight = false
    }
  }

  sock.ev.on('connection.update', async (update) => {
    if (activeSessions.get(sessionId) !== session) return
    const { connection, lastDisconnect, qr } = update

    if (!isQrMode(mode) && connection === 'connecting') {
      requestPairingCode()
    }

    // ── QR capture for qr and qr-max ──
    if (qr && isQrMode(mode)) {
      try {
        session.qr = qr
        session.qrVersion++
        session.qrDataUrl = await renderQrDataUrl(qr)
        console.log(`[${sessionId}] 🎯 QR v${session.qrVersion} rendered`)
        sendToClients(sessionId, {
          qr: session.qrDataUrl,
          qrVersion: session.qrVersion
        })
      } catch (qrErr) {
        console.error(`[${sessionId}] QR render failed:`, qrErr.message)
        sendToClients(sessionId, { error: 'Failed to render QR code' })
      }
    }

    if (connection === 'open') {
      session.paired = true
      sendToClients(sessionId, { status: 'paired' })

      // Resolve user JID for QR-based modes (scanner's account)
      if (!session.userJid && sock.authState?.creds?.me?.id) {
        session.userJid = sock.authState.creds.me.id.split(':')[0] + '@s.whatsapp.net'
        console.log(`[${sessionId}] 👤 QR user JID resolved: ${session.userJid}`)
      }

      console.log(`[${sessionId}] ⏳ Waiting for complete creds.json...`)
      const credsPath = path.join(sessionDir, 'creds.json')

      // ── Wait for + heal creds ──
      const creds = await readAndHealCreds(credsPath, { maxWaitMs: 20000 })

      if (!creds) {
        console.error(`[${sessionId}] ❌ Creds never became usable`)
        sendToClients(sessionId, { error: 'Pairing produced incomplete creds — please retry' })
        // Do NOT cleanup — let the session poller time out naturally
        return
      }

      if (!isCredsComplete(creds)) {
        // Shouldn't happen — readAndHealCreds guarantees this — but
        // if it does, don't ship broken creds downstream.
        console.error(`[${sessionId}] ❌ Creds still incomplete after heal`)
        sendToClients(sessionId, { error: 'Creds healing failed' })
        return
      }

      console.log(`[${sessionId}] ✅ Creds complete (me.id=${creds.me.id}, registered=${creds.registered})`)

      // Always have a fresh on-disk copy for the DM path
      let credsBuffer = null
      try { credsBuffer = fs.readFileSync(credsPath) } catch (_) {}

      if (isDmMode(mode)) {
        // ── md & qr: send session ID via DM ──
        try {
          if (!credsBuffer) throw new Error('creds.json not found')

          const vanguardSessionId = `VANGUARD-MD;;;${credsBuffer.toString('base64')}`
          console.log(`[${sessionId}] ✅ Session ID created (${vanguardSessionId.length} chars)`)

          // For qr, also stash creds buffer for any polling consumers
          if (mode === 'qr') {
            session.credsBuffer = credsBuffer
            session.credsReady = true
          }

          await sock.sendMessage(session.userJid, {
            text: '⏳ *Generating Session ID...*'
          })

          await sock.sendMessage(session.userJid, {
            text: vanguardSessionId
          })

          await sock.sendMessage(session.userJid, {
            text:
              '╔═══━───━━━─═══╗\n' +
              '        ✅SESSION ID\n' +
              '╚═══━───━━━─═══╝\n' +
              '╔═══━───━━━─═══╗\n' +
              ' 》🟢Verified  \n' +
              ' 》🔐Secure \n' +
              ' 》🧑‍💻Base64\n' +
              '╚═══━───━━━─═══╝'
          })

          sendToClients(sessionId, {
            status: 'done',
            message: 'Session ID sent to your WhatsApp!',
            sessionIdLength: vanguardSessionId.length
          })
        } catch (err) {
          console.error(`[${sessionId}] ❌ Error: ${err.message}`)
          sendToClients(sessionId, { error: err.message })
          try {
            if (credsBuffer && session.userJid) {
              await sock.sendMessage(session.userJid, {
                document: credsBuffer,
                mimetype: 'application/json',
                fileName: 'creds.json',
                caption: '⚠️ Fallback: Save to /session folder'
              })
            }
          } catch (_) {}
        }
      } else if (isCredsMode(mode)) {
        // ── max & qr-max: store creds buffer for polling, no DM ──
        try {
          if (credsBuffer) {
            session.credsBuffer = credsBuffer
            session.credsReady = true
            sendToClients(sessionId, { status: 'creds_ready', message: 'Credentials ready for download' })
            console.log(`[${sessionId}] Creds stored in memory (healed)`)
          } else {
            sendToClients(sessionId, { error: 'creds.json not found after pairing' })
          }
        } catch (err) {
          sendToClients(sessionId, { error: 'Failed to read creds.json' })
        }
      }

      const cleanupDelay = isDmMode(mode) ? 10 * 60 * 1000 : 30 * 60 * 1000
      session.cleanupTimer = setTimeout(() => cleanupSession(sessionId), cleanupDelay)
    }

    if (connection === 'close') {
      const status = lastDisconnect?.error?.output?.statusCode
      const disconnectMessage = lastDisconnect?.error?.message || 'unknown'
      console.error(`[${sessionId}] Socket closed: status=${status ?? 'none'} reason=${disconnectMessage}`)

      if (status === DisconnectReason.loggedOut) {
        sendToClients(sessionId, { error: 'Session logged out' })
        cleanupSession(sessionId)
        return
      }

      if (session.paired) return

      if (session.reconnecting) return
      if (session.reconnectAttempts < session.maxReconnects) {
        session.reconnecting = true
        session.reconnectAttempts++
        const waitMs = session.reconnectAttempts * 3000
        sendToClients(sessionId, { status: 'reconnecting', attempt: session.reconnectAttempts })
        await delay(waitMs)
        if (activeSessions.get(sessionId) === session) activeSessions.delete(sessionId)
        try { sock.end() } catch (_) {}
        startPairingSession(sessionId, phone, mode, session.reconnectAttempts).catch(err => {
          console.error(`[${sessionId}] Reconnect failed: ${err?.message || 'unknown error'}`)
          sendToClients(sessionId, { error: 'WhatsApp connection could not be restored. Please start a new pairing request.' })
          cleanupSession(sessionId)
        })
      } else {
        sendToClients(sessionId, { error: 'Max retries reached' })
        cleanupSession(sessionId)
      }
    }
  })

  sock.ev.on('creds.update', saveCreds)

  if (!session.cleanupTimer) {
    session.cleanupTimer = setTimeout(() => {
      if (!session.paired) {
        sendToClients(sessionId, { error: 'Timed out' })
        cleanupSession(sessionId)
      }
    }, 240000)
  }
}

// ====================== ENDPOINTS ======================

// MD mode
app.post('/generate', allowGeneration, async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '')
  if (phone.length < 9 || phone.length > 15) return res.status(400).json({ error: 'Invalid phone number. Use 9 to 15 digits with country code.' })
  const sessionId = newSessionId('pair')
  pendingSessions.add(sessionId)
  res.json({ success: true, sessionId })
  startPairingSession(sessionId, phone, 'md').catch(err => {
    pendingSessions.delete(sessionId)
    sendToClients(sessionId, { error: 'Internal error' })
    cleanupSession(sessionId)
  })
})

// MAX mode
app.post('/generate-max', allowGeneration, async (req, res) => {
  const phone = String(req.body?.phone || '').replace(/[^0-9]/g, '')
  if (phone.length < 9 || phone.length > 15) return res.status(400).json({ error: 'Invalid phone number. Use 9 to 15 digits with country code.' })
  const sessionId = newSessionId('pairmax')
  pendingSessions.add(sessionId)
  res.json({ success: true, sessionId })
  startPairingSession(sessionId, phone, 'max').catch(err => {
    pendingSessions.delete(sessionId)
    sendToClients(sessionId, { error: 'Internal error' })
    cleanupSession(sessionId)
  })
})

// QR mode (standalone — sends session ID via DM)
app.post('/generate-qr', allowGeneration, async (req, res) => {
  const sessionId = newSessionId('pairqr')
  pendingSessions.add(sessionId)
  res.json({ success: true, sessionId })
  startPairingSession(sessionId, null, 'qr').catch(err => {
    pendingSessions.delete(sessionId)
    sendToClients(sessionId, { error: 'Internal error' })
    cleanupSession(sessionId)
  })
})

// QR-MAX mode (dashboard — no DM, creds buffer only)
app.post('/generate-qr-max', allowGeneration, async (req, res) => {
  const sessionId = newSessionId('pairqrmax')
  pendingSessions.add(sessionId)
  res.json({ success: true, sessionId })
  startPairingSession(sessionId, null, 'qr-max').catch(err => {
    pendingSessions.delete(sessionId)
    sendToClients(sessionId, { error: 'Internal error' })
    cleanupSession(sessionId)
  })
})

// Pairing code polling
app.get('/getcode/:sessionId', (req, res) => {
  if (!validSessionId(req.params.sessionId)) return res.status(404).json({ error: 'Session not found' })
  const session = activeSessions.get(req.params.sessionId)
  if (!session) return res.status(404).json({ error: 'Session not found' })

  if (session.code) {
    return res.json({ code: session.code })
  }
  if (session.paired) {
    return res.json({ status: 'already_paired' })
  }
  return res.status(202).json({ code: null })
})

// QR polling — accepts qr and qr-max
app.get('/getqr/:sessionId', (req, res) => {
  if (!validSessionId(req.params.sessionId)) return res.status(404).json({ error: 'Session not found' })
  const session = activeSessions.get(req.params.sessionId)
  if (!session) return res.status(404).json({ error: 'Session not found' })
  if (!isQrMode(session.mode)) return res.status(400).json({ error: 'Not a QR session' })

  if (session.qrDataUrl) {
    return res.json({
      qr: session.qrDataUrl,
      qrVersion: session.qrVersion
    })
  }
  if (session.paired) {
    return res.json({ status: 'already_paired' })
  }
  return res.status(202).json({ qr: null })
})

// Credentials polling — accepts max and qr-max
app.get('/getcreds/:sessionId', (req, res) => {
  if (!validSessionId(req.params.sessionId)) return res.status(404).json({ error: 'Session not found' })
  const session = activeSessions.get(req.params.sessionId)
  if (!session) return res.status(404).json({ error: 'Session not found' })
  if (!isCredsMode(session.mode)) {
    return res.status(400).json({ error: 'Not a MAX/QR-MAX session' })
  }

  // Only hand out creds once they've been validated as complete.
  // If paired but creds not yet ready, tell the client to keep
  // polling — never ship a partial buffer.
  if (session.credsReady && session.credsBuffer) {
    const base64Creds = session.credsBuffer.toString('base64')
    return res.json({ success: true, creds: base64Creds })
  }
  if (session.paired) {
    return res.status(202).json({ status: 'preparing_creds' })
  }
  return res.status(202).json({ status: 'generating' })
})

// ====================== CLEANUP ======================
function cleanupSession(sessionId) {
  pendingSessions.delete(sessionId)
  const session = activeSessions.get(sessionId)
  if (session) {
    if (session.cleanupTimer) clearTimeout(session.cleanupTimer)
    try { session.sock.end() } catch (_) {}
    try { fs.rmSync(session.sessionDir, { recursive: true, force: true }) } catch (_) {}
    activeSessions.delete(sessionId)
  }
  sseClients.delete(sessionId)
}

app.get('/health', (_req, res) => res.status(200).json({ status: 'ok' }))

const server = app.listen(PORT, () => {
  console.log(`🚀 VANGUARD MD Pairing Site v14 LIVE → http://localhost:${PORT}`)
  console.log(`👑 MD: /generate | MAX: /generate-max`)
  console.log(`👑 QR: /generate-qr | QR-MAX: /generate-qr-max`)
})
process.on('SIGTERM', () => {
  server.close(() => {
    for (const sessionId of activeSessions.keys()) cleanupSession(sessionId)
    process.exit(0)
  })
})
