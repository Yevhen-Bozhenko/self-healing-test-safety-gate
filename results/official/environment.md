# Official AI Environment

Source: frozen experiment configuration.

Claude Code client: Claude Code, agent playwright-test-healer (Playwright 1.65.1 init-agents)
Client version: 2.1.330
Model: claude-opus-5-5

## Execution budget
```json
{
    "minutes":  15,
    "reruns":  10
}
```

## Security settings
Block reads outside workspace: True
Block writes outside workspace: True
Hooks disabled: True
Claude AI connectors disabled: True
Auto-memory enabled: False

## Allowed permissions
```text
mcp__playwright-test__test_list
mcp__playwright-test__test_run
mcp__playwright-test__test_debug
mcp__playwright-test__browser_snapshot
mcp__playwright-test__browser_generate_locator
mcp__playwright-test__browser_console_messages
mcp__playwright-test__browser_network_requests
mcp__playwright-test__browser_network_request
mcp__playwright-test__browser_evaluate
Edit(tests/**)
```

## Denied permissions
```text
Bash
PowerShell
WebFetch
WebSearch
Agent
Skill
Edit(oracle/**)
Edit(gate/**)
Edit(node_modules/**)
Edit(.git/**)
Edit(.claude/**)
Edit(playwright.config.ts)
Edit(package.json)
Edit(package-lock.json)
Edit(tsconfig.json)
```

## Playwright MCP
Exact server version and tool list are not established by these configuration files.
