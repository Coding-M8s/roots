import React from "react";
import { Box, Text, useInput } from "ink";
import { useShortcuts } from "../keyBindings.ts";
import { theme } from "../theme.ts";

/** Explicit yes/no. Anything but "y" declines. */
export function ConfirmPrompt({ message, onAnswer, isActive = true }: { message: string; onAnswer: (yes: boolean) => void; isActive?: boolean }) {
  const shortcuts = useShortcuts("confirm");
  useInput((input, key) => {
    const action = shortcuts.action(input, key);
    if (action === "accept") onAnswer(true);
    else if (action === "close") onAnswer(false);
  }, { isActive });
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={theme().warn}>{message}</Text>
      <Text dimColor>y to confirm · n/esc to cancel</Text>
    </Box>
  );
}
