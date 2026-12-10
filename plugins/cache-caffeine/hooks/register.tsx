import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Brew, View } from '../types'
import {
  clock,
  DEFAULT_IDLE,
  DEFAULT_MESSAGE,
  defaultEvery,
  describeLines,
  dollars,
  equivalents,
  expireLimits,
  FULL,
  isPrefixChange,
  LIMIT_LINE,
  mergeLimits,
  nextPokeAt,
  overLine,
  parseClock,
  parseDuration,
  parseLines,
  pokeGuess,
  pokeWasCold,
  readTiming,
  readRate,
  sized,
  span,
  TTL_1H,
  TTL_5M,
  ttlByPlan,
  ttlFromCost,
  ttlOfReport,
  warmth,
  writeRate,
} from './brew'
import type { Limit, Lines, Usage, Warmth } from './brew'
import { blocking, DEFAULT_TIMER_WAKE, DEFAULT_WAKE, isNear, MARK, parseWake, wakeAfter } from './wake'
import type { Block } from './wake'

// The session's switch, kept by the host so a reload of the mod finds it.
const brew = atom({ plugin: 'cache-caffeine', key: 'brew' } as const, {
  isOn: false,
  until: 0,
  lastAt: 0,
  activeAt: 0,
  isAutoDeclined: false,
  isForever: false,
})

const OFF_VIEW: View = {
  status: 'off',
  until: 0,
  pokeAt: 0,
  warmUntil: 0,
  paused: '',
  resumesAt: 0,
  pokes: 0,
  pokedAt: 0,
  pokedBy: '',
  wakeAt: 0,
}
const view = atom({ plugin: 'cache-caffeine', key: 'view' } as const, OFF_VIEW)

// The host's atom dies with the process; the store outlives it. Each session's
// Brew is kept there under its id, and dropped a week after it last changed,
// with the TTL learned so far, which a new process would otherwise guess.
const SESSIONS_KEY = 'sessions'
const SESSIONS_KEPT = 7 * 24 * 60 * 60_000
type KeptBrew = { brew: Brew; at: number; ttl?: number }

// usage-bars' shared reading of the plan's windows: newer than the session's
// own while it sits idle. Not a dependency, so its shape is checked here.
const USAGE_BARS_READING = { plugin: 'usage-bars', key: 'reading' }
const isLimit = (l: unknown): l is Limit =>
  typeof l === 'object' &&
  l !== null &&
  typeof (l as Limit).kind === 'string' &&
  typeof (l as Limit).percentUsed === 'number'

// A booked wake: when it fires, and what it waits out.
type Armed = { at: number; label: string; text: string }

// The booked wake as the store keeps it, so `--resume` finds it again.
type KeptWake = { session: string; at: number; label: string; text?: string }

type Caffeine = Brew & {
  // a main-thread turn is running; its own requests keep the cache warm
  isBusy: boolean
  // a poke submitted, then running in its own turn; or forked off a turn left open
  // (a question or a permission ask waiting on the person, a long tool call)
  poke: 'none' | 'sent' | 'running' | 'forked'
  pokeTurnId: string
  sentAt: number
  // a fork that was cut or got no text is tried again from here
  forkAgainAt: number
  // pokes go as forks (the setting); the tool list at the last main-thread request,
  // '' when unknown, since a fork re-sends that request's tools
  isForking: boolean
  tools: string
  pokes: number
  // the last poke that got its answer, and whether it was a fork; Claude Code
  // sees no fork, so its own cache estimate needs this beside it
  pokedAt: number
  pokedBy: '' | 'fork' | 'turn'
  // what the pokes cost this session, in input-token equivalents
  spent: number
  lastPoke: Usage | null
  // whether the last poke found the cache still warm
  lastWarm: boolean | null
  limits: Limit[]
  context: number
  model: string
  // the TTL sources, in ttlOf's order: the person's override, Claude Code's
  // own report, a 1h cost reading, request timing, what was learned before a
  // restart; else Claude Code's choice by plan
  ttl: number | null
  reportedTtl: number | null
  keptTtl: number | null
  // only ever 1h (a 1.25x cost cannot tell 5m from 1h); cleared by a cache found cold
  // inside the hour, unless that request priced at 1h itself
  measuredTtl: number | null
  // the running turn's last request priced at 1h: its cold cache was a prefix change, not an expiry
  isPriced: boolean
  // what request timing says, for models caffeine has no price for
  timedTtl: number | null
  // what emptied the cache (compaction, /clear); pokes wait for the next request to rewrite it
  heldBy: string
  // the running poke was a first request (after a compaction or on another model),
  // so its write says nothing about the pokes before it
  isPokeExempt: boolean
  // the Brew came back from the store in a new process: its first request may
  // write the cache under a changed prefix, which says nothing about the pokes
  isRestored: boolean
  // the last time a request found the cache cold, and the gap before it
  coldAt: number
  coldGap: number
  // settings kept across sessions
  message: string
  every: number | null
  isBanded: boolean
  idle: number
  // turn on by itself once the context passes this many tokens; 0 is never
  autoAt: number
  // the usage lines pokes pause at
  lines: Lines
  // the View last written, as JSON
  published: string
  // the band's message field is open
  isEditing: boolean
  // the steam's shimmer
  frame: number
  bandId: string
  // the wake
  armed: Armed | null
  // the last reply failed on the usage limit
  isHit: boolean
  // a poke failed: no pokes until then (the reset of the window it hit, or a
  // short wait when no window was near)
  failedUntil: number
  // the reset someone said "not now" to; the wake row stays down until it passes
  dismissed: number
  // caffeine was off when the wake was booked, and comes off with it
  isWakeLit: boolean
}

const MINUTE = 60_000
// `/caffeine warm` alone
const WARM = 60 * MINUTE

const learnedTtl = (c: Caffeine) => c.reportedTtl ?? c.measuredTtl ?? c.timedTtl ?? c.keptTtl
const ttlOf = (c: Caffeine) => c.ttl ?? learnedTtl(c) ?? ttlByPlan(c.limits)

// Where the TTL comes from, for /caffeine status.
function ttlSource(c: Caffeine): string {
  if (c.ttl !== null) return 'set with /caffeine ttl'
  if (c.reportedTtl !== null) return 'reported by Claude Code'
  if (c.measuredTtl !== null) return 'measured from what requests cost'
  if (c.timedTtl !== null) return 'measured from request timing'
  if (c.keptTtl !== null) return 'learned before the restart'
  if (c.limits.length) return 'the subscription default'
  return c.lastAt ? 'the API-key default' : 'a guess until the first reply shows the plan'
}
const everyOf = (c: Caffeine) => c.every ?? defaultEvery(ttlOf(c))
const ttlLabel = (ms: number) => (ms >= TTL_1H ? '1h' : '5m')

