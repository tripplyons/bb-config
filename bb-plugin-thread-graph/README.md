# Thread Graph

A bb plugin that draws every active thread as a force-directed graph.

- Each thread is a card. A child thread links to its parent.
- Bots show the same avatar and job title as in chat. The status indicator still shows when a bot is working or needs input.
- A child thread shows only while it works: a turn or background agent runs, or it waits on you. An idle child stays only when a working thread descends from it.
- Each subagent still running in a thread is a card with a robot icon, linked to that thread. Clicking it opens the thread.
- A card shows the thread's latest assistant message or thinking. Tool calls never appear.
- The graph shows threads from every project. Archived and hidden threads stay off it.
- Drag to pan, scroll to zoom. The view fits the whole graph each time the page opens.
- The sliders button in the title bar sets the layout forces. They persist in localStorage.
- Cmd+G (Ctrl+G off Mac) opens the graph, or goes back to the page you came from.

## Files

- `app.tsx`: the Graph page, its title-bar control and the Cmd+G command.
- `graph.tsx`: the cards, pan, zoom and fit.
- `graph-logic.ts`: graph building and the force simulation.
- `graph-store.ts`: the layout forces and the settings panel state.
- `../shared/thread-preview/`: reads each thread's timeline for the card preview and running subagents, and turns the markdown into preview text. The auto sidebar uses the same code.
- `server.ts`: an empty backend; bb requires one.

## Build and install

```
npm install
bb plugin build .
bb plugin install .
```

After you edit a source file, run `bb plugin build . && bb plugin reload thread-graph`.
