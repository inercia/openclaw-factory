/** Small, dependency-free contract for prompts sent to Factory agents. */

export interface MarkdownPromptSection {
  readonly heading: string;
  readonly lines: readonly string[];
}

/** Joins trusted presentation structure without transforming its supplied text. */
export function buildMarkdownPrompt(input: {
  readonly title: string;
  readonly sections: readonly MarkdownPromptSection[];
}): string {
  return [
    `# ${input.title}`,
    ...input.sections
      .filter((section) => section.lines.some((line) => line.length > 0))
      .flatMap((section) => [``, `## ${section.heading}`, ...section.lines]),
  ].join("\n");
}
