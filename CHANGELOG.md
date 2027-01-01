# Changelog

What changed in each release, written for the people using Trantor. "Trantor" is the desktop app (tags `app-v*`) and "CLI" is the `trantor` command and its hooks (tags `v*`). Newest first.

The desktop app shows its own section in "What's new" after an update, and every GitHub release uses its section here as the release notes. To print one section, run `node bin/changelog-section.mjs <version or tag>`.

## Trantor 2.1.188 (2026-12-31)

- Live is one list now, with the latest change on top. What waits for you comes first, and everything else follows by its latest change. Things nobody touched for two days fold into Earlier, and what you've said yes to is in Done.
- When an agent adds a picture to something older, it moves back up. Open it and you see the newest picture first.
- The categories in Live are only filters now, and the ones that meant the same are merged.
- Every machine shows its disk on the workspace page, even when there's plenty of space left.
- Memory on a Mac shows what macOS itself reports. Before, an idle Mac could say 99%.
- This needs CLI 0.18.307.

## CLI 0.18.307 (2026-12-31)

- Live sorts by the latest change and answers with the merged categories.
- This version also needs the hub to be updated.

## Trantor 2.1.187 (2026-12-31)

- Your projects show their own logo in the sidebar. Trantor finds it in the project, whether it's a Mac, iPhone or web app. Settings has a Project logos page where you can pick another picture or go back to the one it found.
- Two projects with the same logo get a small letter in the corner, so you can tell them apart when the sidebar is collapsed.
- Live tidies itself. What you've approved, what a newer round replaced and what belongs to a finished card moves to Done at the bottom. It stays there as long as you keep finished things, and Bring back puts it in the list again.
- Put away takes something out of the list without sending the agent a message. Tidy up shows what could go in all your projects, and you choose what to keep.
- "Looks good" and the exact name, typed in the chat, counts for the thing in Live too. What still waits for you stays in the list until you answer it or look at its newer round.
- Live no longer deletes a thing that waits for you, even if you keep finished things for only a week.
- This needs CLI 0.18.306.

## CLI 0.18.306 (2026-12-31)

- A project can name its own logo with `.trantor/logo.png`. Otherwise Trantor finds the app icon or logo by itself.
- `trantor live` can put a new round in the place of an older one. A thing that's approved stays approved when its maker adds files, unless the maker asks for another look and says why.
- `trantor machine keeper` can let the hub choose the machine for each job. It's switched off, and only the owner can turn it on.
- This version also needs the hub to be updated.

## Trantor 2.1.186 (2026-12-31)

- Settings, Machines now shows where you can rent a graphics card, what's left in each account and what the cheapest card costs. It's there even when nothing is rented.
- A rented machine stands first among your machines, with its time and cost. You can switch it off right there, and set how much a project may spend a day.
- A computer with two accounts is one row everywhere, with both accounts inside it.
- This needs CLI 0.18.305.

## CLI 0.18.305 (2026-12-31)

- `trantor rent` rents a graphics card at RunPod or Vast.ai for one job, brings the results back and switches the machine off. Nothing is rented until you set a daily limit for the project, and a start is refused if the limit or the balance isn't enough. The guide has a page on it: Rent a graphics card for one job.
- `trantor rent providers` lists the services with their balances.
- This version also needs the hub to be updated.

## Trantor 2.1.185 (2026-12-31)

- Your machines are always in view: under the file list in the workspace, each with its load and memory. The button at the top right makes them small and puts them into the bar at the bottom. Settings, General has the same choice.
- A chat stays with its session. If Trantor can't reach it for a moment, the chat says so, keeps trying and catches up by itself.
- Live shows a picture for everything that has one, and says how many more things a group holds. What you've approved comes first.
- A big film says that it's loading and how far it is, instead of looking broken.
- This needs CLI 0.18.304.

## CLI 0.18.304 (2026-12-31)

- The disk cleaner never deletes films, pictures of yours, sounds, 3D files or documents. Before its first run it tells each project what it would remove and waits a day. After a task it clears only what can be built again.
- An agent that hears "too many requests" waits a few minutes and goes on by itself, as long as its plan has room.
- A long message to an agent no longer loses its middle.
- Gemini: finished work counts as finished, and its tokens are counted.
- A new session hears at its start which machines and plans are free.
- This version also needs the hub to be updated.

## Trantor 2.1.184 (2026-12-30)

- The list behind the eye folds per project, and it stays folded after a restart. What you've already opened stays within reach under "Seen before".
- Live comes into view when you press it, also with a file open.
- A new terminal starts with an empty prompt. Before, a few stray characters could stand there.
- Graph: a question that waits can be read in a narrow chat. When every plan is nearly empty, the page says how much is left and when there's more.
- This needs CLI 0.18.302.

## CLI 0.18.302 (2026-12-30)

- `trantor map` counts the same files from the start, and says how much a nearly empty plan has left.
- The check for private names says so when it ran without your own list.

## CLI 0.18.301 (2026-12-30)

- If you use Gemini through Antigravity, checking its plan no longer leaves helper programs running. Before, they piled up by the hundred and could fill your Mac's memory. The ones already there go away when you restart the Mac.

## Trantor 2.1.183 (2026-12-30)

- The room has a door. While its trial is on, a small glass ball stands in the bar on the left, and "Open the room" stands beside the switch in Settings.
- Graph shows its start page at once, also in big projects, and says it plainly when no plan has enough left.
- A question you ask on the map is kept until an agent is there to answer it. A commit you open from the map has a way back.
- After a sign-in, Trantor says how it went in plain words, also when you've closed the window.
- This needs CLI 0.18.300.

## CLI 0.18.300 (2026-12-30)

- `trantor map show` answers right away and counts the tokens afterwards.
- Of a skill, the map reads its name and description. Other notes outside the documentation stay on your machine, the map only says how many there are.

## Trantor 2.1.182 (2026-12-30)

- A first look at the voice assistant: a room with a glass ball that moves with the voice. Around it stand the projects at work, the newest things in Live and how much of your plans is used. Click one to go there.
- It's a trial and it's off. Switch on "The room (trial)" in Settings, General, then search for "Open the room". For now it plays one recorded sentence, it doesn't listen yet.
- This needs CLI 0.18.299.

## CLI 0.18.299 (2026-12-30)

- A setting for the room in the Mac app, `voice.trial`. It's off until you switch it on.

## Trantor 2.1.181 (2026-12-30)

- Graph is new. It shows what your project is made of in plain words: a card for each part, lines for what uses what, and under them the files with names a person understands.
- "What happens when" walks you through what people do with the project, step by step. "What changed" tells the last days in plain words.
- You pick the plan that writes the map and see about how many tokens it takes before you start. Later only changed files are read again.
- The plan reads your code and notes. Of data files it only gets the structure, never the contents.
- If a plan isn't signed in, "Sign in" opens the sign-in in a window right there. Settings uses the same window.
- An update that fails leaves the map you had as it was.
- This needs CLI 0.18.298.

## CLI 0.18.298 (2026-12-30)

- `trantor map make`, `update` and `show` make the map of a project from the terminal, with Claude, Codex or Kimi.
- One run stays under about 400,000 tokens. In a big project the most used files get a description and the rest show their name.
- The hub keeps a copy of the map, so your other machines can show it too.
- `trantor provider login claude` starts the sign-in itself instead of an empty Claude session.

## Trantor 2.1.180 (2026-12-30)

- The terminal no longer stays blank when you open it. If it can't connect, it tries again by itself for ten seconds, then shows a "Try again" button.
- A search result in Settings scrolls to its setting.
- The window for pins on a screenshot is whole in small windows too, and opens again with your pins in place.
- The open button of a question in the Inbox goes to the conversation it belongs to.
- Feedback from hooks no longer shows up in Chat.
- This needs CLI 0.18.297.

## CLI 0.18.297 (2026-12-30)

- An agent keeps running when the hub refuses its question. A contract for a card that isn't assigned to it waits, the sender hears why, and the work starts after the assignment.
- An agent that really fails signs off, so the board no longer calls it online.
- The hub cleans up in small steps and writes its big records outside the planning lock, so requests don't wait for it.
- `trantor project remove` works from any folder.
- `trantor uninstall` also removes the plugin files, the tool permission and the marketplace entry. Your own settings stay as they are.
- In a plain Linux terminal, the notice before a handoff says which command continues.

## Trantor 2.1.179 (2026-12-30)

- Live is a library now. Every film, picture, sound, model and page a project made has one place, with its newest version in front and the older ones behind it.
- Compare two versions side by side. Films play together, with sound from one of them.
- "Looks good" marks a version as approved. "Go back to this one" asks first, then tells the agent that made it.
- Groups, search and a list of what waits for you. If the hub knows which app build has a thing, it says so.
- Messages between agents show the other agent's face and color, so you can tell them from your own chat.
- A web page in Live opens inside its panel and no longer lies over the rest of the window.
- This needs CLI 0.18.295 on the hub.

## CLI 0.18.296 (2026-12-30)

This is 0.18.295, which never reached npm: one of its tests could not run on GitHub.

- Live keeps every version of a thing, up to 500 files each. `trantor live add` takes `--changed`, `--made`, `--version-of`, `--format` and `--part`, and `trantor live start` takes `--group`.
- `trantor live build "14" --has <id>` records what an app build has in it. `trantor live move-file` moves a file to another item.
- The hub does its one-minute jobs in small pieces, so the board doesn't wait for them. If the planning lock is held for long, the log names who has it.
- An added machine no longer collects old heartbeats. After an update they restart on the new version by themselves.
- The disk job looks for running agents in the right home folder.

## Trantor 2.1.178 (2026-12-29)

- "Stop it" in Live asks first. Nothing is sent until you say yes, and Esc or a click elsewhere keeps the work going.
- Something in Live that hasn't had news for 20 minutes says since when, stands still, and moves under what's being made. News wakes it up.
- Settings, Machines: whether the disk job may remove simulators, and after how many days.
- This needs CLI 0.18.294 on the hub.

## CLI 0.18.294 (2026-12-29)

- The hourly disk job is installed on every machine you add, on Macs too. A Mac nobody is signed in to cleans itself through its heartbeat. `trantor disk job` says if it runs.
- The disk job removes old build output of agents that are still working, results of `trantor run` after three days, and simulators that agents made and nobody uses any more. What has no known owner is only listed.
- You get a message at 15% and 10% free disk space, with the three biggest folders. Under 5%, `trantor run` and new simulators wait and say why.
- The hub's board stays quick while many cards change. If the hub stops for a moment, its log says if that was the garbage collector.
- `trantor live start --quiet-after 180` is for work that reports only every few hours. A new session is told which Live items are still open.
- The tool servers of an agent no longer take a build slot.

## Trantor 2.1.177 (2026-12-29)

- A message you sent leaves the message box and stays gone, also after a restart. Before, it could come back when the chat had lost its connection for a moment.
- Words you haven't sent are kept. What you type while Trantor is still starting joins the draft from before, and nothing gets overwritten.
- If you paste text together with a picture of it, for example from an Office app, both go in.
- Live shows whole pictures and upright films, on the cards and when you open them. Click one to see it large, with zoom, next and previous.
- The columns in Live follow the width of its panel, so titles stay readable at the side.
- The eye's list is sorted by project, yours first and the newest on top. "Mark all as seen" clears what's finished, and older things leave by themselves after a day.

## CLI 0.18.293 (2026-12-29)

- The hub does much less work in the background. Every few seconds it read all cards in full just to plan, which could make the board and the chat wait.
- Films and other large files reach Live on a slow line too. They go up in smaller pieces with more time for each.
- When you answer an agent's question in the chat instead of the Inbox, the agent is reminded to take the question back.
- An agent keeps its unfinished work when a new contract doesn't say where to start. It reads that from the card, and asks if the card doesn't say it either.

## Trantor 2.1.176 (2026-12-29)

- There's an eye in the side rail while an agent is making something, in any project. Its ring fills as the work goes on and turns green when it's done. Point at it to see everything that's being made, click to open it.
- The eye goes away once you've looked. Looking on the iPhone counts too, from TestFlight build 51 on.
- "Your setup" is new in Settings, and a step when you first open Trantor. It shows what Trantor needs from Claude Code and Codex. Nothing changes until you click, and what you switch on there you can undo.
- Gemini shows up next to the other agents, with how much of your Google plan is used.
- In Live, films show a picture before you play them, and every item has a name.
- Notes that agents and hooks send each other look like system messages in the chat. Some of them looked as if you had written them.
- This needs CLI 0.18.291 on the hub.

## CLI 0.18.291 (2026-12-29)

