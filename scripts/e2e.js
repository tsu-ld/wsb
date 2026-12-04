import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { file, serve, sleep, spawn } from 'bun'

const frame = (delta, reason) =>
  `data: ${JSON.stringify({ id: 'chunk', object: 'chat.completion.chunk', created: 1, model: 'local-test', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`

async function eventually(read, description, timeout = 15_000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const value = await read()
    if (value) {
      return value
    }
    await sleep(40)
  }
  throw new Error(`Timed out: ${description}`)
}

const cases = [
  'go',
  'claude',
  'claude-agent',
  'claude-stream',
  'claude-sdk',
  'codex',
  'restart',
  'cancel',
  'manual',
  'install',
]
const selected = process.argv[2] ? [process.argv[2]] : cases
assert.ok(selected.every((item) => cases.includes(item)))

for (const scenario of selected) {
  const root = await mkdtemp(join(tmpdir(), 'wsb-'))
  const config = join(root, 'config', 'opencode')
  await mkdir(config, { recursive: true })
  const sessionID = `ses_test${randomUUID().replaceAll('-', '')}`
  const claudeStream = scenario === 'claude-stream' || scenario === 'claude-sdk'
  const sdkOnly = scenario === 'claude-sdk'
  const model = {
    providerID:
      (claudeStream ? 'anthropic' : undefined) ??
      { claude: 'anthropic', 'claude-agent': 'claude-agent', codex: 'openai' }[scenario] ??
      'opencode-go',
    id: scenario === 'claude-agent' ? 'opus' : 'local-test',
  }
  const password = randomUUID()
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    PWD: root,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'data'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_TELEMETRY: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
  }
  const hits = []
  const turnLog = join(root, 'claude-turns.log')
  const turns = async () => {
    if (scenario === 'claude-agent') {
      const text = await file(turnLog)
        .text()
        .catch(() => '')
      hits.splice(
        0,
        hits.length,
        ...text
          .split('\n')
          .filter(Boolean)
          .map((line) => Number(line.split(' ')[1])),
      )
    }
    return hits
  }
  const manualRequests = []
  let until = scenario === 'claude-agent' ? Math.ceil((Date.now() + 20_000) / 1000) * 1000 : 0
  if (scenario === 'claude-agent') {
    Object.assign(env, {
      OPENCODE_CLAUDE_PATH: resolve(import.meta.dir, '../test/fixtures/fake-claude'),
      FAKE_LOG: turnLog,
      FAKE_RESET_SECONDS: String(until / 1000),
    })
  }
  const mock = serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/quota/all')) {
        return Response.json({
          profiles: [
            {
              id: 'demo',
              type: 'claude-max',
              isActive: true,
              windows: [],
              fetchedAt: sdkOnly ? null : Date.now(),
              error: sdkOnly ? 'rate_limited' : null,
              stale: sdkOnly,
            },
          ],
        })
      }
      if (url.pathname.endsWith('/usage/quota')) {
        return Response.json({
          profile: 'demo',
          buckets: [
            {
              type: 'five_hour',
              status: 'rejected',
              resetsAt: until - 1000,
              observedAt: Date.now(),
            },
            { type: 'seven_day', status: 'rejected', resetsAt: until, observedAt: Date.now() },
          ],
          sources: { oauth: sdkOnly ? null : { fetchedAt: Date.now() }, sdk: { entryCount: 2 } },
        })
      }
      if (claudeStream && url.pathname.endsWith('/messages')) {
        const input = await req.json()
        const primary =
          JSON.stringify(input.messages).includes('QUOTA_FIXTURE') &&
          !JSON.stringify(input).includes('You name conversations')
        const now = Date.now()
        if (primary) {
          until ||= now + 4000
          hits.push(now)
        }
        const frames =
          primary && now < until
            ? [
                {
                  type: 'error',
                  error: {
                    type: 'rate_limit_error',
                    message: 'Claude Max rate limit reached. Wait a moment and try again.',
                  },
                },
              ]
            : [
                {
                  type: 'message_start',
                  message: {
                    id: 'fixture',
                    type: 'message',
                    role: 'assistant',
                    model: model.id,
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 0 },
                  },
                },
                {
                  type: 'content_block_start',
                  index: 0,
                  content_block: { type: 'text', text: '' },
                },
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'DONE' },
                },
                { type: 'content_block_stop', index: 0 },
                {
                  type: 'message_delta',
                  delta: { stop_reason: 'end_turn', stop_sequence: null },
                  usage: { output_tokens: 1 },
                },
                { type: 'message_stop' },
              ]
        return new Response(
          frames
            .map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
            .join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (!url.pathname.endsWith('/chat/completions')) {
        return new Response(null, { status: 404 })
      }
      const input = await req.json()
      const primary =
        JSON.stringify(input.messages).includes('QUOTA_FIXTURE') &&
        !JSON.stringify(input.messages).includes('You name conversations')
      if (primary) {
        const now = Date.now()
        if (!until) {
          until = now + (scenario === 'restart' ? 9000 : 4000)
        }
        hits.push(now)
        const manual =
          scenario === 'manual' &&
          JSON.stringify(input.messages).includes('EXPLICIT_MANUAL_OVERRIDE')
        if (manual) {
          manualRequests.push(now)
        }
        if (now < until && !manual) {
          const error =
            scenario === 'claude'
              ? { type: 'rate_limit_error', message: 'Claude Max rate limit reached.' }
              : scenario === 'codex'
                ? {
                    type: 'usage_limit_reached',
                    message: 'The usage limit has been reached',
                    resets_at: until,
                    account_id: 'fixture',
                  }
                : { type: 'GoUsageLimitError', message: 'OpenCode Go rolling usage limit reached' }
          const headers =
            scenario === 'claude' || scenario === 'codex'
              ? {}
              : { 'retry-after': String(Math.ceil((until - now) / 1000)) }
          return Response.json(
            { error, metadata: { limitName: 'rolling' } },
            { status: 429, headers },
          )
        }
      }
      return new Response(
        `${frame({ role: 'assistant', content: 'DONE' }, null)}${frame({}, 'stop')}data: [DONE]\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const reserve = serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const { port } = reserve
  await reserve.stop(true)
  const endpoint = `http://127.0.0.1:${port}`
  const api = async (path, body) => {
    const response = await fetch(
      `${endpoint}${path}${path.includes('?') ? '&' : '?'}location[directory]=${encodeURIComponent(root)}`,
      {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      },
    )
    if (!response.ok) {
      throw new Error(`${path}: ${response.status} ${await response.text()}`)
    }
    const reply = await response.json()
    return path.startsWith('/api/rpc/') ? reply.output : reply.data
  }
  const launch = () =>
    spawn(['opencode', 'serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)], {
      cwd: root,
      env,
      stdout: file(join(root, 'server.log')),
      stderr: file(join(root, 'stderr.log')),
    })
  const ready = () =>
    eventually(
      () =>
        api('/api/plugin')
          .then((plugins) => plugins.some((p) => p.id === 'wsb' && !p.error))
          .catch(() => false),
      'plugin active',
    )
  let service
  try {
    const entry = process.env.QUOTA_RESUME_PLUGIN
      ? resolve(process.env.QUOTA_RESUME_PLUGIN)
      : resolve(import.meta.dir, '..')
    await writeFile(join(config, 'service.json'), JSON.stringify({ password, port }))
    const plugins = [entry]
    if (scenario === 'install') {
      const source = join(root, 'wsb')
      const repo = `file://${resolve(import.meta.dir, '..')}`
      const git = spawn(['git', 'clone', '-q', '--depth', '1', repo, source], { cwd: root, env })
      assert.equal(await git.exited, 0, 'git clone')
      const add = spawn(['opencode', 'plugin', 'add', `git+file://${source}`], {
        cwd: root,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const added = `${await new Response(add.stdout).text()}${await new Response(add.stderr).text()}`
      assert.equal(await add.exited, 0, added)
      plugins.splice(0, 1, ...JSON.parse(await file(join(config, 'opencode.json')).text()).plugins)
      assert.deepEqual(plugins, [`git+file://${source}`], added)
    }
    await writeFile(
      join(config, 'opencode.json'),
      JSON.stringify({
        plugins,
        model: `${model.providerID}/${model.id}`,
        providers: {
          [model.providerID]: {
            package:
              scenario === 'claude-agent'
                ? 'aisdk:@opencode/claude-agent'
                : claudeStream
                  ? '@opencode/ai/providers/anthropic'
                  : '@opencode/ai/providers/openai-compatible',
            activation: 'enabled',
            settings: {
              apiKey: 'dummy',
              baseURL: `http://127.0.0.1:${mock.port}/v1`,
              headers: { 'x-opencode-session': sessionID },
            },
            models: {
              [model.id]: {
                name: 'Local Test',
                limit: { context: 100_000, output: 8192 },
                capabilities: { tools: false },
              },
            },
          },
        },
      }),
    )
    service = launch()
    await ready()
    if (scenario === 'codex') {
      await api('/api/credential', {
        integrationID: 'openai',
        activate: true,
        value: {
          type: 'oauth',
          methodID: 'oauth',
          access: 'fixture',
          refresh: 'fixture',
          expires: Date.now() + 86_400_000,
          metadata: { accountID: 'fixture' },
        },
      })
    }
    await api('/api/session', {
      id: sessionID,
      agent: 'build',
      model,
      title: 'quota fixture',
      location: { directory: root },
    })
    await api(`/api/session/${sessionID}/prompt`, {
      text: 'QUOTA_FIXTURE Reply DONE without tools.',
    })
    await eventually(async () => (await turns()).length, 'first primary request')
    await sleep(350)
    if (claudeStream) {
      const hold = await eventually(
        () => api('/api/rpc/wsb.hold/get', { input: { sessionID } }).catch(() => null),
        'hold for Meridian SSE error',
        2800,
      )
      assert.equal(hold.sessionID, sessionID)
      assert.equal(hold.until, until)
    }
    if (scenario === 'cancel' || scenario === 'manual') {
      await sleep(2000)
      await turns()
      assert.equal(hits.length, 1, 'the plugin holds the turn')
      const hold = await api('/api/rpc/wsb.hold/get', { input: { sessionID } }).catch(() => null)
      assert.equal(hold?.sessionID, sessionID, 'the plugin holds the turn')
    }
    if (scenario === 'restart') {
      service.kill('SIGKILL')
      await service.exited
      service = launch()
      await ready()
      assert.ok(Date.now() < until, 'restart had to finish before the deadline')
    }
    if (scenario === 'cancel' || scenario === 'manual') {
      await api(`/api/session/${sessionID}/interrupt`, { resume: false })
      if (scenario === 'manual') {
        assert.ok(Date.now() < until)
        await api(`/api/session/${sessionID}/prompt`, {
          text: 'QUOTA_FIXTURE EXPLICIT_MANUAL_OVERRIDE',
        })
      } else {
        await sleep(Math.max(0, until - Date.now()) + 500)
        assert.equal(hits.length, 1)
      }
    }
    if (scenario !== 'cancel') {
      const history = await eventually(
        async () => {
          const messages = await api(`/api/session/${sessionID}/message?limit=100`)
          return (
            messages.some(
              (m) =>
                m.type === 'assistant' &&
                m.model?.id === model.id &&
                m.model.providerID === model.providerID &&
                m.content?.some((p) => p.text?.includes('DONE')),
            ) && messages
          )
        },
        'answer in original session and model',
        scenario === 'claude-agent' ? Math.max(0, until + 15_000 - Date.now()) : 15_000,
      )
      assert.equal(history.filter((m) => m.type === 'user').length, scenario === 'manual' ? 2 : 1)
      assert.equal(
        history.filter((m) => m.type === 'synthetic' && m.metadata?.notice !== 'restart').length,
        0,
      )
      if (scenario === 'manual') {
        assert.equal(manualRequests.length, 1)
        assert.ok(manualRequests[0] < until, 'user input is not held by the previous deadline')
        await sleep(Math.max(0, until - Date.now()) + 500)
      } else {
        await turns()
        assert.ok(hits[1] >= until, 'no inference before the latest blocking reset')
      }
      await turns()
      assert.equal(hits.length, 2, JSON.stringify(hits.map((t) => t - until)))
    }
    process.stdout.write(`PASS ${scenario} on OpenCode: ${hits.length} primary request(s)\n`)
  } finally {
    service?.kill()
    if (service) {
      await service.exited
    }
    await mock.stop(true)
    await rm(root, { recursive: true, force: true })
  }
}
