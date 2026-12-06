# The phone companion

The Trantor companion app for iPhone and iPad lets you keep up with the crew away from your desk: answer what's waiting on you, read the feed, chat with a project's orchestrator and run the crew. It's distributed through TestFlight.

This page has no screenshots, because the guide's screenshots come from the desktop app.

## Pairing

1. On the Mac, open **Settings > Phone** and press **Pair a phone**. A QR code appears.
2. Open the companion app. Its onboarding scans the QR code with the camera.
3. The phone enrolls itself with the hub and keeps its own signing key in the iPhone keychain.

Each invite works once and expires after ten minutes. From the CLI, `trantor pair` makes the same single use link.

A paired phone gets the **approver** role on every project. It can decide questions, proposals and drills, and move and note cards. It can't delete projects or invite other devices.

The phone reaches the hub over your tailnet, or over the hub's public address when the hub has one. You can change the address in the phone's settings.

## What's on the phone

The tab bar has five sections:

- **Decisions**: everything the crew is blocked on, newest first: holds, drill gates, proposals and questions. It's the same list as the desktop [Inbox](screens/inbox.md). Proposals have **Approve** and **Deny**. A drill gate has **Verified**, **Failed** and **Waive**. The phone asks for Face ID before a decision. Answer on either device and the other updates.
- **Projects**: each project, with **Chat**, **Board** and **Crew**.
  - **Chat** is the project's orchestrator session, mirrored from the desktop. Messages you send are delivered into the session as your next prompt, and you can answer the session's questions from here. You can attach photos.
  - **Board** is the project's cards.
  - **Crew** starts, stops and swaps seats, the same as `trantor up`, `down` and `swap`.
- **Feed**: the live event stream, like the desktop [Feed](screens/feed.md).
- **Inbox**: your conversations on the bus, one thread per session, with the unread count. You can read and write messages here, like the desktop [Messages](screens/messages.md).
- **Fleet**: projects, seats and machines at a glance. **Cost** lives inside Fleet.

**Settings** sits behind the gear in the toolbar. It has the hub address, notification switches, per project mutes, and **Forget and delete key** to unpair.

## What needs the desktop app

Chat and crew controls go through the desktop app on your Mac, so they work only while it's open and **Relay chat to my phone** is on in **Settings > Phone**. Decisions, the board and the feed come straight from the hub and work either way.

## Notifications

The phone gets push notifications for things that need you, and clears them when you answer on any device. Mute a project in the phone's settings to stop its notifications.
