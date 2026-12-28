const FIRST_LINE = "Check that my skills, subagents and MCP servers work on this cloud machine.";

/** The message of a new cloud thread that finds what the setup commands still have to install. */
export const TOOL_CHECK_PROMPT = `${FIRST_LINE}

This is a fresh VM. My files came from my own computer, so a skill can be here while a program it needs is not. Find what is missing. Do not carry out the skills themselves.

1. List every skill, subagent and MCP server that you have, mine and the project's. Besides what you were told about, look in \`~/.claude/skills\`, \`~/.claude/agents\`, \`~/.agents/skills\`, \`~/.codex/agents\` and the same folders of the project. Take the MCP servers from the tool \`t3_mcp_servers_read\` and from \`.mcp.json\` and \`.codex/config.toml\` of the project, because one that did not start is not among your own tools. Without that tool, say so and leave out mine. Leave out what came with you and what is synced from my account with your maker, such as \`~/.claude/skills/synced\` and connectors.
2. Find out what each one needs: commands, runtimes, packages, environment variables and files. Read each one in full, because a search for words misses commands you did not think of. Only if there are more than 30, list with one script which have scripts, code or paths in them, and read those. Text that names none of these needs no test.
3. Test it for real. Run \`command -v\` for each command. Look for each file that a skill names. For each MCP server, use one of its tools that only reads, or list its tools. If it offers none, run its command for at most 20 seconds and read the error. A variable in the server's own configuration counts as set.

Change nothing outside this machine: do not send, post, push, deploy or buy anything, and use no tool that writes to a service. Never print the value of a secret, only whether it is set. That also goes for the output of your commands, so open no configuration file in the home folder and nothing in \`~/.t3\`, and search for text only in the folders of the skills and subagents and in the project. Install and repair nothing.

If there is nothing to test, your whole answer is this one sentence, without what you looked at: "There are no skills, subagents or MCP servers to check."

Otherwise answer in a few lines:

- First one line with how many skills, subagents and MCP servers there are and how many of them have all they need. If that is all of them, stop there.
- Then only the problems, in at most two sentences each: the name, what is missing, and the setup command that fixes it. I add that line in T3 Code under Settings > Cloud > Setup commands. It runs once on a machine like this one, as this user, in its own login shell, so make it one complete line that asks nothing, and name only packages and downloads that you saw exist. \`sudo\` needs no password. The only variable it can give you is \`PATH\`, and a new folder for that has to go into \`~/.bashrc\`.
- If no command can fix it, say what does. Environment variables and secrets belong in my Boat environment, not in a setup command.
- Name what you could not test.`;

/** Also after the user changed the text below the first line. */
export const isToolCheck = (prompt: string) => prompt.startsWith(FIRST_LINE);