// Says how it went: a toast, and a line in the transcript that outlasts it.
function tell($: EngineInterface, text: string): void {
  $.ui.toast(`caffeine: ${text}`)
  $.ui.log(`caffeine: ${text}`)
}

async function setting<T>($: EngineInterface, key: string, fallback: T): Promise<T> {
  try {
    const value = await $.store.get(key)
    return value === undefined || value === null ? fallback : (value as T)
  } catch {
    return fallback
  }
}

async function load($: EngineInterface, c: Caffeine): Promise<void> {
  c.message = await setting($, 'message', DEFAULT_MESSAGE)
  c.every = (await setting($, 'every', null)) as number | null
  c.isBanded = await setting($, 'band', true)
  c.isForking = await setting($, 'fork', true)
  c.idle = (await setting($, 'idle', DEFAULT_IDLE)) || DEFAULT_IDLE
  c.ttl = (await setting($, 'ttl', null)) as number | null
  c.autoAt = await setting($, 'autoAt', 0)
  c.lines = linesOf(await setting($, 'pauseAt', null))
}

const isLine = (v: unknown): v is number | null => v === null || (typeof v === 'number' && v > 0 && v <= 100)
function linesOf(stored: unknown): Lines {
  const s = stored as Partial<Lines> | null
  return s && isLine(s.five_hour) && isLine(s.seven_day)
    ? { five_hour: s.five_hour, seven_day: s.seven_day }
    : { ...LIMIT_LINE }
}

async function keep($: EngineInterface, c: Caffeine): Promise<void> {
  const kept: Brew = {
    isOn: c.isOn,
    until: c.until,
    lastAt: c.lastAt,
    activeAt: c.activeAt,
    isAutoDeclined: c.isAutoDeclined,
    isForever: c.isForever,
  }
  await update($, brew, () => kept).catch(() => undefined)
  const id = await sessionKey($)
  if (!id) return
  try {
    const now = await $.clock.now()
    const others = Object.entries(keptSessions(await $.store.get(SESSIONS_KEY))).filter(
      ([key, k]) => key !== id && now - k.at < SESSIONS_KEPT,
    )
    const entry: KeptBrew = { brew: kept, at: now }
    const ttl = learnedTtl(c)
    if (ttl !== null) entry.ttl = ttl
    await $.store.set(SESSIONS_KEY, { ...Object.fromEntries(others), [id]: entry })
  } catch {
    // the host's atom still has it for this process
  }
}

const isKeptBrew = (v: unknown): v is KeptBrew =>
  typeof v === 'object' &&
  v !== null &&
  typeof (v as KeptBrew).at === 'number' &&
  typeof (v as KeptBrew).brew === 'object' &&
  typeof (v as KeptBrew).brew?.isOn === 'boolean'

function keptSessions(stored: unknown): Record<string, KeptBrew> {
  if (typeof stored !== 'object' || stored === null) return {}
  return Object.fromEntries(Object.entries(stored).filter((entry): entry is [string, KeptBrew] => isKeptBrew(entry[1])))
}

// The session's Brew: the store's copy when there is one (it outlives the
// process and is written with every change), else the host's atom (a reload
// in this process). `isNewProcess` when only the store had it.
type Restored = { brew: Brew; isNewProcess: boolean; ttl: number | null }
async function restore($: EngineInterface): Promise<Restored | null> {
  const id = await sessionKey($)
  const stored = id ? keptSessions(await $.store.get(SESSIONS_KEY).catch(() => undefined))[id] : undefined
  const held = await $.state.get({ plugin: 'cache-caffeine', key: 'brew' }).catch(() => null)
  const ttl = stored?.ttl === TTL_1H || stored?.ttl === TTL_5M ? stored.ttl : null
  if (stored) {
    return { brew: { ...stored.brew }, isNewProcess: !held || held.version === 0, ttl }
  }
  return held && held.value ? { brew: held.value, isNewProcess: false, ttl } : null
}

// The session's own figures, with usage-bars' shared reading merged in when it
// is installed, and any window whose reset has passed emptied.
async function refreshLimits($: EngineInterface, c: Caffeine, now: number): Promise<void> {
  let other: Limit[] = []
  try {
    const { value } = (await $.state.get(USAGE_BARS_READING as never)) as { value?: { limits?: unknown } }
    if (value && Array.isArray(value.limits)) other = value.limits.filter(isLimit)
  } catch {
    // usage-bars not installed: the session's own figures alone
  }
  c.limits = expireLimits(mergeLimits(c.limits, other), now)
}

// How long caffeine stays on: to a set time, or until turned off.
function howLong(c: Caffeine, now: number): string {
  if (c.until) {
    return `until ${clock(c.until, now)} (${span(c.until - now)} left)`
  }
  return c.isForever || c.armed
    ? 'until you turn it off'
    : `until you turn it off (or ${span(c.idle).replace(' 00m', '')} idle)`
}

// One line for the band, the status line and /caffeine status.
function describe(c: Caffeine, now: number): { text: string; color?: string; isDim?: boolean } {
  if (!c.isOn) {
    return { text: 'caffeine off', isDim: true }
  }
  const pokes = c.pokes ? `${c.pokes} poke${c.pokes === 1 ? '' : 's'}` : ''
  const last = c.pokedAt ? `, last ${clock(c.pokedAt, now)}${c.pokedBy === 'fork' ? ' by fork' : ''}` : ''
  const tail = [pokes && pokes + last, howLong(c, now)]
    .filter(Boolean)
    .map((t) => ` · ${t}`)
    .join('')
  const v = viewOf(c, now)
  switch (v.status) {
    case 'paused': {
      const isReset = pauseOf(c, now)?.isReset ?? true
      const resumes = v.resumesAt ? ` until ${isReset ? 'the reset at ' : ''}${clock(v.resumesAt, now)}` : ''
      return { text: `caffeine paused · ${v.paused}${resumes}${tail}`, color: 'yellow' }
    }
    case 'waiting': {
      const why = c.heldBy ? `waits for your next message after the ${c.heldBy}` : 'waits for the first reply'
      return { text: `caffeine on · ${why}${tail}`, color: 'green' }
    }
    case 'warm':
      return { text: `caffeine on · cache warm${tail}`, color: 'green' }
    case 'cold':
      return { text: `caffeine on · cache went cold, waits for your next turn${tail}`, color: 'yellow' }
    default:
      return {
        text: `caffeine on · poke at ${clock(v.pokeAt, now)} (in ${span(v.pokeAt - now)})${tail}`,
        color: 'green',
      }
  }
}

