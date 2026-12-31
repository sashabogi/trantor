# Rent a graphics card for one job

`trantor rent` rents a machine with a fast graphics card at RunPod or Vast.ai, runs one command on it, brings the results back and switches it off. You pay the service by the second.

> **Never send private data there.** A rented machine is somebody else's computer. No photos, scans or 3D models of a real person's face, no customer or health data, no passwords or keys. Without `--send`, all files of the checkout that git doesn't ignore go there, so name only what the job needs.

## Where you can rent

`trantor rent providers` shows every service with what is left there, when that was read, and its cheapest card. In the app the same list is under Settings, Machines, "Where we can rent", also when nothing is rented.

| Service | Paid in | Balance | Who starts a machine |
|---|---|---|---|
| RunPod | dollars | read with its key | `trantor rent run` |
| Vast.ai | dollars | read with its key, each account | `trantor rent run --provider vast` |
| Higgsfield | credits | read with its `higgsfield` command after you signed in there, or entered by hand | a Claude session with the Higgsfield connector |
| Google Colab | compute units | entered by hand | you, in Colab |
| Cerebras | | | nobody: it answers language models and rents no machines |

The computer with the keys reads the balances every 15 minutes and before each start, and sends only the numbers to the hub. For that it must run the [machine heartbeat](add-a-machine.md). A balance older than an hour is shown with its age and is not called ready, and neither is one that could not be read again. "Needs money" means that no account has enough for one hour of the cheapest card.

Before every start two things are checked: the balance at the service and the project's limit. If one is too small, nothing is rented.

Enter a number by hand with `trantor rent balance colab 80`. Trantor never signs in to Google. Google's own `colab usage` command prints the number, too.

### Vast.ai

- **Keys.** `VAST_API_KEY`, or several accounts as `VAST_API_KEY_PRIMARY` and `VAST_API_KEY_SECONDARY`, stored like the RunPod key or in `~/.vast/credentials.env`. The active account pays if it has enough, otherwise the other one.
- **Whose computer.** Vast.ai is a marketplace, and most machines there belong to private people. Trantor takes only machines in data centers. `--any-host` allows the others, and it can't be combined with `--private`.
- **Traffic** costs extra, at most $0.02 per GB on the machines Trantor takes. It isn't in the costs shown.
- **Switching off.** Vast.ai can't end a machine at a set time, so the third way below doesn't exist there. The second needs the network, because the machine must delete itself. Keep the key on a second computer for the fourth.

### Higgsfield

Credits have no fixed price in dollars, so they have a limit of their own: `trantor rent limit my-project --credits 100`. The session asks first, then rents with its connector, then says that the machine is off:

```sh
trantor rent open --provider higgsfield --project my-project --card 123 --gpu L40S --max 30m
trantor rent close <id> --project my-project
trantor rent balance higgsfield 970
```

Trantor can't switch these machines off. Higgsfield stops one by itself after 10 minutes without work.

## Before the first job

1. Store your RunPod key on the computer that starts the jobs: `printf '%s' "$KEY" | trantor secrets set RUNPOD_API_KEY`. A key in `~/.runpod/credentials.env` works too. The key is never printed and never sent to the hub or to the rented machine.
2. Set how much a project may spend a day. Without a limit nothing is rented.

```sh
trantor rent limit my-project 5
trantor rent limit my-project 5 --hour 2
```

The owner of the hub or of the project sets the limit, in a terminal or in the app under Settings, Machines. A project's orchestrator can do it only with your yes, quoted in `--note`. `--hour` is the highest price an hour, $3 unless you set it. "A day" is the last 24 hours, so no calendar day can go over.

## Run a job

```sh
trantor rent run --project my-project --card 123 --gpu "RTX 5090" --max 55m \
  --send scenes/hair.blend --get out -- blender -b scenes/hair.blend -o //../out/ -f 1
```

- **`--max`** is the longest time from the order to the end, the start of the machine included. What it can cost must fit in what is left of the day, or the job is refused before anything is rented. The last minutes are kept for bringing the results back.
- **`--send`** and **`--get`** name files or folders in the project and can be repeated. Folders git ignores can be named too. `.env` files never travel.
- **`--provider`** is `runpod` or `vast`, RunPod unless you set it. **`--private`** takes only a machine in a data center.
- **`--image`** chooses the container image, for example one with Blender inside, so it isn't installed on paid time. The default is RunPod's PyTorch image with CUDA. **`--disk`** is in GB, 40 unless you set it.

`trantor rent list` shows the limit, the cost of each job, and everything running in your accounts. Machines that Trantor didn't start are marked, and Trantor never stops them. `trantor rent stop <id>` ends one from any folder: the id finds its project. `trantor rent stop --all` ends all of the project you are in, or of the one in `--project`. If nothing was found, it says where it looked and fails.

In the app, a rented machine stands first among your machines, with its time and cost. Click it to see the card it works for and when it goes off at the latest. **Switch off now** asks the computer that rented it to end it, which takes about a minute. If that computer is gone, another computer with the key ends it within a few minutes.

**May still cost** means that nobody saw the machine go: the computer that rented it fell silent, or a session didn't say that its machine is off. It stays in the app until a computer with the key confirms the end, or until you look at the service and press **I checked, it's off**. That button switches nothing off. It asks once, then writes down who looked and when. The machine stays under Settings, Machines for a day, and **It still runs** takes it back.

A machine that the money limit ended stays in the app for an hour and says so.

## How it is switched off

1. The command itself ends the machine when the job is done, fails, is stopped with Ctrl+C, or reaches `--max` or the money limit. It then asks the service whether the machine is gone, and says so if it can't confirm that.
2. The machine ends itself at `--max`, or when your computer has been silent for 5 minutes (asleep, crashed, no network). This needs neither a key nor the network.
3. RunPod stops it 3 minutes after `--max`, whatever happens. Vast.ai has nothing like that.
4. Every computer that has the key and runs the [machine heartbeat](add-a-machine.md) looks every two minutes and ends machines that are over their time or have lost their owner. For this, store the key on a second computer that is always on.

The costs shown are the price multiplied by the time, storage included. The bill of the service decides.
