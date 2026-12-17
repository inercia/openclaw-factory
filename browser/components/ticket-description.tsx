/** @jsxImportSource @solidjs/web */
import { createEffect } from "solid-js";
import { renderDescription } from "../lib/description.ts";

export function TicketDescription(props: { source: string }) {
  let container: HTMLDivElement | undefined;
  createEffect(() => props.source, (source) => {
    if (container) renderDescription(container, source);
  });
  return <div class="factory-detail__text factory-description" ref={(node) => { container = node; }} />;
}