// Why pokes wait, if they do: a usage line, a full window, or a failed poke.
type Pause = { paused: string; resumesAt: number; isReset: boolean }
function pauseOf(c: Caffeine, now: number): Pause | null {
  const over = overLine(c.limits, c.lines) ?? overLine(c.limits, FULL)
  if (over) return { paused: `${over.label} limit ${over.percent}%`, resumesAt: over.resetsAt ?? 0, isReset: true }
  if (c.failedUntil > now) {
    return c.isHit
      ? { paused: 'the usage limit hit', resumesAt: c.failedUntil, isReset: true }
      : { paused: 'the last poke failed', resumesAt: c.failedUntil, isReset: false }
  }
  return null
}

function viewOf(c: Caffeine, now: number): View {
  const poked = { pokes: c.pokes, pokedAt: c.pokedAt, pokedBy: c.pokedBy }
  if (!c.isOn) return { ...OFF_VIEW, ...poked, wakeAt: c.armed?.at ?? 0 }
  const base: View = {
    ...OFF_VIEW,
    ...poked,
    until: c.until,
    warmUntil: c.lastAt ? c.lastAt + ttlOf(c) : 0,
    wakeAt: c.armed?.at ?? 0,
  }
  const pause = pauseOf(c, now)
  if (pause) return { ...base, status: 'paused', paused: pause.paused, resumesAt: pause.resumesAt }
  if (c.lastAt === 0) return { ...base, status: 'waiting' }
  if (c.poke !== 'none') return { ...base, status: 'warm' }
  if (now - c.lastAt >= ttlOf(c)) return { ...base, status: 'cold' }
  return { ...base, status: 'poke', pokeAt: nextPokeAt(c.lastAt, everyOf(c))! }
}

// Written only when it changes, since each write redraws the mods that read it.
// True when it changed.
async function publish($: EngineInterface, c: Caffeine, now: number): Promise<boolean> {
  const v = viewOf(c, now)
  const text = JSON.stringify(v)
  if (text === c.published) return false
  c.published = text
  await update($, view, () => v).catch(() => undefined)
  return true
}

async function costNow($: EngineInterface): Promise<number | null> {
  try {
    const usd = (await $.session.usage()).cost?.usd
    return typeof usd === 'number' ? usd : null
  } catch {
    return null
  }
}

function cup(c: Caffeine, now: number): Warmth | null {
  return c.lastAt ? warmth(c.lastAt + ttlOf(c) - now, ttlOf(c), c.frame) : null
}

async function refresh($: EngineInterface, c: Caffeine): Promise<void> {
  const now = await $.clock.now()
  if (c.isBanded || !c.isOn) {
    $.ui.status(undefined)
  } else {
    const w = cup(c, now)
    $.ui.status(`${w ? `${w.degrees}°F ` : ''}${describe(c, now).text}`)
  }
  await publish($, c, now)
  $.ui.invalidate('ui.render')
}

async function switchOn($: EngineInterface, c: Caffeine, isOn: boolean, until = 0): Promise<void> {
  c.isOn = isOn
  c.until = isOn ? until : 0
  c.isWakeLit = false
  c.isForever = false
  if (isOn) {
    c.activeAt = await $.clock.now()
  } else if (c.poke === 'sent' || c.poke === 'forked') {
    c.poke = 'none'
  }
  await keep($, c)
  await refresh($, c)
}

// Sends the poke, as a fork of the main thread's last request where it can: that
// reads the cache and leaves the conversation as it is. A turn left open (a
// question or a permission ask waiting on the person) would hold a submitted
// prompt back while the cache runs out, so there it is always a fork. A fork
// re-sends the last request's tools, so once the tool list has changed (an MCP
// server came or went) a submitted prompt writes the prefix the next turn sends.
// After a restart there is no last request to fork until one has run.
async function poke($: EngineInterface, c: Caffeine, now: number): Promise<void> {
  const canFork = c.isForking && !c.isRestored && c.tools !== '' && (await toolPrint($)) === c.tools
  if (c.isBusy || canFork) {
    void forkPoke($, c, now)
    return
  }
  submitPoke($, c, now)
}

const toolPrint = async ($: EngineInterface): Promise<string> =>
  JSON.stringify((await $.tool.list().catch(() => [])).map((t) => [t.name, t.description]))

function submitPoke($: EngineInterface, c: Caffeine, now: number): void {
  c.poke = 'sent'
  c.sentAt = now
  void $.prompt.submit({ text: c.message }).catch(() => {
    c.poke = 'none'
  })
}

// A fork has every tool refused; a model that reaches for one anyway makes a
// second request, which reads the whole conversation again.
const FORK_NOTE = 'You have no tools here: answer in one word, without calling any tool or thinking it over.'

async function forkPoke($: EngineInterface, c: Caffeine, now: number): Promise<void> {
  c.poke = 'forked'
  c.sentAt = now
  const r = await $.model.fork({ prompt: `${c.message}\n\n${FORK_NOTE}` }).catch(() => null)
  if (c.poke !== 'forked') return
  c.poke = 'none'
  // a fork leaves nothing in the transcript, so this line is its only trace
  $.ui.log(
    r?.isAnswered
      ? `caffeine: poked by a fork: read ${sized(r.usage.cache_read_input_tokens)} from the cache, wrote ${sized(r.usage.cache_creation_input_tokens)}; it said: ${JSON.stringify(r.text.slice(0, 200))}`
      : `caffeine: a fork poke got no reply (${r ? r.reason : 'refused'}).`,
  )
  if (r?.isAnswered) {
    if (!pokeWasCold(r.usage)) c.lastAt = Math.max(c.lastAt, now)
    await pokeDone($, c, r.usage, c.model, false, 'fork')
  } else if (r && r.reason === 'api-error') {
    await noteFailure($, c, true)
  } else if (!c.isBusy) {
    // nothing to fork (a restart), or no fork at all: a turn of its own
    submitPoke($, c, now)
    return
  } else {
    c.forkAgainAt = now + MINUTE
  }
  await keep($, c)
  await refresh($, c)
}

// Counts a finished poke; one that found the cache cold turns caffeine off,
// unless it had to write the cache anyway.
async function pokeDone(
  $: EngineInterface,
  c: Caffeine,
  usage: Usage,
  model: string,
  isExempt: boolean,
  by: 'fork' | 'turn',
) {
  c.pokes += 1
  c.pokedAt = await $.clock.now()
  c.pokedBy = by
  c.lastPoke = usage
  c.spent += equivalents(usage, model, ttlOf(c))
  if (isExempt) return
  if (!pokeWasCold(usage)) {
    c.lastWarm = true
    return
  }
  c.lastWarm = false
  // a poke inside the TTL found it cold: not 1h, unless the poke's own cost says so
  if (!c.isPriced) c.measuredTtl = null
  await switchOn($, c, false)
  tell(
    $,
    `turned off: its poke found the cache cold (rewrote ${sized(usage.cache_creation_input_tokens)} tokens), so pokes were not keeping it warm. /caffeine status may say why; turn it on again to retry.`,
  )
}

