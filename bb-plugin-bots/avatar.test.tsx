// @vitest-environment jsdom
import { renderToStaticMarkup } from "react-dom/server";
import { expect, test } from "vitest";
import { BotAvatar } from "../shared/bots/avatar";

const names = ["BB Configurator", "Bevy Game Dev", "Fulldex Contributor"];

test("the same bot keeps its mark at graph and sidebar sizes", () => {
  for (const name of names) {
    const graph = renderToStaticMarkup(<BotAvatar name={name} size="1rem" />);
    const tile = renderToStaticMarkup(<BotAvatar name={name} size={90} />);
    expect(graph).toContain('width="1rem" height="1rem"');
    expect(graph.replaceAll("1rem", "90")).toBe(tile);
  }
});

test("the active bots have distinct silhouettes and palettes", () => {
  const icons = names.map(name => {
    const element = document.createElement("div");
    element.innerHTML = renderToStaticMarkup(<BotAvatar name={name} />);
    return element.querySelector("svg")!;
  });
  expect(new Set(icons.map(svg => svg.querySelector("path")!.getAttribute("d"))).size).toBe(names.length);
  expect(new Set(icons.map(svg => svg.style.color)).size).toBe(names.length);
});

test("related names vary the paths and colors before rotation", () => {
  const shapes = new Set<string>();
  const colors = new Set<string>();
  for (let i = 0; i < 256; i++) {
    const name = `Bot ${i}`;
    const small = renderToStaticMarkup(<BotAvatar name={name} size={16} />);
    const large = renderToStaticMarkup(<BotAvatar name={name} size={90} />);
    expect(small.replace('width="16" height="16"', 'width="90" height="90"')).toBe(large);
    const element = document.createElement("div");
    element.innerHTML = small;
    const paths = Array.from(element.querySelectorAll("path"), path => path.getAttribute("d")!);
    for (const path of paths) {
      expect(path).not.toMatch(/NaN|Infinity/);
      for (const match of path.matchAll(/Q([^A-Za-z]+)/g)) {
        expect(match[1].trim().split(/\s+/)).toHaveLength(4);
      }
    }
    shapes.add(paths.join(""));
    colors.add(element.querySelector("svg")!.style.color);
  }
  expect(shapes.size).toBeGreaterThan(250);
  expect(colors.size).toBeGreaterThan(250);
});
