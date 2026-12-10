import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { Engine } from 'claude-code/testing'

import {
  blocking,
  DEFAULT_TIMER_WAKE,
  DEFAULT_WAKE,
  isNear,
  MARK,
  parseWake,
  parseWhen,
  wakeAfter,
} from '../hooks/wake'
import { describeLines, expireLimits, LIMIT_LINE, mergeLimits, parseLines, pokeWasCold, readTiming, warmth } from '../hooks/brew'
import {
  clock,
  defaultEvery,
  dollars,
  equivalents,
  readRate,
  sized,
  nextPokeAt,
  overLine,
  parseClock,
  parseDuration,
  span,
  TTL_1H,
  TTL_5M,
  ttlByPlan,
  ttlFromCost,
  wasWarm,
} from '../hooks/brew'

const PROPS = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 20,
  bodyColumns: 100,
  scroll: { offset: 0, bodyRows: 19 },
  view: {},
}

const MIN = 60_000
const at = (h: number, m: number, day = 4) => new Date(2026, 9, day, h, m).getTime()

test('durations, times and the cadence', () => {
  expect(parseDuration('2h')).toBe(120 * MIN)
  expect(parseDuration('90m')).toBe(90 * MIN)
  expect(parseDuration('1h30m')).toBe(90 * MIN)
  expect(parseDuration('2.5m')).toBe(150_000)
  expect(parseDuration('150s')).toBe(150_000)
  expect(parseDuration('soon')).toBeNull()
  expect(parseDuration('')).toBeNull()
  expect(parseDuration('1 min')).toBe(MIN)
  expect(parseDuration('1min')).toBe(MIN)
  expect(parseDuration('in 5 minutes')).toBe(5 * MIN)
  expect(parseDuration('2 hours')).toBe(120 * MIN)
  expect(parseDuration('1 hour 30 min')).toBe(90 * MIN)
  expect(parseDuration('1h, 30m')).toBe(90 * MIN)
  expect(parseDuration('+90m')).toBe(90 * MIN)
  expect(parseDuration('45 secs')).toBe(45_000)
  expect(parseDuration('5')).toBeNull()
  expect(parseDuration('5 mangoes')).toBeNull()
  expect(parseDuration('monday')).toBeNull()
  expect(parseClock('18:00', at(9, 0))).toBe(at(18, 0))
  expect(parseClock('6pm', at(9, 0))).toBe(at(18, 0))
  expect(parseClock('8:00', at(9, 0))).toBe(at(8, 0, 5))
  expect(parseClock('18', at(9, 0))).toBeNull()
  expect(parseClock('at 3pm', at(9, 0))).toBe(at(15, 0))
  expect(parseClock('6:30 p.m.', at(9, 0))).toBe(at(18, 30))
  expect(parseClock('noon', at(9, 0))).toBe(at(12, 0))
  expect(parseClock('midnight', at(9, 0))).toBe(at(0, 0, 5))
  expect(clock(at(14, 12), at(9, 0))).toBe('14:12')
  expect(span(125 * MIN)).toBe('2h 05m')
  expect(span(12 * MIN)).toBe('12m')
  expect(span(150_000)).toBe('2m 30s')
  expect(span(45_000)).toBe('45s')
  expect(defaultEvery(TTL_1H)).toBe(48 * MIN)
  expect(defaultEvery(TTL_5M)).toBe(4 * MIN)
  expect(ttlByPlan([{ kind: 'five_hour', percentUsed: 19 }])).toBe(TTL_1H)
  expect(ttlByPlan([{ kind: 'five_hour', percentUsed: 100 }])).toBe(TTL_1H)
  expect(ttlByPlan([])).toBe(TTL_5M)
  // two Haiku 1h writes (2x), too large for a web search's $0.01 to explain
  const haiku = 'claude-haiku-4-5-20251001'
  expect(
    ttlFromCost(
      0.242322,
      { input_tokens: 10, output_tokens: 51, cache_read_input_tokens: 20570, cache_creation_input_tokens: 120_000 },
      haiku,
    ),
  ).toBe(TTL_1H)
  expect(
    ttlFromCost(
      0.303015,
      { input_tokens: 10, output_tokens: 74, cache_read_input_tokens: 26348, cache_creation_input_tokens: 150_000 },
      haiku,
    ),
  ).toBe(TTL_1H)
  // 1.25x is a 5m write, or a 1h one priced at the 5m rate: proves nothing
  expect(
    ttlFromCost(
      0.152267,
      { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 20570, cache_creation_input_tokens: 120_000 },
      haiku,
    ),
  ).toBeNull()
  // a real Haiku 2x, but a 5.8k write: one web search moves its rate by 1.7, so proves nothing
  expect(
    ttlFromCost(
      0.013878,
      { input_tokens: 10, output_tokens: 51, cache_read_input_tokens: 20570, cache_creation_input_tokens: 5778 },
      haiku,
    ),
  ).toBeNull()
  // too little written to tell, an unknown price, a subagent's cost mixed in
  expect(
    ttlFromCost(
      0.002,
      { input_tokens: 10, output_tokens: 40, cache_read_input_tokens: 20570, cache_creation_input_tokens: 200 },
      haiku,
    ),
  ).toBeNull()
  expect(
    ttlFromCost(
      0.2423,
      { input_tokens: 10, output_tokens: 51, cache_read_input_tokens: 20570, cache_creation_input_tokens: 120_000 },
      'other',
    ),
  ).toBeNull()
  expect(
    ttlFromCost(
      0.3,
      { input_tokens: 10, output_tokens: 51, cache_read_input_tokens: 20570, cache_creation_input_tokens: 120_000 },
      haiku,
    ),
  ).toBeNull()
  // US requests cost x1.1, unseen by the hook (no inference_geo): a 1h write (0.2470, US 0.2717)
  // proves 1h either way, a 5m one (0.1570, US 0.1727) proves nothing
  const sonnet = 'claude-sonnet-5-5'
  const us = {
    input_tokens: 10,
    output_tokens: 300,
    cache_read_input_tokens: 40_000,
    cache_creation_input_tokens: 60_000,
  }
  expect(ttlFromCost(0.24702, us, sonnet)).toBe(TTL_1H)
  expect(ttlFromCost(0.271722, us, sonnet)).toBe(TTL_1H)
  expect(ttlFromCost(0.15702, us, sonnet)).toBeNull()
  expect(ttlFromCost(0.172722, us, sonnet)).toBeNull()
  // Fable 5.2 at $8: a 100k write is $1.60 at 1h, $1.00 at 5m
  const fable = {
    input_tokens: 10,
    output_tokens: 50,
    cache_read_input_tokens: 20_000,
    cache_creation_input_tokens: 100_000,
  }
  expect(ttlFromCost(1.60608, fable, 'claude-fable-5-2')).toBe(TTL_1H)
  expect(ttlFromCost(1.00608, fable, 'claude-fable-5-2')).toBeNull()
  // a write small against the read says nothing even at 2x: the x1.1 on the read alone could explain it
  expect(
    ttlFromCost(
      0.104,
      { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 400_000, cache_creation_input_tokens: 3000 },
      'claude-opus-5-5',
    ),
  ).toBeNull()
  expect(nextPokeAt(0, MIN)).toBeNull()
  expect(nextPokeAt(1000, MIN)).toBe(1000 + MIN)
  expect(wasWarm({ cache_read_input_tokens: 90_000, cache_creation_input_tokens: 200 })).toBe(true)
  expect(wasWarm({ cache_read_input_tokens: 0, cache_creation_input_tokens: 90_000 })).toBe(false)
  expect(wasWarm(undefined)).toBeNull()
  expect(overLine([{ kind: 'five_hour', percentUsed: 89 }])).toBeNull()
  expect(overLine([{ kind: 'five_hour', percentUsed: 91.4 }])).toEqual({ label: '5h', percent: 91, resetsAt: null })
  expect(overLine([{ kind: 'seven_day', percentUsed: 95 }])?.label).toBe('weekly')
})

