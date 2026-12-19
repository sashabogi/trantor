# Capture hand-off progress (#16748)

```
trantor capture-handoff --status <bundle-path> --json
```

`<bundle-path>` is the source bundle that owns `handoff.json` (Capture's own session
folder), not the `.capture/<session-id>` copy in the checkout, which carries no receipt.
The command only reads: it takes no lock and writes nothing.

Pass multiple bundle paths to read them in one call:
`trantor capture-handoff --status <bundle-path> <bundle-path> ... --json`.
The result is `{"sessions":[{"session":"<input bundle-path>","project":...,"tickets":[...],"message":...}]}`
in input order. A single path keeps the original output shape. Sessions share one
status read per project (up to 200 cards per request), and one intake read. Older hubs
may require additional reads for message delivery marks. Any invalid receipt fails
the call with the usual error shape.

The entire status operation has a 20-second deadline, including identity lookup,
network reads and retries. Exceeding it prints a clear timeout error and exits 1.


```
{"project":"<p>","tickets":[{"id":"<ticket>","card":<n>,"status":"todo|doing|testing|done|failed|blocked",
  "assignee":<seat|null>,"seen":<bool>,"updated_at":"<iso>","live":null,"note":"<one line>"}],
 "message":{"id":<n|null>,"read":<bool>}}
```

- `assignee` is the seat that signed the card's last work move (`workedBy`), else the
  card's assignee, else null.
- `needs_approval` says whether the ticket still waits for Capture approval.
- `approved_by` names the approver and `approved_at` is the approval timestamp in ISO
  format; both are null until an approval is recorded. A release caused by
  `trantor policy capture <project> auto` names `policy:auto by <actor>`.
- `waiting_on` is `approval` for an approval hold, `operator` for an open recorder or
  person request, `seat` for assigned execution, `orchestrator` for coordination or
  review with a live orchestrator, and `nobody` when no session owns the next step.
  Completed tickets return null. Unassigned intake tickets wait on `operator`.
- `waiting_since` is the ISO timestamp of that waiting-state transition. Notes and
  repeated reads do not reset it. Older hubs without this metadata return null.
- `waiting_request` is the open person-request card ID when available, otherwise null.
- `seen` is true when the hand-off message was delivered or the card left `todo`.
- `note` is the first line of the card's newest note, empty while the only note is the
  filed draft.
- `live` is the verification timestamp for a deployed card, or null.
- `checked` is the orchestrator's full close/live note, or null when no such note is
  recorded. Reopening the card clears it.
- A ticket the receipt has not filed, or whose card the hub no longer holds, has
  `status: null` and says which in `note`.
- A receipt with `project: null` is bound to the hub intake (#16685). The command reads
  `GET /intake?all=1` on the machine's default hub and answers
  `{"project":null,"tickets":[{"id":...,"intake_id":<n>,"status":"intake"}]}`; a ticket the
  owner has filed since answers `"status":"filed"` with its `project` and `card`. When the
  hub cannot be read the receipt's last word stands and each row says why in `note`. A
  ticket the hand-off has not posted yet has `status: null`.
- Errors print `{"code":1,"cards":[],"errors":[...]}` and exit 1.

The read is signed with the operator's human key when this Mac has one, so it works for
every project the operator handed off to; `RELAY_SESSION` is the fallback. A crew seat's
key is scoped to its own project and the hub answers 403 for any other.

Hubs with `GET /capture/status?project=&cards=&message=` answer in one small read. Older
hubs answer 404 there, and the command then uses `/tasks?fields=slim&card=`, `/peers` and
`/peer`: four requests, the first of them the whole slim project board.

The hand-off message now lists each card number and asks the receiving orchestrator to
assign and move the cards as work goes, because a card worked without being moved reads
`todo` here.

## Project approval policy

`trantor policy capture <project> ask|auto|roster` selects the filing policy.
`ask` holds new tickets until approval. `auto` also releases existing waiting tickets
in that project. Repeating the change preserves the original approval attribution.
`roster` releases tickets whose recorder name matches exactly one roster person with
access to the project; matching ignores case, and an empty project list means all
projects. Unknown or ambiguous recorder names continue to wait for approval.

Approving a ticket wakes the project's live orchestrator with its card number.
Switching to `auto` sends one hand-off listing all tickets released by that change.

An approved or automatic ticket without a live project orchestrator opens one absence
episode. The hub asks the unique roster person with the `owner` role and access to the
project. With zero or multiple owners it creates an Inbox decision instead, explaining
`no owner on the roster for <project>` or `<n> owners on the roster for <project>`.
The episode sends one owner-device push, respects preview privacy and survives restart.
Additional tickets join the episode without another notice. A live orchestrator, or no
remaining open Capture tickets, ends it. State mutations check episodes; reads and
periodic monitors never send these notices. The desktop starts a missing session only
at autonomy level 4; lower levels leave the decision with the operator.

## Asking for an update

`trantor capture-handoff --ask <bundle> <ticket-id> --text-file <path> --by <name> --key <uuid> --json`
returns the updated ticket entry. Reuse the UUID when retrying the same question.
The hub notes the question on the card and sends a contract to the project's registered
orchestrator. The orchestrator checks the card and answers the sender with `relay_send`,
setting `re` to the bump message id.

The thread pairs a recorder question with an agent answer by that id. Neither message
changes the card status or the agent question awaiting a recorder reply in `open_question`.
