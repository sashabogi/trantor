# Capture hand-off progress (#16748)

```
trantor capture-handoff --status <bundle-path> --json
```

`<bundle-path>` is the source bundle that owns `handoff.json` (Capture's own session
folder), not the `.capture/<session-id>` copy in the checkout, which carries no receipt.
The command only reads: it takes no lock and writes nothing.

```
{"project":"<p>","tickets":[{"id":"<ticket>","card":<n>,"status":"todo|doing|testing|done|failed|blocked",
  "assignee":<seat|null>,"seen":<bool>,"updated_at":"<iso>","live":null,"note":"<one line>"}],
 "message":{"id":<n|null>,"read":<bool>}}
```

- `assignee` is the seat that signed the card's last work move (`workedBy`), else the
  card's assignee, else null.
- `seen` is true when the hand-off message was delivered or the card left `todo`.
- `note` is the first line of the card's newest note, empty while the only note is the
  filed draft.
- `live` is always null: the hub has no deploy tracking yet.
- A ticket the receipt has not filed, or whose card the hub no longer holds, has
  `status: null` and says which in `note`.
- A receipt with `project: null` answers `{"project":null,"tickets":[{"id":...,"status":"intake"}]}`
  from the receipt alone, with no hub request.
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