async function tick($: EngineInterface, c: Caffeine): Promise<void> {
  const now = await $.clock.now()
  await refreshLimits($, c, now)
  if (await publish($, c, now)) $.ui.invalidate('ui.render')
  if (c.armed && now >= c.armed.at) {
    await fire($, c, c.armed)
  }
  if (!c.isOn) {
    return
  }
  if (c.until && now >= c.until) {
    const wasWake = c.isWakeLit
    await switchOn($, c, false)
    if (!wasWake) tell($, 'wore off.')
    return
  }
  if (!c.isForever && !c.armed && now - c.activeAt >= c.idle) {
    await switchOn($, c, false)
    tell($, `turned off after ${span(c.idle)} without a turn of your own.`)
    return
  }
  if (c.poke !== 'none') {
    // a poke that never got its turn (a closed prompt) or a fork that never answered stops blocking the rest
    if ((c.poke === 'sent' || c.poke === 'forked') && now - c.sentAt > 10 * MINUTE) c.poke = 'none'
    return
  }
  // a poke into a cold cache would only write it again
  if (c.lastAt === 0 || pauseOf(c, now) || now - c.lastAt >= ttlOf(c) || now < c.forkAgainAt) {
    return
  }
  const due = nextPokeAt(c.lastAt, everyOf(c))
  if (due !== null && now >= due) {
    await poke($, c, now)
  }
}

async function setMessage($: EngineInterface, c: Caffeine, text: string): Promise<string> {
  c.message = text.trim() || DEFAULT_MESSAGE
  c.isEditing = false
  await $.store.set('message', c.message)
  await refresh($, c)
  return c.message
}

async function editInBand($: EngineInterface, c: Caffeine): Promise<void> {
  c.isEditing = true
  $.ui.invalidate('ui.render')
  if (c.bandId) {
    await $.ui.focus({ requestId: c.bandId, key: 'caffeine-message' }).catch(() => undefined)
  }
}

// What the pokes cost against one cache rewrite.
function costLines(c: Caffeine): string[] {
  const ttl = ttlOf(c)
  const model = c.model
  if (!model || c.context === 0) {
    return ['No reply yet this session: the cost comes with the first one.']
  }
  const poked = c.lastPoke ?? pokeGuess(c.context)
  const each = equivalents(poked, model, ttl)
  const rewrite = c.context * writeRate(ttl)
  const ratio = rewrite / each
  const usd = (n: number) => {
    const d = dollars(n, model)
    return d ? `, ${d}` : ''
  }
  return [
    `Context ${sized(c.context)} tokens on ${model}, ${ttlLabel(ttl)} cache, a poke ${span(everyOf(c))} after the last request.`,
    `One poke: ${sized(each)} input-token equivalents${usd(each)}${c.lastPoke ? ' (the last one, measured)' : ` (cache read at ${readRate(model)}x)`}.`,
    `One cache rewrite: ${sized(rewrite)} (written again at ${writeRate(ttl)}x)${usd(rewrite)}.`,
    `A rewrite costs about ${Math.round(ratio)} pokes: caffeine pays off if you are back within ${span(ratio * everyOf(c))}.`,
    c.pokes ? `This session: ${c.pokes} poke${c.pokes === 1 ? '' : 's'}, ${sized(c.spent)}${usd(c.spent)}.` : '',
    'At API list prices; on a Pro or Max plan the same tokens count against your usage limits instead.',
  ].filter(Boolean)
}

// The wake: caffeine's own timer submits the wake prompt at a set time (once
// the session is idle), like a poke. Stored under the session id, so
// `--resume` picks it up again.

async function arm($: EngineInterface, c: Caffeine, at: number, label: string, text = ''): Promise<void> {
  await disarm($, c)
  c.armed = { at, label, text }
  const kept: KeptWake = { session: await sessionKey($), at, label, text }
  await $.store.set('wake', kept).catch(() => undefined)
  // the cache stays warm until Claude picks the work back up
  if (!c.isOn) {
    await switchOn($, c, true, at)
    c.isWakeLit = true
  }
  const now = await $.clock.now()
  tell(
    $,
    `Claude continues at ${clock(at, now)} (in ${span(at - now)})${label ? `, after the ${label} reset` : ''}, told: ${await wakeText($, c.armed)}. Keep this session open.`,
  )
  $.ui.invalidate('ui.render')
}

async function disarm($: EngineInterface, c: Caffeine): Promise<boolean> {
  const armed = c.armed
  c.armed = null
  await $.store.delete('wake').catch(() => undefined)
  if (c.isWakeLit) {
    await switchOn($, c, false)
  }
  $.ui.invalidate('ui.render')
  return armed !== null
}

// The session's id, which a kept wake belongs to; '' where there is none.
async function sessionKey($: EngineInterface): Promise<string> {
  try {
    return await $.session.id()
  } catch {
    return ''
  }
}

// What Claude is told: the wake's own text, else the set wake prompt, else the
// default for its kind (after a limit reset, or at a time).
async function wakeText($: EngineInterface, armed: Armed): Promise<string> {
  const mine = (await setting($, 'wakePrompt', null)) as string | null
  return armed.text || mine || (armed.label ? DEFAULT_WAKE : DEFAULT_TIMER_WAKE)
}

// Sends the wake prompt: the wake is spent.
async function fire($: EngineInterface, c: Caffeine, armed: Armed): Promise<void> {
  c.armed = null
  c.isHit = false
  await $.store.delete('wake').catch(() => undefined)
  $.ui.invalidate('ui.render')
  const prompt = `${MARK} ${await wakeText($, armed)}`
  void $.prompt.submit({ text: prompt }).catch(() => undefined)
}

// After `--resume` or a mod reload, take back this session's wake if still ahead.
async function adopt($: EngineInterface, c: Caffeine): Promise<void> {
  try {
    const kept = (await $.store.get('wake')) as KeptWake | null | undefined
    if (!kept || c.armed || kept.session !== (await sessionKey($))) {
      return
    }
    if (kept.at > (await $.clock.now())) {
      c.armed = { at: kept.at, label: kept.label, text: kept.text ?? '' }
      $.ui.invalidate('ui.render')
    } else {
      await $.store.delete('wake')
    }
  } catch {
    // nothing kept; nothing booked
  }
}

// Books the wake at the reset of the window in the way.
async function armAtReset($: EngineInterface, c: Caffeine): Promise<void> {
  const block = blocking(c.limits)
  if (!block) {
    tell($, 'no reset time yet: it comes with the first reply on a Pro or Max plan. /caffeine wake 14:30 picks a time.')
    return
  }
  await arm($, c, wakeAfter(block.resetsAt), block.label)
}

const NO_RESET =
  'No reset time yet: it comes with the first reply on a Pro or Max plan. /caffeine wake 14:30 picks a time.'

