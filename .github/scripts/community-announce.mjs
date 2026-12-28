#!/usr/bin/env node
// Post a one-way release announcement to public customer channels:
//   - Telegram community (t.me/tikmatrix_chat) when BOT_TOKEN is set
//   - Discord announcements webhook when DISCORD_RELEASE_WEBHOOK_URL is set
//
// This is the customer-facing counterpart of the team notification each build
// workflow sends: it says what changed and what users have to do, and leaves out
// everything internal — run links, branches, git tags and script version labels.
// The workflows call it only after every build job succeeded.
//
//   KIND=client  VERSION=3.2.2  APP=All|TikMatrix|TikMatrix Pro|IgMatrix
//                PLATFORMS=all|windows|macos|linux  GRAY_PERCENTAGE=0-100  NOTES=...
//   KIND=videomagic  VERSION=2.0.0  PLATFORMS=all|windows|macos|linux  GRAY_PERCENTAGE=0-100  NOTES=...
//   KIND=script      VERSION=3.0.0.<label>  PLATFORMS=...  NOTES=...
//   KIND=ios-script  VERSION=3.5.1.<label>  MIN_HOST_VERSION=3.5.1  NOTES=...
//   KIND=apk         VERSION=0.1.6  NOTES=...
//
//   CHANGELOG_TOKEN             CI credential for the release archive
//   CHANGELOG_ONLY=1            Retry only the web write (PUBLISHED_AT in ISO UTC)
//   BOT_TOKEN                   Telegram bot token (admin of the group)
//   CHAT_ID                     Telegram chat ID (defaults to @tikmatrix_chat)
//   DISCORD_RELEASE_WEBHOOK_URL Optional Discord incoming webhook URL (skipped if unset)
//   ANNOUNCE_TIMEOUT_MS         Optional request timeout in ms (defaults to 15000)
//   DRY_RUN=1                   Print formatted previews without sending
//
// Zero dependencies; needs Node 18+ for fetch and AbortSignal.timeout.

import { releaseRecord, publishRecord } from './changelog.mjs'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SITE = 'https://tikmatrix.com'
const BRANDS = {
  TikMatrix: '/Download-TikMatrix',
  'TikMatrix Pro': '/Download-TikMatrix-Pro',
  IgMatrix: '/Download-IgMatrix',
}
const PLATFORM_NAMES = { windows: 'Windows', macos: 'macOS', linux: 'Linux' }

// Telegram rejects messages above 4096 characters; keep room for the rest.
const MAX_NOTES_TELEGRAM = 3000
const TELEGRAM_CAPTION_MAX = 1024
const MAX_VIDEO_BYTES = 25 * 1024 * 1024
const VIDEO_UPLOAD_MIN_TIMEOUT_MS = 60000
// Discord embed description max is 4096 chars; keep room for header/links/footer.
const MAX_NOTES_DISCORD = 2800
const DISCORD_TITLE_MAX = 256
const DISCORD_DESC_MAX = 4096
const DEFAULT_TIMEOUT_MS = 15000
const ALLOWED_DISCORD_HOSTS = new Set([
  'discord.com',
  'discordapp.com',
  'ptb.discord.com',
  'canary.discord.com',
])
const EMBED_COLORS = {
  client: 0x4f46e5,
  browser: 0x6366f1,
  videomagic: 0x9333ea,
  script: 0x0ea5e9,
  'ios-script': 0x0ea5e9,
  apk: 0x10b981,
  video: 0xf7b500,
}
const MASKMATRIX_SITE = 'https://mask.tikmatrix.com'
const VIDEOMAGIC_SITE = 'https://v.tikmatrix.com'

const env = (k, d = '') => (process.env[k] ?? d).trim()

const escHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function truncate(text, maxLen) {
  if (text.length <= maxLen) return text
  return `${text.slice(0, maxLen - 1).trimEnd()}…`
}

export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/bot\d+:[^\s/]+/gi, 'bot[REDACTED]')
    .replace(/https?:\/\/[^\s]*discord(?:app)?\.com\/api\/webhooks\/[^\s]+/gi, 'https://discord.com/api/webhooks/[REDACTED]')
}