- Gemini can work as an agent on your Google plan, through Google's Antigravity command line. Install `agy`, run `agy login`, then `trantor up gemini`.
- `trantor doctor --setup` checks your Claude Code and Codex setup. `--fix` adds one thing, `--undo` takes it out again, and your own settings are left alone.
- `trantor live start` asks for a title, so two films don't look like one.
- The hub remembers what you've looked at in Live, so your Mac and iPhone agree.

## Trantor 2.1.175 (2026-12-29)

- The Live card above the message box has a close button. Closed means closed, and only something new brings a card back.
- When something is finished the card says "Look", and it goes away once you've looked. You still find everything in Live.
- "Looks good" now tells the agent which piece of work you mean.

## Trantor 2.1.174 (2026-12-29)

- "Live" is new, next to Browser. When an agent makes a 3D model, trains something, renders a film or builds a page, you see it while it happens. Turn the model, go back to an earlier step, play films and sounds, compare two.
- It opens by itself beside the chat in the project you're in, and leaves your typing alone. Other projects only show a small sign. You can change that in Settings, Live.
- It shows the step, the time and what it costs so far. When it's finished it stays, with "Looks good" and "Say what to change".
- This needs CLI 0.18.290 on the hub.

## CLI 0.18.290 (2026-12-29)

- `trantor live` lets an agent on any machine show what it's making: steps, progress, pictures, 3D models, films, sounds and cost. Agents are told to use it before a long render, a training run or 3D work. The hub keeps it for 30 days, you can change that or turn it off.
- Handoffs work in a plain terminal too. When the chat is nearly full you get one line that says what to do, and with the automatic setting a fresh session takes over.
- `trantor setup` works on a Mac nobody has set up before. It says each thing it installs, and resting agents wake up when a message comes, without the duty agent.
- `trantor doctor` sorts what it finds: needs fixing, optional, not set up.
- `trantor uninstall` lists what Trantor added and removes it when you say yes. Your boards and keys stay.
- Codex follows Trantor's rules only inside Trantor projects.
- `trantor open` tells you when Claude's Trantor plugin is missing.

## CLI 0.18.288 (2026-12-29)

- `trantor up claude` works again on a Mac where Claude is signed in. Since 0.18.287 it could say Claude was signed out there and point to another machine.

## Trantor 2.1.173 (2026-12-28)

- Each project keeps its own browser: open or closed, wide or beside the chat, and how wide. Opening it in one project no longer opens it in the next, and it's still as you left it after a restart.
- A page an agent opens in another project waits there until you go to it.
- The first time, the browser opens beside the chat. It used to take the whole window. Your choice in Settings, Sites, still counts.

## Trantor 2.1.172 (2026-12-28)

- The Mac now tells your iPhone when Claude has no connection, how many times it has tried and whether it gave up. The iPhone shows it with TestFlight build 48.
- It also passes on what happened to a message that had to wait, so the iPhone can show it once.
- This needs CLI 0.18.287 on the hub. With an older hub the iPhone stays as it was.

## CLI 0.18.287 (2026-12-28)

- The hub passes a lost Claude connection on to the iPhone.
- `trantor up` starts an agent for the project whose folder you're in, also through a link and with `--machine`. An agent working in one project could start it under its own project instead. It says so when the two differ. If you set `RELAY_PROJECT` yourself, that still counts.

## Trantor 2.1.171 (2026-12-28)

- When Claude has no connection, Chat says so and counts the tries. It used to say "Working". The projects list and the agent tiles show it too. An overloaded or failing Claude server gets its own words.
- Messages you send in the meantime are kept, and Chat tells you that. Each one shows once. Before, it could stay on "queued" for good and appear a second time.
- If Claude gives up, Chat says why and offers "Try again".
- The working time counts from the start of the turn, also after you open Chat again.

## Trantor 2.1.170 (2026-12-28)

- "Start a project" is new. Pick what you have: a new idea, a folder on this Mac, or a Git address. Then four short steps take you to a running agent.
- A folder doesn't have to be in Git yet. Trantor sets that up on this Mac, shows the big folders it would leave out with their sizes, and saves a first version. Files that look like keys or passwords stay out.
- Your first message reaches the agent word for word. Send files along with it, or click one Trantor found in the folder, such as a handoff. A crew review of your brief is still there, as a choice.
- Just above the start button it says what will happen. Nothing changes on your Mac until you press it.
- Picking a folder that's already a project tells you so and offers to open it.
- This needs CLI 0.18.286. The app tells you when yours is older.

## CLI 0.18.286 (2026-12-28)

- `trantor new <name> --folder <path>` starts a project from any folder, also one that isn't in Git yet. `--leave-out` keeps big folders out of the first version, and `trantor new --inspect <folder>` shows what it would do without changing anything.
- Updating another machine now really updates it. A second copy of `trantor` could hide the new one, and the update still said it was fine.
- A new project no longer shows a seat called "genesis".

## CLI 0.18.285 (2026-12-27)

- A question an agent asks in its chat stays under "Needs you" when your Mac is overloaded. It could drop off the list while it was still waiting for you.
- The Live Activity on the iPhone shows the same number as the app. The hub used to count for itself there, so a push could bring another number. Muted projects stay out of it.

## Trantor 2.1.169 (2026-12-27)

- "Needs you" counts only what holds up work: questions, held edits, proposals and tickets that wait for you. Your Inbox, the badges and the search all use the same list from the hub, and the iPhone will too.
- What's ready to try has its own part in the Inbox, by project. Answer with "It works" or "Not right" and the next one opens. "Not now" puts it off until tomorrow morning.
- Questions an agent asks in its chat, and prompts it stopped at, show up in the Inbox. They used to be on the iPhone only.
- Every row in the Inbox starts with its project.
- This needs CLI 0.18.284 on the hub. With an older hub the Inbox stays as it was.

## CLI 0.18.284 (2026-12-27)

- The hub keeps one list of what needs you and what's ready to try, for the Mac and the iPhone. When a project asks you to try a newer build of the same app, its older requests end by themselves and the agent is told.
- You can approve tickets from a phone that may approve in that project. The button comes with the next iPhone build.
- Past chats can be listed and searched without the crew's (`trantor history list --exclude-seats`), and they're named after the first thing you wrote.
- The iPhone's app badge counts what needs you, without the projects you muted.

## Trantor 2.1.168 (2026-12-27)

- An answer or message from the iPhone is no longer dropped when your Mac is overloaded. Trantor keeps it for up to two minutes and sends it once the agent's session responds. It used to give up after a few seconds, so you had to answer again.
- A slow Mac no longer gets the wrong reason. "The terminal is scrolled up" and "already answered" now only appear when that's what happened.

## Trantor 2.1.167 (2026-12-27)

- Your own answer to an agent's question goes through again when it's longer than about 60 characters. Claude Code took it for pasted text and dropped the Enter, so the words stayed in the terminal and nothing was sent. The same fix covers answers from the iPhone.
- If words from an earlier try are still in the terminal, Send replaces them. It used to switch to the terminal without sending anything.

## Trantor 2.1.166 (2026-12-27)

- Search in Sessions now finds words said inside a chat, not only titles. The line it found is shown below the title matches, and a click opens the chat. This works in the Project view, the other two still search titles.

## Trantor 2.1.165 (2026-12-27)

- Answering a permission question from the iPhone works again when Claude Code counts down in it. The ticking time made it a new question every few seconds, so your answer was dropped while you confirmed with Touch ID. You don't need a new iPhone build for this.
- Answering one question no longer folds the others. The wake-up that reaches the agent afterwards counted as something you had written, and so did every automatic nudge.
- A folded question is easy to see: a yellow frame, "Still waiting for your answer" and the question in normal size.
- Show on an older question opens it in full view. It used to open behind the message box, with only its top edge visible.
- The chat no longer prints Claude Code's note about how far it scaled a picture down.

## CLI 0.18.283 (2026-12-27)

- Past chats of crew agents are listed with the agent's name and its task. Their titles used to be the start rules every agent gets, so most of the list looked the same. Chats already in the list get their new titles by themselves.

## CLI 0.18.281 (2026-12-27)

- A message you send while an agent is still starting shows up for it right away.
- `trantor patrol` no longer calls open windows dead. It used to list the main window of every project.
- `trantor machine setup --step enroll` without a project takes the projects that machine already has. It used to say ok and do nothing.
- Agents on an added machine stop logging a Git error at every start.
- With the hub updated too, a new question also refreshes the iPhone widgets while the app is closed.

## Trantor 2.1.164 (2026-12-27)

- Your Mac can answer when your iPhone asks for past chats, also for projects that aren't open. The search screens come with a later iPhone build. Needs CLI 0.18.280.
- Settings, Sessions and handoffs: a switch to keep past chats for search, and a button that deletes the saved chats of the open project. The original chats in Claude, Codex and the others stay where they are.

## CLI 0.18.280 (2026-12-27)

- A message that arrives just as an agent finishes its turn is no longer lost. It used to be marked as read without the agent seeing it, and the agent stayed idle.
- Agents can look up what was said earlier in their own project, on the same computer, before they ask you again.
- An agent starts on another machine even when the usual names are taken. Trantor finds a free one, and it no longer takes a name from the machine that holds it.
- Deleted chats stay deleted. A chat you removed from the search could come back after you removed all of them.

## CLI 0.18.279 (2026-12-27)

- You can add the same project to more than one extra machine. The second one used to be refused with "name-held", and its agents couldn't work in that project. Machines you already added keep their access.
- If one project is refused while you add several, the others still go through, and Trantor names the one that failed and why.
- New: `trantor history` lists, shows and searches the past chats of a project, from Claude, Codex, Kimi and OpenCode. It reads the chats on this computer and keeps its index here. `trantor history forget` removes it, and `trantor config set history.enabled false` turns it off.

## Trantor 2.1.163 (2026-12-27)

- The settings menu is readable. Every page has an icon and one line, the open page is clearly marked, and Machines shows how many machines aren't ready yet. While you search, the matching settings show up under their page.
- Adding projects to a computer without Git stops once and tells you what to install there, with the line to copy. It used to fail for every project and blame the connection.
- Signing in an agent on another computer: the window closes by itself once it worked, and closing it early no longer ends the sign-in.

## CLI 0.18.278 (2026-12-27)

- `trantor machine setup`, `add-projects`, `check` and `show` check for Git before anything else.
- The line you run on a new Mac installs Apple's Command Line Tools when they're missing.
- A project counts as added only after its copy arrived. Empty folders of an earlier failed run are cleaned up, folders with files in them stay.
- A step that fails names the real reason.

## Trantor 2.1.162 (2026-12-26)

- Handing a chat over to a fresh one works again while its helpers are still running. The new chat opens beside the old one within seconds, and the old one stays open until its helpers are done. Before, nothing happened for ten minutes and then Trantor gave up without telling you. Needs CLI 0.18.277.

## CLI 0.18.277 (2026-12-26)

- `trantor handoff` hands over right away while helpers are running. It only noted the handoff for later before, and the automatic handoff waited for an end of the turn that Claude Code doesn't report while helpers work.
- A handoff that gives up says why.

## Trantor 2.1.161 (2026-12-26)

- A question that's still open on your Mac can be answered from the iPhone app and the chat again, also when messages from other agents arrived after it. The answer was refused with "That question was already answered or replaced".

## Trantor 2.1.160 (2026-12-26)

- Every machine has its own page in Settings > Machines now, also one you added long ago. It says in plain words if the machine is ready and what's still missing, and the button beside it does the next step.
- You can add more projects to a machine at any time. You see which one is being copied, how big it is and what went wrong if one fails, and you can stop it or try again.
- Rename a machine, sign in its agents, bring its Trantor up to date and run a test agent from the same page.
- Copying more than about 130 projects at once no longer stops with "too much output".
- Notes that an agent's own scripts leave in the conversation no longer show up as messages from you.

## CLI 0.18.276 (2026-12-26)

- New: `trantor machine show`, `machine projects`, `machine add-projects`, `machine rename` and `machine update`.
- A machine reports every project in its projects folder, also when one hub address serves them all.
- `machine check` counts a project as there only when its copy is complete, and a stopped heartbeat no longer hides which projects and agents a machine has.
- Repeating a copy that broke off finishes it. A project folder you chose on the other machine stays as it is.

## Trantor 2.1.159 (2026-12-26)

- You can answer an agent that waits at a question in its terminal from the iPhone app. The phone shows the same choices as the terminal, like "Yes" and "No", and Trantor checks that the question is still the same one before it picks. No update of the iPhone app is needed.
- A question that's still open on screen but could no longer be answered from the phone or the chat becomes answerable again.