// The next request's usage, for the turn.step stand-in.
let stepResult: object | null = null
// Claude Code's running cost estimate, if a test sets one; each request adds `stepCost`
let sessionCost: number | undefined
let stepCost = 0
// the lines caffeine wrote to the transcript
let logged: string[] = []
// Claude Code's prompt cache report, if a test sets one
let cacheReport: object | undefined
// null: the next request gets no response
let stepStop: string | null = 'end_turn'
// what a fork answers (null: nothing to fork, as after a restart), and the prompts forked
let forkUsage: object | null = null
let forked: string[] = []
// the session's tools, as names
let tools: string[] = []

// The engine beneath caffeine: the UI ops, the prompts it submits, the turns.
function world(on: On, submitted: string[], crons: { cron: string; prompt: string }[] = [], pushed: string[] = []) {
  on('tool.call', ($, e) => {
    if (e.tool === 'CronCreate') {
      crons.push({ cron: String(e.cron), prompt: String(e.prompt) })
      return {
        result: { id: ['job1', 'job2', 'job3'][crons.length - 1] ?? 'job', humanSchedule: 'once', recurring: false },
      }
    }
    if (e.tool === 'CronDelete') return { result: { id: String(e.id) } }
    if (e.tool === 'CronList') return { result: { jobs: [] } }
    if (e.tool === 'PushNotification') {
      pushed.push(String(e.message))
      return { result: { message: String(e.message) } }
    }
    return { deny: 'unexpected' }
  })
  forkUsage = null
  forked = []
  tools = ['Read', 'Bash']
  on('model.fork', ($, e) => {
    forked.push(e.prompt)
    return {
      value: forkUsage
        ? { isAnswered: true, text: 'okay', usage: forkUsage }
        : { isAnswered: false, reason: 'nothing-to-fork' },
    } as never
  })
  on('tool.list', () => ({ value: tools.map((name) => ({ name, description: name, mcp: false })) }) as never)
  on('ui.toast', () => ({ value: undefined }))
  logged = []
  on('ui.log', ($, e) => {
    logged.push(JSON.stringify(e))
    return { value: undefined }
  })
  on('ui.invalidate', () => ({ value: undefined }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.focus', () => ({}))
  on('command.register', () => ({ value: undefined }) as never)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  sessionCost = undefined
  stepCost = 0
  cacheReport = undefined
  stepStop = 'end_turn'
  on(
    'session.usage',
    () =>
      ({
        value: {
          rateLimits: [],
          ...(sessionCost === undefined ? {} : { cost: { usd: sessionCost } }),
          ...(cacheReport === undefined ? {} : { promptCache: cacheReport }),
        },
      }) as never,
  )
  on('session.measure', ($, e) => ({ changed: e.changed }) as never)
  on('prompt.submit', ($, e) => {
    submitted.push(e.text)
    return { text: e.text }
  })
  on('turn.start', ($, e) => ({ turnId: e.turnId }))
  on('session.compact', ($, e) => ({ messages: e.messages }) as never)
  on('session.end', ($, e) => ({ sessionId: e.sessionId }) as never)
  on('turn.complete', ($, e) => ({ text: e.answer }))
  // A step handler must be a generator even when it streams nothing.
  // eslint-disable-next-line require-yield
  on('turn.step', async function* ($, e) {
    if (sessionCost !== undefined) sessionCost += stepCost
    return {
      turnId: e.turnId,
      index: e.index,
      answer: 'okay',
      toolUses: [],
      stopReason: stepStop,
      usage: stepResult,
    } as never
  })
  // what another mod (clawd-buddy) or the engine draws in the band beneath caffeine
  on('ui.render', ($, e) => {
    const { Box } = $.ui.resolve(e)
    return <Box key="beneath" />
  })
}

// One main-thread turn: its start, one request, its end.
async function turn(
  $: Engine,
  id: string,
  text: string,
  usage?: object,
  stepUsage?: object,
  model = 'claude-opus-5-5',
) {
  await $.turn.start({ text, turnId: id })
  stepResult = stepUsage ?? null
  for await (const _ of $.turn.step({ turnId: id, index: 0, model, messageCount: 3 } as never)) {
    // nothing streams
  }
  await $.turn.complete({
    answer: 'okay',
    durationMs: 900,
    isAborted: false,
    turnId: id,
    reason: 'answer',
    usage,
  } as never)
}

// A main-thread turn whose one request gets no response and that ends on an API error.
async function failedTurn($: Engine, id: string, text: string) {
  await $.turn.start({ text, turnId: id })
  stepResult = null
  stepStop = null
  for await (const _ of $.turn.step({ turnId: id, index: 0, model: 'claude-opus-5-5', messageCount: 3 } as never)) {
    // nothing streams
  }
  stepStop = 'end_turn'
  await $.turn.complete({ answer: '', durationMs: 900, isAborted: false, turnId: id, reason: 'error' } as never)
}

const run = ($: Engine, args: string) =>
  $.command.run({
    command: 'caffeine',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: false, columns: 100 },
  })

// over three hours of 5-second ticks
test('on, it pokes 48 minutes after the last request on a 1h cache, and not on a cold one', { timeoutMs: 15_000 }, async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })

  expect((await run($, 'on')).text).toContain('until you turn it off, poking 48m after the last request (1h cache)')
  await turn($, 't1', 'fix the tests')
  await time.advance(47 * MIN)
  expect(submitted).toEqual([])
  await time.advance(1 * MIN + 5_000)
  expect(submitted).toEqual(['poke, just say okay'])

  // the poke's own turn: warm, counted, and the next one 48 minutes after it
  await turn($, 't2', 'poke, just say okay', {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 40,
    model: 'claude-opus-5-5',
  })
  expect((await run($, 'status')).text).toContain('1 poke')
  expect((await run($, 'status')).text).toContain('found the cache warm')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(2)
  await turn($, 't3', 'poke, just say okay')

  // turned on again after the TTL ran out: no poke into a cold cache
  await run($, 'off')
  await time.advance(70 * MIN)
  await run($, 'on')
  await time.advance(10_000)
  expect(submitted.length).toBe(2)
  expect((await run($, 'status')).text).toContain('cache went cold')

  expect((await run($, 'off')).text).toBe('Caffeine off.')
})

