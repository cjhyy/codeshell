/**
 * Agent block — renders sub-agent activity with CC-style tree-line nesting.
 *
 * Running:
 *   ├─ Agent description · Nk tokens
 *   │  ⎿  Running tool…
 *
 * Completed:
 *   └─ Agent description · Done
 *      ⎿  completed
 */
import React from "react";
import { Box, Text } from "../../render/index.js";
import { Spinner } from "./Spinner.js";

interface AgentBlockStartProps {
  name?: string;
  /** Dispatched role (e.g. "general-purpose", "explorer"); shown as a dim
   *  [type] badge so you can see what kind of agent was launched. */
  agentType?: string;
  description: string;
  running?: boolean;
  isLast?: boolean;
}

export function AgentBlockStart({ name, agentType, description, running, isLast }: AgentBlockStartProps) {
  const treeChar = isLast ? "└─" : "├─";
  const continueLine = isLast ? "   " : "│  ";

  return (
    <Box flexDirection="column" marginLeft={1} marginTop={1}>
      <Box>
        <Text dim>{treeChar} </Text>
        {running ? (
          <>
            <Spinner label="" color="ansi:cyan" />
            <Text> </Text>
          </>
        ) : null}
        {name && <Text bold>{name + "  "}</Text>}
        {agentType && <Text color="ansi:cyan">[{agentType}] </Text>}
        <Text bold={!name} dim={!!name}>
          {description}
        </Text>
      </Box>
      {running && (
        <Box>
          <Text dim>{continueLine}⎿ </Text>
          <Text dim>Initializing…</Text>
        </Box>
      )}
    </Box>
  );
}

interface AgentBlockEndProps {
  name?: string;
  agentType?: string;
  description: string;
  text?: string;
  error?: string;
  isLast?: boolean;
}

export function AgentBlockEnd({ name, agentType, description, text, error, isLast }: AgentBlockEndProps) {
  const treeChar = isLast ? "└─" : "├─";
  const continueLine = isLast ? "   " : "│  ";
  const written = text && text.trim().length > 0 && (
    <Box>
      <Text dim>{continueLine}⎿ </Text>
      <Text>{text}</Text>
    </Box>
  );

  if (error) {
    return (
      <Box flexDirection="column" marginLeft={1}>
        <Box>
          <Text dim>{treeChar} </Text>
          {name && <Text color="ansi:red" bold>{name + "  "}</Text>}
          {agentType && <Text color="ansi:red" dim>[{agentType}] </Text>}
          <Text color="ansi:red" dim={!!name}>
            {description}
          </Text>
          <Text dim> · </Text>
          <Text color="ansi:red">Error</Text>
        </Box>
        <Box>
          <Text dim>{continueLine}⎿ </Text>
          <Text color="ansi:red">{error.slice(0, 80)}</Text>
        </Box>
        {written}
      </Box>
    );
  }

  return (
    <Box flexDirection="column" marginLeft={1}>
      <Box>
        <Text dim>{treeChar} </Text>
        {name && <Text bold>{name + "  "}</Text>}
        {agentType && <Text color="ansi:cyan">[{agentType}] </Text>}
        <Text dim={!!name}>{description}</Text>
        <Text dim> · </Text>
        <Text color="ansi:green">Done</Text>
      </Box>
      {written}
    </Box>
  );
}

/**
 * Tree line prefix for nested content under an agent.
 */
export function NestedPrefix({
  children,
  isLast,
}: {
  children: React.ReactNode;
  isLast?: boolean;
}) {
  const line = isLast ? "   " : "│  ";
  return (
    <Box marginLeft={1}>
      <Text dim>{line}</Text>
      <Box flexDirection="column" flexGrow={1}>
        {children}
      </Box>
    </Box>
  );
}
