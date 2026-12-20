import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { renderMarkdown } from "../markdown.ts";
import { recolor, theme } from "../theme.ts";
import type { Item } from "../transcript.ts";
import { WelcomeScreen } from "./WelcomeScreen.tsx";

export function MessageRow({ item }: { item: Item }) {
  const { columns } = useWindowSize();
  switch (item.kind) {
    case "banner": return <WelcomeScreen info={item.info} />;
    case "user":
      return <Box marginTop={1}><Text dimColor>{"> "}</Text><Box flexShrink={1}><Text dimColor>{item.text}</Text></Box></Box>;
    case "tool": return <Text dimColor>  {item.text}</Text>;
    case "handoff": return <Text dimColor>{item.text}</Text>;
    case "notice":
      return <Text color={item.tone === "error" ? theme().error : undefined} dimColor={item.tone === "dim"}>{item.text}</Text>;
    case "assistant": {
      const md = item.text.trim() ? renderMarkdown(item.text, Math.max(20, columns - 2)) : "";
      const tag = item.status === "interrupted" ? "(interrupted)" : item.status === "error" ? "(error)" : "";
      return (
        <Box flexDirection="column" marginTop={1}>
          {item.agentLabel && <Text dimColor bold>{item.agentLabel}</Text>}
          <Box>
            <Text color={theme().leaf}>{"⏺ "}</Text>
            <Box flexDirection="column" flexShrink={1}>
              {md ? <Text>{recolor(md)}</Text> : null}
              {tag ? <Text dimColor>{tag}</Text> : null}
            </Box>
          </Box>
        </Box>
      );
    }
  }
}
