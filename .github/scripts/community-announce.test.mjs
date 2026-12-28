import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  buildAnnouncement,
  formatTelegramHtml,
  formatDiscordPayload,
  validateDiscordWebhookUrl,
  redactSecrets,
  sendAnnouncement,
} from './community-announce.mjs'

const SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'community-announce.mjs')

test('formatTelegramHtml and formatDiscordPayload for client release', () => {
  const announcement = buildAnnouncement({
    kind: 'client',
    version: '3.3.25',
    app: 'All',
    platforms: 'windows',
    grayPercentage: '10',
    notes: '- Fix login flow\\n- Improve TikTok & Instagram stability <test>',
    timestamp: '2026-12-05T00:00:00.000Z',
  })

  const tg = formatTelegramHtml(announcement)
  assert.match(tg, /^🚀 <b>New desktop release: v3\.3\.25<\/b>/)
  assert.match(tg, /TikMatrix · TikMatrix Pro · IgMatrix/)
  assert.match(tg, /Now available for Windows/)
  assert.match(tg, /<b>What's new<\/b>\n• Fix login flow\n• Improve TikTok &amp; Instagram stability &lt;test&gt;/)
  assert.match(tg, /Rolling out gradually over the next few days/)
  assert.match(tg, /TikMatrix: https:\/\/tikmatrix\.com\/Download-TikMatrix/)

  const discord = formatDiscordPayload(announcement)
  assert.equal(discord.username, 'TikMatrix Releases')
  assert.deepEqual(discord.allowed_mentions, { parse: [] })
  assert.equal(discord.embeds.length, 1)
  assert.equal(discord.embeds[0].title, '🚀 New desktop release: v3.3.25')
  assert.equal(discord.embeds[0].color, 0x4f46e5)
  assert.equal(discord.embeds[0].timestamp, '2026-12-05T00:00:00.000Z')
  assert.equal(discord.embeds[0].footer.text, 'TikMatrix Official Release Announcements')
  assert.match(discord.embeds[0].description, /\*\*What's new\*\*\n• Fix login flow\n• Improve TikTok & Instagram stability <test>/)
  assert.match(discord.embeds[0].description, /\[TikMatrix\]\(https:\/\/tikmatrix\.com\/Download-TikMatrix\)/)
})

test('formatTelegramHtml and formatDiscordPayload for script and apk updates', () => {
  const scriptAnn = buildAnnouncement({
    kind: 'script',
    version: '3.3.24.fix_ig_post',
    platforms: 'all',
    notes: 'Fix Instagram post button selector',
    date: '2026-12-05',
    timestamp: '2026-12-05T00:00:00.000Z',
  })
  const tgScript = formatTelegramHtml(scriptAnn)
  assert.match(tgScript, /^🔧 <b>Automation script update<\/b> · 2026-12-05/)
  assert.match(tgScript, /Requires app version 3\.3\.24 or later/)
  assert.match(tgScript, /<b>What's new<\/b>\nFix Instagram post button selector/)
  assert.doesNotMatch(tgScript, /fix_ig_post/)

  const dcScript = formatDiscordPayload(scriptAnn)
  assert.equal(dcScript.embeds[0].title, '🔧 Automation script update · 2026-12-05')
  assert.equal(dcScript.embeds[0].color, 0x0ea5e9)
  assert.doesNotMatch(dcScript.embeds[0].description, /fix_ig_post/)

  const apkAnn = buildAnnouncement({
    kind: 'apk',
    version: '0.1.7',
    notes: '- Faster UIAutomator2 recovery',
    date: '2026-12-05',
    timestamp: '2026-12-05T00:00:00.000Z',
  })
  const tgApk = formatTelegramHtml(apkAnn)
  assert.match(tgApk, /^📱 <b>Android helper app v0\.1\.7 is out<\/b>/)
  const dcApk = formatDiscordPayload(apkAnn)
  assert.equal(dcApk.embeds[0].title, '📱 Android helper app v0.1.7 is out')
  assert.equal(dcApk.embeds[0].color, 0x10b981)
})

test('formatTelegramHtml and formatDiscordPayload for ios-script hot-update', () => {
  const iosAnn = buildAnnouncement({
    kind: 'ios-script',
    version: '3.5.1.r20261214_c31793d',
    minHostVersion: '3.5.1',
    notes: '- Fix Instagram Reels caption & two-step share flow\\n- Improve TikTok video picker & contacts prompt handling',
    date: '2026-12-14',
    timestamp: '2026-12-14T12:30:00.000Z',
  })
  const tgIos = formatTelegramHtml(iosAnn)
  assert.match(tgIos, /^📱 <b>iPhone automation script update<\/b> · 2026-12-14/)
  assert.match(tgIos, /macOS \(Beta, Plus\+\) · Requires app version 3\.5\.1 or later/)
  assert.match(tgIos, /<b>What's new<\/b>\n• Fix Instagram Reels caption &amp; two-step share flow\n• Improve TikTok video picker &amp; contacts prompt handling/)
  assert.doesNotMatch(tgIos, /r20261214_c31793d/)

  const dcIos = formatDiscordPayload(iosAnn)
  assert.equal(dcIos.embeds[0].title, '📱 iPhone automation script update · 2026-12-14')
  assert.equal(dcIos.embeds[0].color, 0x0ea5e9)
  assert.match(dcIos.embeds[0].description, /macOS \(Beta, Plus\+\) · Requires app version 3\.5\.1 or later/)
  assert.doesNotMatch(dcIos.embeds[0].description, /r20261214_c31793d/)

  const overrideAnn = buildAnnouncement({
    kind: 'ios-script',
    version: '20261214',
    minHostVersion: 'v3.5.2',
    notes: 'Maintenance release: no user-visible changes.',
  })
  assert.match(overrideAnn.subtitle, /Requires app version 3\.5\.2 or later/)

  assert.throws(
    () => buildAnnouncement({ kind: 'ios-script', version: 'auto', minHostVersion: '' }),
    /ios-script VERSION or MIN_HOST_VERSION must include x\.y\.z/,
  )
})

test('truncates overly long notes cleanly for Discord embed limits', () => {
  const longNotes = 'A'.repeat(5000)
  const ann = buildAnnouncement({
    kind: 'client',
    version: '3.3.25',
    app: 'TikMatrix',
    grayPercentage: '100',
    notes: longNotes,
  })
  const discord = formatDiscordPayload(ann)
  assert.ok(discord.embeds[0].title.length <= 256)
  assert.ok(discord.embeds[0].description.length <= 4096)
  assert.match(discord.embeds[0].description, /Available to everyone now/)
})

test('skips Discord gracefully when DISCORD_RELEASE_WEBHOOK_URL is unset', async () => {
  const ann = buildAnnouncement({ kind: 'apk', version: '0.1.7', notes: 'Stability fix' })
  const calls = []
  const fetchMock = async (url, init) => {
    calls.push({ url, init })
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 })
  }

  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    telegramChatId: '@tikmatrix_chat',
    discordWebhookUrl: '',
    fetchImpl: fetchMock,
  })

  assert.equal(res.ok, true)
  assert.deepEqual(res.statuses, { telegram: 'sent', discord: 'skipped' })
  assert.equal(res.summary, 'telegram:sent, discord:skipped')
  assert.equal(calls.length, 1)
  assert.match(calls[0].url, /api\.telegram\.org/)
})

