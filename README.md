# Token Meter

## Quick setup: paste this to your coding agent

Paste the block below into Claude Code or Codex and it will install the app
and do the one manual step for you. Read it first; it is everything the agent
is asked to do.

```text
Install Token Meter on this Mac from https://github.com/Ryanv030/token-meter

1. Check that this is macOS and that Node 22 or newer and git are installed.
   If something is missing, stop and tell me what to install.
2. Clone the repository into ~/Code/token-meter (ask me if that folder already
   exists), then run `npm install` and `npm run build` there. The build
   installs "Token Meter.app" into ~/Applications.
3. Open the app once with `open -g ~/Applications/"Token Meter.app"` so that it
   creates its data folder.
4. If I use Claude Code, set up the Claude limit numbers. Read
   scripts/statusline-hook.sh in the repository: it is a short block that
   saves Claude Code's `rate_limits` for the app. It needs `jq`; if `jq` is
   missing, tell me rather than installing it without asking.
   - Look at `statusLine` in ~/.claude/settings.json. If it runs a script,
     make a backup copy of that script, then add the block right after the
     line where the script reads its standard input into a variable. The
     block expects that variable to be called `input`; adjust the name if
     mine differs. Change nothing else in the script.
   - If I have no status line, create ~/.claude/statusline.sh that reads
     standard input into `input`, runs the block, and prints the model name,
     make it executable, and set `statusLine` in ~/.claude/settings.json to
     {"type": "command", "command": "~/.claude/statusline.sh"}. Back up
     settings.json first and keep every other setting as it is.
   - If my status line is not a shell script, stop and show me the block
     instead of editing anything.
5. Do not read, copy or print any sign-in files or tokens (for example
   ~/.claude credentials or ~/.codex/auth.json). The app does not need them.
6. Tell me what you changed, where the backups are, and remind me that the
   Claude limit appears after my next Claude Code message, and that Grok is
   set up from the "Sign in to Grok" button in the app.
```

