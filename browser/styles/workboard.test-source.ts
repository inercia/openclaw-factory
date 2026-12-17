import foundations from "./foundations.css?raw";
import controlsDialogs from "./controls-dialogs.css?raw";
import board from "./board.css?raw";
import card from "./card.css?raw";
import session from "./session.css?raw";
import cardMenus from "./card-menus.css?raw";
import details from "./details.css?raw";
import dialogs from "./dialogs.css?raw";
import scheduler from "./scheduler.css?raw";
import detailsMenus from "./details-menus.css?raw";
import responsiveSurfaces from "./responsive-surfaces.css?raw";
import boardList from "./board-list.css?raw";
import boardResponsive from "./board-responsive.css?raw";
import detailsOverrides from "./details-overrides.css?raw";
import settings from "./settings.css?raw";
import delivery from "./delivery.css?raw";

// This order must mirror browser/styles/workboard.css exactly.
export const workboardCss = [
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
  detailsOverrides,
  settings,
  delivery,
].join("\n");