test('posts to both Telegram and Discord when both are configured (200 and 204)', async () => {
  const ann = buildAnnouncement({ kind: 'client', version: '3.3.25', notes: 'New feature' })
  const calls = []
  const fetchMock = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) })
    if (url.includes('telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 })
    }
    return new Response(null, { status: 204 })
  }

  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    discordWebhookUrl: 'https://discord.com/api/webhooks/111222333/super-secret-webhook-token',
    fetchImpl: fetchMock,
  })

  assert.equal(res.ok, true)
  assert.deepEqual(res.statuses, { telegram: 'sent', discord: 'sent' })
  assert.equal(calls.length, 2)
  const discordCall = calls.find((c) => c.url.includes('discord.com'))
  assert.ok(discordCall.url.includes('?wait=true'))
  assert.deepEqual(discordCall.body.allowed_mentions, { parse: [] })
})

test('isolates single-channel failure: Discord failure does not block Telegram', async () => {
  const ann = buildAnnouncement({ kind: 'client', version: '3.3.25', notes: 'Release note' })
  const fetchMock = async (url) => {
    if (url.includes('telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 77 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ message: 'Invalid Webhook Token' }), { status: 401 })
  }

  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    discordWebhookUrl: 'https://discord.com/api/webhooks/111/secret-token-xyz',
    fetchImpl: fetchMock,
  })

  assert.equal(res.ok, false)
  assert.deepEqual(res.statuses, { telegram: 'sent', discord: 'failed' })
  assert.equal(res.details.telegram.messageId, 77)
  assert.equal(res.errors.length, 1)
  assert.doesNotMatch(res.errors[0], /secret-token-xyz/)
  assert.doesNotMatch(res.errors[0], /FAKE_TG_TOKEN/)
})

