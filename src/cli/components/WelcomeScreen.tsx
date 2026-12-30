import React from "react";
import { Box, Text, useWindowSize } from "ink";
import { FALLBACK_ART } from "../branding.ts";
import { theme } from "../theme.ts";
import { billingLabel, cwdName } from "../format.ts";
import type { BannerInfo } from "../transcript.ts";
import pkg from "../../../package.json";

/** Wordmark + branding. The art is a fallback, NOT the approved Roots artwork (see assets/branding/README.md). */
export function RootsBranding({ art = true }: { art?: boolean }) {
  return (
    <Box flexDirection="column" marginRight={2} flexShrink={0}>
      {art
        ? FALLBACK_ART.map((l, i) => <Text key={i} color={theme()[l.color]}>{l.text}</Text>)
        : <Text color={theme().leaf} bold>Roots</Text>}
    </Box>
  );
}

export function WelcomeScreen({ info }: { info: BannerInfo }) {
  const { columns } = useWindowSize();
  const wide = columns >= 56 && !info.imagePrinted;
  if (info.compact) {
    return (
      <Box>
        <Text color={theme().leaf} bold>Roots</Text>
        <Text dimColor> · {info.agent} · {info.model} · {cwdName(info.cwd)} · /help for commands</Text>
      </Box>
    );
  }
  return (
    <Box marginBottom={1}>
      {wide && <RootsBranding />}
      <Box flexDirection="column" flexGrow={1} flexShrink={1} flexBasis={0}>
        <Text>
          <Text color={theme().leaf} bold>Roots</Text>
          <Text dimColor> v{pkg.version}{info.resumed ? " · resumed session" : ""}</Text>
        </Text>
        <Text color={theme().accent} wrap="truncate-middle">{info.cwd}</Text>
        <Text>
          <Text>{info.agent}</Text>
          <Text dimColor> · model </Text>
          <Text>{info.model}</Text>
        </Text>
        {info.auth ? <Text dimColor wrap="truncate-end">{billingLabel(info.billing)} {info.auth}</Text> : null}
        <Text dimColor>/help for commands · /agent to switch{info.auth.startsWith("ready") ? "" : " · roots setup to connect"}</Text>
      </Box>
    </Box>
  );
}