## CLI 0.18.275 (2026-12-26)

- When an agent runs several tools at once and one of them asks for permission, the others finishing no longer takes the question off your phone and chat.

## Trantor 2.1.158 (2026-12-26)

- Answers from the iPhone app get through when your Mac is very busy. Trantor took a slow reply for "no agent is running". Now it asks again for a few seconds, and if there's still no reply it says that your Mac is too busy and that nothing was sent.
- A question that's still open stays answerable from the phone and the chat. Under the same load it could be thrown away after ten minutes, and then only the terminal could answer it.

## Trantor 2.1.157 (2026-12-26)

- "Add a machine" works with many projects. With more than 20 ticked, setup stopped before the first step and said the connection had failed. You can tick up to 200 now.
- When Trantor itself refuses a step there, you see its reason instead of "The connection failed".
- A project that can't be copied, because it has no folder here or no commit yet, is named and left out. Before, it stopped the whole setup. If one copy fails, the others still go, and you see which one is being copied.
- "Continue unfinished steps" does all the steps that are left, not one for each click.

## CLI 0.18.274 (2026-12-26)

- `trantor machine setup` and `machine check` take up to 200 projects, it was 20. The final check reads the answer of a machine with that many too. A big project gets 30 minutes to copy, and a machine without projects can finish its setup.

## Trantor 2.1.156 (2026-12-26)

- The chat explains itself. Everything an agent does between two messages is one line now, also when it took many messages to do it. While it works, the line says what it's doing and for how long.
- Steps that fail stay folded too, with a red "2 failed" next to them. A tap takes you to the first one, and you see what went wrong without opening it.
- What the agent was thinking is shown in the chat, long thoughts after four lines.
- The iPhone app gets the same facts from your Mac: what each step does, whether it's finished and the first line of an error. The full output stays on your Mac, and keys and tokens are taken out first.

## CLI 0.18.273 (2026-12-26)

- The hub passes on when each message was said, so the iPhone app can show times. Quiet projects are also sorted by their last message after an update of the hub.

## Trantor 2.1.155 (2026-12-26)

- Open projects in the sidebar are sorted by activity again. The one where something was last said or a card last moved is on top. Rows stay where they are while your pointer is over the list. It needs a hub on 0.18.272, with an older one the order stays as it was.

## CLI 0.18.272 (2026-12-26)

- The hub now knows when something last happened in a project. Until now a session that was only open counted as activity, so quiet projects looked busy and lists sorted by it kept changing.

## CLI 0.18.271 (2026-12-26)

- An orchestrator on Full auto now hears about its handoff. The app started it without telling the agent, so in a long turn the agent worked on until Claude compacted the session. Now its next step tells it to write the handoff and stop, and it's told once more when the space is nearly gone.

## Trantor 2.1.154 (2026-12-25)

- "Add a machine" in Settings now does the work for you. Pick a computer on your Tailscale network and paste one line on it. Trantor installs everything agents need there, and you see each step as it happens. If a step fails, "Try again" repeats only that one.
- The agents get an ordinary account on that computer, or one you've already made. They have no administrator rights there, and your owner key stays on your own Mac.
- Sign in to Claude, Codex or Kimi on the new computer from the same window. A test agent then makes one commit before the computer shows as ready.
- After you remove a computer, Trantor gives you the line that cleans up there.

## CLI 0.18.270 (2026-12-25)

- `trantor machine check --ssh <computer>` shows step by step what another computer still needs before agents can run there. It only reads.
- `trantor machine invite` prints one line to paste on a new Mac or Linux computer. The line turns on remote login, creates an ordinary account for agents or uses one you name, and lets only this computer sign in to it. The account never gets administrator rights.
- `trantor machine setup` then installs everything an agent needs in that account, copies the projects you name and starts Trantor's services with the computer, even when nobody is logged in. You can run it again at any time, or repeat a single step.
- Your owner key stays on your computer. Agents on the new machine get in with a one-time invite that your computer sends when you start them.
- An account without an owner key can send its machine's health now, and no longer makes up a key named admin.
- Stopping an agent on another machine really stops it. An agent that hadn't started working yet kept running there, while Trantor said it had stopped.
- An agent's question reaches the orchestrator whatever words it uses. A refused message says why.

## CLI 0.18.269 (2026-12-25)

- On a machine that uses the enrolment service, `trantor up` now checks that a new agent's name is free before it starts anything. If an old agent still holds the name, it takes the next number and tells you.
- An agent the hub refuses no longer starts working without access to its board. `trantor up` stops and says why. A short hub outage doesn't stop an agent.

## CLI 0.18.268 (2026-12-25)

- Starting an agent on a machine whose account holds no owner key works now. It stopped before the start, because Trantor still looked for a person's key there.

## CLI 0.18.267 (2026-12-25)

- On a Linux machine, agents can now run in an ordinary account that doesn't hold your owner key. `trantor enroll-service install` sets up a small service in your own account. It lets new agents into the projects you list and gives them nothing more, so an agent can't approve its own requests.
- `trantor doctor` tells you when agents on a machine can still read your owner key.

## CLI 0.18.266 (2026-12-25)

- New: `trantor run -- <command>` runs a heavy job on your default machine, with the files you have right now. You see the output live, `--get <path>` brings a report or a screenshot back, and Ctrl+C or a lost connection ends everything it started there. If that machine can't take the job, it runs here and one line says why.
- Agents know about it: test suites, builds and hidden browsers that don't need your machine go through `trantor run`.
- When an agent's runner crashed in the middle of a job, the leftover part could cut off the next job of that agent. That's fixed.

## Trantor 2.1.153 (2026-12-25)

- New in Settings, under Machines: "New agents start on". Pick the computer new agents should start on, for everything or for one project. If an agent can't start there, it starts on this machine and Trantor tells you why.
- Settings, Machines shows how each computer is doing: memory, load, agents, programs that were left behind, and how many the watcher stopped in the last day.
- When a session is already running outside Trantor, the Start buttons say so and offer to bring it in. Before, a click seemed to do nothing.

## CLI 0.18.264 (2026-12-25)

- `trantor up` starts new agents on your default machine. Set it with `trantor config set seatMachine <machine>`, or for one project with `projects.<project>.seatMachine`. `--machine here` keeps an agent on this one.
- If an agent can't start on that machine, it starts here and one line says why. If it isn't clear whether it started there, nothing starts twice.
- Claude agents are refused on a machine where Trantor runs as root, because Claude Code doesn't run unattended there.

## CLI 0.18.263 (2026-12-25)

- When an agent finishes or runs out of time, everything it started now stops too. Test programs used to stay behind and could fill the memory of your Mac. Databases and services an agent starts on purpose keep running.
- The resource guardian measures memory correctly now and also finds small leftovers. `trantor capacity` shows them for each machine, with the session they belong to.
- An agent can't open Claude or another coding agent in a Terminal window anymore. If it wants a new project, `trantor new <name> --start <file>` creates one and starts its orchestrator inside Trantor.
- Trantor won't start a second session in a folder where one is already running. `trantor takeover` brings the running one in, with its conversation.

## Trantor 2.1.152 (2026-12-24)

- The Workspace shows a coding agent that runs outside Trantor, for example a Codex your orchestrator started by itself. You see its name, its folder and how long it has been running, under "Branches and seats".
- New in Settings, under Autonomy and permissions: "Direct agents". Choose what happens when an orchestrator starts an agent outside Trantor: block, warn or allow. It starts on block.

## CLI 0.18.261 (2026-12-24)

- An orchestrator can no longer start Codex, Claude, Kimi or another coding agent by itself, also not from a script. Trantor stops it and says how to start a seat instead, so all work has a card, a branch and its usage. Only you can loosen this. Orchestrators that run on Codex or opencode get the rule, but not the block yet.
- `trantor up` tells you how to turn a folder without git into a project.

## Trantor 2.1.151 (2026-12-24)

- Dropping an image into the chat or the terminal works again after you've used the browser. A browser page you had closed was still there, invisible, and took the drop.

## Trantor 2.1.150 (2026-12-24)

- On a busy Mac, Trantor no longer says your sessions are gone and offers to start them again. It keeps showing what it last knew until it gets a real answer.

## Trantor 2.1.149 (2026-12-24)

- Chat shows messages from helpers and other sessions as one short line with the sender's name. Click it to read the rest. Before this they showed up as raw text that looked like you typed it.
- Slow commands no longer freeze the window. If something takes more than 10 seconds, Trantor says what's still running.
- A commit or any other change always runs to its end. Trantor used to cut slow ones off, and then every later commit failed.
- The words you typed just before a freeze are still there after a restart.
- Before you end a session, Trantor tells you if helpers are still working in it.
- Letters no longer go missing in the terminal. If it ever happens again, "Redraw terminal" in the menu brings them back.
- The browser keeps your page, and what you typed into it, when you leave the Workspace and come back.
- Design Mode waits until the page has loaded, so it no longer stops with "no page in this project's browser".
- The usage bar no longer gets stuck on old or missing numbers after a start.
- Search in Settings finds every setting by its name and its page.

## CLI 0.18.260 (2026-12-24)

- Helpers keep working when an orchestrator hands off. The old session stays open beside the new one until they're done, and their reports go to the new session.
- Opening a project twice at the same moment starts one orchestrator, not two. If its pane was moved, Trantor finds it again.
- Codex and Kimi sessions no longer stay on an empty prompt because macOS dropped a long start command.
- An agent that was restarted picks up the work it still owes and doesn't repeat what it finished. Messages that came in while it was down now wake it.
- A message only counts as sent once the server has saved it.
- Only a person can approve requests, let people in or hand over a name. Agents with owner rights could do that too.
- Your answer to a question reaches the session right away. It used to take up to two minutes.
- Disk warnings arrive again, and usage no longer jumps back to old numbers when an idle session redraws.
- On a busy Mac, Trantor's test reminder no longer blocks harmless commands.
- Reminders about finished work name the agent that did it.
- Update the server before the CLI. New agents on an old server can repeat work they already finished.

## CLI 0.18.258 (2026-12-23)

- An agent's result reaches the orchestrator again when it quotes the contract. The server took the quote for a new order and refused it, so the orchestrator only read "please look at the card".
- When a provider refuses one request, the agent ends that turn and takes the next card. Before this it looked like a lost login and the agent stopped until a restart.
- `trantor down --all` only stops the agents of the project you're in. To stop every project's agents, use `trantor down --fleet`, which asks you to type a yes.
- `trantor project remove` takes a project off this machine. It makes a backup first, moves the files to the Trash, and refuses while an agent is still working there.
- An agent keeps going when `main` moves while it works on a card, and new agents start again after the last one on a machine was stopped.
- Trantor tells the orchestrator about finished work that never made it to `main`.
- An orchestrator that lost its place to another machine gets it back by itself, and a one-off `claude -p` run can't take it.
- You can answer questions from your phone in projects where more than one machine can lead.
- Only the owner of both projects can merge them, and an agent's key can only change its own entry on the server.
- The rules agents read at the start are about half as long.

## CLI 0.18.253 (2026-12-23)

- `trantor carry save` now also keeps env files with other names on your machine, like `env.local` and `.flaskenv`, and lists each one it left out. Before this, only names starting with `.env` and a few similar ones were left out. If you saved a project with such a file in 0.18.252, replace the passwords in it.
- Agents may use their own helpers when that plan has quota to spare. Crew seats still come first.

## CLI 0.18.252 (2026-12-23)

- Kimi's usage shows again, and stays current when no Kimi agent is running. Trantor now asks Kimi Code itself, so you also see the monthly limit next to the 5 hour one.
- `trantor carry save` puts a project's unfinished work (commits, branches, uncommitted changes) on a private Git remote, and `trantor carry restore` brings it back on another machine. It leaves out files that look like they hold passwords.
- Trantor can run a card's check when an agent says it's finished, and send a failure back to the same agent up to three times before it tells the orchestrator. It's off until you run `trantor autonomy checks on` in a project.
- An orchestrator can mark a card as ready for you to try, with what to do and what to look for. The buttons to answer it come with the next iPhone build.
- Only a person's key can send phone messages, answer questions or cancel them. Before this, an agent with write access to a project could do it too.
- A question to you stays in the Inbox until you answer it, even when the agent carries on with the card.

## Trantor 2.1.148 (2026-12-22)

- Pages in Trantor's browser can use your microphone and camera, so voice agents and video calls work there. Trantor asks you for each site first, in its own window, and macOS asks once for Trantor.
- While a page is listening or watching you'll see it in the browser bar, with a Stop button. It ends by itself about 5 seconds after you minimize Trantor or switch to another tab or project.
- You can allow a site once or always, and take it back under Site permissions. Agents can't answer the question for you.

