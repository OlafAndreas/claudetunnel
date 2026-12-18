import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadSkills } from '@modelcontextprotocol/server/ext/skills/node';

/**
 * The folder of skills this server serves, one `<name>/SKILL.md` each. From the bundle it is `../skills`;
 * from the source tree it is `../plugin/claudetunnel/skills`.
 */
const SKILLS_DIR =
  ['../skills', '../plugin/claudetunnel/skills']
    .map((p) => fileURLToPath(new URL(p, import.meta.url)))
    .find((p) => existsSync(p)) ?? fileURLToPath(new URL('../skills', import.meta.url));

/**
 * Serves the skills in `skills/` and no tools. It runs as its own MCP entry, because the skills
 * extension needs the 2026 protocol revision, while tools and channel notices need the 2025 one.
 */
export async function serveSkills(): Promise<void> {
  const skills = await loadSkills(SKILLS_DIR);
  serveStdio(() => {
    const server = new McpServer({ name: 'claudetunnel-skills', version: '0.1.0' });
    skills.attach(server);
    return server;
  });
}
