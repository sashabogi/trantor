# Dashboard

The Dashboard is the view across every project. Its headline says it in one line, for example "1 thing needs you. 3 agents are moving." Open it from the second icon on the left rail.


## The project sidebar

The column on the left lists projects in groups. **Filter projects** at the top narrows every group.

- **Active now**: projects with a live orchestrator, with its state (mid-turn, idle).
- **Priority**: projects in the order you want them worked. Drag a row (or press Alt with an arrow key) to reorder. **Set deadline** adds a due date. The order and deadlines set each project's weight, shown as `×1`, `×0.25` and so on, which the dispatcher uses to share crew time.
- **Interrupted**: orchestrator sessions that died, for example when the Mac restarted. **Resume** brings the session back with its conversation. If it can't start, the reason shows under the row. When Claude already runs in that folder outside Trantor, **Bring it in** closes it there and goes on with its conversation here. The **×** dismisses the row.
- **Projects**: the rest, with **Show all** for the full list. The **+** next to the heading starts a new project.
- **Dispatcher**: the dispatcher's capacity, its recent decisions and its controls.

## The main column

Three tabs at the top right switch the layout: **Overview**, **By project** and **By agent**.

On **Overview**, from top to bottom:

- **Three summary tiles.** **Saved vs frontier** is what routing cheap work away from frontier models saved, read from the Scrooge ledger on this machine (n/a when there's no ledger). **Claude, notional** is what your Claude usage would have cost at API prices; it's covered by your plan and never billed. **Fleet** counts projects, live seats and cards.
- **Needs you.** Questions and decisions waiting on you, each with **Open**.
- **Waiting for a drill.** Cards a seat finished that sit in testing until someone runs the drill. Old ones roll up per project ("31 cards in testing over a week"). Each row has **Review**, and **Show more** opens the rest.
- **Working now.** Every live seat with its project, model, machine, current card, autonomy level and how long it's been at it. Switch between **List** and **Grid**, and filter by project.
- **Recent handoffs** and **Latest lessons.** Lessons are the short rules the crew learned the hard way; they're injected into future seat contracts.
- **Your move, when you're ready.** Things only you can start: resuming an interrupted session, giving an idle seat its next card (**Open board**), and similar.
- **Collisions.** Whether two seats are working on the same file.

The right edge shows **Machines**: each machine the hub hears from, with CPU, load and memory.

## Related

- [Inbox](inbox.md) holds the same questions in full, with quick answers.
- [Board](board.md) is where you run a drill and close a card.
- [Recover after a reboot](../workflows.md#recover-after-a-reboot) covers the Interrupted list.
