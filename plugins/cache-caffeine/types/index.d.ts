// Session state a reload of the mod finds again: on or off, when it wears off
// (0 for never), the last main-thread request, the last non-poke turn, whether
// the person turned off what auto turned on, and whether this run has no idle
// stop (`/caffeine forever`, cleared when caffeine turns off). Also kept in the
// store under the session id, so a new process (a window reload, a restart,
// `--resume`) finds it too.
export type Brew = {
  isOn: boolean
  until: number
  lastAt: number
  activeAt: number
  isAutoDeclined: boolean
  isForever: boolean
}

// What caffeine is doing, for other mods to show (usage-bars draws it where
// caffeine's own band is not drawn, as in VS Code). Times are epoch ms, 0 when
// none. `off`; `waiting` for the first request, or the next one after a
// compaction or /clear; `warm` while a turn or a poke runs; `poke` with the
// next poke at `pokeAt`; `paused` by a usage line, a full window or a failed
// poke (`paused` says which, with `resumesAt` when it ends, 0 when unknown);
// `cold` once the cache has expired. `warmUntil` counts fork pokes, which
// Claude Code's own cache estimate does not see; `pokedAt` is the last poke
// that got its answer, `pokedBy` `fork` or `turn` ('' before one). Public:
// fields are only added, and a breaking change moves it to a new key.
export type View = {
  status: 'off' | 'waiting' | 'warm' | 'poke' | 'paused' | 'cold'
  until: number
  pokeAt: number
  warmUntil: number
  paused: string
  resumesAt: number
  pokes: number
  pokedAt: number
  pokedBy: '' | 'fork' | 'turn'
  wakeAt: number
}

declare module 'claude-code' {
  interface PluginState {
    'cache-caffeine': { brew: Brew; view: View }
  }
}