test('the band toggles it, edits the message, and draws what is beneath', async ($, on) => {
  mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  world(on, [])
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })

  for (const surface of ['terminal', 'desktop'] as const) {
    const mount = () => $.ui.mount({ plugin: 'cache-caffeine', surface, component: 'AbovePrompt', props: PROPS })
    let ui = await mount()
    expect(JSON.stringify(await ui.drawn())).toContain('caffeine off')
    expect(await ui.find({ key: 'beneath' })).toBeDefined()
    await ui.press({ key: 'caffeine-toggle' })
    await ui.unmount()
    ui = await mount()
    expect(JSON.stringify(await ui.drawn())).toContain('waits for the first reply')

    await ui.press({ key: 'caffeine-edit' })
    await ui.unmount()
    ui = await mount()
    expect(await ui.find({ key: 'caffeine-message' })).toBeDefined()
    await ui.input({ key: 'caffeine-message', text: `still there? (${surface})` })
    expect((await run($, 'message')).text).toBe(`The poke says: still there? (${surface})`)
    await ui.unmount()
    ui = await mount()
    expect(await ui.find({ key: 'caffeine-message' })).toBeUndefined()
    await ui.press({ key: 'caffeine-toggle' })
    await ui.unmount()
  }
  expect((await run($, 'message reset')).text).toBe('The poke now says: poke, just say okay')

  // bandless: the row steps aside for the other mods' rows
  expect((await run($, 'band off')).text).toContain('status line')
  const ui = await $.ui.mount({ plugin: 'cache-caffeine', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(JSON.stringify(await ui.drawn())).not.toContain('caffeine')
  expect(await ui.find({ key: 'beneath' })).toBeDefined()
})

test('it wears off, turns itself off when idle, and pauses near the usage limit', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })

  expect((await run($, 'warm 1h')).text).toBe('Caffeine on, keeping the cache warm until 10:00.')
  await turn($, 't1', 'hello')
  await time.advance(4 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  await turn($, 't2', 'poke, just say okay')
  await time.advance(61 * MIN)
  expect((await run($, 'status')).text).toContain('caffeine off')

  // idle: off after 20 minutes with only pokes
  expect((await run($, 'idle 20m')).text).toContain('after 20m')
  await run($, 'on')
  for (let i = 0; i < 10; i++) {
    await time.advance(4 * MIN + 5_000)
    if (submitted.length > i + 1) await turn($, `p${i}`, 'poke, just say okay')
  }
  expect((await run($, 'status')).text).toContain('caffeine off')
  const sent = submitted.length

  // no end: asked first (no dialog here, so it says how to confirm); a yes removes the stop
  expect((await run($, 'forever')).text).toContain('/caffeine forever yes confirms it')
  expect((await run($, 'status')).text).toContain('Off by itself after 20m idle')
  expect((await run($, 'idle off yes')).text).toContain('Caffeine on with no end')
  expect((await run($, 'status')).text).toContain('until you turn it off\nCache TTL')
  expect((await run($, 'status')).text).toContain('No idle stop this time: on until you turn it off')
  // off, then on again: the idle stop is back
  await run($, 'off')
  await run($, 'on')
  expect((await run($, 'status')).text).toContain('until you turn it off (or 20m idle)')
  expect((await run($, 'status')).text).toContain('Off by itself after 20m idle')

  // near the 5-hour line: paused, no pokes
  await run($, 'idle off yes')
  await run($, 'on')
  await turn($, 't3', 'more work')
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 1000, max: 200000, percent: 0.5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 93, resetsAt: new Date(at(14, 0)).toISOString() }],
  } as never)
  await time.advance(4 * MIN)
  expect(submitted.length).toBe(sent)
  expect((await run($, 'status')).text).toContain('paused · 5h limit 93%')

  // a subscription (it has rate-limit windows) defaults to the 1h cache
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (the subscription default)')
  expect((await run($, 'ttl 5m')).text).toContain('Cache TTL 5m')
  expect((await run($, 'every 10m')).text).toContain('past the 5m cache')
  expect((await run($, 'ttl 1h')).text).toContain('Cache TTL 1h')
  expect((await run($, 'every 10m')).text).toBe('Poking 10m after the last request.')
  expect((await run($, 'nonsense')).text).toContain('Not a caffeine command')
})

test('the wake: windows and times', () => {
  const five = { kind: 'five_hour', percentUsed: 100, resetsAt: new Date(at(14, 10)).toISOString() }
  const week = { kind: 'seven_day', percentUsed: 40, resetsAt: new Date(at(9, 0, 8)).toISOString() }
  expect(blocking([five, week])?.label).toBe('5h')
  expect(blocking([five, { ...week, percentUsed: 100 }])?.label).toBe('weekly')
  expect(isNear([{ ...five, percentUsed: 89 }])).toBe(false)
  expect(isNear([{ ...five, percentUsed: 90 }])).toBe(true)
  expect(new Date(wakeAfter(at(14, 10))).getMinutes()).toBe(12)
  expect(new Date(wakeAfter(at(14, 28))).getMinutes()).toBe(31)
  expect(parseWhen('+1h30m', at(9, 0))).toBe(at(10, 30))
  expect(parseWhen('2:30pm', at(9, 0))).toBe(at(14, 30))
  expect(parseWhen('soon', at(9, 0))).toBeNull()
  expect(parseWhen('1 min', at(9, 0))).toBe(at(9, 1))
  expect(parseWhen('in 20 minutes', at(9, 0))).toBe(at(9, 20))
  expect(parseWhen('at 3pm', at(9, 0))).toBe(at(15, 0))
  expect(parseWake('20 min check the build', at(9, 0))).toEqual({ at: at(9, 20), text: 'check the build' })
  expect(parseWake('1 hour 30 min', at(9, 0))).toEqual({ at: at(10, 30), text: '' })
  expect(parseWake('at 3pm run the tests', at(9, 0))).toEqual({ at: at(15, 0), text: 'run the tests' })
  expect(parseWake('20 min 5 things', at(9, 0))).toEqual({ at: at(9, 20), text: '5 things' })
  expect(parseWake('check the build', at(9, 0))).toBeNull()
})

