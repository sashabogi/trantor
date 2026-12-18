# Person requests (#17169)

Import the Capture people roster on the machine's default hub:

```
trantor capture-handoff --roster people.json --json
```

The file is an array or `{ "people": [...] }`. Each person has string `id`, `name`
and `about`, plus string arrays `roles` and `projects`. Empty `projects` means all
projects. Import replaces the roster, including when empty; invalid imports leave
the previous roster intact. IDs must be unique; names need not be.

`relay_ask` accepts `to: "person:<name>"` or `to: "person:<id>"` with the current
card and question. IDs take precedence over names; name matching ignores case.
Unknown, ambiguous and out-of-project people are refused with the reason.

The hub blocks the asking card and creates a card with `kind: "request"`,
`assignee: "person:<id>"` and `to: {id,name}`. The public thread contains
`{id,from:"agent",by,kind:"question",text,at}` and `open_question` names the message.
The asker retains its turn obligation while waiting for an answer.

```
trantor capture-handoff --requests --json
trantor capture-handoff --answer-request 123 --text-file answer.txt --by "Sam" --key <uuid> --json
```

Listing returns `{requests:[...]}`, including every open request and requests closed
within seven days. Each row includes `id`, `project`, `to`, `card` (the original
asking card), `status`, `thread`, `open_question` and `done_at`.

The owner can answer on a person's behalf. Answers use `from:"operator"`, retain
`by`, reply to the question's message ID and wake its original asking session.
The request closes when no question remains. Asking on that request again reopens
the same card. Repeating an answer key does not send another message or answer a
newer question; keys, threads and the roster survive hub restarts.

```
trantor capture-handoff --redirect-request 123 --to lee --text-file reason.txt --by "Sam" --key <uuid> --json
```

Redirect requires a roster person ID, not a name. It changes the assignee and `to`,
appends `{id,from,by,kind:"redirect",to:{id,name},text,at}`, and returns the public
request row. The question stays open. The asker gets a non-waking status note,
without a reply reference; redirecting never answers their held ask.

On a Capture ticket with an open recorder question, the command creates a request
that names and links the ticket through `card`. The ticket's redirect entry says
`passed to <name>`, with `re` naming the closed recorder question and `request`
naming the new card. The new request retains that question ID, so its eventual
answer resumes the original asker. The ticket stays blocked until the answer.
Redirect keys survive restart and bus trimming; retrying cannot redirect a newer
question or create a second request. Closed questions, off-roster IDs and people
outside the project are refused.

Hub routes are `GET/POST /people`, `GET /requests`, `POST /requests/answer` and
`POST /requests/redirect`. Roster access, answers and redirects require hub owner
scope. Request listing filters by the signer's project access. Redirect responses
include the recorded `entry` and current public `request` row.

The orchestrator sends ticket questions to the recorder. Other questions go to
one roster person selected by their about line, then role. Priorities, money,
irreversible decisions, no fit and ties go to the owner; roles are never broadcast
recipients.