test('isolates single-channel failure: Telegram failure does not block Discord', async () => {
  const ann = buildAnnouncement({ kind: 'script', version: '3.3.24.test_fix', notes: 'Fix script' })
  const fetchMock = async (url) => {
    if (url.includes('telegram.org')) {
      return new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), { status: 502 })
    }
    return new Response(JSON.stringify({ id: '999888777' }), { status: 200 })
  }

  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    discordWebhookUrl: 'https://discord.com/api/webhooks/111/secret-token-xyz',
    fetchImpl: fetchMock,
  })

  assert.equal(res.ok, false)
  assert.deepEqual(res.statuses, { telegram: 'failed', discord: 'sent' })
  assert.equal(res.details.discord.messageId, '999888777')
  assert.equal(res.errors.length, 1)
  assert.match(res.errors[0], /^telegram:/)
})

test('timeout aborts hanging Discord request without blocking Telegram', async () => {
  const ann = buildAnnouncement({ kind: 'apk', version: '0.1.7', notes: 'Timeout test' })
  const fetchMock = (url, init) => {
    if (url.includes('telegram.org')) {
      return Promise.resolve(new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), { status: 200 }))
    }
    return new Promise((_, reject) => {
      const keepAlive = setTimeout(() => reject(new Error('mock fetch never aborted')), 5000)
      init.signal.addEventListener('abort', () => {
        clearTimeout(keepAlive)
        reject(init.signal.reason || new DOMException('Timed out', 'TimeoutError'))
      }, { once: true })
    })
  }

  const start = Date.now()
  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    discordWebhookUrl: 'https://discord.com/api/webhooks/111/secret-token-xyz',
    timeoutMs: 60,
    fetchImpl: fetchMock,
  })
  const elapsed = Date.now() - start

  assert.ok(elapsed < 1000, `Expected fast timeout abort, took ${elapsed}ms`)
  assert.equal(res.ok, false)
  assert.deepEqual(res.statuses, { telegram: 'sent', discord: 'failed' })
})

test('validates Discord webhook URLs and redacts secrets', () => {
  assert.equal(validateDiscordWebhookUrl(''), null)
  assert.throws(() => validateDiscordWebhookUrl('http://discord.com/api/webhooks/1/a'), /https/)
  assert.throws(() => validateDiscordWebhookUrl('https://evil.example.com/api/webhooks/1/a'), /discord\.com/)
  assert.throws(() => validateDiscordWebhookUrl('https://discord.com/invite/abc'), /\/api\/webhooks\//)

  const redacted = redactSecrets(
    'Failed https://api.telegram.org/bot123456:ABC_DEF/sendMessage and https://discord.com/api/webhooks/999/SecretToken',
  )
  assert.doesNotMatch(redacted, /ABC_DEF/)
  assert.doesNotMatch(redacted, /SecretToken/)
  assert.match(redacted, /bot\[REDACTED\]/)
  assert.match(redacted, /webhooks\/\[REDACTED\]/)
})

test('CLI DRY_RUN=1 prints Telegram and Discord previews cleanly', () => {
  const proc = spawnSync(process.execPath, [SCRIPT_PATH], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DRY_RUN: '1',
      KIND: 'client',
      VERSION: '3.3.25',
      APP: 'All',
      PLATFORMS: 'all',
      GRAY_PERCENTAGE: '0',
      NOTES: '- Fix login flow\n- Improve stability',
    },
  })
  assert.equal(proc.status, 0, proc.stderr)
  assert.match(proc.stdout, /=== Telegram Preview ===/)
  assert.match(proc.stdout, /=== Discord Webhook Payload Preview ===/)
  assert.match(proc.stdout, /"username": "TikMatrix Releases"/)
})

