---
type: fixed
---
{
  "status": "success",
  "applicationName": "Acme Web",
  "projectName": "acme-web-api",
  "scanResultsBranchName": "bdagent_dev+ci@example.com",
  "analysisGuidance": "Polaris scan complete on branch bdagent_dev+ci@example.com. Look up findings using this server's list_issues tool (or the same tool from a separately configured Polaris MCP server if this server does not list it) \u2014 search by the projectId and scanResultsBranchId, which Bridge's scan output did not include \u2014 resolve the branch with this server's get_branches tool (or the same tool from a separately configured Polaris MCP server if this server does not list it), using the projectId cached at init (0b9c1f9e-5d2a-4c3e-9a71-000000000003) and this filter: projectId==\"0b9c1f9e-5d2a-4c3e-9a71-000000000003\" and name=ilike=(\"bdagent_dev\"). Then pick the branch whose name is exactly bdagent_dev+ci@example.com. Never put the full branch name in the filter: a filter containing \"+\" never matches. Branch names repeat across projects, so always filter by the projectId. Do not look up the project by name: that can return a different, inaccessible project with the same name; never use applicationId (Polaris search takes a project or an application, never both). REQUIRED FILTER: you MUST pass this exact RSQL filter on the list_issues call: (context:tool-type==sast);triage:status=in=('not-dismissed','to-be-fixed')"
}
