# amygdala

> [!NOTE]
> **v0.1.** Install from source; macOS only. Read [what it does not protect against](#what-it-does-not-protect-against) before you rely on it.

Keep your confidential strings out of what Claude Code and Antigravity CLI (`agy`) send upstream.

amygdala is a local proxy for [Claude Code](https://code.claude.com) and Antigravity CLI (`agy`).
Before a request leaves your machine, it replaces each protected value (a customer ID, an account
number, a project codename, a chemical structure) with a stable placeholder such as `CUST_7k2q…`.
As the reply streams back, it puts the real values back, so your terminal, your files and the local
commands your agent runs see the originals, while upstream APIs only ever see placeholders.

Detection is deterministic: patterns you define, and keyed hashes of your own denylist, never a
model's guess. That means a security team can verify it by inspecting the bytes that leave the
machine instead of taking it on trust.

You decide what is protected. amygdala has no built-in detectors for generic data: you describe
your values as patterns in its config. The only built-ins are chemical structures (an optional
add-on) and amygdala's own key, which is never allowed to leave.

The name comes from the brain's threat detector.

## Quickstart

You need macOS, Node 24, and Claude Code or Antigravity CLI (`agy`).

```bash
git clone https://github.com/aarushgarg1110/amygdala.git
cd amygdala
npm ci && npm run build && npm link
npm run add-molecules          # only if you protect chemical structures (installs RDKit)
npm run add-touchid            # only if you want Touch ID (needs Xcode's command-line tools)
amygdala init                  # the key and certificates; macOS asks for your password
```

When the Keychain asks, enter your password and click **Allow**, never **Always Allow**: amygdala
asks every time it reads its key, so no other program can read it silently. With Touch ID set up
([below](#unlock-with-touch-id)), it asks for your finger instead.

Then say what to protect in `~/.amygdala/config.toml`:

```toml
[[detectors]]
kind = "pattern"
name = "customer-id"
prefix = "CUST"
pattern = 'CUST-\d{4,}'

# A card number as a plain regex. It has no Luhn check, so other 13-16 digit runs match too.
[[detectors]]
kind = "pattern"
name = "card"
prefix = "CARD"
pattern = '\b(?:\d[ -]?){12,15}\d\b'

# Chemical structures written as SMILES (needs npm run add-molecules).
[[detectors]]
kind = "smiles"
name = "structure"
prefix = "MOL"
mode = "denylist"              # only your listed structures; "all" replaces every one
```

Start it, and add the line `amygdala --help` prints to your `~/.zshrc`:

```bash
amygdala start                 # now and at every login; macOS asks once to let Node run in the background
amygdala --help                # copy the shell-init line into ~/.zshrc, then open a new shell
claude                         # a protected session
amygdala status                # what it has seen since it started
```

The line defines a `claude` function. It refuses to run when amygdala isn't running, so a session is
never unprotected by accident; `command claude` runs an unprotected one on purpose.

## How it works

- **Only Anthropic's traffic is read.** The `claude` function points Claude Code at amygdala, which
  decrypts only Anthropic's hosts (it holds a certificate only for them, trusted only by sessions it
  starts). Every other host, such as `git`, `aws` or `npm`, passes through untouched.
- **Stable, keyed placeholders.** A placeholder is the detector's prefix and an HMAC of the value with
  a key in your Keychain: the same text gets the same placeholder every turn and every session, and
  without the key no one can test a guess. Its first 7 characters come from the value alone, so
  every spelling of one value shares them while each comes back exactly as written.
- **Real values come back.** Placeholders in Claude's reply are restored before you see them, and in
  the arguments of local tools (Read, Write, Edit, Bash, Grep, Glob and the MCP servers you trust), so
  commands run on the real values. Tools that reach outside services keep the placeholder.
- **Claude is told.** Each protected session starts with a note saying what its placeholders are,
  that you see the real values in its replies and local commands receive them too, and to work as
  usual: it doesn't mention the protection unless you ask (`amygdala note` prints it).
- **It fails closed.** A request it can't read or scan is blocked, never forwarded as it was.
- **It keeps an audit log.** `~/.amygdala/audit.jsonl` has one line per request: what was done and how
  many values were replaced, never a value.

## Protect your own structures

The smiles detector finds structures written as SMILES anywhere in a request: typed, read from a
file, printed by a command. In `denylist` mode it replaces only the structures on your list, so
Claude can still discuss public molecules; in `all` mode it replaces every structure.

A listed structure is matched by its InChIKey's first block, so another spelling, a salt, another
stereo form or a tautomer that moves a hydrogen between nitrogen and oxygen still matches. Each
spelling gets its own placeholder and comes back exactly as written; spellings of one compound share
its first 7 characters, so Claude can tell they're one compound.

A CXSMILES block written after a structure (` |...|`: atom coordinates, enhanced stereo, data
labels) goes inside that structure's placeholder, so it doesn't leave either.

Export your compounds and add them:

```bash
amygdala denylist add compounds.csv              # a CSV with a smiles column (or --column NAME)
amygdala denylist add compounds.sdf
amygdala denylist add - --format smi < list.smi  # one SMILES per line, from a pipe
amygdala denylist add all.csv --name compounds --replace  # swap the whole list
amygdala denylist list                           # lists and counts, never a structure
amygdala denylist remove compounds
```

The list stores keyed hashes only, never a structure. A row that can't be protected (one RDKit can't
read, with no InChIKey, or under 8 heavy atoms) stops the import, naming its line; `--skip-bad`
imports the rest. Importing into a list that exists adds to it and removes nothing, so an import of
only what is new can never shrink it; `--replace` swaps the whole list in one step. An empty or failed
import leaves a list as it was. While amygdala runs, a change takes effect on the next request with no
password dialog, so a scheduled job can add what your registry registered since its last run:

```bash
your-registry-export --since yesterday | amygdala denylist add - --name registry --format smi
```

## Protect passwords and other secrets

Keep each secret as a Keychain item whose name starts with `amygdala-secret/`, and add a secret
detector to the config:

```bash
security add-generic-password -s amygdala-secret/warehouse-db -a "$USER" -w   # asks for the value
```

```toml
[[detectors]]
kind = "secret"
name = "passwords"
prefix = "SECRET"
# service_prefix = "amygdala-secret/"   # the default
```

amygdala reads those items when it starts, keeps their values in memory only, and replaces each one
wherever it appears: as written, URL-encoded, JSON-escaped, as hex, and in base64 or base64url, on
its own or inside a longer string such as a basic-auth header. Inside a longer base64 string the one
or two characters at each edge also carry a neighbour's bits, so they stay. Every form of one secret
shares the start of its placeholder, and commands get the real value back. A value shorter than 8
characters, an item whose Keychain dialog you deny, or no item at all under the prefix stops the
start, naming the item, never its value. After adding, changing or removing an item, run
`amygdala secrets reload`: the running proxy reads them again and uses them on the next request, with
no restart and no password dialog.

An item made as above can be read by any program running as you, Claude's commands included:
amygdala keeps secrets from leaving for Anthropic, not from programs on your Mac. To be asked
before every read, set the item's access to "Confirm before allowing access" in Keychain Access;
amygdala's start then shows that dialog too.

## Unlock with Touch ID

On a Mac with a Secure Enclave (every Apple-silicon Mac, and Intel Macs with a T2 chip), amygdala
can unlock its key with Touch ID instead of the Keychain password:

```bash
npm run add-touchid      # builds a small helper from source; needs Xcode's command-line tools
amygdala init            # a new data folder: the key goes under Touch ID as well
amygdala key touch-id    # an existing one: asks for the Keychain password one last time
```

The key is wrapped under a key that never leaves this Mac's Secure Enclave, in `key.touchid` in the
data folder. When the proxy starts, macOS asks for your finger, your Apple Watch or your Mac
password, in a prompt from `amygdala-touchid` that says "unlock amygdala's key". The Keychain item
stays as the backup: amygdala reads it, with the password dialog, only when the Touch ID key can't
be used on this Mac (a new Mac, a reset Secure Enclave, a damaged file, the helper not built), and
`amygdala status` says so. If you cancel the prompt, the proxy doesn't start; it never asks for the
password instead. `amygdala key password` goes back to the password dialog.

Like the password dialog, the prompt shows on this Mac's screen only, so a start from your phone or
over SSH waits for you or stops.

### When to expect a prompt

amygdala asks for its key only when the proxy starts, or when a denylist is imported while no
proxy is running:

- when you log in, since the proxy starts with your session;
- when you run `amygdala start`, or `amygdala serve` in a terminal;
- after the proxy crashes and macOS restarts it;
- when you run `amygdala denylist add` with the proxy stopped.

At any other time, cancel the prompt. Its name (`amygdala-touchid`) and its words ("unlock
amygdala's key") don't prove where it came from: any program running as you can show the same.
Even a lookalike gets nothing without your approval, and a canceled prompt never turns into a
password prompt.

## Commands

| Command                                   | What it does                                                         |
| ----------------------------------------- | -------------------------------------------------------------------- |
| `amygdala init`                           | Create the data folder, its key in the Keychain and a default config |
| `amygdala start` / `stop`                 | Turn the proxy on or off, now and at every login                     |
| `amygdala status`                         | Whether it runs, and what it has seen                                |
| `amygdala serve`                          | Run the proxy in this terminal (`start` does this for you)           |
| `amygdala shell-init zsh`                 | Print the `claude` function                                          |
| `amygdala note`                           | Print the note a protected session starts with                       |
| `amygdala denylist add \| list \| remove` | Manage the structures `denylist` mode protects                       |
| `amygdala key touch-id \| password`       | Unlock the key with Touch ID, or with the Keychain password again    |

`AMYGDALA_DIR` points every command at another data folder; the default is `~/.amygdala`.

## What changes for you

- Claude reasons on placeholders: it can't say what a protected value is or what an ID's digits
  imply. Ask it to use local commands instead (a script, RDKit, your own tools): they get the real
  value, and only their results go back.
- Claude may still try to look a placeholder up. A lookup through a web search or a web fetch only
  ever sees the placeholder.
- Thinking, if you expand it, shows placeholders.
- A placeholder Claude mangles (lowercases, truncates) isn't restored.
- Two spellings of one value (another SMILES spelling, or another letter case under `ignore_case`)
  get placeholders that share their first 7 characters, and each comes back exactly as written, so
  an Edit or a command gets the text that was really there. The session note tells Claude what a
  shared start means.
- Remote Control and claude.ai connectors are off in protected sessions; tools you connect directly
  keep working.
- Transcripts on your disk keep the real values, as they do today.
- If the proxy restarts in the middle of a session, a reply that quotes an earlier value can show its
  placeholder; `claude --resume` brings the real values back.
- With Bedrock on (`CLAUDE_CODE_USE_BEDROCK`), `claude` runs on Bedrock without amygdala and says so;
  set `[claude] bedrock = "refuse"` to stop instead.

## What it does not protect against

- Images and PDFs: they pass unscanned (the audit log counts them).
- Values in words: a compound's name, a structure described in prose.
- Structures under 8 heavy atoms, and structures written percent-encoded, in base64 or split across
  lines.
- A secret that isn't a Keychain item under your prefix, or only part of one.
- Structures written any other way than SMILES: molfiles, SDF records, InChI strings.
- In `denylist` mode, a scaffold, a fragment or an unlisted analog of a listed structure: only
  whole listed structures match.
- In `denylist` mode, a tautomer that moves a hydrogen onto a carbon (keto/enol) of a listed
  structure, unless that form is on the list too (add the forms your tools write, such as RDKit's
  canonical tautomer), and structures with a `*` atom (they have no InChIKey).
- A local command that sends a real value somewhere else, such as `curl` to a web service: commands
  run on real values by design.
- Services that MCP servers and plugins reach on their own: amygdala passes those connections through
  untouched.
- amygdala's own key written as hex split across lines, or only part of it.
- Claude Code started any other way: `command claude`, the desktop app, the browser, a program run by
  its full path, and anything sent before you installed amygdala.

## Verify it yourself

The wire test runs a real `claude -p` with values planted on every route a value travels (typed,
read from a file, printed by a command, from an MCP server, a subagent, a hook, Claude's own earlier
replies), first straight to a local recorder and then through amygdala. The first run must carry
every value, the second none, in plain text, hex, base64, URL or JSON form.

```bash
AMYGDALA_DIR=~/.amygdala-dev amygdala init   # a separate sandbox; give it the customer-id pattern and port = 47071
npm run wire-test                            # IDs on every route, in both of Claude Code's modes
npm run wire-test -- --resume                # placeholders come back after a restart and --resume
npm run wire-test -- --structures            # listed structures, another spelling, a salt, a CXSMILES block
npm run wire-test -- --secrets               # a Keychain secret, plain, by file, by Bash, in a basic-auth header
npm run bench                                # what the proxy costs per request
```

**PASS** means no planted value left through amygdala and the control caught every one; **LEAK**
names each value that got through; **INVALID** means the run proved nothing (a route that never
happened, a control that missed), with the reason.

## Connect Notion directly

claude.ai connectors are off in protected sessions, because their traffic goes through the vendor's
servers. Connect the MCP server yourself (`claude mcp add …`), then let it receive real values by
adding its tool prefix to the config:

```toml
[restore]
trusted_prefixes = ["mcp__notion__"]
```

## Uninstall

```bash
amygdala stop
security delete-generic-password -s amygdala -a ~/.amygdala
security delete-generic-password -s amygdala-tls -a ~/.amygdala
rm -rf ~/.amygdala
npm unlink -g @aarushgarg1110/amygdala
```

Then remove the setup line from `~/.zshrc`.

## Security

Found a way for a protected value to get through? Report it privately; see
[SECURITY.md](SECURITY.md).

## Contributing

Issues and pull requests are welcome; contributions are made under Apache-2.0 (its section 5). See
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0; see [LICENSE](LICENSE) and [NOTICE](NOTICE). If you use amygdala, GitHub's "Cite this repository" gives the citation.