async function wakeCommand($: EngineInterface, c: Caffeine, args: string): Promise<{ text: string }> {
  const [word = '', ...rest] = args.split(/\s+/)
  const arg = word.toLowerCase()
  const value = rest.join(' ').trim()
  const now = await $.clock.now()
  const flip = async (key: string, name: string, fallback: boolean) => {
    const v = value.toLowerCase()
    const next = v === 'on' ? true : v === 'off' ? false : !(await setting($, key, fallback))
    await $.store.set(key, next)
    return { text: `${name} ${next ? 'on' : 'off'}.` }
  }
  switch (arg) {
    case '': {
      if (!blocking(c.limits)) return { text: NO_RESET }
      $.clock.after(50, () => void armAtReset($, c))
      return { text: 'Booking the wake…' }
    }
    case 'off':
    case 'cancel':
      $.clock.after(50, () => void disarm($, c).then((was) => tell($, was ? 'wake cancelled.' : 'no wake was booked.')))
      return { text: 'Cancelling the wake…' }
    case 'prompt': {
      if (value.toLowerCase() === 'default') {
        await $.store.delete('wakePrompt')
        return {
          text: `Back to the defaults: "${DEFAULT_WAKE}" after a limit reset, "${DEFAULT_TIMER_WAKE}" at a time.`,
        }
      }
      if (!value) {
        const mine = (await setting($, 'wakePrompt', null)) as string | null
        return {
          text: mine
            ? `On waking Claude is told: ${mine} (prompt default goes back to the defaults)`
            : `On waking Claude is told "${DEFAULT_WAKE}" after a limit reset, "${DEFAULT_TIMER_WAKE}" at a time.`,
        }
      }
      await $.store.set('wakePrompt', value)
      return { text: `On waking Claude will be told: ${value}${c.armed ? ' (from the next wake you book)' : ''}` }
    }
    case 'auto':
      return flip('wakeAuto', 'Booking a wake whenever the limit hits:', false)
    default: {
      const wake = parseWake(args, now)
      if (wake === null) return { text: `Not a time I know: ${args}. Try 1 min, in 20 minutes, 14:30 or 3pm.` }
      const { at, text } = wake
      $.clock.after(50, () => void arm($, c, at, '', text))
      return {
        text: `Booking the wake for ${clock(at, now)} (in ${span(at - now)})${text ? `, to say: ${text}` : ''}…`,
      }
    }
  }
}

const FOREVER = 'Yes, no end'
const KEEP_STOP = 'Keep the idle stop'

// No end, but only once confirmed: the dialog spells out the cost; with no one
// to ask, a trailing "yes" confirms.
async function forever($: EngineInterface, c: Caffeine, isSure: boolean): Promise<{ text: string }> {
  const perDay = Math.round((24 * 60 * MINUTE) / everyOf(c))
  if (!isSure) {
    let answer: string
    try {
      answer = await $.ui.ask(
        `Keep the cache warm with no end this time? Caffeine pokes ${span(everyOf(c))} after the last request until you turn it off: about ${perDay} pokes a day while you are away, each using your plan's usage. Turning it off brings the idle stop back.`,
        { header: 'caffeine', options: [FOREVER, KEEP_STOP] },
      )
    } catch {
      return { text: 'No one to ask here. /caffeine forever yes confirms it.' }
    }
    if (answer !== FOREVER) {
      return { text: `Kept: caffeine still turns itself off after ${span(c.idle)} without a turn of your own.` }
    }
  }
  if (!c.isOn || c.until) {
    await switchOn($, c, true)
  }
  c.isForever = true
  await keep($, c)
  await refresh($, c)
  return {
    text: `Caffeine on with no end, until you turn it off. Next time you turn it on, the ${span(c.idle)} idle stop is back.`,
  }
}

const help = [
  '/caffeine              turn it on or off for this session',
  '/caffeine on | off',
  '/caffeine warm 1h      keep the cache warm for 1h, then off (90m, 1h30m; alone: 1h)',
  '/caffeine until 18:00  on, and off again at 18:00 (6pm)',
  '/caffeine poke         poke now',
  '/caffeine message …    what the poke says (alone: show it; "reset": the default)',
  '/caffeine auto 100k    turn on by itself once the context passes 100k tokens (off: never)',
  '/caffeine cost         what the pokes cost against one cache rewrite',
  '/caffeine every 10m    poke this long after the last request (alone: back to auto)',
  '/caffeine fork on|off  poke by a fork that leaves the conversation alone (default), or by a turn of its own',
  '/caffeine ttl 1h|5m    pin the cache TTL (auto: back to detecting it)',
  '/caffeine forever      on with no end this time, once confirmed (also: idle off); off restores the idle stop',
  '/caffeine idle 8h      turn off after this long without a turn of your own',
  '/caffeine pause 5h 97 week 99   pause pokes at these usage lines (5h off, pause off, pause default; alone: show)',
  '/caffeine band on|off  the row above the prompt; off moves it to the status line',
  '/caffeine wake         wake Claude just after the usage limit resets',
  '/caffeine 1 min        wake Claude at a time: in 20 minutes, 2 hours, 14:30, 3pm (also: wake 1 min); wake off cancels',
  '/caffeine 20 min check the build   a wake that tells Claude exactly that',
  '/caffeine wake prompt …  what Claude is told on every wake; wake prompt default goes back',
  '/caffeine wake auto     book the wake by itself whenever the limit hits (on/off)',
  '/caffeine status       what it is doing',
].join('\n')

// A reply failed on the usage limit: pokes wait for the window's reset.
async function noteHit($: EngineInterface, c: Caffeine): Promise<void> {
  c.isHit = true
  const block = blocking(c.limits)
  if (block) c.failedUntil = Math.max(c.failedUntil, block.resetsAt)
  if (!c.armed && (await setting($, 'wakeAuto', false))) {
    await armAtReset($, c)
  }
  $.ui.invalidate('ui.render')
}

// A turn that died on an API error. Near a usage line that is the limit: the
// StopFailure hook that says so can be held back by another plugin. A failed
// poke anywhere else waits a while.
const FAILED_WAIT = 10 * MINUTE
async function noteFailure($: EngineInterface, c: Caffeine, isPoke: boolean): Promise<void> {
  if (blocking(c.limits) && isNear(c.limits)) {
    await noteHit($, c)
  } else if (isPoke) {
    c.isHit = false
    c.failedUntil = (await $.clock.now()) + FAILED_WAIT
  }
}

async function hold($: EngineInterface, c: Caffeine, by: string): Promise<void> {
  c.lastAt = 0
  c.heldBy = by
  await keep($, c)
  await refresh($, c)
}