test('cost: per-model cache read rates and the poke against a rewrite', () => {
  expect(readRate('claude-opus-5-5')).toBe(0.05)
  expect(readRate('claude-fable-5-1')).toBe(0.025)
  expect(readRate('claude-fable-5-2')).toBe(0.025)
  expect(readRate('claude-mythos-5-2')).toBe(0.025)
  expect(readRate('claude-fable-5')).toBe(0.1)
  expect(readRate('claude-sonnet-5-5')).toBe(0.05)
  expect(readRate('claude-sonnet-5')).toBe(0.1)
  expect(dollars(1_000_000, 'claude-fable-5-2')).toBe('about $8.00')
  expect(dollars(1_000_000, 'claude-fable-5-1')).toBe('about $10.00')
  expect(dollars(1_000_000, 'claude-haiku-5-5')).toBe('')
  const poke = {
    input_tokens: 40,
    output_tokens: 10,
    cache_read_input_tokens: 100_000,
    cache_creation_input_tokens: 60,
  }
  expect(equivalents(poke, 'claude-opus-5-5', 3_600_000)).toBe(40 + 50 + 5000 + 120)
  expect(sized(284_000)).toBe('284k')
  expect(sized(7300)).toBe('7.3k')
  expect(dollars(1_000_000, 'claude-opus-5-5')).toBe('about $4.00')
  expect(dollars(100, 'claude-opus-5-5')).toBe('under $0.01')
  expect(dollars(100, 'some-other-model')).toBe('')
})

test('near the limit the band offers a wake; a press books it and keeps the cache warm until it fires', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const resetsAt = at(11, 0)
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 1000, max: 200000, percent: 0.5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 96, resetsAt: new Date(resetsAt).toISOString() }],
  } as never)

  const mount = () =>
    $.ui.mount({ plugin: 'cache-caffeine', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  let ui = await mount()
  expect(JSON.stringify(await ui.drawn())).toContain('5h limit 96%')
  expect(await ui.find({ key: 'beneath' })).toBeDefined()
  await ui.press({ key: 'caffeine-wake' })
  await time.advance(100)
  // caffeine came on with the wake, until it
  expect((await run($, 'status')).text).toContain(`until ${clock(wakeAfter(resetsAt), at(9, 0))}`)
  expect((await run($, 'status')).text).toContain(`Wake: Claude continues at ${clock(wakeAfter(resetsAt), at(9, 0))}`)
  await ui.unmount()
  ui = await mount()
  expect(JSON.stringify(await ui.drawn())).toContain('Claude continues at')

  // cancelling the wake turns off what it turned on
  await ui.press({ key: 'caffeine-wake-cancel' })
  expect((await run($, 'status')).text).toContain('caffeine off')
  expect((await run($, 'status')).text).toContain('Wake: none booked.')
  await ui.unmount()

  // a wake at a time: nothing before it, the wake prompt at it
  expect((await run($, 'wake prompt run the tests again')).text).toContain('run the tests again')
  expect((await run($, '90 minutes')).text).toContain('Booking the wake for 10:30 (in 1h 30m)')
  await time.advance(100)
  await time.advance(89 * MIN)
  expect(submitted.filter((t) => t.startsWith(MARK))).toEqual([])
  await time.advance(1 * MIN + 5_000)
  expect(submitted.filter((t) => t.startsWith(MARK))).toEqual([`${MARK} run the tests again`])
  expect((await run($, 'status')).text).toContain('Wake: none booked.')
  expect((await run($, 'wake auto on')).text).toContain('on.')
  expect((await run($, 'wake nonsense')).text).toContain('Not a time I know')
  expect((await run($, 'nonsense')).text).toContain('Not a caffeine command')
  expect((await run($, 'wake 1 min')).text).toContain('(in 1m)')
  expect((await run($, 'in 2 hours')).text).toContain('(in 2h 00m)')
})

test('a booked wake survives a reload of the mod', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  // the test host has no session id, which reads as ''
  mock.store(on, { wake: { session: '', at: at(12, 0), label: '5h' } })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await time.advance(100)
  expect((await run($, 'status')).text).toContain('Wake: Claude continues at 12:00')
  // a limit wake says the limit reset
  for (let i = 0; i < 18; i++) await time.advance(10 * MIN)
  expect(submitted.filter((t) => t.startsWith(MARK))).toEqual([`${MARK} ${DEFAULT_WAKE}`])
})

test('a wake at a time says so, unless it was given words of its own', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  expect((await run($, '1 min')).text).toContain('(in 1m)')
  await time.advance(100)
  await time.advance(1 * MIN)
  expect(submitted.filter((t) => t.startsWith(MARK))).toEqual([`${MARK} ${DEFAULT_TIMER_WAKE}`])
  // the wake's own turn runs before the next prompt can go out
  await turn($, 'w1', submitted.at(-1)!)
  expect((await run($, '2 min check the build')).text).toContain('(in 2m), to say: check the build')
  await time.advance(100)
  expect((await run($, 'status')).text).toContain('told: check the build')
  // the 5s tick that comes after the wake time sends it
  await time.advance(2 * MIN + 5_000)
  expect(submitted.filter((t) => t.startsWith(MARK))).toEqual([
    `${MARK} ${DEFAULT_TIMER_WAKE}`,
    `${MARK} check the build`,
  ])
  expect((await run($, 'wake prompt be brief')).text).toContain('be brief')
  expect((await run($, 'wake prompt default')).text).toContain('Back to the defaults')
})

test('auto turns it on past the context size, once; away 1h; cost reads the session', async ($, on) => {
  mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  world(on, [])
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const measure = (n: number) =>
    $.session.measure({
      changed: ['context'],
      context: { tokens: n, max: 1_000_000, percent: n / 1e4 },
      rateLimits: [],
    } as never)

  expect((await run($, 'cost')).text).toContain('No reply yet')
  expect((await run($, 'auto 100k')).text).toContain('passes 100k tokens')
  await measure(90_000)
  expect((await run($, 'status')).text).toContain('caffeine off')
  await turn($, 't1', 'read the whole repo')
  await measure(120_000)
  expect((await run($, 'status')).text).toContain('caffeine on')
  // turned off by hand: auto leaves it off for the session
  await run($, 'off')
  await measure(130_000)
  expect((await run($, 'status')).text).toContain('caffeine off')

  const cost = (await run($, 'cost')).text
  expect(cost).toContain('Context 130k tokens on claude-opus-5-5, 1h cache')
  expect(cost).toContain('cache read at 0.05x')
  expect(cost).toContain('written again at 2x')
  expect(cost).toContain('A rewrite costs about 39 pokes')

  // on with no end the row says so; a set length says when it ends
  await run($, 'on')
  const ui = await $.ui.mount({ plugin: 'cache-caffeine', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  expect(JSON.stringify(await ui.drawn())).toContain('until you turn it off (or 8h idle)')
  expect(await ui.find({ key: 'caffeine-away' })).toBeUndefined()
  await ui.unmount()
  expect((await run($, 'warm')).text).toBe('Caffeine on, keeping the cache warm until 10:00.')
  expect((await run($, 'warm 30m')).text).toBe('Caffeine on, keeping the cache warm until 09:30.')
  expect((await run($, 'status')).text).toContain('until 09:30 (30m left)')
})

test('a 5m-rate cost leaves the subscription at 1h; a 1h-rate cost proves it', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  sessionCost = 0
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 30_000, max: 200_000, percent: 15 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 3, resetsAt: new Date(at(13, 0)).toISOString() }],
  } as never)
  const haiku = 'claude-haiku-4-5-20251001'
  const request = async (id: string, cost: number, usage: object) => {
    stepCost = cost
    await turn($, id, 'work', undefined, { ...usage, model: haiku }, haiku)
  }

  // a 1.25x write: the cost cannot tell, so the subscription's 1h stands
  await request('t1', 0.009781, {
    input_tokens: 10,
    output_tokens: 40,
    cache_read_input_tokens: 20570,
    cache_creation_input_tokens: 6011,
  })
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (the subscription default)')
  await run($, 'on')
  await time.advance(4 * MIN + 5_000)
  expect(submitted.length).toBe(0)
  await time.advance(44 * MIN)
  expect(submitted.length).toBe(1)

  // a write priced at 2x proves 1h, whatever the plan says
  await run($, 'off')
  await request('t2', 0.290265, {
    input_tokens: 10,
    output_tokens: 51,
    cache_read_input_tokens: 500_000,
    cache_creation_input_tokens: 120_000,
  })
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (measured from what requests cost)')
})

