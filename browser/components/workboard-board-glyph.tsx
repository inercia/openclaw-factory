/** @jsxImportSource @solidjs/web */
import type { FactoryBoardSummary } from "../lib/workboard/types.ts";
import { AppearanceGlyph } from "./host-components.tsx";

export function FactoryBoardGlyph(props: {
  board: Pick<FactoryBoardSummary, "id" | "name" | "icon" | "color">;
  class?: string;
}) {
  return (
    <>
      {props.board.icon?.trim() || props.board.color?.trim() ? (
        <AppearanceGlyph
          icon={props.board.icon ?? null}
          color={props.board.color ?? null}
          fallback=""
          class={["factory-board-glyph", props.class]}
        />
      ) : null}
    </>
  );
}
