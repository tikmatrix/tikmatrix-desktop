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
//   KIND=script  VERSION=3.0.0.<label>  PLATFORMS=...  NOTES=...
//   KIND=apk     VERSION=0.1.6  NOTES=...
//
//   BOT_TOKEN                   Telegram bot token (admin of the group)
//   CHAT_ID                     Telegram chat ID (defaults to @tikmatrix_chat)
//   DISCORD_RELEASE_WEBHOOK_URL Optional Discord incoming webhook URL (skipped if unset)
//   ANNOUNCE_TIMEOUT_MS         Optional request timeout in ms (defaults to 15000)
//   DRY_RUN=1                   Print formatted previews without sending
//
// Zero dependencies; needs Node 18+ for fetch and AbortSignal.timeout.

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
  script: 0x0ea5e9,
  apk: 0x10b981,
}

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
  notes = '',
  date = new Date().toISOString().slice(0, 10),
  timestamp = new Date().toISOString(),
}) {
  const cleanKind = String(kind ?? '').trim()
  const cleanVersion = String(rawVersion ?? '').trim().replace(/^v/, '')
  const cleanNotes = String(notes ?? '').trim()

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
    return {
      kind: 'script',
      emoji: '🔧',
      title: 'Automation script update',
      headingSuffix: ` · ${date}`,
      subtitle: `Requires app version ${m[1]} or later`,
      platformLine: resolvePlatformLine(platforms),
      notes: cleanNotes,
      footerText: 'Nothing to install: the app downloads the new scripts by itself, at startup or in the background while it is idle.',
      links: [],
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

  throw new Error(`KIND must be client, script or apk, got "${cleanKind}"`)
}

export function formatTelegramHtml(announcement) {
  const parsedNotes = parseNotes(announcement.notes, MAX_NOTES_TELEGRAM)
  const noteLines = parsedNotes
    ? [
        '',
        '<b>What\'s new</b>',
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
        '**What\'s new**',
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
    username: 'TikMatrix Releases',
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: embedTitle,
        description,
        color: EMBED_COLORS[announcement.kind] ?? 0x4f46e5,
        footer: { text: 'TikMatrix Official Release Announcements' },
        timestamp: announcement.timestamp,
      },
    ],
  }
}

async function postTelegram({ fetchImpl, token, chatId, text, timeoutMs }) {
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

async function postDiscord({ fetchImpl, webhookUrl, payload, timeoutMs }) {
  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify(payload),
  })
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
      postTelegram({ fetchImpl, token, chatId, text, timeoutMs })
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
        postDiscord({ fetchImpl, webhookUrl: validatedUrl, payload, timeoutMs })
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
  const announcement = buildAnnouncement({
    kind: env('KIND'),
    version: env('VERSION'),
    app: env('APP', 'All'),
    platforms: env('PLATFORMS', 'all'),
    grayPercentage: env('GRAY_PERCENTAGE', '0'),
    notes: env('NOTES'),
  })

  const telegramText = formatTelegramHtml(announcement)
  const discordPayload = formatDiscordPayload(announcement)

  if (env('DRY_RUN')) {
    console.log('=== Telegram Preview ===')
    console.log(telegramText)
    console.log('\n=== Discord Webhook Payload Preview ===')
    console.log(JSON.stringify(discordPayload, null, 2))
    return
  }

  const timeoutMs = resolveTimeoutMs(env('ANNOUNCE_TIMEOUT_MS'))
  const result = await sendAnnouncement({
    announcement,
    telegramToken: env('BOT_TOKEN'),
    telegramChatId: env('CHAT_ID') || '@tikmatrix_chat',
    discordWebhookUrl: env('DISCORD_RELEASE_WEBHOOK_URL'),
    timeoutMs,
  })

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

  if (!result.ok) {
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
