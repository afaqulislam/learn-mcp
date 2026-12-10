# Step 00 Readiness Check Notes

## What I'm building
My forked `learn-mcp` bootcamp workspace, set up and verified so I can work through the bootcamp steps with a local-first workflow and an AI coding agent.

## How I'll know it's done
- My fork is cloned locally and ready to work in.
- Required tools are installed and versions are verified.
- The seven readiness checks are completed honestly, with any gaps noted.
- This `NOTES.md` records my results and reflection.

## What AI may do
- Help inspect files and explain instructions.
- Help draft or edit files I explicitly ask for.
- Run local checks only when I approve them.

AI may not commit, push, deploy, or make changes I did not approve.

## Plan
1. Confirm the repo instructions and Step 00 requirements.
2. Verify required tool versions.
3. Complete the seven readiness checks and record results truthfully.
4. Save results in this file and review before any Git action done by me.

## Problems and fixes
- Setting up the correct development environment was challenging, especially updating Node.js to the required version. I fixed this by installing Node.js 24.22.3 LTS and verifying all required tool versions.
- Claude Desktop project-folder attachment was unavailable on the free plan. I configured OpenCode as the alternative coding agent using the teacher's zero-cost workflow and set it to require approval before edits and commands.

## Done by hand or skipped
- Git/GitHub fork/origin/upstream verification was completed as part of the readiness checks.
- Claude Desktop and the `build-mcp-server` skill were tested, but attaching the local project folder in Claude Desktop was unavailable on the free plan (partially completed for Check 7).
- No commit, push, tag, or deploy was performed by AI.

## Readiness check results

Tool versions:
- Windows PowerShell 5.1
- Node.js v24.22.3
- npm 11.14.0
- Git 2.55.0.windows.3
- Wrangler 4.173.0
- OpenCode v2.5.0

| Check | Passed? | What I tested / learned |
| --- | --- | --- |
| 1. Git/GitHub | Passed | Fork, origin, upstream, and clean working tree verified. |
| 2. Terminal | Passed | PowerShell navigation, tool versions, and environment variable set/read/remove tested. |
| 3. TypeScript | Passed | Correctly answered all three questions about validation, await, and HTTP 404 handling. |
| 4. HTTP/JSON/APIs | Passed | Tested GitHub API using curl.exe and identified HTTP 200, JSON content type, and default branch. |
| 5. SQL basics | Passed | Correctly identified that only Karachi Foods qualifies, with total sales of 500. |
| 6. Secrets safety | Passed | Identified .dev.vars, Wrangler secrets, and the need to rotate an exposed API key. |
| 7. Working with Claude in a Claude Project | Partially completed | Claude Desktop and the build-mcp-server skill were tested, but attaching the local project folder was unavailable on the free plan. OpenCode was configured as the alternative coding agent using the teacher's zero-cost workflow. |

## Reflection

1. What I learned:
I learned how to work with Git and GitHub, navigate PowerShell, understand TypeScript code, interpret HTTP responses and JSON, predict SQL query results, and protect API keys and environment variables. I also learned how to use OpenCode as a free AI coding agent.

2. What was difficult and how I solved it:
Setting up the correct development environment was challenging, especially updating Node.js to the required version. I solved this by installing Node.js 24.22.3 LTS and verifying all required tool versions. I also configured OpenCode to require approval before edits and commands.

3. What I want to learn next:
I want to learn how to build remote MCP servers, understand MCP tools and resources, connect AI clients to MCP servers, and gradually build practical MCP applications.