## Trantor 2.1.147 (2026-12-22)

- You can dismiss a question card with X. It goes away in Chat, in your Inbox and on your phone, and the agent is told it was neither a yes nor a no.
- If you answer in the chat instead, older question cards fold to one line without buttons. Suggested replies step aside while a question is open.
- A message you send from your phone while your Mac is asleep now waits up to 24 hours and arrives when the Mac wakes up, even after a short nap.
- Your phone shows the real mode and permission level for a project more reliably, instead of "Unknown".

## Trantor 2.1.146 (2026-12-22)

- Trantor finds the local sites your project is running, whichever tools you use and however they were started. If the Browser is empty it opens the site. If you're on a page, it offers a button and leaves your page alone.
- When a local site stops, a page you never touched closes quietly. One you used says plainly that it stopped, with a Restart button.
- "Find local servers automatically" in Settings, under Sessions and handoffs, turns this off.
- Starting a project now switches it to Orchestrator mode and starts the orchestrator with one press. It no longer opens in Developer mode or shows a second Start button.

## Trantor 2.1.145 (2026-12-22)

- Settings has a Tickets page. Choose for each project whether new tickets are approved automatically or stop and ask you. They're approved automatically unless you change it.
- When a project has tickets and no session, Trantor opens one on your Mac and tells you once. It only asks you when it couldn't. The session uses the project's own Agent permissions setting, so check that one for projects that get tickets from outside.
- The Browser opens local sites that use a name instead of a port, like `http://my-app.localhost:1355`. macOS was blocking them.

## CLI 0.18.251 (2026-12-22)

- `trantor capture-handoff` reports "auto" for projects that approve tickets by default. It said "ask" for any project you hadn't set.
- `trantor policy show --json` prints the policies for other programs to read, including which projects always ask before a ticket starts.

## Trantor 2.1.144 (2026-12-22)

- When an orchestrator hands off, the next session opens even if the old one has already closed. If opening it fails, Trantor tries again. Before this, a project could be left with nobody running it until you noticed.
- If no session comes back within 10 minutes of a handoff, your phone gets a notification.
- A message you send from your phone while no session is running waits for the next one, for up to 24 hours, instead of failing.
- You can answer an orchestrator's question from Chat or your Inbox again. On some projects the answer was refused.

## Trantor 2.1.143 (2026-12-22)

- Windows like "What's new", search and menus are no longer hidden behind a page open in the Browser. The page steps aside until you close them, so the app can't look frozen.
- The Web Inspector opens in its own window, so the page no longer covers the sidebar and Chat.
- Phone previews and changes reach your phone even if you never gave this Mac a name. One file that can't be read no longer holds back the rest.

## Trantor 2.1.142 (2026-12-22)

- When Claude Code stops to ask permission in the terminal, Chat shows the question with its real choices. Nothing is answered until you pick one.
- The "Switch model?" question goes away once it's answered, and Chat shows the model the session is actually running. Each choice is listed once.
- Coming back to a project's chat, or flipping from Terminal to Chat, lands on the newest message again.

## Trantor 2.1.141 (2026-12-22)

- Messages you send from your phone reach the orchestrator again. Your Mac now tells the hub which session it is relaying as soon as it reattaches, so a message can't be refused as "the session changed".

## Trantor 2.1.140 (2026-12-21)

- When Claude Code asks whether to trust a project's folder, Trantor shows the question with Trust and Don't trust buttons instead of timing out. Try again no longer reopens Claude Code over a question that's still waiting for you.
- Questions an orchestrator asks you reach your Inbox and your phone again. You can also answer them right in the project's Chat, the header counts them, and a question's number links to it.
- Changing the model from Chat changes only that session. Your default model for new Claude sessions stays what it was.
- The update button always installs into your Applications folder and opens that copy, and says where it installs.

## Trantor 2.1.139 (2026-12-21)

- You can switch a project's orchestrator to Kimi, GLM or DeepSeek as well as Claude and Codex. The model menu lists every agent you've set up with its logo and whether it can take over right now, and says why when it can't.
- A switch feels like one conversation with a different agent. The earlier chat stays, one "Switched to" line marks the change, the astronaut and header follow the agent that's actually running, and the startup instructions no longer show up as messages you sent.
- When Claude Code asks whether to trust a new project's folder, Chat asks you instead of sitting on "waiting for idle". Pick Trust or Don't trust there; nothing is answered for you.
- When Claude Code asks you to confirm a model change, Chat shows the question with its real choices instead of a block of terminal text.
- Your phone can show a seat's running dev server and the project's changes. Turn it on in Settings, Phone, Share previews and changes.
- The Kimi chip in the bottom bar says when the Kimi login has expired instead of showing an old percentage, and Trantor only talks to the Kimi server your Kimi Code is set up for.
- Hook messages like "Stop hook feedback" no longer show up in Chat.

## Trantor 2.1.132 (2026-12-20)

- Chat and the iPhone follow whichever agent is running a project's orchestrator, Codex as well as Claude. A Codex orchestrator's turns show in Chat, and prompts from Chat and the phone reach it.
- For a Codex session, the model menu lists Codex's own models. When Codex stops on its own permission or question prompt, Chat shows it with Open in Terminal.

## Trantor 2.1.131 (2026-12-19)

- Activity reads as what happened: who moved which card, who sent what. The tool-call records that used to fill it are gone.
- Your phone no longer counts as a session working on a project, so it stops getting overseer notices, and seat start and stop messages don't show as unread.
- Verify gates on paused projects, on closed cards, or idle for two weeks move to a Stale list instead of asking for you.
- Reconnecting the relay with /mcp keeps the orchestrator working. Before, it could lock card moves and messages for up to five minutes.

## Trantor 2.1.130 (2026-12-19)

- You can change a session's model, mode and permissions from the iPhone. The desktop app applies the change with the same controls you use on the Mac, then shows the phone what the session actually switched to. Bypass and full auto ask for Face ID on the phone.
- The iPhone shows live usage like the desktop bottom bar: the orchestrator at the top of the project screen, and every seat in Fleet, Usage.
- Fleet, Machines on the iPhone lists your machines with their seats instead of your account name.

## Trantor 2.1.129 (2026-12-19)

- The Inbox only asks you questions that were actually sent to you. Notices between agents, hub flags and replies meant for an orchestrator stay with that orchestrator.
- A question's quick answers now come from whoever asked it. When it brings no choices you get a text box, not "Go ahead / No / Hold off for now".
- A question clears by itself once it's answered or the card it's about moves on.

## Trantor 2.1.128 (2026-12-19)

- Fixed: the Terminal tab drew sessions at the wrong width, so lines wrapped at mixed widths and started halfway across the pane. The terminal now starts at the pane's real size and keeps both ends in step when you resize the window, split the pane or switch between Chat and Terminal.
- Fixed: typing a bare "quit" or "exit" in Chat ended the agent session. Chat now sends those words as text, so the agent reads them instead of closing.
- The Inbox shows why a Capture ticket is waiting: on you, on approval, on the orchestrator, or on nobody.

## Trantor 2.1.127 (2026-12-18)

- Switching projects in the sidebar is faster: it no longer waits on a command-line call before the window can redraw, and the project badges and the notification bell stay put instead of redrawing on every switch.

## Trantor 2.1.126 (2026-12-18)

- Chat now offers every choice Claude Code gives on a permission prompt, in the same order, including "Yes, and switch to auto mode". Before, Chat showed only allow, deny and open the terminal, so you could not switch to auto mode without going to the Terminal tab.
- Fixed: choosing Full auto in the message box now switches the running session for real, and the box shows the mode the session is actually in. Before, it changed the label but the session kept asking for permission.

## Trantor 2.1.125 (2026-12-18)

- Faster on slow or unsteady internet: the board is only downloaded again when it changed, and a session's chat sends only what is new instead of the whole conversation after every reconnect. Large transfers get more time before they give up.
- The iPhone shows which machine is in charge of a project and who picked up a Capture ticket. Always-on orchestration is not switched on for any project yet.
- Fixed: answering a question from Chat could be refused when the terminal showed the question but reported the session as idle. Chat now answers when the question is on screen right now, at the bottom of the terminal, and still refuses when it only appears in older history.

## Trantor 2.1.124 (2026-12-17)

- Fixed: answering a question from Chat failed when the window was small, because the app looked only at the visible part of the terminal. It now finds the question in the recent terminal history.
- If an answer from Chat still cannot reach the session, the app opens the Terminal at the question with a short hint, and keeps any text you typed.
- Fixed: the window could reopen off-screen or as a thin slice after using the iPad as a display. Before the window is restored, the app now checks every saved position against your connected screens and drops full screen.

## Trantor 2.1.122 (2026-12-17)

- Fixed: answering a question from Chat could fail with "The terminal prompt changed. Nothing was sent." The app now waits until the question is visibly on screen before it sends your answer.

## Trantor 2.1.121 (2026-12-17)

- Fixed: in 2.1.120 the window's contents could stay a fixed size inside a larger window and not follow resizing. The window placement change is taken back again. If the window opens off-screen, use Window, Move to Built-in Retina Display.

## Trantor 2.1.120 (2026-12-17)

- Fixed: the window could reopen off-screen or far too wide, especially after full screen on an iPad display. It now reopens as a normal window that fits a screen that is actually connected, never in full screen, and its contents always fill the window.

## Trantor 2.1.119 (2026-12-17)

- Fixed: since 2.1.117 the app could draw its contents in only the top-left part of the window on a Retina screen or an iPad display. The window size change from 2.1.117 is taken back while it is redone.

## Trantor 2.1.118 (2026-12-17)

- Tickets from Trantor Tickets show who recorded them, on the Inbox item, the board card and the notification, even when another Mac sent them on.

## Trantor 2.1.117 (2026-12-17)

- Tickets from Trantor Tickets that are not attached to a project show up in your Inbox, with Start new project, File into a project, or Leave.
- When a project is started from a ticket, it appears in Open Projects right away, and the Inbox asks you to approve its tickets. Approving starts the project's orchestrator, which picks up the work. Projects set to work automatically skip the approval.
- Approve also appears on Capture tickets on the board.
- Fixed: the window could reopen far too wide and partly off-screen, especially with an iPad as a second display. The app now checks the saved size and position against your screens, and never saves a size larger than the screen.
- Browser tabs and previews you cannot see are released after a short while and reload when you come back, so fewer pages stay alive in the background.

## Trantor 2.1.116 (2026-12-17)

- Fixed: closing the browser from Wide or Side could leave the page drawn as a white block over the chat. Closing now hides the page, and reopening brings it back where it was.
- If the app stops responding for 20 seconds, it restarts itself and reopens the same project and layout. You can change the wait or turn it off in Settings, General, Hang recovery.
- Fixed two causes of short freezes: refreshing usage balances and reading seat status no longer block the window while they wait.

## Trantor 2.1.115 (2026-12-16)

- Each session's header names its project and what it is working on, instead of the same "You have just taken over via handoff" line in every project. The session list does the same.
- New cards made from your messages get clean titles, without image markers or pasted text tags.
- Fixed: the bottom bar could say "hub unreachable" and "usage unavailable" for a local hub after a short hiccup on the real one. Usage and machine health now only ask the hub your projects use, and try again after 15 seconds.

## Trantor 2.1.114 (2026-12-16)

- The browser has three clear states: closed, beside the session, or wide. Its header always has Side, Wide and Close, and closing it leaves nothing behind. The Browser button, Cmd-L and the top bar icon reopen it the way you left it.
- Desktop, Tablet and Phone each open a list of real devices (iPhone 15, iPhone SE, Pixel 8, Pixel 8 Pro, Galaxy S24, iPad, iPad mini, iPad Pro 11, Galaxy Tab S9) or a custom size. Picking a phone or tablet shrinks the browser to that width so the chat gets the rest of the room. Desktop gives back the width you had, and you can still drag the edge. Each project remembers its choice.
- In a narrow browser, the less used toolbar buttons move into More so the address bar stays readable.
- If your Trantor CLI is too old for Sites, the browser says so and tells you to update, instead of showing an error.

## Trantor 2.1.113 (2026-12-16)

- Fixed: in 2.1.112, opening the browser with Design Mode left on could draw the page in the top-left corner of the window, over the chat and terminal, and leave an empty band at the top of the browser. Design Mode now waits until the browser has opened before it starts, and the page stays inside the browser.

## Trantor 2.1.112 (2026-12-16)

