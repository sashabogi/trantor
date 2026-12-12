# The phone companion

The Trantor companion app for iPhone and iPad lets you stay on top of your crew away from your desk: decide what is waiting on you, check fleet health and usage, read live events and bus threads, chat with a project's orchestrator, and control seats. It is distributed through TestFlight.

## Pairing

1. On your Mac, open **Settings > Phone** and press **Pair a phone**. A QR code appears.
2. Open the companion app and scan the QR code with the camera.
3. The phone enrolls itself with the hub and stores its own Ed25519 signing key in the iOS Keychain.

Each invite works once and expires after ten minutes. From the CLI, `trantor pair` prints the same single-use `trantor://enroll` link (with `--sim` to open it in a booted simulator, `--tailnet`, `--json`, or `--role owner` for wider scope).

By default, a paired phone gets the **approver** role on every project. It can decide file holds, verification gates, permission proposals, and questions, move and note cards, start new projects (always in ask-before-acting mode), and add cards. It cannot delete projects or mint invites.

The phone reaches the hub over your Tailscale network, or over the hub's public HTTPS address when the hub has one. You can switch addresses in the phone's Settings.

## What's on the phone

The tab bar has four destinations:

- **Now** — everything that needs you right now, newest first. **Now** is the only tab that carries a badge.
  - **Decisions**: file holds (**Go** / **No-go**), verification gates (**Verified** / **Failed**), permission proposals (**Approve** / **Decline**), and bus questions (reply directly). Affirmative decisions require Face ID or device authentication. Answer on either your phone or Mac and the other updates.
  - **Live session prompts**: when a hosted orchestrator session pauses at a permission dialog or an MCP multiple-choice question (including Code Mode sessions), it shows in **Now** so you can answer it from your phone.
  - **At-a-glance status**: active working seats, a low-quota warning line when a provider is running low, or an all-clear state when nothing needs attention.
- **Projects** — every project the hub knows, plus controls to start a new project (bypass stays desktop-only) or file a new card. Open a project for three views:
  - **Chat**: the project's orchestrator session mirrored from your Mac. Messages you send deliver as your next prompt (if the session is stopped at a prompt, messages are held rather than dropped and can be cancelled). You can attach photos and answer session questions here.
  - **Board**: the project's cards and statuses.
  - **Crew**: start, stop, and swap seats, matching `trantor up`, `trantor down`, and `trantor swap`.
- **Fleet** — three segments covering your running crew and capacity:
  - **Seats**: live and offline seats grouped by project, working seats first; tap a seat for its detail view.
  - **Machines**: each connected machine with its CPU, load, and memory health.
  - **Usage**: provider plans, reset windows, prepaid balances, and spend.
- **Activity** — two segments covering everything happening across projects:
  - **Events**: the live event stream, matching desktop [Feed](screens/feed.md).
  - **Messages**: your conversations on the bus grouped by thread, with unread counts inside Messages, matching desktop [Messages](screens/messages.md).

**Settings** sits behind the gear icon in the toolbar. It controls appearance and text size, the hub address (including one-tap switching to a hub's public address when available), this device's identity, public key, and scopes, push notification status, **Private previews**, per-project notification mutes, and **Forget and delete key** to unpair.

## What needs the desktop app

Mirrored **Chat**, live session prompt answers, starting projects, and **Crew** controls relay through your Mac, so they work while the desktop app is open with **Relay chat to my phone** enabled in **Settings > Phone** (or while an opt-in headless `trantor relay` service is running with `relay.crew` enabled).

**Now** decisions (holds, gates, proposals, and bus questions), **Board**, **Fleet**, and **Activity** talk directly to the hub and work even when your Mac is asleep.

## Notifications and Live Activity

- Push notifications show the request kind and project without putting request text on the lock screen, and clear automatically once answered on any device. Turn on **Private previews** in phone Settings to hide the project and seat names on lock screens and widgets as well. Mute individual projects in phone Settings to silence their notifications.
- The **Fleet Live Activity** updates when seat state changes, without background polling in between.