test('formatTelegramHtml and formatDiscordPayload for MaskMatrix browser release', () => {
  const ann = buildAnnouncement({
    kind: 'browser',
    version: '1.0.0',
    platforms: 'all',
    grayPercentage: '100',
    title: 'Introducing MaskMatrix v1.0.0 — Local Anti-Detect Browser by TikMatrix',
    notes: '- Native Chromium 148 fingerprint isolation\n- Per-profile Rust SOCKS5 proxy forwarding\n- One-click TikMatrix Pro account import',
    timestamp: '2026-12-10T00:00:00.000Z',
  })

  const tg = formatTelegramHtml(ann)
  assert.match(tg, /^🛡️ <b>Introducing MaskMatrix v1\.0\.0 — Local Anti-Detect Browser by TikMatrix<\/b>/)
  assert.match(tg, /Local Anti-Detect Browser by TikMatrix · Windows &amp; macOS/)
  assert.match(tg, /Website: https:\/\/mask\.tikmatrix\.com/)
  assert.match(tg, /Download: https:\/\/mask\.tikmatrix\.com\/download/)
  assert.match(tg, /5 isolated profiles and 2 concurrent seats/)

  const discord = formatDiscordPayload(ann)
  assert.equal(discord.embeds[0].color, 0x6366f1)
  assert.match(discord.embeds[0].description, /\[Download\]\(https:\/\/mask\.tikmatrix\.com\/download\)/)
})