- Fixed: Design Mode could fail to start with "no page pg1 in this project's browser" while a page was open. It now starts on the tab you are looking at.
- Design Mode moved next to the address bar as a labelled switch. Its hint or error shows on one line under the address bar, only while it is on or has failed.
- The browser has a Desktop, Tablet and Phone switch in the address bar row, so you can see a page at phone size in one click. Each project remembers its choice. The more detailed device options are still under More.
- The chat box keeps its buttons on one row when the chat column is narrow, for example with the browser open. Below a certain width the model, effort and Full auto controls show as icons, with the same menus.

## Trantor 2.1.111 (2026-12-16)

- The browser is easier to find. The session bar has a labelled Browser button, and Cmd-L opens the browser and puts you in the address bar, even while a page has focus.
- Wide browser mode: the browser can take the whole session area and give it back with the layout you had before.
- Project sites: name the addresses you visit for a project in Settings, Sites, and they show up on the browser's start page. If the project's package.json has a homepage, it is offered as a suggestion.
- A Design Mode capture goes into the chat box as a draft with its screenshot, so you can add a note before you send it.

## Trantor 2.1.110 (2026-12-16)

- Fixed: answering a question from Chat still failed in some orchestrator sessions. The status line under Claude Code's prompt box confused the check that finds the question on screen. The app now finds the question by its options and the "enter to select" line and ignores everything below.
- Fixed: the terminal could still open at the start of a long session after the app reconnected to it. It now opens at the newest line.
- The terminal has a scrollbar, so you can see where you are in a long session and drag to move.

## Trantor 2.1.109 (2026-12-16)

- Fixed: picking an answer in Chat to a long question, or to one with several tabs, still said "The terminal prompt changed. Nothing was sent." The app now checks the newest question at the bottom of the session's recent output, including the tab you are on, instead of only the rows that happen to be on screen.
- Fixed: switching from Chat to Terminal opened at the very beginning of the session. The terminal now opens at the newest line after switching faces, after the session moves between columns and after you come back to a project, and keeps your place if you had scrolled up.

## Trantor 2.1.108 (2026-12-15)

- One browser instead of two. The Browser option in the middle is gone; the right column is the browser, and it stays hidden until there's something to show.
- The right column is a live preview of the work. When a seat starts a dev server, the preview opens on its own and shows whose page it is, the port and a live dot. Clicking a seat's tab switches to that seat's page, and a switcher lists every running preview. Seats you haven't opened are found too. A setting turns the automatic opening off.
- Opening a file folds the preview into a slim strip on the edge. The server keeps running, you can click the strip to peek, and the preview comes back when you close the last file.
- When a seat's dev server stops, the preview says so (with the exit code when there is one) and offers Restart and Show log, instead of leaving a dead page up.
- New command, `trantor capture-handoff`: it lands a recorded capture session in a project, files one card per ticket and sends the orchestrator a single message. Running it again after a crash never files anything twice.

## Trantor 2.1.107 (2026-12-15)

- Fixed: picking an answer in Chat to a question longer than one line said "The terminal prompt changed. Nothing was sent." Claude Code draws a bar at the start of each wrapped line of a question, and the app now ignores it when it checks that your question is on screen.

## Trantor 2.1.106 (2026-12-15)

- When the app refuses an answer you pick in Chat ("The terminal prompt changed. Nothing was sent."), it now writes the exact reason to its log. Answering in Chat still fails in some sessions; this release is how we find out why. Answer in the Terminal face until the fix lands.

## Trantor 2.1.105 (2026-12-15)

- Fixed: clicking an answer on an orchestrator's question in Chat said "The terminal prompt changed. Nothing was sent." and only the Terminal face worked. Chat now checks that the question is really on screen and sends your answer even while the session still shows as working.

## Trantor 2.1.104 (2026-12-15)

- Orchestrator mode puts the orchestrator back in the middle, and the right column is for the browser and previews again. Click a file in Changes and it opens in the middle while the orchestrator slides to the right with its seat tabs. Close the last file and it slides back.
- In Developer and Mixed the seat tabs sit on top of the session on the right, so clicking a seat switches the session right there.
- Seat tabs re-sort as seats work: seats that need you and seats that are working come first, and seats that have been idle for a long time fold into "+N".
- The Changes list leads with the commit form, with stage, unstage and commit in every mode. Discarding changes and pushing main stay in Developer mode.
- Fixed: a project made with `trantor new` couldn't start its orchestrator. Claude Code was waiting for you to trust the new folder, and the app never showed that question. Trantor now trusts a folder it just created, and if a start ever gets stuck on a question, the app tells you and gives you a button that opens the terminal.

## Trantor 2.1.103 (2026-12-15)

- New layout in every mode: the Changes list sits next to the project rail, files and diffs open as tabs in the middle right beside it, and the session (Chat or Terminal) moves to the right. Every column can be resized, and each project and mode remembers its own widths. Defaults are in Settings.
- Open a project in its own window: right-click it in the project rail and choose "Open in new window" (or Cmd-click). Each window keeps its own project, closing one leaves its session running, and a project that's already open gets focused instead of opened twice. Settings has a switch to open projects in new windows by default.

## Trantor 2.1.102 (2026-12-15)

- Fixed: you couldn't select text in a terminal running Claude Code or Codex. The program kept switching mouse reporting back on and sent hover moves, and each one wiped the selection. Option-drag (or a plain drag with the setting on) now keeps what you selected.
- Files you open from Changes or History in the right column use tabs you can close. A click opens a preview tab that the next click replaces; double-click or comment to keep it. Every tab has a close button, plus Close others and Close all, names show the folder underneath and the full path on hover, and extra tabs collapse into a list. Each project remembers its open tabs.
- Cmd+Shift+J flips the focused session between Chat and Terminal, for the orchestrator or a selected seat. Rebind or turn it off in Settings > Keyboard; Cmd+J still opens the jump palette.

## Trantor 2.1.101 (2026-12-15)

- Clicking a file or a commit in Changes or History opens its diff in the right column when that column is showing, instead of a new tab in the middle. Each project remembers which view its session was on and what the right column was showing. Both can be turned off in Settings > Sessions.
- Crew seats get the same Chat and Terminal switch as the orchestrator. A seat's messages go out on its next turn, and its terminal stays read-only so you can scroll and select without typing into its run.
- You can select text in the terminal again: hold Option and drag, or turn on "Select text with a plain drag" in Settings. Links and file paths in the terminal are clickable, Cmd-C copies, and "Add to chat" works on a terminal selection.
- Messages from other sessions, the duty agent and the harness show as short rows with the sender's icon instead of raw bracketed text. Open a row to see the original. Settings > Sessions sets whether they show in full, compact or not at all.
- Fixed: switching from Terminal back to Chat jumped to the first message. Chat now comes back where you left it.

## Trantor 2.1.100 (2026-12-15)

- Fixed: the orchestrator chat opened scrolled to the top of the conversation when you came back to it. It now opens at the newest message, or where you left it if you had scrolled up.

## Trantor 2.1.99 (2026-12-15)

- The orchestrator's chat and terminal now share one panel with a Chat and Terminal switch, and the column on the right shows the changes under review. A prompt that only shows up in the terminal, like a permission question, also shows in the chat and can be answered there.
- Select text in a file, the terminal or a diff and choose "Add to chat" to put it in your message with where it came from. A screenshot in the composer can get numbered pins before you send it.
- Providers, seats and machines look the same on every screen, and each machine shows one load figure.
- Dashboard, Inbox, Agents and the other fleet screens drop the project picker and mode switch, and Agents opens on all projects.
- Board cards, the Dashboard list and Settings follow your density setting.
- A new Learning screen lists every lesson, with search and filters by project, author and date.
- Start, stop and swap seats from the Workspace, choosing the machine and difficulty, with a confirmation before stopping or swapping.
- Fixed: a terminal lost its earlier output when you switched to another project and back, so after a handoff it showed only the new session. The last few orchestrator terminals now stay alive in the background.

## CLI 0.18.208 (2026-12-15)

- Tests only: an inbox test no longer fails when the machine is busy.

## Trantor 2.1.98 (2026-12-15)

- A polish pass across the app. Icons now come from one set at four sizes with a thinner 1.5px stroke, and providers always show their own logo. Selected rows, tabs and switches look the same everywhere, and text that isn't clickable no longer looks like a button.
- Screens open with the same page header and type sizes, and numbers line up without the monospace look in the chrome.
- Feed, Bus, Graph and Inbox show a loading state instead of a blank panel, and messages from other sessions show as a short system row in the chat instead of raw text.
- Long project, seat and branch names cut off with an ellipsis and show the full name on hover, instead of running into each other.
- Press + in the tab strip to search open tabs, files, URLs and seats in one field. Picking a file that's already open jumps to its tab.
- When a commit fails on a pre-commit hook, "Fix with AI" sends the hook output to an agent and lets you retry the commit. A merge or rebase stopped on conflicts gets "Resolve with AI".
- Settings has a search field, and you can save prompts and run them from the composer or the jump palette (Cmd-J).
- The Browser tab has a Design Mode: click an element on a page to send its HTML, styles, a screenshot and its source file to an agent.
- What you type and paste always goes to the session it was meant for, even across a handoff, and a paste is never lost when a terminal closes.

## CLI 0.18.207 (2026-12-15)

- New seat worktrees get the project's `.env` files and `node_modules`, so a new seat can run its tests right away. `node_modules` is only linked when the seat's lockfile matches the main checkout; otherwise the seat installs its own. Choose link, clone or off with the `sharedFiles` setting.
- `trantor up` refuses a flag it doesn't know instead of starting seats anyway, and `--dry-run` shows what it would start without starting anything.
- `trantor up --machine` no longer says a new seat isn't online when it is. If it really can't find the seat, it says what it saw.

## Trantor 2.1.97 (2026-12-15)

- Dropping a file onto the chat works again with the window on an iPad used as a second screen. A hidden browser page from another project was catching the drop.
- The usage strip in the bottom bar shows each provider's logo again instead of a plain colored square.

## CLI 0.18.206 (2026-12-15)

- `trantor machine list` asks a machine for its versions again once the saved answer is a day old, so an upgrade shows up without re-adding the machine. A machine that didn't answer is asked again after an hour.

## Trantor 2.1.96 (2026-12-14)

- Full auto hands a session off when its context fills up even when that project's chat isn't open in the app, for example when you're looking at another project or the session was handed off from your phone. It still hands off only once per session, and only when an agent is live in the pane.

## CLI 0.18.205 (2026-12-14)

- A `trantor canary` you run by hand now updates what `trantor doctor` shows. Before, a run by hand only printed its results, so a failure that had already recovered stayed red in doctor until the next daily run.

0.18.204 was tagged but never published, so its changes ship here:


- Trantor sees a Kimi login again after `kimi login`. Kimi 2.10 saves the login to a per-environment file, so doctor, `trantor provider status`, `trantor up kimi` and the usage numbers all said Kimi was signed out right after signing in.
- `trantor machine list` fills in the versions for a machine that was added without them, such as a Linux server, and shows "herdr missing" instead of a blank line when a machine has no herdr.

## CLI 0.18.203 (2026-12-14)

- Running out of usage now really does move the card. Before, other machines report their usage every 10 to 30 minutes, so 0.18.202 treated their numbers as stale and never found headroom. Usage readings now count for up to 45 minutes (set `quotaHeadroomMaxAgeMs` to change it), and older readings only count when there's clear room left.
- When there's no measured history for another provider, Trantor uses the model capability scores to judge whether it's good enough. For hard tasks without that evidence it doesn't switch providers.

## Trantor 2.1.95 (2026-12-14)

- The jump palette (Cmd-J) puts a seat first when something of its is waiting on you in the Inbox, such as a question, and says why on the row ("question waiting 13h").

## CLI 0.18.202 (2026-12-14)

- When a seat runs out of usage while it holds a card, Trantor keeps the card moving. It looks at live capacity and picks, in order: another signed-in account for the same provider, the same provider on a machine that still has headroom, or another provider that is at least as good at that kind of task. In orchestrator mode it moves the card there itself and tells the orchestrator what it did; otherwise it tells the orchestrator the exact command. Usage numbers that are stale never count as headroom. If there is no headroom anywhere, the seat waits and picks up again at its reset, as before.
- `trantor seat-why` and `trantor doctor` show what was decided for a seat that ran out.
- A per-project autonomy switch, auto-swap, controls this. It follows the project's mode unless you set it.

## Trantor 2.1.94 (2026-12-13)

