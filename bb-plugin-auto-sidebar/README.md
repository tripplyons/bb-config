# Auto Sidebar

A bb plugin that replaces the sidebar thread list with three automatically managed sections—**Working**, **Active**, and **Archived**—with no manual folders, custom sections, or pinned sections.

- **Working**: threads that are currently running (active/starting/stopping/provisioning, background agents/commands/workflows, plan mode, or a running plugin row status) or waiting (pending interaction, queued message waiting to send, pending start, or waiting for host).
- **Active**: non-archived threads that are not running or waiting (including finished unread or errored threads), sorted newest-updated first.
- **Archived**: archived threads sorted newest-archived first, collapsed by default. The plugin loads every archived page in the background so the header shows the exact count; it shows `…` until the last page arrives. The list shows 50 top-level threads at a time, with a **Show more** button. Archived rows have no archive icon; like other rows, they show a status icon only when the thread has a status, such as unread.
- **Child nesting**: child threads nest indented under their parent within the same lifecycle, with tree connector lines in the left gutter: a trunk drops from the parent's chevron and curves into each child. Indent stops after 4 levels; deeper threads stay at that indent on the same trunk. If any descendant is working, the root tree appears in **Working**.
- **Previews**: each non-archived row shows the thread's latest assistant reply or thinking under its title, cut to 3 lines, with each reasoning heading on its own line. Working threads refresh every 3 seconds. The code is in `../shared/thread-preview/`, shared with the Thread Graph plugin.
- **Row actions**: hover **Archive/Unarchive** and **More actions**, right-click context menu, inline rename, drag-to-split, and bb keyboard shortcut targets.

The [Bots plugin](../bb-plugin-bots/README.md) uses this same list with a Bots section above the threads. Select **Bots and threads** in Appearance for that layout. Rebuild both plugins after you edit the shared list.

## Files

- `app.tsx`: registers the `experimental_threadList` slot (`auto-sidebar`).
- `../shared/auto-sidebar/thread-list.tsx`: sidebar component, section collapsing/reveal state, pagination, and thread rows.
- `../shared/auto-sidebar/sidebar-logic.ts`: pure thread grouping, parent/child tree building, reveal resolution, and persisted state validation.
- `server.ts`: minimal backend entry required by bb.
- `sidebar-logic.test.ts` and `app.test.tsx`: unit and component tests.
- `vitest.config.ts`: dedupes React and the SDK, so tests load one copy of each when they import `../shared`.

## Build and install

```sh
npm install
bb plugin build .
bb plugin install . --yes
```

After editing a source file, run `bb plugin build . && bb plugin reload auto-sidebar`.
