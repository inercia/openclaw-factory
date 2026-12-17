# Factory translations

## Public ownership

| Path | Ownership | Editing policy |
| --- | --- | --- |
| `locales/en.ts` | Authored source | Author English plugin copy here. |
| `locales/translated.json` | Authored public catalog | Commit reviewed translations here. Preserve existing entries unless the translation is intentionally corrected. |
| `.i18n/` | Disposable local state | Ignore it. Locale Refresh or another batch tool may recreate it; never hand-edit, review, or commit it. |
| `dist/control-ui/**` | Generated build assets | Rebuild with `node scripts/build-ui.mjs`; never hand-edit or commit it. |

`locales/en.ts` owns the browser plugin's English text. `locales/translated.json`
is an authored source catalog, including translations retained from the earlier
Control UI and subsequent plugin edits. Missing translations fall back to English.
English is included in the initial view bundle. The translated catalog loads on
the first non-English locale; the view uses English until that request settles.

The browser locale test requires complete Spanish coverage of the current
English catalog and validates interpolation placeholders for every authored
translation in every locale. Other locales may intentionally fall back to
English. Historical keys may remain in the catalog, but do not delete or
recreate existing authored translations merely to match a generated source
snapshot.

Translation memory and workflow metadata are not a durable source of truth. They
can contain English fallbacks, stale hashes, duplicate records, and incomplete
locale work. The catalog must never be reconstructed from `.i18n/` alone.

## Updating translations

1. Add or change English text in `locales/en.ts`.
2. Review and edit the corresponding values directly in `translated.json` for
   each locale being changed. Unchanged values and historical keys must stay
   intact. A batch tool may propose values locally, but a contributor must review
   the resulting catalog; copying its cache is not review.
3. Keep placeholders identical to the English value. Missing locale entries are
   allowed at runtime because the loader falls back to English. The repository's
   locale test requires complete Spanish coverage and rejects mismatched
   placeholders in every authored locale entry.
4. Run the focused browser locale test and the browser suite, then build the UI
   twice and confirm the generated revision is unchanged:

   ```sh
   npx vitest run --config ./vitest.browser.config.ts browser/i18n/index.test.ts
   npm run test:browser
   node scripts/build-ui.mjs
   node scripts/build-ui.mjs
   ```

5. Commit only authored source changes. Leave `.i18n/` and `dist/` out of the
   change. If an upstream sync reintroduces files under `.i18n/`, classify them as
   generated-only and retain the removal in the provenance ledger.

Keys shared with the upstream Control UI must keep identical English text.
Factory-only keys remain in this plugin catalog rather than the host's locale
catalog.
