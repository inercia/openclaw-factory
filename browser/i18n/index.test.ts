import { expect, it } from "vitest";
import { factoryTestHost } from "../test/host.setup.ts";
import en from "./locales/en.ts";
import translated from "./locales/translated.json";
import { t } from "./index.ts";
import { loadMessages } from "./locales.ts";

it("uses the host locale for migrated Factory translations", async () => {
  Object.assign(factoryTestHost().host, { locale: "zh-CN" });
  await loadMessages("zh-CN");
  expect(t("factory.widget.boardLabel")).toBe("Factory 看板");
  expect(t("factory.widget.cardCount", { count: "3" })).toBe("3 张卡片");
});

it("localizes the session cleanup copy when the locale provides it", async () => {
  Object.assign(factoryTestHost().host, { locale: "es" });
  await loadMessages("es");
  expect(t("factory.deliveryRequestVerification")).toBe("Comprobar");
  expect(t("factory.ticketAction.start")).toBe("Iniciar");
  expect(t("factory.startWork")).toBe("Iniciar trabajo");
  expect(t("factory.unarchiveCard")).toBe("Restaurar desde archivo");
  expect(t("factory.ticketAction.publish")).toBe("Publicar");
  expect(t("factory.ticketActionFull.openReviewerSession")).toBe("Abrir sesión del revisor");
  expect(t("factory.ticketActionFull.closePullRequest")).toBe("Cerrar solicitud de incorporación");
  expect(t("factory.cleanupSessions")).toBe("Limpiar sesiones antiguas");
  expect(
    t("factory.sessionsCleanupCounts", { delete: "1", archive: "2", skip: "3" }),
  ).toBe("1 para eliminar · 2 para archivar · 3 para omitir.");
  expect(t("factory.deleteCompletedSessions")).toBe(
    "Eliminar también las sesiones asociadas",
  );
  expect(
    t("factory.deleteCompletedSessionsCount", { linked: "2", total: "5" }),
  ).toBe("2 de 5 tickets tienen una sesión vinculada.");
  expect(
    t("factory.deleteCompletedSessionsOutcome", {
      deleted: "2",
      skipped: "1",
      failed: "0",
    }),
  ).toBe("Sesiones: 2 eliminadas · 1 omitidas · 0 fallidas.");
});

it("falls back to English for an untranslated locale", () => {
  Object.assign(factoryTestHost().host, { locale: "unsupported-locale" });
  expect(t("factory.newCard")).toBe("New ticket");
  // The new cleanup copy is localized through the same catalog and falls back
  // to English while a locale has no translation yet.
  expect(t("factory.cleanupSessions")).toBe("Cleanup old sessions");
  expect(
    t("factory.sessionsCleanupCounts", { delete: "1", archive: "2", skip: "3" }),
  ).toBe("1 to delete · 2 to archive · 3 to skip.");
  expect(t("factory.deleteCompletedSessions")).toBe(
    "Also delete associated sessions",
  );
  expect(
    t("factory.deleteCompletedSessionsCount", { linked: "2", total: "5" }),
  ).toBe("2 of 5 tickets have a linked session.");
});

function flattenCatalog(
  value: Record<string, unknown>,
  prefix = "",
  out = new Map<string, string>(),
): Map<string, string> {
  for (const [name, nested] of Object.entries(value)) {
    const key = prefix ? `${prefix}.${name}` : name;
    if (typeof nested === "string") {
      out.set(key, nested);
    } else if (nested && typeof nested === "object") {
      flattenCatalog(nested as Record<string, unknown>, key, out);
    }
  }
  return out;
}

function placeholders(text: string): string[] {
  return [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

it("keeps the Spanish catalog complete and validates authored placeholders", () => {
  const english = flattenCatalog(en);
  const catalogs = Object.entries(
    translated as unknown as Record<string, Record<string, unknown>>,
  );
  const spanish = flattenCatalog(
    (translated as unknown as Record<string, Record<string, unknown>>).es!,
  );
  const missingSpanish = [...english.keys()]
    .filter((key) => !spanish.has(key))
    .map((key) => `es: missing ${key}`);
  const failures = catalogs.flatMap(([locale, localeCatalog]) => {
    const messages = flattenCatalog(localeCatalog);
    const placeholderMismatch = [...english].flatMap(([key, text]) => {
      const translation = messages.get(key);
      if (translation === undefined) return [];
      const expected = placeholders(text).join(",");
      const actual = placeholders(translation).join(",");
      return expected === actual
        ? []
        : [`${locale}: ${key}: {${expected}} -> {${actual}}`];
    });
    return placeholderMismatch;
  });
  expect([...missingSpanish, ...failures]).toEqual([]);
});
