// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { Bot } from "./conversation";

vi.mock("@get-bb/plugin-sdk/app", () => ({
  useRpc: () => ({}),
  useBbNavigate: () => ({}),
  experimental_Icon: () => null,
  experimental_FollowUpComposer: () => null,
  experimental_useRpcQuery: ({ input: { botId } }: { input: { botId: string } }) => ({
    data: {
      name: "Same name", checkout: "/test", archivedAt: null, threads: [],
      board: { run: { botId, botThreadId: "thread-" + botId }, nodes: [] },
      bot: {}, outline: { pending: [] },
    },
  }),
}));
vi.mock("./feed", () => ({ Feed: () => null }));
vi.mock("./outline-panel", () => ({ Outline: () => null }));
vi.mock("./profile", () => ({ Settings: () => null }));
vi.mock("./questions", () => ({ Decisions: () => null }));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it("restores Outline per bot across keyed remounts and remembers an explicit close", () => {
  const view = render(<Bot key="a" botId="a"/>);
  const visit = (id: string) => view.rerender(<Bot key={id} botId={id}/>);
  const panel = () => screen.queryByRole("complementary");
  expect(panel()).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  visit("b");
  expect(panel()).toBeNull();
  visit("a");
  expect(screen.getByRole("complementary", { name: "Outline" })).toBeTruthy();
  fireEvent.click(screen.getByLabelText("Close panel"));
  visit("b");
  expect(panel()).toBeNull();
  visit("a");
  expect(panel()).toBeNull();
});

it("does not restore Settings or the Outline it replaced", () => {
  const view = render(<Bot botId="a"/>);
  fireEvent.click(screen.getByRole("button", { name: "Outline" }));
  fireEvent.click(screen.getByRole("button", { name: "Settings" }));
  expect(screen.getByRole("complementary", { name: "Settings" })).toBeTruthy();
  view.unmount();
  render(<Bot botId="a"/>);
  expect(screen.queryByRole("complementary")).toBeNull();
});
