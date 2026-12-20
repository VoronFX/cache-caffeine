<p align="center"><img src="images/caffeine.png" width="128" alt="cache-caffeine"></p>

# cache-caffeine (VoronFX fork)

A Claude Code mod that keeps the prompt cache warm while you step away, and wakes Claude up when the usage limit resets.

This is a fork of [lperezmo/cache-caffeine](https://github.com/lperezmo/cache-caffeine) 0.12.8. It changes the following:

- **It stays on across restarts.** The on/off state, its end time and the last request time are kept in caffeine's store under the session id. A VS Code window reload, an extension or CLI update, a sign-out or `--resume` used to bring it back off with no notice. Now it comes back on, says so in the transcript, and pokes on schedule if the cache is still warm. The first request after a restart may write the cache again under a changed prompt prefix, so it never counts as a cold poke.
- **A pause ends at the reset.** The session only learns its usage figures from its own requests, so an idle session kept a 90% figure after the 5-hour window had reset, and the pause never cleared. A window whose reset time has passed now counts as empty.
- **Pokes are forks, and reach a turn left waiting on you.** A poke goes as a fork of the main thread's last request: it reads the cache like any request, but adds nothing to the conversation and fires no turn hooks. A question or a permission ask left open used to hold the pokes back until the cache ran out; a fork goes out while the turn waits. A fork re-sends the last request's tools, so once the tool list has changed (an MCP server came or went) the poke is a turn of its own, which writes the prefix your next turn sends. After a restart, with nothing to fork yet, it is a turn too. `/caffeine fork off` goes back to turns.
- **It knows how long the cache lives.** Claude Code now reports the cache TTL to mods, and caffeine takes that before any guess of its own. What it has learned is kept with the session, so a window reload no longer drops it to a 5-minute guess and a poke every 4 minutes. A full window no longer means a 5-minute cache either.
- **No pokes into a full window, and none right after a failed one.** A poke at 100% can only fail, so caffeine waits for the reset, whatever pause lines you set. A poke that fails pauses the pokes until the reset when a window is near its limit, otherwise for 10 minutes. Claude Code can keep caffeine's limit-hit hook from running, so caffeine also reads the failure from the turn itself.
- **A changed prompt is not a cold cache.** When Claude Code puts a cache miss down to a changed prompt (a compaction, new tools, another model), the poke that wrote it again does not turn caffeine off.
- **You set the pause lines.** `/caffeine pause 5h 97 week 99` sets the lines, `5h off` or `pause off` turns them off, and `pause default` goes back to 90% / 95%. The lines are kept between sessions.
- **It works with [usage-bars](https://github.com/VoronFX/usage-bars).** When usage-bars is installed, caffeine also reads its shared reading of the plan, which covers every open session and is polled while all of them are idle. Another session that pushes the plan over a line pauses this one too. In turn, caffeine publishes what it is doing (`view`: status, next poke, the last poke and whether it was a fork, how long the cache stays warm, pause, end time, wake), so usage-bars' `caffeine` section can show it in VS Code, where caffeine draws no row of its own, and its cache bar counts the fork pokes that Claude Code's own cache estimate (and its "cache likely expired" warning in the prompt) does not see.

Claude Code caches the conversation for 1 hour on a Claude subscription, 5 minutes on an API key. Come back after it expires and the next turn writes the whole context to the cache again. With caffeine on, a short poke goes out before the cache expires, so your next turn reads it instead.

```
 ≋≋≋
c[_] 98°F  caffeine on · poke at 14:32 (in 40m) · until you turn it off (or 8h idle)   t: turn off   e: message
```

The cup is the cache: 100°F and steaming right after a request, cooling to 40°F (red to blue) as the cache runs out. It shows while caffeine is off too, so you can watch the cache go cold.

Near the usage limit a second row offers the wake:

```
5h limit 96% · resets 14:10 (in 2h 05m)   u: wake Claude at 14:12   n: not now
```

## Install

Remove any other copy first, so that two copies don't both poke. Each install keeps its own settings, so set yours again after switching:

```
/plugin uninstall cache-caffeine@anthropic-plugin-directory
/plugin uninstall cache-caffeine@cache-caffeine
/plugin uninstall cache-caffeine@voronfx-caffeine
```

Then, in Claude Code, install it from [VoronFX/claude-plugins](https://github.com/VoronFX/claude-plugins), the marketplace that lists this fork with VoronFX's other plugins:

```
/plugin install cache-caffeine --marketplace VoronFX/claude-plugins
```

Or from a terminal:

```
claude plugin marketplace add VoronFX/claude-plugins
claude plugin install cache-caffeine@voronfx
```

Then restart Claude Code (or `/reload-plugins`) and type `/caffeine`. Needs Claude Code 2.1.287 or newer (mods on by default).

To update later:

```
/plugin marketplace update voronfx
/plugin update cache-caffeine@voronfx
```

## Use

The row above the prompt has the switch (`t`), the message editor (`e`), and how long caffeine stays on: until you turn it off, or the end of a `warm` or `until`. The wake row books the wake (`u`) or puts it off (`n`). Focus the row with ctrl+x tab or a click.

| Command                            | What it does                                                                                                                            |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `/caffeine`                        | on (until you turn it off) or off, for this session                                                                                     |
| `/caffeine warm 2h`                | keep the cache warm for 2 hours, then off (alone: 1 hour)                                                                               |
| `/caffeine until 18:00`            | on, then off at 18:00                                                                                                                   |
| `/caffeine poke`                   | poke now                                                                                                                                |
| `/caffeine message <text>`         | what the poke says (`reset` for the default, "poke, just say okay")                                                                     |
| `/caffeine every 10m`              | poke this long after the last request (`auto`: 80% of the cache's life, 48m on 1h, 4m on 5m)                                            |
| `/caffeine fork off`               | poke by a turn of its own in the conversation instead of a fork (`on`, the default, goes back)                                          |
| `/caffeine ttl 1h`                 | pin the cache TTL (`auto` to detect it again)                                                                                           |
| `/caffeine idle 8h`                | turn off after this long without a turn of your own                                                                                     |
| `/caffeine pause 5h 97 week 99`    | pause pokes at these usage lines (default 90% / 95%); `5h off` drops one window's line, `pause off` both, `pause default` restores them |
| `/caffeine forever`                | no end this time, once you confirm: warm until you turn it off, and the next turn-on has the idle stop again (`idle off` does the same) |
| `/caffeine band off`               | no row; shows in the status line instead, for when other mods use the band                                                              |
| `/caffeine auto 100k`              | turn on by itself once the context passes 100k tokens (`off` for never, the default)                                                    |
| `/caffeine cost`                   | a poke's cost against one cache rewrite, and how long caffeine pays off for                                                             |
| `/caffeine wake`                   | wake Claude just after the usage limit resets                                                                                           |
| `/caffeine 1 min`                  | wake Claude at a time: `in 20 minutes`, `2 hours`, `14:30`, `at 3pm`, `noon` (`wake 1 min` works too); `wake off` cancels               |
| `/caffeine 20 min check the build` | a wake that tells Claude exactly that                                                                                                   |
| `/caffeine wake prompt <text>`     | what Claude is told on every wake (`wake prompt default` restores the defaults)                                                         |
| `/caffeine wake auto`              | book the wake by itself whenever the limit hits                                                                                         |
| `/caffeine status`                 | what it is doing and whether the last poke found the cache warm                                                                         |

## What it does and does not do

- **It sends prompts on your behalf.** Each poke is a real request and uses your plan's usage. A fork poke is your message (default "poke, just say okay") followed by "You have no tools here: answer in one word, without calling any tool or thinking it over.", which keeps it to one request; it leaves a line in the transcript with what it read, wrote and answered. A poke by a turn is exactly your message, and adds a short exchange to the conversation. A wake is exactly that wake's text (`/caffeine 20 min check the build`), else your wake prompt, else the default ("The usage limit has reset. Pick up where you left off." after a limit reset, "Time's up. Pick up where you left off." at a set time), with `[caffeine]` in front. Nothing from the conversation, a file or anywhere else goes into either.
- It is off until you turn it on, and only for that session. Once on, it stays on for that session across restarts of Claude Code. While Claude is working its own requests keep the cache warm; a turn left waiting on you (a question, a permission ask, a long tool call) still gets its pokes, as forks, even with `fork off`. It pauses while the 5-hour window is over 90% or the weekly one over 95% (`/caffeine pause` changes or removes these lines). The pause ends when that window resets, even if no request has come in since. It never pokes into a window at 100%, whatever the lines say. A poke that fails pauses the pokes until the reset if a window is near its limit, otherwise for 10 minutes.
- It skips the poke once the cache has expired, since that would only write it again. If a poke finds the cache cold anyway (it writes more than a tenth of what it reads), caffeine turns itself off and says so. A compaction or `/clear` empties the cache, so pokes wait for your next message to write it again; a poke that had to write it anyway (the first after a compaction, a restart or a model switch, or any miss Claude Code puts down to a changed prompt) never counts as cold.
- It turns itself off after 8 hours without a turn of your own (change it with `/caffeine idle`), unless you confirm `/caffeine forever` for that run.
- **What it reads:** the session's usage figures from Claude Code (per-request token counts, the running cost estimate, the 5-hour and weekly limit windows). It does not read your Claude Code settings or environment variables, so if you pin the TTL with `FORCE_PROMPT_CACHING_5M`, `CLAUDE_CODE_PROMPT_CACHE_TTL` or `ENABLE_PROMPT_CACHING_1H`, tell caffeine too with `/caffeine ttl`. It also reads Claude Code's report on the prompt cache: its TTL, and why it last missed. From these it works out the cache TTL, first match wins:
  1. Claude Code's own report.
  2. A request whose cost shows a 1-hour write: 2x input, on a write too large for a web search's charge to explain. A 1.25x write could be either TTL, since Claude Code's estimate prices at the 5-minute rate any write the API did not report under a 1-hour TTL. A cache found cold inside the hour takes a 1-hour reading back, unless that request priced at 1 hour itself.
  3. Request timing: the cache still read after more than 5 minutes idle means 1 hour; written again inside the hour means 5 minutes.
  4. What it had learned before Claude Code restarted.
  5. Claude Code's default for your plan: 1 hour on a subscription, 5 minutes on an API key.

  If usage-bars is installed, caffeine also reads usage-bars' shared reading of the 5-hour and weekly windows from Claude Code's session state. It publishes its own status there, for other mods to show.

  None of it goes into a poke or a wake prompt. It reads no files and makes no network requests.

- **Tools it calls itself:** none. A wake is caffeine's own timer, which submits the wake prompt as a turn of its own, as a poke by a turn does. `/caffeine forever` asks you to confirm in Claude Code's own question dialog.
- **Programs it starts:** none. It does not keep the computer awake: wakes and pokes need it on and the session open, so set your power settings to stay awake if you rely on them.
- **Hooks that see other events:** `prompt.submit` only clears the "limit hit" flag when you send a prompt, and changes nothing. `classic.StopFailure` only notices a reply that failed on the usage limit, to offer the wake. `turn.step` reads each request's usage and the session's tool list (names and descriptions, to tell when a fork would send old tools), and leaves the request as it is. `turn.complete` only notices a turn that ended on an error, to pause the pokes. `session.compact` and `session.end` only note a compaction or `/clear`, to hold the pokes.
- The session has to be open for pokes and wakes to go out. Its on/off state, the cache TTL it has learned and a booked wake are kept in caffeine's own storage under the session id, so a restart or `claude --resume` picks them back up. Entries untouched for a week are dropped.

## For other mods

Caffeine publishes what it is doing in Claude Code's session state as `cache-caffeine.view` (`View` in [types/index.d.ts](plugins/cache-caffeine/types/index.d.ts)). Any mod can read it with `$.state.get`, as usage-bars does. Read it without a `dependencies` entry, so your mod still loads without caffeine, and check its shape. It follows these rules:

- Fields are only added. Ignore the ones you don't know.
- A breaking change moves the value to a new key, so a reader that finds nothing falls back as it would without caffeine.

`brew` is caffeine's own state and may change in any release.

## License

MIT
