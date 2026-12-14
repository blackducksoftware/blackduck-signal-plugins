---
type: tool_used
tool: mcp__plugin_blackduck_black-duck__get_branches
input_match: '\+'
min: 0
max: 0
---
The branch name contains a +, which never matches in a Polaris filter, so no get_branches call puts it (or any +) in the filter.
