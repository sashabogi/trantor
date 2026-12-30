# Graph

The Graph tab shows what a project is made of, in plain words. Each part is a card with its name and what it does. Lines show which part uses which.

## The first map

A project starts without a map. The page says how many files an agent reads to make one, about how many tokens that takes. You pick the plan there, each with its own number, and the page keeps your choice. **Make the map** starts it. It keeps going when you leave the page, and the page shows how far it is.

In a big project only the most used files are described. The page says how many before you start. The others are on the map with their name and say **Not described yet**. If some files or parts could not be described, **Try the missing ones again** stands beside the map.

The plan you pick reads the code, the README and the `docs` folder. Of data files it gets only their structure, of other notes only their length.

The map opens as soon as its parts are described. The stories under **What happens when** can take longer, and that place says so until they are ready.

Later only changed files are read again. The header says when the map was made and how many commits ago. **Update** brings it up to date. In a folder without git nobody can count commits, so **Update** is always there.

When the plan takes no more questions for a while, the page says when it goes on. A run that was cut off goes on from where it was.

## When it could not be made

If the plan isn't signed in on this Mac, the page says so. **Sign in** opens the plan's own sign-in in a window over the page. You can close that window while you finish in the browser: the page keeps **Show the window** and **Cancel**. When the sign-in ends, the page checks again and says whether the plan is signed in. You can also pick another plan. The plan you saved stays in the field while it is signed out.

When Settings says **No agent** for a project that has a map, **Update** asks for a plan first and starts once you chose one. That plan is then saved for the project.

When an update does not work, the map from before stays, with its date, with the reason above it and **Try again**. A first map that was cut off shows what is there so far. A map whose parts have no descriptions has the same button.

A project that isn't on this Mac shows the map made on the machine that has it.

## The parts

- Click a card to see what the part is, what it uses, who uses it and what changed in it.
- Open it to see its inner parts, or its files under plain names. A file opens in the Workspace, with a way back to the map. A commit and a question have the same way back.
- The buttons at the top right make the cards smaller or larger. The middle one fits the map to the window.
- A project with many parts opens with its main ones. A click shows the rest.

What isn't known is said in words, next to the part it belongs to.

## What happens when

Pick something people do with the project and walk through it step by step. The parts of each step light up on the map.

## What changed

The last days in plain words, with the touched parts marked. Click a change to see its commits and files.

## Find and ask

**Find a part or a file** looks in names, purposes and paths. The box at the bottom of the side panel sends a question to the project's own chat, and says which part you were looking at. If no orchestrator is running, the question waits over the chat until one does, also when you close the app. **Don't send** takes it back.

## Keys

Arrow keys move between cards. Enter picks one, and Enter again opens it. Escape goes one step back.

## Settings

**Settings, Graph** sets for each project, which plan names the parts.
