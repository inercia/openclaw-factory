/** Dashboard prompt fields are shared across storage, Gateway and browser. */
export const PROMPT_TEMPLATE_KEYS = [
  "startWork",
  "unblock",
  "resumeWork",
  "discuss",
  "deliveryNudge",
  "wakeUp",
  "verification",
] as const;

export type PromptTemplateKey = (typeof PROMPT_TEMPLATE_KEYS)[number];

export const PROMPT_SETTING_KEYS = [...PROMPT_TEMPLATE_KEYS, "actions"] as const;

export type PromptSettingKey = (typeof PROMPT_SETTING_KEYS)[number];

export const DASHBOARD_PROMPT_CONFIG_KEYS = PROMPT_SETTING_KEYS.map(
  (key) => `custom.openclaw.dashboard.prompts.${key}` as const,
);

export function isDashboardPromptConfigKey(key: string): boolean {
  return (DASHBOARD_PROMPT_CONFIG_KEYS as readonly string[]).includes(key);
}
