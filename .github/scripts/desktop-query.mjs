import assert from 'node:assert/strict'

export async function query(name, args = {}) {
  const response = await fetch('https://mcp.niostack.com/mcp', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60000),
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'User-Agent': 'tikmatrix-desktop/1.0',
      Authorization: 'Bearer ' + process.env.MCP_READONLY_BEARER_TOKEN
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name, arguments: args } })
  })
  assert(response.ok, name + ' HTTP ' + response.status)
  const { result } = await response.json()
  assert(result && !result.isError, name + ' failed')
  return result.structuredContent ?? JSON.parse(result.content.find(x => x.type === 'text').text)
}
