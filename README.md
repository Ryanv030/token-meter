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
6. Ask me whether I also use Claude Code, Codex or Grok on other Linux or Mac
   machines I reach over SSH. For each one I name, check that
   `ssh -o BatchMode=yes <host> 'command -v node && node -v'` shows Node 18
   or newer, and tell me if it does not rather than installing anything. Ask
   me which users on it run those tools; if they are not the SSH user, check
   `ssh <host> 'sudo -n -u <user> true'` works. Then tell me what to type
   under Limits → Other machines in the app. Do not change anything on those
   machines without asking me.
7. Tell me what you changed, where the backups are, and remind me that the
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
2. **How many tokens did I use?** Exact counts from the Claude Code, Codex,
   Antigravity and Grok CLI logs on this Mac and on any other machine you add
   (see [Other machines](#other-machines)), per hour, per day, per week and per
   model.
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
for Claude Code on a computer you have not added under Other machines. None of the three subscriptions offers a
way to ask for account-wide token totals (Codex's day total is the one
exception). Those uses still count toward the limits shown. ChatGPT chat
limits are not readable at all.

Logs older than 30 days are not read.

## Tokens per week and limit size

Under every weekly (or longer) limit the app shows **tokens used so far this
week**, counted from the logs between the window's start and its reset, with
their API value. "All weeks" lists every week since tracking began, and the
small chart shows tokens used per week. History is kept in
`capacity-history.json`.

It also shows the **full week's size**: tokens used ÷ share of the limit used,
which is about how many tokens a full week holds at the way you use it. The
newest week's size is compared with the median of the four before it. If both
the token figure and its API dollar value fall 15% or more, the limit is
flagged as down. If only one of them falls, it is more likely you used a
different model or cached differently.

Early resets (a Codex reset credit, or a reset a provider hands everyone) are
detected when the share used drops by more than 3 points before the reset time,
or the reset time jumps forward. Tokens used still count for the whole week,
the week is marked as reset, and the size is taken from the stretch of the week
with the most of the limit used, so a reset does not make the limit look
bigger.

How far to trust it:

- Tokens are only counted on this Mac and the machines you add, while the
  share used covers your whole account. Use in the chat apps, in cloud
  sessions or on another computer is missing from the token total and makes
  the size come out lower than it really is. Week-on-week
  comparisons hold up as long as that outside use stays about the same.
- The size needs at least 5% of the window used, and a drop is only flagged
  from weeks with 10% or more. Shares come in whole percents, so at 10% used
  the size can be off by up to 5%.
- Model-scoped limits (Claude's Fable weekly, for example) count only that
  model's tokens.
- Tracking starts when you install this version. Past weeks cannot be filled
  in, because their share used was never saved.


## Other machines

Claude Code, Codex and Grok running on another computer (a VPS, a Linux box)
use the same subscription, so their tokens belong in the weekly totals. Under
**Limits → Other machines**, add the name you would type after `ssh` (a
Tailscale name works). Every 5 minutes this Mac then:

1. runs `ssh <host>` with `BatchMode=yes`, so it must log in without a prompt
   (an SSH key, or Tailscale SSH);
2. sends a small script to `node -` there. It is built from this app's own log
   readers (`src/remote-export.js` and the files it uses), so nothing is
   installed except a cache in `~/.cache/token-meter`;
3. gets back token counts per reply (model, time, counts) and nothing else: no
   prompts, replies or file contents.

What the other machine needs:

- Linux or macOS with `sh` (Windows machines are not supported).
- Node 18 or newer, for example `sudo apt install nodejs` on Ubuntu 24.04 or
  newer. If it is not on the PATH of a non-interactive SSH session (nvm in
  `~/.bashrc` is found automatically; fnm, volta, asdf and mise are not), give
  its full path under "Path to node".
- An SSH login that needs no typing. A port, user or key goes in a `Host`
  entry in `~/.ssh/config`, and you add that entry's name. The first fetch may
  ask your SSH agent (1Password, Secretive) to allow Token Meter to use the
  key, and a host you have never connected to needs one `ssh <host>` in
  Terminal first to accept its host key.

 If Claude Code runs there as other users
(service accounts, for example), list them under "Users to read". Each one is
read with `sudo -n -H -u <user>`, which needs passwordless sudo for the SSH
user. Those tokens then count everywhere in the app: this week's total, the
full-week size, and the Tokens and Cost views. Removing a machine removes its
tokens.

To see exactly what a machine would send: `node src/remote-export.js --since 0`
on that machine, from a copy of this repository.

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
and `prices.json` can be deleted at any time. `capacity-history.json` is the
week-by-week record of tokens used and limit size: deleting it starts the
history over. `machines.json` lists the machines added under Other machines.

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
