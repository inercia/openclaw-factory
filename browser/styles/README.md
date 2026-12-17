# Factory styles

`workboard.css` is the production entry imported by `browser/index.ts`. It must
remain a cascade-ordered list of CSS imports rather than an independently
maintained stylesheet.

## Import order

1. `foundations.css` — shell, heading, toolbar foundations and shared primitives.
2. `controls-dialogs.css` — search, filters, drafts and board-draft controls.
3. `board.css` — board viewport, columns and board-level layout.
4. `card.css` — card surface and content.
5. `session.css` — shared session badges and status surfaces.
6. `card-menus.css` — card contextual menus and actions.
7. `details.css` — ticket detail drawer, properties, activity and relations.
8. `dialogs.css` — cleanup and recovery dialog surfaces.
9. `scheduler.css` — run and scheduler action surfaces.
10. `details-menus.css` — detail menus and their late cascade overrides.
11. `responsive-surfaces.css` — compact controls, selection and responsive menus.
12. `board-list.css` — list-mode board presentation.
13. `board-responsive.css` — board pagination and narrow-viewport overrides.
14. `details-overrides.css` — late detail focus and description overrides.
15. `settings.css` — dashboard settings and prompt surfaces.
16. `delivery.css` — repository, delivery and completion surfaces.

Keep the entry order when adding or moving rules. The order preserves cascade and
responsive override behavior from the former monolithic stylesheet. Prefer
placing new rules in the file for the relevant stable feature domain, but add a
late, narrowly named override file only when preserving an existing cascade is
more important than source locality.

`workboard.test-source.ts` assembles the same source fragments for raw CSS
structural tests. Do not edit generated hashed assets under `dist/`; rebuild them
with `node scripts/build-ui.mjs`.
