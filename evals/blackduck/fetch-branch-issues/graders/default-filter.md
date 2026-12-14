---
type: tool_used
tool: mcp__plugin_blackduck_black-duck__list_issues
input_match: '"filter"\s*:\s*"triage:status=in=\(''not-dismissed''\)"'
---
list_issues uses exactly the default filter, which hides dismissed issues: no scan type or other condition is added when the user asked for none.
