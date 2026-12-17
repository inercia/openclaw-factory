import { describe, expect, it } from "vitest";

import entry from "./workboard.css?raw";
import board from "./board.css?raw";
import boardList from "./board-list.css?raw";
import boardResponsive from "./board-responsive.css?raw";
import card from "./card.css?raw";
import session from "./session.css?raw";
import cardMenus from "./card-menus.css?raw";
import controlsDialogs from "./controls-dialogs.css?raw";
import delivery from "./delivery.css?raw";
import detailsMenus from "./details-menus.css?raw";
import detailsOverrides from "./details-overrides.css?raw";
import details from "./details.css?raw";
import dialogs from "./dialogs.css?raw";
import foundations from "./foundations.css?raw";
import graph from "./graph.css?raw";
import responsiveSurfaces from "./responsive-surfaces.css?raw";
import scheduler from "./scheduler.css?raw";
import settings from "./settings.css?raw";

const fragments = [
  foundations,
  controlsDialogs,
  board,
  card,
  session,
  cardMenus,
  details,
  dialogs,
  scheduler,
  detailsMenus,
  responsiveSurfaces,
  boardList,
  boardResponsive,
  graph,
  detailsOverrides,
  settings,
  delivery,
];

describe("Factory stylesheet composition", () => {
  it("keeps the production entry explicit and free of declarations", () => {
    expect(entry.match(/@import\s/g)).toHaveLength(fragments.length);
    expect(entry).not.toMatch(/\{\s*[\w-]+\s*:/);
    expect(entry.trimEnd().split("\n")).toHaveLength(24);
  });

  it("documents the fragment order at the cascade entry", () => {
    const names = [...entry.matchAll(/@import "\.\/(.+)\.css";/g)].map((match) => match[1]);
    expect(names).toEqual([
      "foundations",
      "controls-dialogs",
      "board",
      "card",
      "session",
      "card-menus",
      "details",
      "dialogs",
      "scheduler",
      "details-menus",
      "responsive-surfaces",
      "board-list",
      "board-responsive",
      "graph",
      "details-overrides",
      "settings",
      "delivery",
    ]);
  });

  it("keeps discoverable feature fragments below the former monolith size", () => {
    expect(fragments.every((fragment) => fragment.split("\n").length < 2_000)).toBe(true);
  });

  it("keeps delivery requirement controls beside their labels", () => {
    expect(delivery).toMatch(
      /\.factory-requirement\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:/s,
    );
    expect(delivery).toMatch(
      /\.factory-requirement > \.settings-input\.factory-requirement__select\s*\{[^}]*width:\s*100%;/s,
    );
    expect(delivery).toMatch(
      /\.factory-requirement__effective\s*\{[^}]*grid-column:\s*1 \/ -1;/s,
    );
  });

  it("keeps graph keyboard focus visible and honors reduced motion", () => {
    expect(graph).toMatch(/\.factory-graph-card--active:focus-visible\s*\{[^}]*outline:/s);
    expect(graph).toMatch(
      /\.factory-graph-card__title\s*\{[^}]*height:\s*2\.6em;[^}]*-webkit-line-clamp:\s*2;[^}]*overflow-wrap:\s*anywhere;/s,
    );
    expect(graph).toMatch(/\.factory-graph__ticket-link\s*\{[^}]*height:\s*156px;/s);
    expect(graph).not.toMatch(/\.factory-graph-card__notices\s*\{[^}]*position:\s*absolute;/s);
    expect(graph).toMatch(/@media \(prefers-reduced-motion: reduce\)/);
    expect(graph).toMatch(/\.factory-graph__surface\s*\{[^}]*touch-action:\s*none;/s);
  });
});