export function resolveTimeoutMs(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`ANNOUNCE_TIMEOUT_MS must be a positive integer, got "${raw}"`)
  }
  return Math.floor(parsed)
}

export function validateDiscordWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim()
  if (!trimmed) return null
  let parsed
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('DISCORD_RELEASE_WEBHOOK_URL is not a valid URL')
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_DISCORD_HOSTS.has(parsed.hostname)) {
    throw new Error('DISCORD_RELEASE_WEBHOOK_URL must be an https://discord.com/api/webhooks/... URL')
  }
  if (!/^\/api\/webhooks\/[^/]+\/[^/]+/.test(parsed.pathname)) {
    throw new Error('DISCORD_RELEASE_WEBHOOK_URL must point to /api/webhooks/<id>/<token>')
  }
  parsed.searchParams.set('wait', 'true')
  return parsed.toString()
}

// Notes arrive as one workflow input: a sentence, or one change per line
// ("- fix ..."). The Actions form has no multi-line field, so a literal "\n"
// separates lines too. Render lines as bullets and leave a single sentence alone.
function parseNotes(notes, maxLen) {
  if (!notes) return null
  const text = notes.length > maxLen ? `${notes.slice(0, maxLen).trimEnd()}…` : notes
  const lines = text.split(/\r?\n|\\n/).map((l) => l.trim()).filter(Boolean)
  if (lines.length === 0) return null
  if (lines.length === 1 && !/^[-*•]\s/.test(lines[0])) {
    return { isBullets: false, items: [lines[0]] }
  }
  return {
    isBullets: true,
    items: lines.map((l) => l.replace(/^[-*•]\s+/, '')),
  }
}

function resolvePlatformLine(platforms) {
  if (!platforms || platforms === 'all') return null
  return `Now available for ${PLATFORM_NAMES[platforms] || platforms}`
}

