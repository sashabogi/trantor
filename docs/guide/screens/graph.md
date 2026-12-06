# Graph

The Graph tab draws a project's code as a map: which files import which. It opens collapsed, with one card per top-level folder and the number of files in it, joined by their dependency lines. Click a folder card to expand it in place and click a file to open it.

![The Graph tab on the trantor project](../img/graph.jpg)

## Choosing what to map

The row of tabs above the map picks the scope: **project** is your main checkout, and each `seat/<name>` tab is that seat's branch. Use a seat tab to see what a seat's work touches before it lands.

## Lenses

The first group of buttons colours the same cards in different ways:

- **clusters**: groups that belong together.
- **activity**: what changed recently.
- **cycles**: files that import each other in a loop.
- **unread**: code the crew wrote that no person has looked at yet. A file counts as read once someone opens it. The header shows how many are unread.
- **hotspots**: files that are both complex and change often. The header names the hottest one with its complexity and churn.
- **Who**: which agent touched which files. Click an agent in the legend to show only its files, and click again to clear.

## Layouts

- **flow**: the default left to right dependency layout.
- **districts**: every file shown at once as blocks filling the pane, grouped by folder.

The header line counts files, edges, clusters, cycles and external imports. **refresh** rebuilds the graph from disk.

The layout is the same every time for the same code, and cards can't be dragged.
