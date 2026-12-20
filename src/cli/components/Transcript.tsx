import React from "react";
import { Static, useWindowSize } from "ink";
import type { Item } from "../transcript.ts";
import { MessageRow } from "./MessageRow.tsx";

/** Completed items only. <Static> renders each item once and never re-renders it. */
export function Transcript({ items, epoch }: { items: Item[]; epoch: number }) {
  const { columns } = useWindowSize();
  // Static is positioned absolutely, so without a width long lines would run past the edge.
  return <Static key={epoch} items={items} style={{ width: columns }}>{(item) => <MessageRow key={item.id} item={item} />}</Static>;
}