export const register: Register = (on) => {
  const c: Caffeine = {
    isOn: false,
    until: 0,
    lastAt: 0,
    activeAt: 0,
    isAutoDeclined: false,
    isForever: false,
    isBusy: false,
    poke: 'none',
    pokeTurnId: '',
    sentAt: 0,
    forkAgainAt: 0,
    isForking: true,
    tools: '',
    pokes: 0,
    pokedAt: 0,
    pokedBy: '',
    spent: 0,
    lastPoke: null,
    lastWarm: null,
    limits: [],
    context: 0,
    model: '',
    ttl: null,
    reportedTtl: null,
    keptTtl: null,
    measuredTtl: null,
    isPriced: false,
    timedTtl: null,
    heldBy: '',
    isPokeExempt: false,
    isRestored: false,
    coldAt: 0,
    coldGap: 0,
    message: DEFAULT_MESSAGE,
    every: null,
    isBanded: true,
    idle: DEFAULT_IDLE,
    autoAt: 0,
    lines: { ...LIMIT_LINE },
    published: '',
    isEditing: false,
    frame: 0,
    bandId: '',
    armed: null,
    isHit: false,
    failedUntil: 0,
    dismissed: 0,
    isWakeLit: false,
  }

  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'caffeine',
      description: 'Keep the prompt cache warm while you step away, and wake Claude when the usage limit resets',
      argumentHint: '[on|off|status|warm|until|wake|ttl|every|idle|pause|auto|cost|poke|message|band|forever|help]',
    })
    const started = await next(e)
    await load($, c)
    const restored = await restore($).catch(() => null)
    if (restored) {
      Object.assign(c, restored.brew)
      c.keptTtl = restored.ttl
    }
    try {
      const usage = await $.session.usage()
      c.limits = [...usage.rateLimits]
      c.reportedTtl = ttlOfReport(usage.promptCache?.ttl)
    } catch {
      // the first reply brings them
    }
    await refreshLimits($, c, await $.clock.now())
    if (restored?.isNewProcess) {
      c.isRestored = true
      await keep($, c)
      if (c.isOn) {
        $.clock.after(100, () => void $.clock.now().then((now) => tell($, `back on after a restart: ${describe(c, now).text.replace(/^caffeine /, '')}.`)))
      }
    }
    $.clock.after(50, () => void adopt($, c))
    $.clock.every(5_000, () => void tick($, c))
    // the countdowns, and the cup cooling
    $.clock.every(30_000, () => {
      if (c.isOn || c.armed || isNear(c.limits) || c.lastAt) void refresh($, c)
    })
    $.clock.every(1_200, () => {
      if (!c.isBanded || c.isEditing || !c.lastAt) return
      void $.clock.now().then((now) => {
        if (cup(c, now)?.steam.trim()) {
          c.frame += 1
          $.ui.invalidate('ui.render')
        }
      })
    })
    await refresh($, c)
    return started
  })

  on('session.measure', async ($, e, next) => {
    const wasNear = isNear(c.limits)
    c.limits = [...e.rateLimits]
    c.context = e.context?.tokens ?? c.context
    const reported = ttlOfReport(e.promptCache?.ttl)
    if (reported !== null && reported !== c.reportedTtl) {
      c.reportedTtl = reported
      await keep($, c)
    }
    if (c.autoAt && !c.isOn && !c.isAutoDeclined && c.context >= c.autoAt) {
      await switchOn($, c, true)
      tell($, `on: the context passed ${sized(c.autoAt)} tokens. /caffeine off turns it off for this session.`)
    }
    const block = blocking(c.limits)
    if (block && block.percent >= 100 && !c.armed && (await setting($, 'wakeAuto', false))) {
      await armAtReset($, c)
    } else if (!wasNear && isNear(c.limits) && block) {
      $.ui.toast(
        `caffeine: ${block.label} limit at ${block.percent}%, resets ${clock(block.resetsAt, await $.clock.now())}. /caffeine wake books a wake.`,
      )
    }
    $.ui.invalidate('ui.render')
    return next(e)
  })

  on('classic.StopFailure', async ($, e, next) => {
    if (e.error === 'rate_limit') await noteHit($, c)
    return next(e)
  })

  // Each main-thread request reads the cache and restarts its TTL. Its cost can
  // prove a 1h write; a cache found cold inside the believed TTL takes that
  // back, unless the rewrite priced at 1h itself: then the prefix changed (a
  // tool list, an MCP reconnect, a resume), the cache did not expire.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) {
      return yield* next(e)
    }
    const at = await $.clock.now()
    const gap = c.lastAt ? at - c.lastAt : 0
    const believed = ttlOf(c)
    const tools = await toolPrint($)
    // a first request (lastAt is 0 after a compaction or /clear) or another model
    // writes the cache whatever the TTL
    const isExempt = c.lastAt === 0 || c.isRestored || (c.model !== '' && c.model !== e.model)
    c.isRestored = false
    c.model = e.model
    const lastAt = c.lastAt
    const heldBy = c.heldBy
    c.lastAt = at
    c.heldBy = ''
    void keep($, c)
    const before = await costNow($)
    const result = yield* next(e)
    if (!result.usage && result.stopReason === null) {
      // no response: the cache was neither read nor written
      c.lastAt = lastAt
      c.heldBy = heldBy
      void keep($, c)
      return result
    }
    c.tools = tools
    const after = await $.session.usage().catch(() => null)
    const learned = learnedTtl(c)
    c.reportedTtl = ttlOfReport(after?.promptCache?.ttl) ?? c.reportedTtl
    // a rewrite Claude Code put down to a changed prompt (a compaction among them) was no expiry
    const isRewrite = isExempt || isPrefixChange(after?.promptCache?.lastMissCauses)
    if (isRewrite && c.poke === 'running') c.isPokeExempt = true
    if (result.usage) {
      const usd = after?.cost?.usd
      const priced =
        before !== null && typeof usd === 'number'
          ? ttlFromCost(usd - before, result.usage, result.usage.model || e.model)
          : null
      c.isPriced = priced !== null
      if (priced !== null) c.measuredTtl = priced
      c.failedUntil = 0
      c.isHit = false
      const timing = readTiming(gap, result.usage, isRewrite)
      // a rewrite priced at 1h was no expiry, so it says nothing about a 5m TTL
      if (timing.ttl !== null && !(timing.isCold && priced !== null)) c.timedTtl = timing.ttl
      if (timing.isCold) {
        c.coldAt = at
        c.coldGap = gap
        // cold inside the believed TTL with no 1h reading of its own: an earlier 1h reading was wrong
        if (gap < believed && priced === null) c.measuredTtl = null
        if (c.isOn && c.poke !== 'running') {
          tell($, `the cache had gone cold after ${span(gap)} idle; this request wrote it again.`)
        }
      }
      if (priced !== null || timing.ttl !== null || timing.isCold) void refresh($, c)
    }
    if (learnedTtl(c) !== learned) void keep($, c)
    return result
  })

  on('turn.start', async ($, e, next) => {
    c.isBusy = true
    if (c.poke === 'sent' && e.text.includes(c.message)) {
      c.poke = 'running'
      c.pokeTurnId = e.turnId
      c.isPokeExempt = false
    } else {
      c.activeAt = await $.clock.now()
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      c.isBusy = false
      const isPoke = c.poke === 'running' && e.turnId === c.pokeTurnId
      if (e.reason === 'error') await noteFailure($, c, isPoke)
      if (isPoke) {
        c.poke = 'none'
        const isExempt = c.isPokeExempt
        c.isPokeExempt = false
        // a poke that had to write the cache anyway says nothing about the pokes before it
        if (e.usage) await pokeDone($, c, e.usage, e.usage.model || c.model, isExempt, 'turn')
        else c.pokes += 1
      }
      await keep($, c)
      await refresh($, c)
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    if (e.origin.kind !== 'plugin') {
      c.isHit = false
    }
    return next(e)
  })

  // A compaction or /clear empties the cache: no pokes until the person's next
  // request (or the turn carrying on) writes it again.
  on('session.compact', async ($, e, next) => {
    const done = await next(e)
    if (e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in done && done.skip)) {
      await hold($, c, 'compaction')
    }
    return done
  })

  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') await hold($, c, '/clear')
    return next(e)
  })

  on('command.run', { command: 'caffeine' }, async ($, e) => {
    const args = e.args.trim()
    const [word = '', ...rest] = args.split(/\s+/)
    const arg = word.toLowerCase()
    const value = rest.join(' ').trim()
    const now = await $.clock.now()
    switch (arg) {
      case 'help':
        return { text: help }
      case '':
        if (c.isOn) c.isAutoDeclined = true
        await switchOn($, c, !c.isOn)
        return {
          text: c.isOn ? `Caffeine on: ${describe(c, now).text.replace(/^caffeine on · /, '')}.` : 'Caffeine off.',
        }
      case 'on':
        await switchOn($, c, true)
        return {
          text: `Caffeine on until you turn it off, poking ${span(everyOf(c))} after the last request (${ttlLabel(ttlOf(c))} cache).`,
        }
      case 'off':
        c.isAutoDeclined = true
        await switchOn($, c, false)
        return { text: 'Caffeine off.' }
      case 'for':
      case 'warm': {
        const ms = value ? parseDuration(value) : WARM
        if (ms === null) return { text: `Not a duration I know: ${value}. Try 2h, 90m or 1h30m.` }
        await switchOn($, c, true, now + ms)
        return { text: `Caffeine on, keeping the cache warm until ${clock(now + ms, now)}.` }
      }
      case 'until': {
        const at = parseClock(value, now)
        if (at === null) return { text: `Not a time I know: ${value || '(none)'}. Try 18:00 or 6pm.` }
        await switchOn($, c, true, at)
        return { text: `Caffeine on, keeping the cache warm until ${clock(at, now)}.` }
      }
      case 'poke':
        if (c.poke !== 'none') return { text: 'A poke is already on its way.' }
        // a prompt submitted from inside this command would wait on the turn it holds
        $.clock.after(50, () => void $.clock.now().then((t) => poke($, c, t)))
        return { text: `Poking: ${c.message}` }
      case 'message':
      case 'say': {
        if (!value) return { text: `The poke says: ${c.message}` }
        const saved = await setMessage($, c, value.toLowerCase() === 'reset' ? '' : value)
        return { text: `The poke now says: ${saved}` }
      }
      case 'auto': {
        const v = value.toLowerCase()
        if (!v)
          return {
            text: c.autoAt
              ? `Caffeine turns on by itself past ${sized(c.autoAt)} tokens of context.`
              : 'Auto is off. /caffeine auto 100k turns it on.',
          }
        const n =
          v === 'off'
            ? 0
            : v === 'on'
              ? 100_000
              : /^(\d+(?:\.\d+)?)(k|m)?$/.test(v)
                ? Math.round(Number.parseFloat(v) * (v.endsWith('m') ? 1e6 : v.endsWith('k') ? 1e3 : 1))
                : null
        if (n === null || (n > 0 && n < 1000)) return { text: `Not a token count I know: ${value}. Try 100k, or off.` }
        c.autoAt = n
        await $.store.set('autoAt', n)
        return {
          text: n
            ? `Caffeine turns on by itself once the context passes ${sized(n)} tokens (now ${sized(c.context)}).`
            : 'Auto off.',
        }
      }
      case 'cost':
        return { text: costLines(c).join('\n') }
      case 'pause': {
        if (!value) return { text: `Pokes pause at: ${describeLines(c.lines)}.` }
        const lines = parseLines(value, c.lines)
        if (typeof lines === 'string') return { text: lines }
        c.lines = lines
        await $.store.set('pauseAt', lines)
        await refresh($, c)
        return { text: `Pokes pause at: ${describeLines(lines)}.` }
      }
      case 'every': {
        if (!value || value === 'auto') {
          c.every = null
          await $.store.set('every', null)
          await refresh($, c)
          return { text: `Poking ${span(everyOf(c))} after the last request (auto, ${ttlLabel(ttlOf(c))} cache).` }
        }
        const ms = parseDuration(value)
        if (ms === null || ms < 30_000) return { text: `Not a duration I know (30s or more): ${value}.` }
        if (ms >= ttlOf(c))
          return { text: `${span(ms)} is past the ${ttlLabel(ttlOf(c))} cache: it would be cold by then.` }
        c.every = ms
        await $.store.set('every', ms)
        await refresh($, c)
        return { text: `Poking ${span(ms)} after the last request.` }
      }
      case 'ttl': {
        const v = value.toLowerCase()
        const ttl = v === '1h' ? TTL_1H : v === '5m' ? TTL_5M : null
        if (ttl === null && v && v !== 'auto') return { text: 'The TTL is 1h, 5m or auto.' }
        c.ttl = ttl
        await $.store.set('ttl', ttl)
        await refresh($, c)
        return {
          text: `Cache TTL ${ttlLabel(ttlOf(c))} (${ttlSource(c)}); poking ${span(everyOf(c))} after the last request.`,
        }
      }
      case 'forever':
        return forever($, c, value.toLowerCase() === 'yes')
      case 'idle': {
        const [first = '', second = ''] = value.toLowerCase().split(/\s+/)
        if (first === 'off' || first === 'never') {
          return forever($, c, second === 'yes')
        }
        const ms = parseDuration(value)
        if (ms === null)
          return { text: `Not a duration I know: ${value || '(none)'}. Try 8h, or off for no end this time.` }
        c.idle = ms
        await $.store.set('idle', ms)
        return { text: `Caffeine turns itself off after ${span(ms)} without a turn of your own.` }
      }
      case 'fork': {
        const v = value.toLowerCase()
        c.isForking = v === 'on' ? true : v === 'off' ? false : !c.isForking
        await $.store.set('fork', c.isForking)
        return {
          text: c.isForking
            ? 'Pokes go as forks of the last request, outside the conversation; a turn of their own after a restart or a tool change, and while nothing can be forked.'
            : 'Pokes go as turns of their own in the conversation, but while a turn waits on you (a question, a permission ask), which only a fork can poke.',
        }
      }
      case 'band': {
        const v = value.toLowerCase()
        c.isBanded = v === 'on' ? true : v === 'off' ? false : !c.isBanded
        await $.store.set('band', c.isBanded)
        await refresh($, c)
        return {
          text: c.isBanded
            ? 'Caffeine shows in its row above the prompt.'
            : 'Caffeine shows in the status line while on; no row above the prompt.',
        }
      }
      case 'wake':
        return wakeCommand($, c, value)
      case 'status': {
        const block = blocking(c.limits)
        const lines = [
          describe(c, now).text,
          `Cache TTL ${ttlLabel(ttlOf(c))} (${ttlSource(c)}) · poke ${span(everyOf(c))} after the last request${c.every === null ? ' (auto)' : ''}`,
          `${c.isForever ? 'No idle stop this time: on until you turn it off' : `Off by itself after ${span(c.idle)} idle`} · auto ${c.autoAt ? `past ${sized(c.autoAt)}` : 'off'} · band ${c.isBanded ? 'on' : 'off'}`,
          `Pauses at: ${describeLines(c.lines)}`,
          c.lastWarm === null
            ? ''
            : `The last poke${c.pokedAt ? `, at ${clock(c.pokedAt, now)} by ${c.pokedBy}` : ''}, found the cache ${c.lastWarm ? 'warm' : 'cold'}.`,
          c.coldAt ? `The cache last went cold before ${clock(c.coldAt, now)}, after ${span(c.coldGap)} idle.` : '',
          `The poke says: ${c.message} · pokes by ${c.isForking ? 'fork' : 'turn'}`,
          c.armed
            ? `Wake: Claude continues at ${clock(c.armed.at, now)} (in ${span(c.armed.at - now)}), told: ${await wakeText($, c.armed)}.`
            : 'Wake: none booked.',
          block ? `${block.label} limit ${block.percent}%, resets ${clock(block.resetsAt, now)}.` : '',
        ]
        return { text: lines.filter(Boolean).join('\n') }
      }
      default: {
        // a bare time is a wake: /caffeine 1 min, /caffeine at 3pm
        if (parseWake(args, now) !== null) {
          return wakeCommand($, c, args)
        }
        return { text: `Not a caffeine command: ${word}\n${help}` }
      }
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if ((e.surface !== 'terminal' && e.surface !== 'desktop') || e.props.hasSurvey) {
      return next(e)
    }
    const { Box, Button, Input, Text } = $.ui.resolve(e)
    const now = await $.clock.now()
    c.bandId = e.requestId

    // the wake row: near the limit an offer, once booked a countdown
    const block: Block | null = blocking(c.limits)
    const isOffered = !c.armed && block !== null && (isNear(c.limits) || c.isHit) && c.dismissed !== block.resetsAt
    const armed = c.armed
    const wakeRow = armed ? (
      <Box key="caffeine-wake-row" flexDirection="row" columnGap={2}>
        <Text key="wake-text" color="cyan" wrap="truncate-end">
          {`caffeine · Claude continues at ${clock(armed.at, now)} (in ${span(armed.at - now)})`}
        </Text>
        <Button
          key="caffeine-wake-cancel"
          plain
          dimColor
          hotkey="n"
          onPress={() => void disarm($, c).then(() => tell($, 'wake cancelled.'))}
        >
          cancel
        </Button>
      </Box>
    ) : isOffered ? (
      <Box key="caffeine-wake-row" flexDirection="row" columnGap={2}>
        <Text key="wake-text" color={block!.percent >= 100 ? 'red' : 'yellow'} wrap="truncate-end">
          {`${block!.label} limit ${block!.percent}% · resets ${clock(block!.resetsAt, now)} (in ${span(block!.resetsAt - now)})`}
        </Text>
        <Button key="caffeine-wake" plain hotkey="u" onPress={() => void armAtReset($, c)}>
          {`wake Claude at ${clock(wakeAfter(block!.resetsAt), now)}`}
        </Button>
        <Button
          key="caffeine-wake-dismiss"
          plain
          dimColor
          hotkey="n"
          onPress={() => {
            c.dismissed = block!.resetsAt
            $.ui.invalidate('ui.render')
          }}
        >
          not now
        </Button>
      </Box>
    ) : null

    // the switch row, under its cup
    const line = describe(c, now)
    const warm = cup(c, now)
    const row = !c.isBanded ? null : c.isEditing ? (
      <Box key="caffeine" flexDirection="row" columnGap={2}>
        <Input
          key="caffeine-message"
          label="caffeine says: "
          value={c.message}
          placeholder={DEFAULT_MESSAGE}
          submitLabel="save"
          autoFocus
          onSubmit={(text) => void setMessage($, c, text).then((saved) => tell($, `the poke now says: ${saved}`))}
        />
        <Button
          key="caffeine-cancel"
          plain
          dimColor
          hotkey="q"
          onPress={() => {
            c.isEditing = false
            $.ui.invalidate('ui.render')
          }}
        >
          cancel
        </Button>
      </Box>
    ) : (
      <Box key="caffeine" flexDirection="column">
        <Text key="steam" color={warm?.color} dimColor={!warm}>
          {` ${warm?.steam ?? '   '}`}
        </Text>
        <Box key="caffeine-row" flexDirection="row" columnGap={2}>
          <Box key="caffeine-cup" flexDirection="row" columnGap={1} flexShrink={0}>
            <Text key="cup" color={warm?.color} dimColor={!warm}>
              c[_]
            </Text>
            <Text key="degrees" color={warm?.color} dimColor={!warm}>
              {warm ? `${warm.degrees}°F` : '--°F'}
            </Text>
          </Box>
          <Box key="caffeine-line" flexShrink={1} minWidth={0}>
            <Text key="text" color={line.color} dimColor={line.isDim} wrap="truncate-end">
              {line.text}
            </Text>
          </Box>
          <Box key="caffeine-buttons" flexDirection="row" columnGap={2} flexShrink={0}>
            <Button
              key="caffeine-toggle"
              plain
              hotkey="t"
              onPress={() => {
                if (c.isOn) c.isAutoDeclined = true
                void switchOn($, c, !c.isOn)
              }}
            >
              {c.isOn ? 'turn off' : 'turn on'}
            </Button>
            <Button key="caffeine-edit" plain dimColor hotkey="e" onPress={() => void editInBand($, c)}>
              message
            </Button>
          </Box>
        </Box>
      </Box>
    )

    if (!wakeRow && !row) {
      return next(e)
    }
    const below = await next(e)
    return (
      <Box flexDirection="column">
        {wakeRow}
        {row}
        {below}
      </Box>
    )
  })
}