test('attaches MP4 video via Telegram sendVideo and Discord multipart payload_json + files[0]', async () => {
  const ann = buildAnnouncement({
    kind: 'browser',
    version: '1.0.0',
    grayPercentage: '100',
    notes: '- Native Chromium 148\n- Per-profile Rust SOCKS5',
  })
  const calls = []
  const fetchMock = async (url, init) => {
    calls.push({ url, body: init.body })
    if (url.includes('telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 202 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ id: '777888999' }), { status: 200 })
  }

  const fakeVideo = {
    bytes: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
    fileName: 'maskmatrix-v1-promo-16x9.mp4',
    contentType: 'video/mp4',
  }

  const res = await sendAnnouncement({
    announcement: ann,
    telegramToken: '123456:FAKE_TG_TOKEN',
    discordWebhookUrl: 'https://discord.com/api/webhooks/111/secret-token',
    video: fakeVideo,
    fetchImpl: fetchMock,
  })

  assert.equal(res.ok, true)
  assert.deepEqual(res.statuses, { telegram: 'sent', discord: 'sent' })
  const tgCall = calls.find((c) => c.url.includes('telegram.org'))
  assert.match(tgCall.url, /\/sendVideo$/)
  assert.ok(tgCall.body instanceof FormData)
  assert.equal(tgCall.body.get('chat_id'), '@tikmatrix_chat')
  assert.equal(tgCall.body.get('parse_mode'), 'HTML')
  assert.equal(tgCall.body.get('supports_streaming'), 'true')
  assert.ok(tgCall.body.get('video') instanceof Blob)

  const dcCall = calls.find((c) => c.url.includes('discord.com'))
  assert.ok(dcCall.body instanceof FormData)
  const payloadJson = JSON.parse(dcCall.body.get('payload_json'))
  assert.equal(payloadJson.embeds[0].color, 0x6366f1)
  assert.ok(dcCall.body.get('files[0]') instanceof Blob)
})

test('formatTelegramHtml and formatDiscordPayload for VideoMagic release', () => {
  const ann = buildAnnouncement({
    kind: 'videomagic',
    version: '2.0.0',
    platforms: 'all',
    grayPercentage: '0',
    notes: '- Real Device Camera Fingerprint Injection\n- Photo & Carousel Batch Deduplication <v2>',
    timestamp: '2026-12-16T00:00:00.000Z',
  })

  const tg = formatTelegramHtml(ann)
  assert.match(tg, /^🎬 <b>VideoMagic v2\.0\.0 is out<\/b>/)
  assert.match(tg, /Batch Video &amp; Photo Deduplication · Windows, macOS &amp; Linux/)
  assert.match(tg, /<b>What's new<\/b>\n• Real Device Camera Fingerprint Injection\n• Photo &amp; Carousel Batch Deduplication &lt;v2&gt;/)
  assert.match(tg, /Rolling out gradually over the next few days/)
  assert.match(tg, /Website: https:\/\/v\.tikmatrix\.com/)
  assert.match(tg, /Download: https:\/\/v\.tikmatrix\.com\/download/)
  assert.match(tg, /Guide: https:\/\/v\.tikmatrix\.com\/guide\/overview/)

  const discord = formatDiscordPayload(ann)
  assert.equal(discord.embeds[0].title, '🎬 VideoMagic v2.0.0 is out')
  assert.equal(discord.embeds[0].color, 0x9333ea)
  assert.match(discord.embeds[0].description, /\*\*What's new\*\*\n• Real Device Camera Fingerprint Injection\n• Photo & Carousel Batch Deduplication <v2>/)
  assert.match(discord.embeds[0].description, /\[Download\]\(https:\/\/v\.tikmatrix\.com\/download\)/)

  const fullRollout = buildAnnouncement({
    kind: 'videomagic',
    version: '2.0.0',
    platforms: 'macos',
    grayPercentage: '100',
    title: 'VideoMagic 2.0 Major Release',
    notes: 'Built-in FFmpeg 9.1',
  })
  assert.equal(fullRollout.title, 'VideoMagic 2.0 Major Release')
  assert.equal(fullRollout.platformLine, 'Now available for macOS')
  assert.match(fullRollout.footerText, /Available to everyone now/)

  assert.throws(
    () => buildAnnouncement({ kind: 'videomagic', version: 'auto', notes: 'test' }),
    /videomagic VERSION must be x\.y\.z/,
  )
})

test('formatTelegramHtml, formatDiscordPayload, and DRY_RUN CLI for video announcements', () => {
  const ann = buildAnnouncement({
    kind: 'video',
    title: 'Stock iPhone Automation Without Enterprise Signing or Jailbreak',
    subtitle: 'TikMatrix on macOS (Plus+) · USB Mirroring + ESP32-S3 BLE HID',
    notes: '- Browsers hit captcha loops\n- TikMatrix runs untouched stock iPhones',
    timestamp: '2026-12-28T00:00:00.000Z',
  })

  const tg = formatTelegramHtml(ann)
  assert.match(tg, /^🎬 <b>Stock iPhone Automation Without Enterprise Signing or Jailbreak<\/b>/)
  assert.match(tg, /TikMatrix on macOS \(Plus\+\) · USB Mirroring \+ ESP32-S3 BLE HID/)
  assert.doesNotMatch(tg, /What's new/)
  assert.match(tg, /• Browsers hit captcha loops\n• TikMatrix runs untouched stock iPhones/)
  assert.match(tg, /Website: https:\/\/tikmatrix\.com/)

  const discord = formatDiscordPayload(ann)
  assert.equal(discord.username, 'TikMatrix')
  assert.equal(discord.embeds[0].color, 0xf7b500)
  assert.equal(discord.embeds[0].footer.text, 'TikMatrix')
  assert.doesNotMatch(discord.embeds[0].description, /\*\*What's new\*\*/)
  assert.match(discord.embeds[0].description, /\[Website\]\(https:\/\/tikmatrix\.com\)/)

  assert.throws(
    () => buildAnnouncement({ kind: 'video', title: '', notes: 'test' }),
    /video TITLE is required/,
  )

  const res = spawnSync(process.execPath, [SCRIPT_PATH], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DRY_RUN: '1',
      KIND: 'video',
      VERSION: '',
      TITLE: 'Stock iPhone Automation Without Enterprise Signing or Jailbreak',
      SUBTITLE: 'TikMatrix on macOS (Plus+) · USB Mirroring + ESP32-S3 BLE HID',
      NOTES: '- Browsers hit captcha loops and security checks\\n- Enterprise signing brings steep barriers and revoked certificates\\n- Jailbroken iPhones get flagged as modified systems\\n- TikMatrix drives untouched stock iPhones via USB mirroring + ESP32 Bluetooth HID native hardware input',
      VIDEO_URL: 'https://github.com/tikmatrix/tikmatrix-desktop/releases/download/short-2026-12-28-iphone-evolution-media/tikmatrix-iphone-evolution-short-upload.mp4',
    },
  })
  assert.equal(res.status, 0, res.stderr)
  assert.match(res.stdout, /=== Telegram Preview ===/)
  assert.match(res.stdout, /=== Discord Webhook Payload Preview ===/)
  const capMatch = res.stdout.match(/Telegram caption length: (\d+)\/1024/)
  assert.ok(capMatch, 'Expected Telegram caption length line')
  assert.ok(Number(capMatch[1]) <= 1024, `Caption length ${capMatch[1]} exceeds 1024`)
})