- Press Cmd-J to jump to any seat or session across all your projects and machines. The ones that need you come first, then the ones that finished, then the rest. Cmd-1 to Cmd-6 jump straight to the first six, and you can filter by seat, project, machine, card number or PR.
- Seat tabs, the Inbox and the Agents list now share one order: needs you, done, working, idle.
- When anything is waiting on you, in any project, the bottom bar shows "N waiting". Click it to go straight to it.
- The mode switcher now always shows the mode the hub actually has, and clicking a mode always takes effect. Before, it could show Orchestrator while landing was still blocked as Developer.

## Trantor 2.1.93 (2026-12-13)

- Review a seat's changes right in the diff. Hover a line and choose +, or press c, to leave a comment; shift-click or drag to comment on a range. Comments stay on the same code after the agent revises it, and a comment whose code is gone is kept as outdated instead of disappearing.
- Send to agent puts every open comment, with its file, lines and code, into one message to the orchestrator or a seat. Resolve a comment once it's handled.

## Trantor 2.1.92 (2026-12-13)

- The bottom bar is one short line again, in the style of the first version. Each provider shows its mark, a thin usage bar and its numbers. All your machines are a single "hosts" item, so adding a machine no longer crowds the bar, and a warning appears only when a machine is busy or offline.
- Click the usage to see every agent, worst first. Each row opens to show its windows, plan, where it's signed in and when it was last read.
- Click the hosts item to see each machine, busiest first. Each row opens to show its recent load, memory and the seats running on it.

## Trantor 2.1.91 (2026-12-13)

- The git bar in Developer mode is laid out as two aligned pairs, Pull and Push, then New branch and Switch branch, with icons. Pull and Push show how many commits are waiting in a small count and turn primary when there's something to sync. A disabled button explains itself in a tooltip instead of pushing the row out of line.
- Add a machine fills in the matching host from your SSH config when you pick a Tailscale device, so a machine you already reach over SSH works without retyping its user and key.

## CLI 0.18.201 (2026-12-13)

- Adding a machine uses your SSH config. When the Tailscale device you pick matches a `Host` in `~/.ssh/config` (same IP or DNS name), Trantor suggests that host, with its user and key, instead of the bare IP. If SSH sign-in fails, the error names the user and keys that were tried and the matching config host. The tool check reports every missing tool (Node, Trantor, herdr) at once.
- Background worktree scans no longer lock git's index while a seat stages or commits, which could make a seat's commit fail at random.

## CLI 0.18.200 (2026-12-13)

- `trantor down` no longer deletes a stopped seat's worktree. Before, a clean worktree was removed along with untracked and ignored files inside it, such as research outputs a seat had written. Now every worktree and its files stay on disk, and down prints where each one was kept.

## CLI 0.18.199 (2026-12-13)

- A parked seat's notice now gives the command that revives that same seat, for example `trantor up --as codex-2 codex` (with `--machine` when it runs on another machine), instead of a command that starts a brand-new seat. `trantor up` also accepts a numbered seat name like `codex-2` and revives it.
- A seat parked after running out of memory starts working again after a runner restart, and a direct message wakes it.
- `trantor seat-why` reads a seat running on another machine from the hub instead of reporting an old local record.

## CLI 0.18.198 (2026-12-13)

- `trantor balances up` on a Linux server now signs as the machine's enrolled identity when its default session isn't enrolled with the hub, so the collector's reports are accepted instead of failing with 401. If the hub refuses the session anyway, the collector retries as the machine identity, and it publishes to the hub URL in your config instead of a hardcoded local address.

## CLI 0.18.197 (2026-12-13)

- Every machine that runs seats now reports its own provider sign-ins and quotas to the hub, not only the Mac. On Linux, `trantor balances up` installs a systemd service for the collector (launchd stays on the Mac), and each row carries the machine's name. `trantor capacity` lists each provider once per machine, so Trantor can tell you which machine Kimi is signed in on when it's signed out on this one.

## CLI 0.18.196 (2026-12-13)

- Codex up to 0.177.3 and opencode up to 1.19.6 count as verified, so doctor and launches stop calling them newer than tested.
- The phone relay launcher always runs the installed CLI. Before, installing it from inside a seat's worktree pinned that worktree, and the launcher broke as soon as the seat was cleaned up. Doctor now calls out a launcher pinned to a seat worktree and names `trantor relay install` as the fix.

## Trantor 2.1.90 (2026-12-13)

- The app stops saying the CLI is too old once you've updated it outside the app. It checks the CLI again when the window comes back into focus, every few minutes, and after a call fails, and the banner clears as soon as the CLI is new enough.
- The footer shows how old each Claude usage number is and marks a stale one as stale, instead of showing an old number as if it were current.
- The agent CLI rows in Settings read the same version table the CLI uses, so the app and `trantor doctor` always agree on what's supported.
- Codex up to 0.177.3 and opencode up to 1.19.6 now count as verified, so Settings stops marking them as newer than tested.

## CLI 0.18.195 (2026-12-13)

- `trantor up`, `trantor open` and remote placement check each agent CLI's version before launching. A CLI below Trantor's minimum is refused with the version you have, the version needed, the feature that needs it and the command that updates it. A CLI newer than Trantor has verified gets one quiet line. `trantor doctor` and the desktop app read the same version table, so they can't disagree.
- `trantor doctor` shows a feature canary in red only while it is still failing. A canary that failed and then recovered (after a hub restart or npm lag, for example) shows as a quiet note for a day instead of staying red.
- The hub records every relay call a seat makes with its identity, including calls from seats running in code mode, so logs, costs and rate limits cover them too.
- The hub's balances now report how old each usage window is and whether it's stale, so the footer and the phone can say "as of 12 min ago" instead of showing an old Claude usage number as current.
- When Kimi is signed out on this machine, doctor, `trantor provider status` and `trantor up kimi` name the machine where it is signed in and the command that starts a seat there.

## CLI 0.18.194 (2026-12-13)

- Seats now read the base a contract names wherever it appears, as in "Contract #12 (medium), base: 3e7c008d." Before, only a line starting with "base:" counted, so most contracts ran with no stated base and a seat could start on the wrong one.

## CLI 0.18.193 (2026-12-13)

- A seat no longer starts work on the wrong base. When a contract names a base and the seat's branch still doesn't contain it after the runner's alignment step, the runner holds the turn, moves the card to blocked, and tells the orchestrator exactly why, with the base and the seat's head.

## CLI 0.18.192 (2026-12-12)

- The hub keeps its dispatcher tables to a bounded size. Each kind of record has a retention window and a cap, the newest record for every key is always kept, and governance records (policy activations, rollout drills and approvals) are never removed. Pruning runs hourly in batches. It starts in dry-run mode, which only logs what it would delete, until you set `RELAY_DISPATCHER_PRUNE=on` on the hub.
- The dispatcher's audit sequence is now a counter instead of a count of the whole log, so it stays correct when old rows are pruned, and the policy draft is computed outside the store lock.

## Trantor 2.1.89 (2026-12-11)

- Settings opens on General instead of Autonomy, and each section appears once. The Phone card and the Working agreements text no longer repeat under Autonomy, and Working agreements, which was never a setting, moved to the onboarding and the README.
- New Settings pages: Seats (idle seat retirement, a commit author per project), Sessions and handoffs (restore after reboot, idle orchestrator panes, when to hand off, operator names), Privacy (the private names your commits are checked against) and Resource guardian.
- More settings you can now change in the app: low balance and quota warnings, CLI update checks, this machine's health reporting, and the handoff mode (ask or automatic).
- The Deploy, Replace a dead seat and Retry a failed turn switches are gone, because nothing acted on them.
- A new onboarding for Trantor 2.0 explains the orchestrator and its crew, cards and drills, machines and the phone, the autonomy and git modes, and the main screens, then opens your project's Workspace. If you've used Trantor before, it offers the new tour once.

## CLI 0.18.191 (2026-12-11)

- New `trantor config` command for the settings the desktop app now edits: `get`, `set`, `unset` and `list`, plus `trantor config deny` for the private leak deny list. It only accepts keys it knows and writes the config file safely.
- New `trantor term-run -- <command>` runs a command in Terminal, which holds the macOS permissions some tools need, waits for it, prints its output and exit code, and closes the window afterwards.
- A timed-out inbox read no longer rewinds your inbox, so the next tool call doesn't replay hundreds of old messages. Messages shown after a tool call are capped at 20, with a line saying how many older ones are left.
- The hub stops writing a new record every time a machine or seat reports an unchanged reading, which slows the growth of its planner tables.

## CLI 0.18.190 (2026-12-11)

- Starting a seat on another machine with `trantor up --machine` copies your private leak deny list there, so a seat's own leak check catches private names before it commits. The list travels over ssh as input, is saved readable only by its owner, and is never logged.
- Seats can commit under a per-project author, set in `~/.agent-bus/config.json` as `projects.<project>.commitAuthor`. Use it when a host only deploys commits from a specific author. The Trantor-Seat trailer stays.

## CLI 0.18.189 (2026-12-11)

- Handoffs read the board with the session's own identity, so the Facts block lists cards instead of "HTTP 401: unknown identity".
- The current-state file keeps a "Standing facts and operator actions" section across handoffs, fills Done from the commits since the last handoff when it's empty, and drops Next items whose card has since moved to testing or done.
- A project can add live checks to a handoff's Facts in `~/.agent-bus/handoff-probes/<project>.json`. They run with a timeout and their output is redacted. Nothing in the repo can declare them.
- The takeover message prints the previous session's transcript path.
- A successor is no longer told to read the project's PRD and TDD just because they exist, and the forced read-first list is capped at 6 files.
- An orchestrator's first message lists the machines, their free seats and the providers usable on each, and `trantor up` names another machine when a provider is out or signed out on this one.
- A seat can only move a card to testing once each checklist item is ticked with evidence or dropped with a reason. Cards without a checklist, and moves by the orchestrator or the operator, work as before.

## CLI 0.18.188 (2026-12-11)

- A seat can have its own environment file at `~/.agent-bus/seat-env/<seat>.env`. Use it to try a different CLI build or setting on one seat while the others stay as they are.

## CLI 0.18.187 (2026-12-11)

- Seats on another machine no longer refuse a contract with "cannot resolve base" when that machine just hasn't fetched the new main yet. The runner fetches from origin first and only refuses if the commit still isn't there.
- When the GLM plan runs out, a GLM seat now holds its contract with one notice naming the reset time and picks it up again on its own, instead of stalling every 10 minutes.
- Seats on the server send their failure and stall notices to the orchestrator that gave them the work, or the project's registered orchestrator. Before, they went to a made-up name on the server and never arrived.
- Kimi counts as signed in only when its current token file actually holds a token. `trantor doctor`, `trantor provider status` and `trantor up kimi` now agree when it's signed out.
- Background services like the resource guardian restart themselves after a CLI update, so they stop running the old version.

## Trantor 2.1.88 (2026-12-11)

- An agent's Landed list no longer goes empty after a view that failed to load. Only "Mark seen", or a list you actually saw, records where you last looked, and the first time you open an agent it starts from the project's list.

## Trantor 2.1.87 (2026-12-11)

- Clicking an agent that runs on another machine now really selects it: its Landed list narrows to its own commits, and its changed files on that machine stay listed. In 2.1.86 the click did nothing for those agents.
- The agent list reads each agent's status as soon as the app opens, even if the window isn't focused, so agents on other machines no longer show "no branch read".

## Trantor 2.1.86 (2026-12-11)

- Clicking an agent that runs on another machine now shows that agent's own landed commits too, not just its changed files. Before, only agents on this Mac got their own Landed list.

## Trantor 2.1.85 (2026-12-11)

- When your trantor CLI is older than this app needs, a banner says so and one click updates it, along with the Claude Code plugin. Each app release now asks for the CLI that was current when it was built.
- Settings lists Codex, opencode and Kimi next to Claude Code, each with the installed version, the oldest one known to work, the newest one tested, and an Update button.

## CLI 0.18.186 (2026-12-11)

- Seats stamp every commit they make with a `Trantor-Seat` line, so the app can show each agent's own work in Changes. Your own commits in the main checkout are left alone.
- Every wake tells a seat its real turn box, ceiling and token budget, so it can plan its work instead of being cut off by a limit it never saw.
- `trantor sync` aligns a seat to the project's default branch instead of an old branch it was created from, and no longer refuses when the seat's work is already merged.
- `trantor doctor` reports duty episodes as standing state with their age instead of fresh alarms, names projects with no live session once as dormant, and shows a gone seat's leftover mail as one quiet line instead of a red stall.

## Trantor 2.1.84 (2026-12-10)

