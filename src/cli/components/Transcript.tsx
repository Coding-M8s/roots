import React from "react";
import { Static } from "ink";
import type { Item } from "../transcript.ts";
import { MessageRow } from "./MessageRow.tsx";

/** Completed items only. <Static> renders each item once and never re-renders it. */
export function Transcript({ items, epoch }: { items: Item[]; epoch: number }) {
  return <Static key={epoch} items={items}>{(item) => <MessageRow key={item.id} item={item} />}</Static>;
}