// A Haiku session with a 1h reading (a 120k write at 2x), 20 minutes before the next request.
async function measured1h($: Engine, on: On, time: ReturnType<typeof mock.clock>, submitted: string[]) {
  mock.store(on)
  world(on, submitted)
  sessionCost = 0
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 30_000, max: 200_000, percent: 15 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 3, resetsAt: new Date(at(13, 0)).toISOString() }],
  } as never)
  const haiku = 'claude-haiku-4-5-20251001'
  const request = async (id: string, text: string, cost: number, usage: object) => {
    stepCost = cost
    await turn($, id, text, { ...usage, model: haiku }, { ...usage, model: haiku }, haiku)
  }
  await request('t1', 'work', 0.242322, {
    input_tokens: 10,
    output_tokens: 51,
    cache_read_input_tokens: 20570,
    cache_creation_input_tokens: 120_000,
  })
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (measured from what requests cost)')
  await time.advance(20 * MIN)
  return request
}

test('a turn that finds the cache cold inside the hour, with no 1h reading of its own, takes the reading back', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  const request = await measured1h($, on, time, [])
  // rewritten 20 minutes in, at no cost caffeine can read: timing's 5m stands
  await request('t2', 'more', 0, {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 89_000,
  })
  const status = (await run($, 'status')).text
  expect(status).toContain('Cache TTL 5m (measured from request timing)')
  expect(status).not.toContain('measured from what requests cost')
})

test('a rewrite inside the hour at the 1h rate keeps the reading: a prefix change, not an expiry', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  const request = await measured1h($, on, time, [])
  // an MCP reconnect changed the prefix: the rewrite prices at 2x again (0.240125), so 1h holds over timing's 5m
  await request('t2', 'more', 0.240125, {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 120_000,
  })
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (measured from what requests cost)')
})

test('a chance 1h cost reading is taken back by a cold cache inside the hour; pokes go back to 4 minutes', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  sessionCost = 0
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 30_000, max: 200_000, percent: 15 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 3, resetsAt: new Date(at(13, 0)).toISOString() }],
  } as never)
  const haiku = 'claude-haiku-4-5-20251001'
  const request = async (id: string, text: string, cost: number, usage: object) => {
    stepCost = cost
    await turn($, id, text, { ...usage, model: haiku }, { ...usage, model: haiku }, haiku)
  }

  // a 5m write (0.139767) plus a subagent's $0.0825 in the same delta (indistinguishable to the hook) reads as 1h
  await request('t1', 'work', 0.222267, {
    input_tokens: 10,
    output_tokens: 40,
    cache_read_input_tokens: 20570,
    cache_creation_input_tokens: 110_000,
  })
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (measured from what requests cost)')
  await run($, 'on')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)

  // the poke finds the cache cold 48 minutes in: the reading is gone, timing says 5m, and caffeine is off
  await request('p1', 'poke, just say okay', 0, {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 89_000,
  })
  const status = (await run($, 'status')).text
  expect(status).toContain('caffeine off')
  expect(status).toContain('Cache TTL 5m (measured from request timing)')
  expect(status).not.toContain('measured from what requests cost')

  // on again: the next request's poke comes 4 minutes after it
  await run($, 'on')
  await request('t2', 'back', 0, {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 40,
  })
  await time.advance(4 * MIN + 5_000)
  expect(submitted.length).toBe(2)
})

test('a pinned TTL outranks a cost reading', async ($, on) => {
  mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_5M })
  world(on, [])
  sessionCost = 0
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const haiku = 'claude-haiku-4-5-20251001'
  stepCost = 0.242322
  await turn(
    $,
    't1',
    'work',
    undefined,
    {
      input_tokens: 10,
      output_tokens: 51,
      cache_read_input_tokens: 20570,
      cache_creation_input_tokens: 120_000,
      model: haiku,
    },
    haiku,
  )
  expect((await run($, 'status')).text).toContain('Cache TTL 5m (set with /caffeine ttl)')
  expect((await run($, 'on')).text).toContain('poking 4m after the last request (5m cache)')
})

test('timing: a read after 5.5 minutes proves 1h, a rewrite under an hour means 5m, exempt after a compaction', () => {
  const read = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 300 }
  const wrote = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 2_000,
    cache_creation_input_tokens: 88_000,
  }
  expect(readTiming(20 * MIN, read, false)).toEqual({ isCold: false, ttl: TTL_1H })
  expect(readTiming(4 * MIN, read, false)).toEqual({ isCold: false, ttl: null })
  expect(readTiming(20 * MIN, wrote, false)).toEqual({ isCold: true, ttl: TTL_5M })
  expect(readTiming(90 * MIN, wrote, false)).toEqual({ isCold: true, ttl: null })
  expect(readTiming(20 * MIN, wrote, true)).toEqual({ isCold: false, ttl: null })
  expect(readTiming(20 * MIN, { ...wrote, cache_creation_input_tokens: 8_000 }, false)).toEqual({
    isCold: false,
    ttl: null,
  })
  expect(pokeWasCold(read)).toBe(false)
  expect(pokeWasCold(wrote)).toBe(true)
})

