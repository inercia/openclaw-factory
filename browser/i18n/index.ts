import { factoryLocale } from "../host.ts";
import { messages } from "./locales.ts";

type TranslationMap = { readonly [key: string]: string | TranslationMap };

function lookup(localeMessages: TranslationMap | undefined, key: string): unknown {
  let value: string | TranslationMap | undefined = localeMessages;
  for (const part of key.split(".")) {
    value = value && typeof value === "object" ? value[part] : undefined;
  }
  return value;
}

export function t(key: string, params?: Record<string, string>): string {
  const value = lookup(messages(factoryLocale()), key) ?? lookup(messages("en"), key);
  return typeof value === "string"
    ? value.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? `{${name}}`)
    : key;
}
