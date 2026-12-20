import React from "react";
import { Box, Text, useInput } from "ink";
import { theme } from "../theme.ts";

/** Explicit yes/no. Anything but "y" declines. */
export function ConfirmPrompt({ message, onAnswer, isActive = true }: { message: string; onAnswer: (yes: boolean) => void; isActive?: boolean }) {
  useInput((input, key) => {
    if (input === "y" || input === "Y") onAnswer(true);
    else if (key.escape || input === "n" || input === "N" || key.return || (key.ctrl && input === "c")) onAnswer(false);
  }, { isActive });
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme().warn}>{message}</Text>
      <Text dimColor>y to confirm · n/esc to cancel</Text>
    </Box>
  );
}