export function buildAnnouncement({
  kind,
  version: rawVersion = '',
  app: rawApp = 'All',
  platforms = 'all',
  grayPercentage = '0',
  minHostVersion = '',
  legacy = true,
  notes = '',
  title: rawTitle = '',
  subtitle: rawSubtitle = '',
  date = new Date().toISOString().slice(0, 10),
  timestamp = new Date().toISOString(),
}) {
  const cleanKind = String(kind ?? '').trim()
  const cleanVersion = String(rawVersion ?? '').trim().replace(/^v/, '')
  const cleanNotes = String(notes ?? '').trim()
  const customTitle = String(rawTitle ?? '').trim()
  const customSubtitle = String(rawSubtitle ?? '').trim()

  if (cleanKind === 'client') {
    if (!/^\d+\.\d+\.\d+/.test(cleanVersion)) {
      throw new Error(`client VERSION must be x.y.z, got "${cleanVersion}"`)
    }
    const app = String(rawApp || 'All').trim() || 'All'
    const brands = app === 'All' ? Object.keys(BRANDS) : [app]
    if (!brands.every((b) => BRANDS[b])) {
      throw new Error(`unknown APP "${app}"`)
    }
    const gray = Number(grayPercentage || '0')
    const title = brands.length === 1
      ? `${brands[0]} v${cleanVersion} is out`
      : `New desktop release: v${cleanVersion}`
    const rollout = gray >= 100
      ? 'Available to everyone now: the app offers the update on its next check, or you can download it from the website.'
      : 'Rolling out gradually over the next few days: the app offers the update when it reaches you. Want it now? Download it from the website.'

    return {
      kind: 'client',
      emoji: '🚀',
      title,
      headingSuffix: '',
      subtitle: brands.length > 1 ? brands.join(' · ') : '',
      platformLine: resolvePlatformLine(platforms),
      notes: cleanNotes,
      footerText: rollout,
      links: brands.map((b) => ({ label: b, url: `${SITE}${BRANDS[b]}` })),
      timestamp,
    }
  }

  if (cleanKind === 'script') {
    // The label after x.y.z is an internal build name; only the prefix means
    // anything to users — the client refuses a script whose prefix is above its
    // own version. It is not "every later version": a higher prefix, once
    // published, takes over the newer clients.
    const m = cleanVersion.match(/^(\d+\.\d+\.\d+)\./)
    if (!m) {
      throw new Error(`script VERSION must look like x.y.z.<label>, got "${rawVersion}"`)
    }
    const host = minHostVersion.replace(/^v/, '') || m[1]
    const compatibility = legacy && host !== m[1]
      ? `Desktop compatibility: v${m[1]}+ (legacy), v${host}+ (modular)`
      : `Requires app version ${host} or later`
    return {
      kind: 'script',
      emoji: '🔧',
      title: 'Automation script update',
      headingSuffix: ` · ${date}`,
      subtitle: compatibility,
      platformLine: resolvePlatformLine(platforms),
      notes: cleanNotes,
      footerText: 'Nothing to install: the app downloads the new scripts by itself, at startup or in the background while it is idle.',
      links: [],
      timestamp,
    }
  }

  if (cleanKind === 'ios-script') {
    const cleanMinHost = String(minHostVersion ?? '').trim().replace(/^v/, '')
    const hostVer = /^\d+\.\d+\.\d+$/.test(cleanMinHost)
      ? cleanMinHost
      : (cleanVersion.match(/^(\d+\.\d+\.\d+)(?:\.|$)/)?.[1] ?? '')
    if (!hostVer) {
      throw new Error(`ios-script VERSION or MIN_HOST_VERSION must include x.y.z, got "${rawVersion}"`)
    }
    return {
      kind: 'ios-script',
      emoji: '📱',
      title: 'iPhone automation script update',
      headingSuffix: ` · ${date}`,
      subtitle: `macOS (Beta, Plus+) · Requires app version ${hostVer} or later`,
      platformLine: null,
      notes: cleanNotes,
      footerText: 'Nothing to install: the macOS app downloads the updated iPhone scripts automatically on its next check or task run.',
      links: [],
      timestamp,
    }
  }

  if (cleanKind === 'browser') {
    if (!/^\d+\.\d+\.\d+/.test(cleanVersion)) {
      throw new Error(`browser VERSION must be x.y.z, got "${cleanVersion}"`)
    }
    const gray = Number(grayPercentage || '0')
    const title = customTitle || `MaskMatrix v${cleanVersion} is out`
    const subtitle = customSubtitle || 'Local Anti-Detect Browser by TikMatrix · Windows & macOS'
    const rollout = gray >= 100
      ? 'Available to everyone now — start free forever with 5 isolated profiles and 2 concurrent seats.'
      : 'Rolling out gradually via in-app auto-update. Want it right away? Download the latest installer from the website.'

    return {
      kind: 'browser',
      emoji: '🛡️',
      title,
      headingSuffix: '',
      subtitle,
      platformLine: resolvePlatformLine(platforms),
      notes: cleanNotes,
      footerText: rollout,
      links: [
        { label: 'Website', url: MASKMATRIX_SITE },
        { label: 'Download', url: `${MASKMATRIX_SITE}/download` },
        { label: 'Guides', url: `${MASKMATRIX_SITE}/docs` },
      ],
      timestamp,
    }
  }

  if (cleanKind === 'videomagic') {
    if (!/^\d+\.\d+\.\d+/.test(cleanVersion)) {
      throw new Error(`videomagic VERSION must be x.y.z, got "${cleanVersion}"`)
    }
    const gray = Number(grayPercentage || '0')
    const title = customTitle || `VideoMagic v${cleanVersion} is out`
    const subtitle = customSubtitle || 'Batch Video & Photo Deduplication · Windows, macOS & Linux'
    const rollout = gray >= 100
      ? 'Available to everyone now: the app offers the update on its next check, or you can download it from the website.'
      : 'Rolling out gradually over the next few days: the app offers the update when it reaches you. Want it now? Download it from the website.'

    return {
      kind: 'videomagic',
      emoji: '🎬',
      title,
      headingSuffix: '',
      subtitle,
      platformLine: resolvePlatformLine(platforms),
      notes: cleanNotes,
      footerText: rollout,
      links: [
        { label: 'Website', url: VIDEOMAGIC_SITE },
        { label: 'Download', url: `${VIDEOMAGIC_SITE}/download` },
        { label: 'Guide', url: `${VIDEOMAGIC_SITE}/guide/overview` },
      ],
      timestamp,
    }
  }

  if (cleanKind === 'apk') {
    const hasSemver = /^\d+\.\d+\.\d+/.test(cleanVersion)
    return {
      kind: 'apk',
      emoji: '📱',
      title: hasSemver ? `Android helper app v${cleanVersion} is out` : 'Android helper app update',
      headingSuffix: hasSemver ? '' : ` · ${date}`,
      subtitle: '',
      platformLine: null,
      notes: cleanNotes,
      footerText: 'Nothing to install manually: the desktop app updates the phone helper app automatically on its next check.',
      links: [],
      timestamp,
    }
  }

  if (cleanKind === 'video') {
    if (!customTitle) {
      throw new Error('video TITLE is required')
    }
    return {
      kind: 'video',
      emoji: '🎬',
      title: customTitle,
      headingSuffix: '',
      subtitle: customSubtitle,
      platformLine: null,
      notes: cleanNotes,
      footerText: 'Explore TikMatrix on macOS:',
      links: [{ label: 'Website', url: SITE }],
      timestamp,
    }
  }

  throw new Error(`KIND must be client, browser, videomagic, script, ios-script, apk or video, got "${cleanKind}"`)
}

