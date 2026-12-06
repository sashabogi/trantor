# Install Trantor

Trantor has two parts you install: the `trantor` CLI, which runs the hub, the crew and the agent wiring, and the desktop app, which is where you watch and steer it all. The app runs on Apple silicon Macs.

## What you need first

- **Node 18 or newer.** The CLI is an npm package.
- **At least one agent CLI you're already signed into.** Claude Code is the usual orchestrator. Codex, Kimi Code, GLM, DeepSeek, Qwen, OpenRouter and Inception can run as crew seats. Trantor uses the logins you already have and doesn't ask for new accounts.
- **herdr** (optional but recommended). It's the terminal backend the app uses for orchestrator and seat panes. The app's setup step offers to install it.

## 1. Install the CLI

```bash
npm install -g trantor
trantor setup
```

`trantor setup` installs the local hub as an always-on service, writes your config under `~/.agent-bus/`, wires your installed agent CLIs to Trantor's relay tools, and finishes with `trantor doctor`. Run `trantor doctor` again any time something looks off. `trantor doctor --fix` repairs what it can.

Then give Claude Code the Trantor plugin, so a Claude session can act as an orchestrator:

```bash
claude plugin marketplace add sashabogi/trantor
claude plugin install trantor
```

The plugin adds the `relay_*` tools, the `/trantor:*` skills (crew, handoff, research and others), and the hooks that register a session, keep its presence fresh and mirror its work onto the board.

## 2. Install the desktop app

The easiest way is from the CLI:

```bash
trantor app install
```

It downloads the newest release DMG and installs `Trantor.app` into `/Applications`. `trantor app status` compares the installed version with the latest release, and `trantor app update` installs a newer one and relaunches the app.

You can also download the DMG yourself. Each app release is a GitHub release named `app-v<version>` with a file like `Trantor_2.1.61_aarch64.dmg`. Open it and drag Trantor into Applications.

## 3. First launch

The first time the app opens, it walks you through up to five steps. Steps that are already satisfied are skipped.

1. **Check your setup.** Node, the `trantor` CLI and herdr, each with a status. A missing or outdated CLI or a missing herdr gets an Install button. You can skip this and come back later.
2. **Connect a provider.** One system login per provider. This is what your sessions and crews run on.
3. **Identity and hub.** Who this app signs as, and where its projects live.
4. **Autonomy.** How much Trantor does without asking on this machine. The same dials live in [Settings > Autonomy and permissions](screens/settings.md#autonomy-and-permissions).
5. **Start a project.** Create a repo or open one you already have. See [Start a project](workflows.md#start-a-project).

You can run the walkthrough again from **Settings > General > Show onboarding again**.

![Settings, General: projects folder, open code in, updates and onboarding](img/settings-general.jpg)

## Connecting to a shared hub

Out of the box the hub runs on your Mac and only listens on loopback. If you run a remote hub (for example on a server you reach over Tailscale), point a project at it:

```bash
trantor hub set <project> <url>
```

**Settings > Hub and machines** shows each hub the app talks to, whether it's reachable, and which projects it serves. `trantor hub list` prints the same routing from the CLI. Where the hub URL is stored is covered in the reference guide's [configuration page](../reference/config-files.md).

## Pair your phone

The companion app pairs from a QR code shown in **Settings > Phone**. See [The phone companion](phone.md).

## Updating

The app checks for a new release on its own and shows an update banner and an **Update** button on the left rail when one is out. **Settings > General > Updates** and **Settings > About** both have a **Check now** button. See [the update banner](window.md#the-update-banner) for what happens next.

Update the CLI with `npm install -g trantor` again. **Settings > About** lists each agent CLI's version against the range Trantor has verified, so you can tell when one has moved ahead.