test('a poke that finds the cache cold turns caffeine off; timing sets the TTL where cost cannot', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on)
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const big = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 90_000,
    cache_creation_input_tokens: 300,
    model: 'some-new-model',
  }

  // a request read the cache after 20 minutes: the TTL is 1h, measured from timing
  await turn($, 't1', 'hello', undefined, big)
  await time.advance(20 * MIN)
  await turn($, 't2', 'more', undefined, big)
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (measured from request timing)')

  await run($, 'on')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  const cold = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 89_000,
    model: 'some-new-model',
  }
  await turn($, 'p1', 'poke, just say okay', cold, cold)
  const status = (await run($, 'status')).text
  expect(status).toContain('caffeine off')
  expect(status).toContain('The last poke, at 10:08 by turn, found the cache cold.')
  expect(status).toContain('The cache last went cold before 10:08, after 48m idle.')
})

// over two hours of 5-second ticks
test('a turn left open on a question is kept warm by forks, which leave the conversation alone', { timeoutMs: 15_000 }, async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  const warm = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 40 }
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')

  // the turn's request asks a question, and the turn waits on the person
  await $.turn.start({ text: 'plan it', turnId: 't1' })
  stepResult = null
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', messageCount: 3 } as never)) {
    // nothing streams
  }
  await time.advance(48 * MIN + 5_000)
  expect(submitted).toEqual([])
  expect(forked.length).toBe(1)
  expect(logged.join('\n')).toContain('a fork poke got no reply (nothing-to-fork)')
  // nothing to fork: tried again a minute later, not every tick
  await time.advance(30_000)
  expect(forked.length).toBe(1)
  forkUsage = warm
  await time.advance(35_000)
  expect(forked.length).toBe(2)
  expect(forked[1]).toMatch(/^poke, just say okay\n\nYou have no tools here/)
  expect(logged.join('\n')).toContain('poked by a fork: read 90k from the cache, wrote 40; it said: \\"okay\\"')
  expect(submitted).toEqual([])
  const status = (await run($, 'status')).text
  expect(status).toContain('1 poke, last 09:49 by fork')
  expect(status).toContain('The last poke, at 09:49 by fork, found the cache warm.')

  // the fork read the cache: the next one 48 minutes after it
  await time.advance(47 * MIN)
  expect(forked.length).toBe(2)
  await time.advance(1 * MIN + 5_000)
  expect(forked.length).toBe(3)

  // a fork that found the cache cold turns caffeine off
  forkUsage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 1_000, cache_creation_input_tokens: 89_000 }
  await time.advance(48 * MIN + 5_000)
  expect(forked.length).toBe(4)
  expect((await run($, 'status')).text).toContain('caffeine off')
  expect(submitted).toEqual([])
})

test('an idle session is poked by forks, but by a turn once the tool list changed or with forks off', { timeoutMs: 15_000 }, async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  forkUsage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 }
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')
  await turn($, 't1', 'fix the tests')

  await time.advance(48 * MIN + 5_000)
  expect(forked.length).toBe(1)
  expect(submitted).toEqual([])

  // an MCP server came while the session sat idle: the fork would warm the old tools
  tools = ['Read', 'Bash', 'mcp__docs__search']
  await time.advance(48 * MIN + 5_000)
  expect(forked.length).toBe(1)
  expect(submitted).toEqual(['poke, just say okay'])
  await turn($, 'p1', 'poke, just say okay')

  // the poke's request carried the new tools: forks again
  await time.advance(48 * MIN + 5_000)
  expect(forked.length).toBe(2)

  expect((await run($, 'fork off')).text).toContain('turns of their own')
  await time.advance(48 * MIN + 5_000)
  expect(forked.length).toBe(2)
  expect(submitted.length).toBe(2)
  expect((await run($, 'status')).text).toContain('pokes by turn')
})

const SUMMARY = [{ role: 'user', text: 'the summary', toolUses: [] }]

test('a compaction or a /clear holds the pokes until the next message, and its rewrite is not a cold poke', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const wrote = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 57_000,
    model: 'claude-opus-5-5',
  }
  const read = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 57_000,
    cache_creation_input_tokens: 40,
    model: 'claude-opus-5-5',
  }

  await run($, 'on')
  await turn($, 't1', 'fix the tests')
  await time.advance(10 * MIN)

  // a precompute and a subagent's compaction leave the cache alone
  await $.session.compact({ trigger: 'precompute', messages: SUMMARY } as never)
  await $.session.compact({ trigger: 'auto', agentId: 'a1', messages: SUMMARY } as never)
  expect((await run($, 'status')).text).toContain('poke at 09:48')

  // /compact: no poke pays for the rewrite
  await $.session.compact({ trigger: 'manual', messages: SUMMARY } as never)
  expect((await run($, 'status')).text).toContain('waits for your next message after the compaction')
  await time.advance(60 * MIN)
  expect(submitted).toEqual([])

  // the person's next message writes it, unremarked, and the pokes start again from there
  await turn($, 't2', 'where were we', wrote, wrote)
  await time.advance(48 * MIN + 5_000)
  expect(submitted).toEqual(['poke, just say okay'])
  await turn($, 'p1', 'poke, just say okay', read, read)
  expect((await run($, 'status')).text).toContain('found the cache warm')

  // /clear holds them the same way
  await $.session.end({ reason: 'clear', sessionId: 's1' } as never)
  expect((await run($, 'status')).text).toContain('waits for your next message after the /clear')
  await time.advance(60 * MIN)
  expect(submitted.length).toBe(1)
})

test('a poke that is the first request on another model writes the cache without turning off', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const wrote = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 1_000,
    cache_creation_input_tokens: 57_000,
    model: 'claude-sonnet-5-5',
  }

  await run($, 'on')
  await turn($, 't1', 'fix the tests')
  // /model while idle: no hook fires, so the poke is the first request on the new model
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  await turn($, 'p1', 'poke, just say okay', wrote, wrote, 'claude-sonnet-5-5')
  const status = (await run($, 'status')).text
  expect(status).toContain('caffeine on')
  expect(status).not.toContain('found the cache cold')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(2)
})

test('the cup cools from 100F with steam to 40F without', () => {
  const ttl = 60 * MIN
  expect(warmth(ttl, ttl)).toEqual({ degrees: 100, steam: '≋≋≋', color: '#ff5a36' })
  expect(warmth(ttl, ttl, 1).steam).toBe('≈≋≈')
  expect(warmth(ttl / 2, ttl)).toEqual({ degrees: 70, steam: '≈ ≈', color: '#ff9a3c' })
  expect(warmth(ttl * 0.2, ttl).degrees).toBe(52)
  expect(warmth(ttl * 0.2, ttl).steam).toBe(' ~ ')
  expect(warmth(0, ttl)).toEqual({ degrees: 40, steam: '   ', color: '#5b8fd9' })
  expect(warmth(-5 * MIN, ttl).degrees).toBe(40)
})