export function formatTelegramHtml(announcement) {
  const parsedNotes = parseNotes(announcement.notes, MAX_NOTES_TELEGRAM)
  const noteLines = parsedNotes
    ? [
        '',
        ...(announcement.kind === 'video' ? [] : ['<b>What\'s new</b>']),
        ...(parsedNotes.isBullets
          ? parsedNotes.items.map((item) => `• ${escHtml(item)}`)
          : [escHtml(parsedNotes.items[0])]),
      ]
    : []

  return [
    `${announcement.emoji} <b>${escHtml(announcement.title)}</b>${escHtml(announcement.headingSuffix)}`,
    ...(announcement.subtitle ? [escHtml(announcement.subtitle)] : []),
    ...(announcement.platformLine ? [escHtml(announcement.platformLine)] : []),
    ...noteLines,
    '',
    announcement.footerText,
    ...announcement.links.map((l) => `${escHtml(l.label)}: ${l.url}`),
  ].join('\n')
}

export function formatDiscordPayload(announcement) {
  const parsedNotes = parseNotes(announcement.notes, MAX_NOTES_DISCORD)
  const noteLines = parsedNotes
    ? [
        '',
        ...(announcement.kind === 'video' ? [] : ['**What\'s new**']),
        ...(parsedNotes.isBullets
          ? parsedNotes.items.map((item) => `• ${item}`)
          : [parsedNotes.items[0]]),
      ]
    : []

  const embedTitle = truncate(`${announcement.emoji} ${announcement.title}${announcement.headingSuffix}`, DISCORD_TITLE_MAX)
  const descriptionParts = [
    ...(announcement.subtitle ? [announcement.subtitle] : []),
    ...(announcement.platformLine ? [announcement.platformLine] : []),
    ...noteLines,
    '',
    announcement.footerText,
    ...(announcement.links.length
      ? ['', announcement.links.map((l) => `[${l.label}](${l.url})`).join(' · ')]
      : []),
  ]
  const description = truncate(descriptionParts.join('\n').trim(), DISCORD_DESC_MAX)

  return {
    username: announcement.kind === 'video' ? 'TikMatrix' : 'TikMatrix Releases',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: embedTitle,
        description,
        color: EMBED_COLORS[announcement.kind] ?? 0x4f46e5,
        footer: {
          text: announcement.kind === 'video' ? 'TikMatrix' : 'TikMatrix Official Release Announcements',
        },
        timestamp: announcement.timestamp,
      },
    ],
  }
}