To do it by hand instead, see [Install](#install) and
[Claude limits](#claude-limits).

## What it is

A macOS menu bar app and dashboard for AI coding subscriptions. It answers
three questions for Claude (Anthropic), Codex (OpenAI), Antigravity (Google)
and Grok (xAI):

1. **How much of my subscription limit is used?** Account-wide, as reported by
   each provider.
2. **How many tokens did I use on this Mac?** Exact counts from the Claude Code,
   Codex, Antigravity and Grok CLI logs, per hour, per day and per model.
3. **What would that have cost on the API?** Every request priced at the
   provider's pay-as-you-go list rate.

It is not an official tool of any of these companies.

## Install

Needs macOS, Node 22 or newer, and whichever of Claude Code, the Codex CLI and
Antigravity you use, signed in as usual.

    npm install
    npm run build      build Token Meter.app and install it in ~/Applications
    npm start          or run from source
    npm test

Claude limits need one more step: see "Claude limits" below.

The menu bar shows the fullest limit of each service (`C 28%  O 3%  A 15%  G –`).
Closing the window leaves the app in the menu bar. A notification appears when
a limit passes 80% and again at 95%.

## What is measured, and how exact it is

| | Source | Covers | Exactness |
|---|---|---|---|
| Claude limits | Asked from Claude Code (`claude -p /usage`) every 5 minutes (including model-scoped limits such as Fable), with the optional status-line hook for instant updates during interactive terminal sessions. | Whole account, every device and app. | The provider's own figure. |
| Codex limits | Asked from the Codex CLI (`codex app-server`, `account/rateLimits/read`) every 5 minutes. | Whole account. | The provider's own figure. |
| Antigravity limits | Asked from the local Antigravity daemon (`~/.gemini/antigravity/daemon/*.json`) every 5 minutes. | Whole account. | The provider's own figure. Only refreshes while Antigravity is running. |
| Grok limits | The app's own sign-in, then the usage service xAI's Grok CLI uses. | Whole account. | The provider's own figure, as a percentage of credits. That service is not a published API and may change or stop working. |
| Claude tokens | Claude Code transcripts in `~/.claude/projects`. | Claude Code on this Mac. | Exact per request, as billed-token counts returned by the API. Each reply is counted once even when logged several times. |
| Codex tokens | Session logs in `~/.codex/sessions`. | Codex on this Mac. | Exact per request. |
| Antigravity tokens | Session transcripts (`transcript.jsonl`) in `~/.gemini/antigravity*/brain` and T3 Code's Antigravity ACP folder. | Antigravity on this Mac. | Exact per model call (`input_tokens`, `cache_read_tokens`, `output_tokens`). |
| Codex account total | `account/usage/read` from the Codex CLI. | Whole account, per UTC day. | A total only: no model, no cache split, so no cost. Shown beside the local figure so you can see how much happened elsewhere. |
| Grok tokens | Session usage files (`usage.json`) in `~/.grok/sessions`. | Grok CLI on this Mac. | Exact per turn, per model. |

What it cannot see: token counts for the Claude, ChatGPT and Grok chat apps, or
for Claude Code on another computer. None of the three subscriptions offers a
way to ask for account-wide token totals (Codex's day total is the one
exception). Those uses still count toward the limits shown. ChatGPT chat
limits are not readable at all.

Logs older than 30 days are not read.

## API cost

Each request is priced on its own: fresh input, cache writes (five-minute and
one-hour kinds separately), cache reads and output each at their own rate, and
the higher rate where a provider charges more for very large prompts.

Prices come from [OpenRouter's public model list](https://openrouter.ai/api/v1/models),
which carries each provider's list price. The app fetches it once a day
(a plain download: no account, no key, nothing about you is sent). A snapshot
ships in `src/prices-snapshot.json` for the first run and for offline use;
`npm run update-prices` refreshes it, and a scheduled GitHub workflow does the
same weekly.

Limits of the estimate:

- It is list price for standard requests. Batch discounts, priority tiers and
  negotiated rates are not applied.
- Fast-mode requests are listed separately and left unpriced (the price list
  does not carry fast-mode rates).
- A model the price list does not know is shown as "no price". It is never
  matched to a similar-looking model.
- Today's prices are applied to the whole period, including use from before a
  price change.

## Claude limits

Claude Code gives its status line command a JSON description of the session,
including `rate_limits`. `scripts/statusline-hook.sh` is a short block to paste
into your status line script; it saves just those numbers to the app's data
folder. If you have no status line script yet, see Claude Code's status line
documentation to create one. Without the hook the Claude card shows token use
and cost but no limit.

To remove it, delete the block. It does nothing once the data folder is gone.

## Privacy and security

- The app reads log files and never sends their contents anywhere. It reads
  only token counts, model names and timestamps from them, not prompts or
  replies.
- Network use: the daily price list download, and, only if you sign in to
  Grok, requests to xAI. Limits for Claude and Codex come from the CLIs on
  your machine.
- It never reads Claude's or Codex's sign-in tokens. The Grok sign-in it
  creates is stored in `grok-auth.json`, readable by your user only.
- The window runs sandboxed with no Node access, a strict content policy, no
  navigation, no pop-ups and no device permissions. The built app has
  Electron's run-as-Node, `NODE_OPTIONS` and `--inspect` switches turned off
  and loads code only from its sealed archive.
- No runtime dependencies. The build is signed ad hoc, not notarized: build it
  yourself rather than trusting a binary.

Data folder: `~/Library/Application Support/Token Meter/`. `scan-cache.json`
and `prices.json` can be deleted at any time.

## Adding a provider

A provider is a file in `src/sources/` that turns its logs or account data
into usage records (`{ p, m, t, i, cw, w1, cr, o }`: provider, model, time,
fresh input, cache writes, hour-long cache writes, cache reads, output) and
limit windows. Pricing needs one line: the provider's prefix in the price list
(`PREFIX` in `src/pricing.js`).

## Testing aids

`TOKEN_METER_DATA_DIR`, `TOKEN_METER_CLAUDE_DIR`, `TOKEN_METER_CODEX_DIR`,
`TOKEN_METER_GROK_DIR`, `TOKEN_METER_ANTIGRAVITY_DIR` and
`TOKEN_METER_ANTIGRAVITY_DAEMON_DIR` point the app at other folders. `TOKEN_METER_NO_PRICE_UPDATES=1` stops the
price download. When run from source, `TOKEN_METER_SHOT=/path/out.png` saves a
picture of the window and quits (see `src/debug.js`).
