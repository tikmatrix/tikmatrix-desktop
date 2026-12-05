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