export async function loadVideoAsset({
  videoPath = '',
  videoUrl = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const cleanPath = String(videoPath ?? '').trim()
  const cleanUrl = String(videoUrl ?? '').trim()
  if (!cleanPath && !cleanUrl) return null

  if (cleanPath) {
    const buf = fs.readFileSync(cleanPath)
    if (buf.byteLength === 0) throw new Error(`VIDEO_PATH is empty: ${cleanPath}`)
    if (buf.byteLength > MAX_VIDEO_BYTES) {
      throw new Error(`VIDEO_PATH exceeds ${MAX_VIDEO_BYTES} bytes (${buf.byteLength})`)
    }
    return {
      bytes: new Uint8Array(buf),
      fileName: path.basename(cleanPath) || 'promo.mp4',
      contentType: 'video/mp4',
    }
  }

  let parsed
  try {
    parsed = new URL(cleanUrl)
  } catch {
    throw new Error('VIDEO_URL is not a valid URL')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('VIDEO_URL must use https://')
  }
  const res = await fetchImpl(cleanUrl, {
    method: 'GET',
    signal: AbortSignal.timeout(Math.max(timeoutMs, VIDEO_UPLOAD_MIN_TIMEOUT_MS)),
  })
  if (!res.ok) {
    throw new Error(`Failed downloading VIDEO_URL (${res.status})`)
  }
  const arr = new Uint8Array(await res.arrayBuffer())
  if (arr.byteLength === 0) throw new Error('VIDEO_URL returned empty body')
  if (arr.byteLength > MAX_VIDEO_BYTES) {
    throw new Error(`VIDEO_URL exceeds ${MAX_VIDEO_BYTES} bytes (${arr.byteLength})`)
  }
  const rawName = path.basename(parsed.pathname) || 'promo.mp4'
  const fileName = rawName.toLowerCase().endsWith('.mp4') ? rawName : `${rawName}.mp4`
  return { bytes: arr, fileName, contentType: 'video/mp4' }
}

async function postTelegram({ fetchImpl, token, chatId, text, video = null, timeoutMs }) {
  if (video) {
    const uploadTimeout = Math.max(timeoutMs, VIDEO_UPLOAD_MIN_TIMEOUT_MS)
    const fitsCaption = text.length <= TELEGRAM_CAPTION_MAX
    const form = new FormData()
    form.set('chat_id', chatId)
    form.set('supports_streaming', 'true')
    if (fitsCaption) {
      form.set('caption', text)
      form.set('parse_mode', 'HTML')
    }
    form.set('video', new Blob([video.bytes], { type: video.contentType }), video.fileName)

    const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendVideo`, {
      method: 'POST',
      signal: AbortSignal.timeout(uploadTimeout),
      body: form,
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || !body.ok) {
      throw new Error(`Telegram refused the video (${res.status}): ${body.description || 'no description'}`)
    }
    if (fitsCaption) {
      return { chatId, messageId: body.result?.message_id ?? null }
    }
    // Caption exceeded 1024 chars: follow up with the full formatted message.
    const msgRes = await postTelegram({ fetchImpl, token, chatId, text, video: null, timeoutMs })
    return { chatId, messageId: msgRes.messageId, videoMessageId: body.result?.message_id ?? null }
  }

  const res = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
    }),
  })
  const body = await res.json().catch(() => ({}))
  // Print Telegram's description only; the request URL holds the token.
  if (!res.ok || !body.ok) {
    throw new Error(`Telegram refused the message (${res.status}): ${body.description || 'no description'}`)
  }
  return { chatId, messageId: body.result?.message_id ?? null }
}

async function postDiscord({ fetchImpl, webhookUrl, payload, video = null, timeoutMs }) {
  let reqInit
  if (video) {
    const form = new FormData()
    form.set('payload_json', JSON.stringify(payload))
    form.set('files[0]', new Blob([video.bytes], { type: video.contentType }), video.fileName)
    reqInit = {
      method: 'POST',
      signal: AbortSignal.timeout(Math.max(timeoutMs, VIDEO_UPLOAD_MIN_TIMEOUT_MS)),
      body: form,
    }
  } else {
    reqInit = {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(payload),
    }
  }
  const res = await fetchImpl(webhookUrl, reqInit)
  if (res.status === 204) {
    return { messageId: null }
  }
  const rawBody = await res.text().catch(() => '')
  let parsed = null
  try {
    parsed = rawBody ? JSON.parse(rawBody) : null
  } catch {
    parsed = null
  }
  if (!res.ok) {
    const detail = parsed?.message || rawBody.slice(0, 200) || 'no description'
    throw new Error(`Discord refused the webhook (${res.status}): ${redactSecrets(detail)}`)
  }
  return { messageId: parsed?.id ?? null }
}

export async function sendAnnouncement({
  announcement,
  telegramToken = '',
  telegramChatId = '@tikmatrix_chat',
  discordWebhookUrl = '',
  video = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
}) {
  const token = String(telegramToken ?? '').trim()
  const chatId = String(telegramChatId || '@tikmatrix_chat').trim() || '@tikmatrix_chat'
  const rawDiscordUrl = String(discordWebhookUrl ?? '').trim()

  const statuses = {
    telegram: token ? 'pending' : 'skipped',
    discord: rawDiscordUrl ? 'pending' : 'skipped',
  }
  const details = {}
  const errors = []
  const tasks = []

  if (token) {
    const text = formatTelegramHtml(announcement)
    tasks.push(
      postTelegram({ fetchImpl, token, chatId, text, video, timeoutMs })
        .then((res) => {
          statuses.telegram = 'sent'
          details.telegram = res
        })
        .catch((err) => {
          statuses.telegram = 'failed'
          const msg = redactSecrets(err?.message || String(err))
          const code = err?.cause?.code || (err?.name === 'TimeoutError' ? 'ETIMEDOUT' : '')
          errors.push(`telegram: ${msg}${code ? ` (${code})` : ''}`)
        }),
    )
  }

  if (rawDiscordUrl) {
    let validatedUrl = null
    try {
      validatedUrl = validateDiscordWebhookUrl(rawDiscordUrl)
    } catch (err) {
      statuses.discord = 'failed'
      errors.push(`discord: ${redactSecrets(err?.message || String(err))}`)
    }

    if (validatedUrl) {
      const payload = formatDiscordPayload(announcement)
      tasks.push(
        postDiscord({ fetchImpl, webhookUrl: validatedUrl, payload, video, timeoutMs })
          .then((res) => {
            statuses.discord = 'sent'
            details.discord = res
          })
          .catch((err) => {
            statuses.discord = 'failed'
            const msg = redactSecrets(err?.message || String(err))
            const code = err?.cause?.code || (err?.name === 'TimeoutError' ? 'ETIMEDOUT' : '')
            errors.push(`discord: ${msg}${code ? ` (${code})` : ''}`)
          }),
      )
    }
  }

  if (statuses.telegram === 'skipped' && statuses.discord === 'skipped') {
    throw new Error('No announcement channel configured (BOT_TOKEN and DISCORD_RELEASE_WEBHOOK_URL are both empty)')
  }

  await Promise.allSettled(tasks)

  const summary = `telegram:${statuses.telegram}, discord:${statuses.discord}`
  const ok = errors.length === 0
  return { ok, statuses, summary, details, errors }
}

function writeGitHubOutputs(statuses, summary) {
  const outputFile = env('GITHUB_OUTPUT')
  if (!outputFile) return
  const lines = [
    `telegram=${statuses.telegram}`,
    `discord=${statuses.discord}`,
    `summary=${summary}`,
    '',
  ].join('\n')
  fs.appendFileSync(outputFile, lines, 'utf8')
}

async function main() {
  const input = {
    kind: env('KIND'),
    version: env('VERSION'),
    app: env('APP', 'All'),
    platforms: env('PLATFORMS', 'all'),
    grayPercentage: env('GRAY_PERCENTAGE', '0'),
    minHostVersion: env('MIN_HOST_VERSION'),
    notes: env('NOTES'),
    title: env('TITLE'),
    subtitle: env('SUBTITLE'),
    modules: env('CHANGELOG_MODULES'),
    legacy: env('LEGACY_MONOLITH') === 'true',
  }
  const announcement = buildAnnouncement(input)
  const token = env('CHANGELOG_TOKEN')
  const webOnly = env('CHANGELOG_ONLY') === '1'
  if (webOnly && !token && !env('DRY_RUN')) throw new Error('CHANGELOG_TOKEN required for web-only publication')
  const eligible = ['client', 'script', 'ios-script', 'apk'].includes(input.kind)
  if (webOnly && !eligible) throw new Error('Unsupported web-only component')
  let webError
  if (eligible && (token || env('DRY_RUN'))) {
    try {
      const record = releaseRecord(input, webOnly ? env('PUBLISHED_AT', announcement.timestamp) : announcement.timestamp)
      if (env('DRY_RUN')) console.log('Changelog preview', JSON.stringify(record))
      else await publishRecord(record, token)
      announcement.links.push({ label: 'Release notes', url: SITE + '/changelog/' + record.kind + '/' + record.slug })
    } catch (error) {
      webError = error
      console.error('::warning::Changelog unavailable, continuing without a link')
    }
  }

  if (webOnly) {
    if (webError) throw webError
    return
  }
  const telegramText = formatTelegramHtml(announcement)
  const discordPayload = formatDiscordPayload(announcement)
  const videoUrl = env('VIDEO_URL')
  const videoPath = env('VIDEO_PATH')

  if (env('DRY_RUN')) {
    console.log('=== Telegram Preview ===')
    console.log(telegramText)
    if (videoUrl || videoPath) {
      console.log(`\n=== Attached Video ===\n${videoPath || videoUrl} (Telegram caption length: ${telegramText.length}/${TELEGRAM_CAPTION_MAX})`)
    }
    console.log('\n=== Discord Webhook Payload Preview ===')
    console.log(JSON.stringify(discordPayload, null, 2))
    return
  }

  const timeoutMs = resolveTimeoutMs(env('ANNOUNCE_TIMEOUT_MS'))
  const video = await loadVideoAsset({ videoPath, videoUrl, timeoutMs })
  const result = await sendAnnouncement({
    announcement,
    telegramToken: env('BOT_TOKEN'),
    telegramChatId: env('CHAT_ID') || '@tikmatrix_chat',
    discordWebhookUrl: env('DISCORD_RELEASE_WEBHOOK_URL'),
    video,
    timeoutMs,
  })

  if (eligible && token) result.summary += ', web:' + (webError ? 'failed' : 'sent')
  writeGitHubOutputs(result.statuses, result.summary)

  if (result.statuses.telegram === 'sent') {
    console.log(`Telegram: posted to ${result.details.telegram.chatId} (message ${result.details.telegram.messageId})`)
  } else if (result.statuses.telegram === 'skipped') {
    console.log('Telegram: skipped (BOT_TOKEN not configured)')
  }

  if (result.statuses.discord === 'sent') {
    console.log(`Discord: posted via release webhook (message ${result.details.discord.messageId || 'accepted'})`)
  } else if (result.statuses.discord === 'skipped') {
    console.log('Discord: skipped (DISCORD_RELEASE_WEBHOOK_URL not configured)')
  }

  console.log(`Channel summary: ${result.summary}`)

  if (webError) result.errors.push(webError.message)
  if (!result.ok || webError) {
    throw new Error(result.errors.join(' | '))
  }
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href

if (isMain) {
  main().catch((err) => {
    const cause = err.cause?.code || err.cause?.message
    const msg = redactSecrets(err?.message || String(err))
    console.error(`::error::community announcement: ${msg}${cause ? ` (${redactSecrets(cause)})` : ''}`)
    process.exit(1)
  })
}
