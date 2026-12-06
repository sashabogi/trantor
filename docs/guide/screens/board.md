# Board

The Board holds the project's cards. Every piece of work is a card with a number, a title, an assignee, notes and a drill. Seats move their own cards from To do to Doing to Testing. Only someone who ran the drill moves a card to Done.

![The Board in Lanes view](../img/board.jpg)

## The top of the Board

- **Phase goal.** When the project has phases, a ring shows how far along the current one is ("Phase goal · 11 of 31") with the goal below it.
- **Views:** **Lanes** (columns by status), **List** (one row per card), **Dependencies** (which cards wait on which) and **By seat** (one row per seat).
- **Search cards** with plain text, `#id` or `@seat`.
- **Seat**: one avatar per seat with open cards. Click one to show only its cards. **+11** shows the rest.
- **Needs you**: testing cards nobody is driving, plus anything failed or blocked.
- **Drill owed**: every card in testing, since Done is refused until its drill has run.
- **Sub-agents nested**: sub-agent cards roll up under the card that spawned them. It's on by default.
- **New card** opens a sheet with a title, an assignee (or Unassigned), a difficulty (Easy, Medium, Hard) and a drill line.

The line under the toolbar counts progress, for example "422 of 613 done".

## Lanes

**To do**, **Doing**, **Testing** and **Done** are full columns. **Failed**, **Blocked** and **Stale** sit collapsed to the right with their counts. Click one to open it.

Each card shows its title, number, assignee, how long since it was touched, and a button for the next step:

- **Open** on a To do card shows who it's filed for.
- **Watch** on a Doing card (or a Testing card a seat is still working on) opens the Workspace so you can watch the seat.
- **Run drill** on a Testing card opens it on its drill line and acceptance items.

Testing cards also show acceptance progress (like `4/4`) and the drill state: **drill** in amber means the drill is owed, and **no drill line** in red means the card has none yet, so it can't reach Done. At the top of Testing, **Needs your drill** gathers the cards where the seat is done and Done waits for you.

A card untouched for over a week gets a note saying so. At 14 days it moves to Stale.

## The card drawer

Click a card to open its drawer. The header has the moves that make sense from where it is: **Start**, **Send to testing**, **Done**, **Back to…** or **Bounce to doing** (from Testing), and **Failed**, which asks you to confirm. **Done** is disabled until the card has a drill line, either in its drill field or in a note starting with `Drill:`.

Four tabs:

- **Overview**: the card's description, its drill (what someone runs to accept it), its acceptance items as a checklist you can tick, and linked cards.
- **Code**: the files and commits tied to the card. Click a file to open it in your editor, or a commit to open it on GitHub.
- **Story**: the card's notes, oldest first. This is where seats write what they did and the sha they verified at.
- **Timeline**: every event and bus message about the card.

## How a card moves

1. The orchestrator files the card, usually assigned to a seat, with the scope and a drill line.
2. The seat moves it to **Doing** when it starts, and to **Testing** with a note saying what changed and the sha it verified at.
3. Someone runs the drill on the built thing. Usually that's the orchestrator, sometimes you.
4. The card goes to **Done** if the drill passed, or back to Doing or to **Failed** if it didn't.

See [Hand work to the crew](../workflows.md#hand-work-to-the-crew) and [Review and land work](../workflows.md#review-and-land-work).