- Clicking an agent in the Changes sidebar shows that agent's own work again. Its Landed group lists only commits that agent made, and an agent with nothing in progress says so instead of showing the whole project's recent commits. Commits made before this release aren't credited to any agent.
- The Inbox only lists messages that actually ask you something. Notices that say no action is needed, like the resource guardian's dry-run reports, no longer show up with Go ahead / No / Hold off buttons.
- The phone can answer an MCP form that asks you to pick one option from a list.
- A failed step's title no longer overlaps its file path in the chat column.

## CLI 0.18.185 (2026-12-10)

- GLM and DeepSeek seats no longer throw a whole turn away when a tool reaches outside their worktree. opencode now gets a refusal the model can read and recover from, temp folders and opencode's own logs are allowed, and secret files (the bus keys, `.env`, opencode's `auth.json`) stay blocked.
- The crew rules no longer contain a card number that GLM took as its assignment, so a fresh GLM seat works its real card instead of looking for #7763.
- A seat on another machine installs its worktree's dependencies when they're missing, and a runner started inside its own seat worktree moves its branch to the contract's base instead of refusing with "cannot resolve base".
- Seats can read the project links that name their project again. Since 0.18.180 every linked cross-project message was refused as if the projects weren't linked.
- The handoff now reads Claude Code's auto-compact window (settings, per-model settings and `CLAUDE_CODE_AUTO_COMPACT_WINDOW`) and fires with room to spare before Claude Code compacts. `trantor doctor` warns when the two windows disagree.
- In dry run the resource guardian writes what it saw to its own review log instead of messaging anyone, and `trantor guardian status` and `trantor doctor` summarize it.
- The hub records every relay call per seat and refuses a runaway burst (over 120 calls a minute from one seat) with a message that says when it clears.
- `relay_inbox`, `relay_board`, `relay_peers`, `relay_task_move` and `relay_send` also return typed results, so a script can chain them without reading prose. The text they show is unchanged.
- Finished, reassigned, expired or cancelled contracts drop out of a seat's owed queue instead of being redelivered after a restart.
- `trantor duty up` registers the duty seat with your key instead of getting refused.
- The crew skill explains when to use GLM, Kimi and DeepSeek seats and how to track DeepSeek spend.

## Trantor 2.1.83 (2026-12-10)

- A question asked from a Code Mode session now really reaches the phone. 2.1.82 only showed it in the app, because the phone relay waited for the terminal to look blocked, and a Code Mode session looks busy the whole time it waits.
- Results that land while a Code Mode turn is queued fold into their step in the chat column instead of showing up as raw event bubbles.

## CLI 0.18.184 (2026-12-10)

- A seat that hits its per-card token budget now tells the orchestrator once that it's held, and names the one command that releases it: moving the card. Moving the card really does release the same seat, and its status reads "held" instead of "working". `trantor up` is no longer suggested, since it started a second seat.
- Crew seats that have sat idle for 2 hours with no open cards and nothing owed now retire on their own, as do seats whose quota ran out with no known reset. Set `seatRetirement.idleHours` in the machine config to change the wait, or list seats under `seatRetirement.keep` to never retire them.
- The hub's dispatcher no longer re-sends unchanged evidence every second, which kept it fighting over a lock and filled the hub log with "contention" lines.
- A session taking over a handoff no longer gets told to re-read the project memory index Claude Code already loaded for it.

## Trantor 2.1.82 (2026-12-10)

- A question asked from a Code Mode session now shows on the phone, not only in the app, and you can answer it there.
- The chat column reads a Code Mode session properly. Each step shows what the script was for and what it returned, and the commands it ran show their real output instead of empty rows.

## CLI 0.18.183 (2026-12-10)

- Login Items & Extensions now lists each Trantor background service by name (trantor-duty, trantor-wake-nudge, trantor-resource-guardian and so on) instead of a row of entries all called "bash". Run `trantor duty up` once to rewrite them.
- GLM seats can read machine load (`/proc/loadavg`, `/proc/meminfo` and the like) without opencode refusing it and throwing the turn away.
- When Kimi's weekly limit is used up, its seats say so and wait for the window to end instead of retrying as "crashed", and `trantor balances` shows the weekly window, not just the 5-hour one.
- The resource guardian only targets trees of at least 1 GB under memory pressure, so it no longer picks a small test run that frees nothing. In dry run its messages start with "DRY RUN: nothing was stopped" so an agent never mistakes them for a threat, and thresholds read as "8 GiB" and "10 min".
- `relay_board` with `mine` lists at most 40 open cards, one line each, instead of every card with its full notes.
- A project can launch its orchestrator in Claude Code's Code Mode by listing it in `codeModeProjects` in `~/.agent-bus/config.json`.

## Trantor 2.1.81 (2026-12-10)

- Selecting a seat that runs on another machine shows that seat's live terminal there again. The Workspace was finding a leftover row from an old crew on this Mac first and showing that pane's empty shell instead.

## CLI 0.18.182 (2026-12-10)

- A resource guardian watches the processes your agent sessions start and stops runaways before they take the machine down: orphaned workers over 1 GB left behind for 10 minutes, any tree over 8 GB, and under real memory pressure the largest one first. It never touches an agent session itself or daemons like colima, docker and postgres. It ships in dry run, so for now it only reports what it would stop. Run `node bin/resource-guardian.mjs status` to see it.
- On a Linux server, each seat's turn runs under its own memory limit (8 GB unless you set `seatMemory`), so one seat that grows out of control can no longer take herdr and every other seat down with it. A turn that runs out of memory parks that seat and says why.
- Orchestrators get their standing rules back after every compaction and every 12th prompt, so long sessions stop drifting from them.

## Trantor 2.1.80 (2026-12-10)

- Every drag onto the app is now logged once, with the screen it landed on, so the lost drops on an iPad used as a second display can be traced. Nothing else changes.

## CLI 0.18.181 (2026-12-09)

- Every orchestrator is told how to build with the crew again: check `trantor capacity`, start seats here or on another machine with `trantor up`, contract and gate them over the bus, and use the hub's plan when it answers. Since the planner arrived, orchestrators were only told to ask it, so when it had no answer they built everything with helpers inside their own session.
- The phone checks all its pending messages in one request, so the public address no longer answers "rate limit exceeded" while you chat.

## Trantor 2.1.79 (2026-12-09)

- When a session is stopped at a permission dialog or an MCP question, the app shows the phone what it is asking and carries out the answer the phone sends. It presses one key, and only while the same dialog is still open.
- Everything from 2.1.75 to 2.1.78 below, in one signed release.

## CLI 0.18.180 (2026-12-09)

- Orchestrators on different projects wake each other again. A message from another project used to be read by one of the receiving session's background helpers and never reached the orchestrator, and the wake service skipped any session with helpers running.
- The planner answers again. Two slow database reads had made it refuse every request with "admission busy" for about two days, so orchestrators could not plan crew work.
- Usage numbers stay fresh: sessions limited to one project can publish budgets and live Claude usage again, and the weekly Fable figure is kept with its age when Claude's usage service is busy.
- A message sent from the phone to a session that is waiting on a prompt is held, not dropped, and can be cancelled. The hub keeps held messages across a restart.
- Project-scoped keys can no longer act on other projects: the duty seat, other projects' queued prompts, cross-project messages and taking over another session are refused.
- `trantor integrate --help` and the other commands that change things print their usage and change nothing.
- The budget collector refuses to install under a folder that is not a project, and `trantor doctor` reports a collector that keeps failing.
- A leak check runs before every commit and in CI, and the repository no longer carries internal notes, server addresses or personal paths.

## Trantor 2.1.78 (2026-12-08)

- In Standard, the moving parts of a working seat now change four times a second on one shared timer, and nothing animates between ticks. The timer stops when the window is hidden, behind another window, or nothing is working.
- A working pane's edge is a steady accent colour, and the small status dots no longer pulse in Standard. Lively keeps the smooth versions of all of these.

## Trantor 2.1.77 (2026-12-08)

- Looping motion no longer redraws sixty times a second while a seat works. The working seat's animation and the other loops now tick a few times a second on one shared clock.
- Vitality set to Lively keeps the smooth motion. Calm stays still.

## Trantor 2.1.76 (2026-12-08)

- Dragging an image onto the chat attaches it wherever it lands on the chat column, not only inside the message box. The chat shows a highlight while you drag over it.
- A screenshot dragged straight out of a screenshot tool attaches too. Those drags carry the picture itself and no file, which used to do nothing.
- The Workspace no longer redraws itself all the time while it sits open. Animations rest while the window is hidden or behind another one.
- The orange "Claude Code is newer" notice above the message box is gone. Claude Code 2.1.331 is checked, and when the mode can't be read the mode chip says so in its tooltip.

## Trantor 2.1.75 (2026-12-08)

- The Workspace columns are boxes again. The tab row and tool bar line up with the terminal, and the resize grips are visible without hovering.
- The footer stays on one line. When space is tight the usage chips give way first and the machine status stays on the right.
- A project started from the phone now opens when this Mac is the relay, and the phone can reopen an existing project's session here.

## CLI 0.18.179 (2026-12-07)

- Phone notifications no longer put request text on the lock screen. They show the kind of request and the project, and the full request opens after you unlock. Settings has a private mode that hides the project too.
- The phone can start a project and add a card. A project started from the phone always asks before it acts. Bypass stays a desktop choice.
- The fleet Live Activity on the phone updates when a seat's state changes, with no timer polling in between.

## Trantor 2.1.74 (2026-12-07)

- The pinned orchestrator tab under the seats looks like the other tabs and lines up with them, instead of a solid purple block.

## CLI 0.18.178 (2026-12-07)

- A seat whose runner restarts onto a new release picks up the work it was given instead of announcing it's free. Before, installing a release could quietly drop a seat's job.
- `trantor doctor` says what a reboot would bring back, and warns when the boot restore can't find herdr. Opening a project's orchestrator offers once to bring it back after a reboot.

## Trantor 2.1.73 (2026-12-07)

- Seat tabs are back to the compact astronauts with the machine name underneath and their earlier animation. The wider named tabs took too much room.

## Trantor 2.1.72 (2026-12-07)

- Bolder, closer to the approved design: a soft ambient gradient behind the panels, a clear project colour band in the header with a glowing ring on the project in the rail, and panels set apart by tint instead of borders.
- Seat tabs carry their agent's colour with a status shape, and a working seat's cyan sweep is easier to see. A seat's context ring says plainly that seats don't report context yet.
- The message box's focus outline follows its rounded corners.
- Add a machine uses the device's Tailscale address by default, and when the check fails it says why and what to do, for example turning on Remote Login on that Mac.

## CLI 0.18.177 (2026-12-07)

- `trantor machine add` prefers a device's Tailscale IPv4 address and checks a new machine step by step, naming the step that failed and how to fix it.

## Trantor 2.1.71 (2026-12-07)

- A new look. Buttons, menus and selected rows use a bold ultraviolet, surfaces step by tint instead of borders, and every screen follows one set of controls, so the main action on each screen stands out and destructive actions read as destructive.
- Each project has its own colour, on its rail item and as a band in the header, and each agent's astronaut wears its vendor's colour. A working seat shows a soft cyan sweep. Turn motion down or off in Settings, or with your system's reduced-motion setting.
- One menu and dialog style everywhere, with clear empty, loading and error states. Errors say what went wrong and offer Retry.
- Extensions and Settings are rebuilt: Add MCP server, Check health, Disable and Remove are easy to find and look like what they do.
- Add a machine from your Tailscale network in Settings, under your own name for it, and choose which machine a new seat starts on.
- Usage shows rings and sparklines, and the All time chart now reaches today.
- Cmd+K and Cmd+Shift+P both open the command palette.

## CLI 0.18.176 (2026-12-07)

- An idle orchestrator is woken when a seat reports a card's outcome or asks it a question. Before, a seat's final report could be filed as a plain acknowledgement, so an unattended run stalled until someone typed.
- The phone can start and stop a machine's seats with the Mac closed: `trantor relay` runs on that machine, picks up only the crew commands meant for it, and survives a reboot.
- Seats stop loading your personal Claude, Codex and opencode setup, so each seat call starts much smaller and seats no longer get your orchestrator instructions.
- A seat can no longer plant lessons in another project's prompts, and the phone never sends a crew command that any machine could pick up.
- GLM seats start and swap again: a flat-rate plan's models route without a price.
- A swap no longer hands the old seat's reassigned work to the new seat.
- Build and test runs share a per-machine limit, a disk cleaner prunes stale seat worktrees and test leftovers, and the git guard names the real reason when it can't confirm the policy with the hub.
- Lessons are scoped to their project and role, and finished cards are now credited to the attempt that did the work.
- After a reboot, each seat comes back into its own session.

