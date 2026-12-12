import {
  definePluginApp,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { useEffect } from "react";
import { Bot } from "./conversation";
import { BoardTab, TAB_ID, useBoard } from "./details";
import { NewBot } from "./profile";
import { AllBots, ThreadList, chat as path, useBots } from "./sidebar";
import { Button, Problem } from "./ui";
import "./app.css";

const validDraft = (id?: string) => !!id && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
function Home() {
  const { data, error, refetch } = useBots();
  const nav = useBbNavigate();
  const active = data?.filter(c => c.archivedAt === null);
  const first = active?.find(c => c.needs > 0) ?? active?.[0];
  useEffect(() => {
    if (data) nav.toPluginPanel(path, { subPath: first?.id ?? (data.length ? "all/archived" : "new"), replace: true });
  }, [data, first?.id, nav]);
  return error ? <Problem message={error.message} retry={refetch}/> : <p className="bots-empty" role="status">Opening Bots…</p>;
}

function Page({ subPath }: { subPath: string }) {
  const [id = "", segment, ...rest] = subPath.split("/");
  const nav = useBbNavigate();
  return <div className="bots-page">
    {!subPath ? <Home/> :
      !rest.length && id === "all" && (!segment || segment === "archived") ?
        <AllBots tab={segment === "archived" ? "archived" : "active"}/> :
      !rest.length && id === "new" && (!segment || validDraft(segment)) ? <NewBot key={subPath} draftId={segment}/> :
      !rest.length && /^c[1-9]\d*$/.test(id) && (!segment || /^r[1-9]\d*$/.test(segment)) ?
        <Bot key={id} botId={id}/> :
        <div className="bots-empty">Unknown bot.
          <Button onClick={() => nav.toPluginPanel(path)}>Back to Bots</Button>
        </div>}
  </div>;
}

export default definePluginApp(app => {
  app.slots.experimental_threadList({
    id: "threads",
    title: "Bots and threads",
    description: "Bots above Auto Sidebar's Working, Active, and Archived sections.",
    component: ThreadList,
  });
  app.slots.navPanel({
    id: path, title: "Bots", icon: "Bot", path, component: Page,
    experimental_useBadge() {
      const count = useBots().data?.reduce((n, c) => n + (c.archivedAt === null ? c.needs : 0), 0);
      return count ? {count, tone: "warning", label: `${count} open ${count === 1 ? "decision" : "decisions"}`} : null;
    },
    experimental_usePageTitle({ subPath }) {
      const cards = useBots().data;
      if (subPath === "all") return { title: "All bots", windowTitle: "All bots · Bots" };
      if (subPath === "all/archived") return { title: "Archived bots", windowTitle: "Archived bots · Bots" };
      const id = subPath.split("/")[0];
      const card = cards?.find(c => c.id === id);
      return card ? { title: card.name, windowTitle: `${card.name} · Bots` } : null;
    },
  });
  app.slots.messageDirective({
    id: "bots",
    component: function SetupLink({ attributes, source }) {
      const nav = useBbNavigate();
      const draft = attributes.draft;
      if (!validDraft(draft)) return <code>{source}</code>;
      return <Button className="bots-primary" icon="Bot" onClick={() => nav.toPluginPanel(path, { subPath: `new/${draft}` })}>Set up Bots</Button>;
    },
  });
  app.slots.experimental_tab({
    id: TAB_ID, title: "Board", icon: "Network", tooltip: "Crew activity",
    context: { kind: "thread" }, availability: "fixed", layout: "flush",
    useVisible: ({ threadId }) => Boolean(useBoard(threadId).data),
    component: BoardTab,
  });
});
