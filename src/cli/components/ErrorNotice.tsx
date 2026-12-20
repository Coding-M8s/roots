import React from "react";
import { Text } from "ink";
import { theme } from "../theme.ts";

export function ErrorNotice({ message }: { message: string }) {
  return <Text color={theme().error}>✗ {message}</Text>;
}