## Trantor 2.1.70 (2026-12-06)

- The Overseer shows open verification gates with who opened them, how long they've stood and how to verify them. Coordinate and Hold send the verdict to the seats involved, and an escalation ledger lists notices that never reached anyone.
- If Settings makes landing click-only in Orchestrator or Mixed mode, the source control sidebar now offers Land there too, so there's always a way to land.
- A crew command from the phone that's meant for another machine is left for that machine instead of being run on this Mac.

## CLI 0.18.175 (2026-12-06)

- Swapping a seat that runs on another machine works. The swap there now signs with that machine's enrolled key, so the hub no longer turns it away as an unknown identity.
- A handoff talks to the project's own hub. Before, it went to the old local hub, so the Dashboard never listed it.
- Crew commands can name the machine they're for, and only that machine can pick them up.

## Trantor 2.1.69 (2026-12-06)

- Right-click a seat tab and the hover card gets out of the way, so it no longer covers the menu. The card opens below the tabs now and drops the Machine row, since the tab already says where the seat runs.
- A working seat's animation is easier to spot.
- The Dashboard says how long the duty seat has been down, counted from when it was last seen, instead of "under a minute" every time.

## CLI 0.18.174 (2026-12-06)

- Swapping a seat starts the replacement on the same machine as the seat it replaces. Before, swapping a seat on another machine could start the new one on this Mac.
- A seat whose model your account can't use ("Access to model denied") is reported as a model access problem, so it's clear what to change.
- When a phone sends a new push token, the hub drops that phone key's older tokens instead of sending to all of them.

## Trantor 2.1.68 (2026-12-06)

- Right-click a seat tab to stop it or swap its agent, or hover the tab for a quick stop button. No more hunting for the menu below the tabs.
- A seat that's working now shows it: its avatar animates, and the machine label no longer covers the animation.
- Stopping a seat on remotehost really stops it, and the notice says so. Before, it could report done while the seat kept running.
- Typing an address like example.com in the browser opens it over https, and text with spaces searches. A page that can't load shows why, with Retry, instead of a blank white page.

## CLI 0.18.173 (2026-12-06)

- `trantor down` stops a seat that runs on another machine over ssh and checks that it left, instead of quietly forgetting it while it kept running.
- The hub notices when the duty seat dies without being stopped. The Dashboard can now warn that duty has been dark and for how long. Stopping duty on purpose still raises nothing.

## Trantor 2.1.67 (2026-12-06)

- An MCP server that needs you to sign in now has a Sign in button. It opens the sign-in page in your browser and checks the server again when you're done.
- Health reads in plain words: OK, Needs sign-in, Failed, Not checked. The summary on the left says how many need sign-in and how many actually failed, instead of calling them all failing.
- Adding an MCP server splits the command you type into the program and its arguments, so `/bin/echo hello` works. Quoted arguments stay together.
- Sub-agent and helper tabs are the same size as seat tabs, with what they are and how long they've run shown underneath.

## CLI 0.18.171 (2026-12-06)

- `trantor extensions mcp login <name>` signs you in to an MCP server through Claude Code.
- `trantor extensions mcp add` keeps each argument separate, so commands with arguments start properly.

## Trantor 2.1.66 (2026-12-06)

- Browser history shows when you actually visited each page. It used to say "now" for everything.
- Sub-agent tabs show how long each one has been running, on the tab and in its pane.
- The Dashboard's machine list includes this Mac, the same as Agents > Machines.
- On a narrower window the bottom bar shrinks provider names to icons instead of cutting them off, and extra seat tabs fold into a "+N" menu.

## CLI 0.18.170 (2026-12-06)

- When a seat's turn ends with a leftover process still running, the runner keeps the last line the agent printed, including the line Kimi uses to resume its session. In 0.18.168 that line could be lost.
- The dispatcher's trial run counts its first usable comparisons, keeps tick counters, and previews a draft policy before you turn it on. Turning it on is still your call; the steps are in docs/reference/dispatcher.md.

## Trantor 2.1.65 (2026-12-06)

- Diffs open for seats on remotehost. Click a changed file in Branches and seats, or open a remote seat's Changes tab, and you see its diff against the base with the same colours as a local seat. If the machine can't be reached, it says so instead of calling the seat clean.
- The browser menu works: find in page, history, per-project settings, clearing site data, picking a user agent, and the Web Inspector, now in release builds too.
- Claude sub-agents the orchestrator starts show as tabs beside the seats, with how long they've run, and they say so when one fails.
- The Workspace dividers remember their sizes per project and per layout. Double-click a divider to reset it, or reset the whole layout from the menu. The middle never gets narrower than it can use.
- The title row leaves room for the window buttons, and on a narrower screen the policy line shortens so search still fits.
- The Dashboard's project filter counts the same projects as the Fleet tile.

## Trantor 2.1.64 (2026-12-06)

- Extensions is tidier. The Plugins page lists only plugins, the INSTALLED list on the left shows counts and only what needs your attention, and an MCP server that comes from a plugin says which one, like "slack · engineering".
- The browser tab fills its pane at its real size instead of shrinking a 1920 by 1080 page into it, and it remembers the pages you had open in each project. Zoom works like a normal browser, with Cmd plus, Cmd minus, Cmd 0 and pinch. Device sizes are still there when you want one.
- Seat tabs and the orchestrator card say which machine each one runs on, this Mac or remotehost.
- When the orchestrator runs a one-off helper, it shows up as a tab marked helper, with its live terminal, a Stop button, and a short summary when it finishes.
- The bottom bar says how old the usage numbers are, or what went wrong, when it can't refresh them.

## CLI 0.18.168 (2026-12-06)

- A seat's turn ends when its agent CLI exits, even if the agent left a background process running. Before, a leftover process could keep a seat stuck on "working" for hours on a card it had already finished.
- A contract sent to a seat that's busy with another turn waits quietly in its queue. You only hear about it if it's still waiting after an hour, or the seat goes quiet.
- `trantor helper run -- <command>` runs a one-off job in its own pane, so you can watch it in the app.
- `trantor retire` can now run on its own and close orchestrator panes nobody has used in a while, after saving a handoff. It's off until you set a threshold, for example `TRANTOR_PANE_RETIRE_HOURS=24`.
- `trantor extensions` gives every row its own id, even when several plugins ship a server with the same name.

## Trantor 2.1.63 (2026-12-06)

- Extensions shows what's actually installed. Agent tools (MCP), Skills and Plugins list everything your agents can use, across Claude Code, Codex, Kimi Code and opencode, including the plugins and skills your Claude account syncs to this Mac.
- Pick any MCP server, skill or plugin to see where it comes from, what it runs, and whether it's on. Check health tests every MCP server and tells you which ones need you to sign in.
- You can turn a plugin on or off, add an MCP server, and remove one, right from Extensions.
- Model providers lists every provider you have connected, the same ones as the bottom bar.
- The Dashboard lists a handoff as soon as it happens, and Agents > Machines includes this Mac.
- Usage > By agent counts each agent's own finished cards, instead of showing every card in the project.
- The Inbox, the Dashboard, the bell and the sidebar badge agree on what needs you. An answered or stale question no longer counts.
- Picking a seat on this Mac in Branches and seats shows that seat's worktree in the sidebar, says so plainly, and gives you one click back to your own checkout.
- With a big file tree open, the Recent commits and Branches and seats headers stay visible at the bottom of the sidebar.
- There's now a full user guide and an architecture reference in the repo, under docs/guide and docs/reference.

## CLI 0.18.167 (2026-12-06)

- New `trantor extensions` command lists the MCP servers, skills, plugins and marketplaces installed for every agent on the machine. It never prints a secret, only the names of the settings that hold one.
- `trantor extensions plugin enable`, `disable` and `install`, and `trantor extensions mcp add` and `remove`, change them through Claude Code's own commands.
- A handoff now always reaches the hub's log, and the handoff storm guard works again.
- A Kimi seat that runs out of its weekly quota now waits for the reset instead of retrying every 15 minutes. Kimi hid the real quota error behind a generic failure, so those retries showed up as wasted turns.

## Trantor 2.1.62 (2026-12-05)

- After an update the app tells you what changed, once, and you can read it again any time in Settings under About. The update banner has a What's new link, so you can read about a release before you install it.
- The app checks for updates when you come back to its window and every 30 minutes, so a new release no longer goes unseen for hours while the app sits in the background.
- The usage bar shows when your Claude limit actually resets. It used to say "13% used now" because it misread the reset time.
- The usage bar follows whichever Claude window is closest to its limit, and a window that has already reset drops off instead of showing "now".
- The Usage card leads with how much OpenRouter credit you have left, with lifetime spend and your key limit underneath.

## CLI 0.18.166 (2026-12-05)

- Claude reset times read correctly in the CLI too, so a past reset no longer shows as "now".
- Seats stop filling the board with cards named after the text of their prompts.

## CLI 0.18.165 and Trantor 2.1.61 (2026-12-05)

- Kimi usage stays readable on a Mac that isn't running Kimi Code. Trantor refreshes an expired Kimi login by itself, so the bottom bar no longer says "Kimi usage unread".
- In the app, a long name in the sidebar now shortens with an ellipsis instead of pushing its stats off the right edge.

## CLI 0.18.164 and Trantor 2.1.60 (2026-12-05)

- Saving the Trantor config can no longer leave a half written file behind for someone else to read.
- The app stops showing "hub unreachable" when it catches the config mid save. It tries again and keeps using the last hub it knew.

## Trantor 2.1.59 (2026-12-05)

- The app stops asking herdr about empty panes over and over. It used to send about fifteen failing calls every second and a half, and now it asks once and reuses the answer for a few seconds.

## Trantor 2.1.58 (2026-12-05)

- When a new version is out, a banner under the title row says so, with Update now and Later, and Settings gets a dot. Before, the only sign was a row inside Settings.
- The phone mirror reads every seat's state in one call instead of asking pane by pane.

## Trantor 2.1.57 (2026-12-05)

- A browser preview chip goes away once its server stops answering.
- The app reads seat states from herdr in one call per refresh. After a reboot it used to fail thousands of times on other projects' empty panes.

## CLI 0.18.163 (2026-12-05)

- Codex seats record their token usage again and pick up their own session when they resume. A newer Codex had changed how it names sessions and Trantor didn't recognize the new names.
- Two flaky checks in the release run are fixed.

## CLI 0.18.162 (2026-12-05)

- Claude seats record their token usage in the same detail as the other CLIs, so every seat now reports what it used.
- Trantor works out how fast each subscription's quota goes down from what its turns actually used, and only gives a rate once it has enough clean readings.
- When two balance readings disagree, the newest one wins, and reset times are kept whichever format the provider sends.

## CLI 0.18.161 (2026-12-05)

- The dispatcher's estimates count only real work turns and wait for at least five before trusting a number. It also says why a seat has no estimate yet.
- Codex seats record input, output and cached tokens separately.

## CLI 0.18.160 (2026-12-05)

- The dispatcher learns from turns recorded before it was switched on, and it lists every turn it leaves out and why.
- Each runner reports which version of the crew adapter it's running, and the hub keeps that across restarts.

## CLI 0.18.159 (2026-12-05)

- The dispatcher, still in shadow mode, builds its plan from what your seats have actually done instead of made up numbers, and records how its plan compares with what really happened every 30 minutes.
- After a reboot, the orchestrator comes back attached to the right session.
- `trantor herdr install` leaves a running herdr and its panes alone.
- The duty seat's launcher keeps its process record current on every start.
- Version 0.18.158 had the same changes but never published because its release run failed.

## CLI 0.18.157 (2026-12-04)

- The hub no longer reports itself busy about twice a minute. It saves each round of dispatcher evidence in one go and only logs a slowdown once while it lasts.
- The orchestrator no longer counts as a seat.
- A Kimi seat signed in with both an API key and a login keeps one identity, so it stops dropping out of the dispatcher's view.
- Version 0.18.156 had the same changes but never published because its release run failed.

## Trantor 2.1.56 (2026-12-04)

- Developer mode lets you stage single hunks.
- You can land a seat's work with one click, within what your git policy allows.
- Developer mode shows the branch's pull request and its checks.
- The chat stays where it is when you switch modes.

## CLI 0.18.155 (2026-12-04)

- Idle seats stay visible to the dispatcher instead of blinking out between check ins.
- The Mac's Claude seat reports the same machine name everywhere, so it matches its machine.
