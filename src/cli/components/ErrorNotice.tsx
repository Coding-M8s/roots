import React from "react";
import { Text } from "ink";

export function ErrorNotice({ message }: { message: string }) {
  return <Text color="red">✗ {message}</Text>;
}