test('the band draws the cup: --F before a reply, then the temperature, cooling', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  world(on, [])
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const mount = () =>
    $.ui.mount({ plugin: 'cache-caffeine', surface: 'terminal', component: 'AbovePrompt', props: PROPS })
  let ui = await mount()
  let drawn = JSON.stringify(await ui.drawn())
  expect(drawn).toContain('c[_]')
  expect(drawn).toContain('--°F')
  await ui.unmount()
  await turn($, 't1', 'hello')
  ui = await mount()
  drawn = JSON.stringify(await ui.drawn())
  expect(drawn).toContain('100°F')
  expect(drawn).toContain('≋≋≋')
  await ui.unmount()
  await time.advance(30 * MIN)
  ui = await mount()
  drawn = JSON.stringify(await ui.drawn())
  expect(drawn).toContain('70°F')
  expect(drawn).not.toContain('≋')
  await ui.unmount()
})

test('the pause lines: set per window, off, back to the default; a passed reset empties a window', () => {
  const five = (percentUsed: number, resetsAt?: number) => ({
    kind: 'five_hour',
    percentUsed,
    ...(resetsAt ? { resetsAt: new Date(resetsAt).toISOString() } : {}),
  })
  expect(overLine([five(93)], { five_hour: 95, seven_day: 95 })).toBeNull()
  expect(overLine([five(96)], { five_hour: 95, seven_day: 95 })?.percent).toBe(96)
  expect(overLine([five(100)], { five_hour: null, seven_day: 95 })).toBeNull()
  expect(overLine([five(93, at(14, 0))])?.resetsAt).toBe(at(14, 0))

  expect(parseLines('off', LIMIT_LINE)).toEqual({ five_hour: null, seven_day: null })
  expect(parseLines('default', { five_hour: null, seven_day: 50 })).toEqual(LIMIT_LINE)
  expect(parseLines('5h 97', LIMIT_LINE)).toEqual({ five_hour: 97, seven_day: 95 })
  expect(parseLines('5h off week 99%', LIMIT_LINE)).toEqual({ five_hour: null, seven_day: 99 })
  expect(parseLines('5h', LIMIT_LINE)).toContain('Give a window')
  expect(parseLines('month 90', LIMIT_LINE)).toContain('Not a window')
  expect(parseLines('5h 120', LIMIT_LINE)).toContain('Not a percentage')
  expect(describeLines({ five_hour: null, seven_day: 99 })).toBe('5h off, weekly 99%')

  // a figure from before the reset reads as an empty window after it
  expect(expireLimits([five(93, at(14, 0))], at(13, 59))[0]?.percentUsed).toBe(93)
  expect(expireLimits([five(93, at(14, 0))], at(14, 0))).toEqual([{ kind: 'five_hour', percentUsed: 0 }])
})

test('another reading of the plan: the higher figure within a window, the later window over an earlier', () => {
  const five = (percentUsed: number, resetsAt: number) => ({
    kind: 'five_hour',
    percentUsed,
    resetsAt: new Date(resetsAt).toISOString(),
  })
  const week = { kind: 'seven_day', percentUsed: 40, resetsAt: new Date(at(9, 0, 8)).toISOString() }
  // within the window, a few seconds of drift in the reset
  expect(mergeLimits([five(60, at(14, 0))], [five(75, at(14, 0) + 20_000)])[0]?.percentUsed).toBe(75)
  expect(mergeLimits([five(80, at(14, 0))], [five(75, at(14, 0))])[0]?.percentUsed).toBe(80)
  // the next window replaces the old one, lower as it is
  expect(mergeLimits([five(93, at(14, 0))], [five(5, at(19, 0))])[0]?.percentUsed).toBe(5)
  expect(mergeLimits([five(5, at(19, 0))], [five(93, at(14, 0))])[0]?.percentUsed).toBe(5)
  // windows the session has not seen join; other kinds stay out
  const merged = mergeLimits([], [week, { kind: 'seven_day_overage_included', percentUsed: 100 }])
  expect(merged).toEqual([week])
})

test('the pause clears at the reset while the session sits idle; /caffeine pause moves or drops the line', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })

  await run($, 'on')
  await turn($, 't1', 'work')
  // the last figure the session sees: 93%, the window resetting at 9:30
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 1000, max: 200000, percent: 0.5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 93, resetsAt: new Date(at(9, 30)).toISOString() }],
  } as never)
  await time.advance(10_000)
  expect((await run($, 'status')).text).toContain('caffeine paused · 5h limit 93% until the reset at 09:30')
  expect((await run($, 'status')).text).toContain('Pauses at: 5h 90%, weekly 95%')

  // no request comes, yet the reset passes: the poke goes out on time at 9:48
  await time.advance(48 * MIN)
  expect(submitted).toEqual(['poke, just say okay'])
  await turn($, 't2', 'poke, just say okay')

  // a new window at 96%: paused again, until the line moves past it
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 1000, max: 200000, percent: 0.5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 96, resetsAt: new Date(at(14, 0)).toISOString() }],
  } as never)
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  expect((await run($, 'pause 5h 98')).text).toBe('Pokes pause at: 5h 98%, weekly 95%.')
  await time.advance(10_000)
  expect(submitted.length).toBe(2)
  await turn($, 't3', 'poke, just say okay')

  expect((await run($, 'pause 5h off')).text).toBe('Pokes pause at: 5h off, weekly 95%.')
  expect((await run($, 'pause off')).text).toBe('Pokes pause at: 5h off, weekly off.')
  expect((await run($, 'pause')).text).toBe('Pokes pause at: 5h off, weekly off.')
  expect((await run($, 'pause default')).text).toBe('Pokes pause at: 5h 90%, weekly 95%.')
  expect((await run($, 'pause 5h lots')).text).toContain('Not a percentage')
})

test('the pause lines are kept between sessions', async ($, on) => {
  mock.clock(on, { now: at(9, 0) })
  mock.store(on, { pauseAt: { five_hour: 99, seven_day: null } })
  world(on, [])
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  expect((await run($, 'pause')).text).toBe('Pokes pause at: 5h 99%, weekly off.')
})

test('the shared usage-bars reading pauses an idle session that another one pushed over the line', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  let shared: object | undefined
  on('state.get', ($, e, next) =>
    (e as { plugin: string }).plugin === 'usage-bars' ?({ value: { value: shared, version: shared ? 1 : 0 } } as never) : next(e),
  )
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')
  await turn($, 't1', 'work')
  shared = {
    at: at(9, 10),
    limits: [{ kind: 'five_hour', percentUsed: 97, resetsAt: new Date(at(12, 0)).toISOString() }],
  }
  await time.advance(48 * MIN + 5_000)
  expect(submitted).toEqual([])
  expect((await run($, 'status')).text).toContain('paused · 5h limit 97%')
})

