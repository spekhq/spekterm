---
title: Settings
description: What each section of Settings changes, and how a change is applied.
sidebar:
  order: 2
---

Open **Settings** from the activity bar on the far left. Settings lists its sections on the left and shows
one at a time. It opens on the section you used last.

**A change applies when you make it.** There is no Save button:

- A list, a switch, or an option applies as soon as you choose it.
- A typed value (font size, line height, look-back window, address, endpoint) applies when you press
  **Enter** or leave the field. **Esc** in a field puts the saved value back.
- If a change cannot be saved, a message appears under the field and the field shows the saved value again.

Two values apply only with their own button or **Enter**, never when you leave the field: a Slack token (so
that half a pasted token is never stored) and the remote access port (changing it disconnects connected
devices).

The Terminal and Agents & sessions sections end with **Restore defaults**. It asks first, then puts that
section back to its defaults. It does not change the other sections or the language.

## General

- **Language** — the interface language (English or Traditional Chinese). Text that spekterm writes for the
  agent to read stays in English.
- **Theme** — **System** (the default), **Light** or **Dark**. System follows your operating system's light or
  dark appearance, also when it changes while spekterm runs. The terminal, the editor and the side panel's
  Graph and Timeline switch with the rest.
  - Programs in a terminal keep their own colors: Claude Code's colors follow Claude Code's own theme
    setting (`/config`), which spekterm does not change. In Light, spekterm darkens text that would be too
    faint to read on the light background.
  - The operating system's own dialogs, such as the question asked when you close the window with running
    sessions, follow the operating system's theme, not this choice.
- **Zoom** — the size of the whole interface, from 50% to 175%; 100% is the default. Text, spacing and the
  terminal grow together, as in a browser. The keys `Ctrl+=` / `Ctrl+-` / `Ctrl+0` and `Ctrl` with the mouse
  wheel change it too (see [Keyboard shortcuts](/docs/reference/keyboard-shortcuts/)).

## Terminal

- **Font family** — any monospace font installed on your system; empty means the system default. On
  macOS the list offers only the system's default monospace font.
- **Font size** and **Line height** — empty means the default.
- **Preview** — shows a sample in the chosen font, including characters that are easy to confuse. It updates
  as you type, before the value applies.
- **GPU acceleration** — draws the terminal on the GPU. Turn it off if the terminal renders incorrectly on
  your machine.

## Agents & sessions

- **Show agent status in the status bar** — asks `claude` to report its model and effort, context usage,
  lines changed, cost, and usage limits to spekterm, which shows them in the status bar (see
  [The status bar](/docs/using/terminals-and-sessions/#the-status-bar)). Your own Claude Code status line keeps working. The setting
  applies to sessions started after you change it.
- **Hibernate idle sessions** — when a session has been idle for the chosen time, ends its process and keeps
  the session in the workspace so you can wake it later. The choices are Off, 4 hours, 24 hours (the
  default), 3 days, and 7 days. The session on screen, an agent that is working, and a shell that is running
  a job are never hibernated. On macOS, idle shells are never hibernated automatically. See
  [Terminals and sessions](/docs/using/terminals-and-sessions/).
- **Agent sessions show** — whether every agent session shows the terminal or the conversation view. It is
  the same choice as the switch beside an agent session's tabs. See [Conversation view](/docs/using/conversation-view/).
- **Quick replies** — the sentences the row under an agent session sends with one click. Edit a sentence and
  press Enter, or leave the field; `Esc` puts it back. Move one up or down, remove it, or add one. A sentence is
  one line of at most 200 characters, the list holds at most 12, and the same sentence cannot be there twice.
  Until you change the list, it is three defaults in the interface language. See
  [Terminals and sessions](/docs/using/terminals-and-sessions/#quick-replies).
- **Wait for the agent's service before opening handoffs** — on by default. Before a handoff opens by itself,
  spekterm sends one request to the service your agent uses and waits until it answers, so a computer without
  a network does not open agents that cannot run (see [Handoffs](/docs/using/handoffs/#handing-work-off-to-a-later-time)
  and [Data and network](/docs/reference/data-and-network/)). Turn it off if your agent reaches its service in
  a way spekterm cannot see, such as a provider chosen in Claude Code's own settings or a proxy set only in your
  shell. Turning it off while handoffs wait opens them at once. **Restore defaults** turns it back on.

## Integrations

The Slack connection: tokens, the look-back window, and the API endpoint. See
[Inbox and Slack](/docs/using/inbox-and-slack/). The routing rules, which decide where a mention opens, stay
in the inbox.

## Team

Being on a team: the switch, the invite link and joining, and once joined the team, your handle, this device's
name (editable while connected), whether your phones may reach this computer through the team server (shown when the
server offers it and remote access is on, with how many phones can), the server — and, when the team runs more than
one, every server with its role and state, and why one is not used — the members, the connection's state,
Reconnect, and Leave team. If
the connection stopped for a reason you need to deal with, the section is marked in the list. See
[Teams](/docs/using/teams/).

## Remote access

The state of remote access (off; on, with how many devices are paired and connected; or why it is not
running), the switch, the port, pairing, and the paired devices. If remote access failed to start, the
section is marked in the list. See [Remote access](/docs/using/remote-access/).

## About

The version, build time, and commit of the build you are running — useful when reporting a problem.

**Updates**: **Check for updates automatically**, **Check now**, when the last check ran and what it found,
and, once a new version is ready, **Restart to update** (or **Download** where spekterm cannot install it
itself). See [Updating](/docs/getting-started/install/#updating).
