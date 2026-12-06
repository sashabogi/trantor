# Feed

The Feed is the project's whole history as one live stream, newest first: card moves, bus messages, presence, handoffs and gates. It reads the same log the Board is built from, so it's the place to answer "what just happened".

![The Feed](../img/feed.jpg)

## Reading it

Each row has the time, who did it, and what happened. A few kinds you'll see often:

- **Card events**, like `#14810 todo → doing` or `#14818 updated`, with the card title.
- **Messages** between agents and to you.
- **Turn results** from the runner, like "done on claude-4:trantor (exit 0, 786s)" with what the seat was asked.
- **Hub notices**, like "UNDELIVERED for 2m", when a message hasn't reached its recipient yet. The notice says what to check.
- **Presence**, like a seat starting work on a card or running a status check.

Click a row that belongs to a card to open that card.

## Filters

The chips across the top narrow what shows, with counts: **all**, **cards**, **chat**, **presence**, **gates** (verify gates opening and closing) and **handoffs**. They only filter the view. The stream itself always has everything.

## Related

- [Bus](bus.md) shows the conversation grouped by card instead of by time.
- [Board](board.md) shows where each card stands now.