test('a new process finds the session on again, pokes on time, and its first write is no cold poke', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 30) })
  on('session.id', () => ({ value: 'S1' }) as never)
  const kept = { isOn: true, until: 0, lastAt: at(9, 0), activeAt: at(9, 0), isAutoDeclined: false, isForever: false }
  mock.store(on, { ttl: TTL_1H, sessions: { S1: { brew: kept, at: at(9, 0) } } })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await time.advance(200)
  expect(logged.join('\n')).toContain('back on after a restart')
  expect((await run($, 'status')).text).toContain('caffeine on · poke at 09:48')

  await time.advance(18 * MIN + 5_000)
  expect(submitted).toEqual(['poke, just say okay'])
  // the restart changed the prompt's prefix: the poke writes the cache again
  const rewrite = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 90_000,
    model: 'claude-opus-5-5',
  }
  await turn($, 't1', 'poke, just say okay', rewrite, rewrite)
  expect((await run($, 'status')).text).toContain('caffeine on')
})

test('a session the store does not know starts off', async ($, on) => {
  mock.clock(on, { now: at(9, 0) })
  on('session.id', () => ({ value: 'S9' }) as never)
  mock.store(on, {
    sessions: {
      S1: {
        brew: { isOn: true, until: 0, lastAt: at(8, 50), activeAt: at(8, 50), isAutoDeclined: false, isForever: false },
        at: at(8, 50),
      },
    },
  })
  world(on, [])
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  expect((await run($, 'status')).text).toContain('caffeine off')
})

test('it publishes what it is doing for other mods to draw', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  world(on, [])
  const views: Record<string, unknown>[] = []
  on('state.set', ($, e, next) => {
    if (e.key === 'view') views.push(e.value as Record<string, unknown>)
    return next(e)
  })
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  const viewNow = async () => views.at(-1)
  expect((await viewNow())?.status).toBe('off')
  await run($, 'warm 2h')
  expect((await viewNow())?.status).toBe('waiting')
  expect((await viewNow())?.until).toBe(at(11, 0))
  await turn($, 't1', 'work')
  await time.advance(10_000)
  expect(await viewNow()).toMatchObject({ status: 'poke', pokeAt: at(9, 48), warmUntil: at(10, 0) })
  await $.session.measure({
    changed: ['rateLimits'],
    context: { tokens: 1000, max: 200000, percent: 0.5 },
    rateLimits: [{ kind: 'five_hour', percentUsed: 92, resetsAt: new Date(at(12, 0)).toISOString() }],
  } as never)
  await time.advance(10_000)
  expect(await viewNow()).toMatchObject({ status: 'paused', paused: '5h limit 92%', resumesAt: at(12, 0) })
})

const limitsAt = (percent: number, resetsAt: number) => ({
  changed: ['rateLimits'],
  context: { tokens: 1000, max: 200000, percent: 0.5 },
  rateLimits: [{ kind: 'five_hour', percentUsed: percent, resetsAt: new Date(resetsAt).toISOString() }],
})

test("a restart keeps the TTL learned so far; Claude Code's own report outranks every guess", async ($, on) => {
  const time = mock.clock(on, { now: at(9, 30) })
  on('session.id', () => ({ value: 'S1' }) as never)
  const kept = { isOn: true, until: 0, lastAt: at(9, 29), activeAt: at(9, 0), isAutoDeclined: false, isForever: false }
  const store: Record<string, unknown> = { sessions: { S1: { brew: kept, at: at(9, 29), ttl: TTL_1H } } }
  on('store.get', ($, e) => ({ value: store[e.key] }) as never)
  on('store.set', ($, e) => {
    store[e.key] = e.value
    return { value: undefined } as never
  })
  on('store.delete', ($, e) => {
    delete store[e.key]
    return { value: undefined } as never
  })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })

  // no limit figures yet and no request since: the 1h learned before, not a 5m guess
  expect((await run($, 'status')).text).toContain('Cache TTL 1h (learned before the restart)')
  await time.advance(10 * MIN)
  expect(submitted).toEqual([])

  await $.session.measure({ ...limitsAt(20, at(12, 0)), promptCache: { isWarm: true, ttl: '5m' } } as never)
  expect((await run($, 'status')).text).toContain('Cache TTL 5m (reported by Claude Code)')
  expect(store.sessions).toMatchObject({ S1: { ttl: TTL_5M } })
})

test('a full window stops the pokes even with the pause lines off, and leaves the TTL at 1h', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { pauseAt: { five_hour: null, seven_day: null } })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')
  await turn($, 't1', 'work')
  await $.session.measure(limitsAt(100, at(10, 30)) as never)
  await time.advance(48 * MIN + 5_000)
  expect(submitted).toEqual([])
  const status = (await run($, 'status')).text
  expect(status).toContain('caffeine paused · 5h limit 100% until the reset at 10:30')
  expect(status).toContain('Cache TTL 1h (the subscription default)')
})

test('a poke that fails near the limit pauses until the reset; one that fails elsewhere waits 10 minutes', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H, pauseAt: { five_hour: null, seven_day: null } })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')
  await turn($, 't1', 'work')

  // 99% reads under the limit, but the poke is refused: no StopFailure reaches caffeine
  await $.session.measure(limitsAt(99, at(10, 20)) as never)
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  await failedTurn($, 't2', 'poke, just say okay')
  await time.advance(5 * MIN)
  expect(submitted.length).toBe(1)
  expect((await run($, 'status')).text).toContain('caffeine paused · the usage limit hit until the reset at 10:20')

  // far from any limit: a failed poke waits 10 minutes, and the cache still dates from 9:00
  await $.session.measure(limitsAt(20, at(14, 0)) as never)
  await run($, 'off')
  await run($, 'on')
  await turn($, 't3', 'work')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(2)
  await failedTurn($, 't4', 'poke, just say okay')
  expect((await run($, 'status')).text).toMatch(/caffeine paused · the last poke failed until \d\d:\d\d/)
  await time.advance(9 * MIN)
  expect(submitted.length).toBe(2)
  await time.advance(1 * MIN + 5_000)
  expect(submitted.length).toBe(3)
})

test('a poke that rewrites a compacted conversation stays on, even when the compaction hook never ran', async ($, on) => {
  const time = mock.clock(on, { now: at(9, 0) })
  mock.store(on, { ttl: TTL_1H })
  const submitted: string[] = []
  world(on, submitted)
  await $.session.start({ cwd: 'D:\\work', surface: 'terminal', isInteractive: true })
  await run($, 'on')
  await turn($, 't1', 'work')
  await time.advance(48 * MIN + 5_000)
  expect(submitted.length).toBe(1)
  cacheReport = { isWarm: true, ttl: '1h', lastMissCauses: ['messages_rewritten'] }
  const rewrite = {
    input_tokens: 10,
    output_tokens: 3,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 90_000,
    model: 'claude-opus-5-5',
  }
  await turn($, 't2', 'poke, just say okay', rewrite, rewrite)
  expect((await run($, 'status')).text).toContain('caffeine on')
})
