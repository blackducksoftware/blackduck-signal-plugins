---
type: fixed
---
{
  "status": "success",
  "applicationName": "Acme Web",
  "projectName": "acme-web-api",
  "scanResultsBranchName": "bdagent_dev@example.com",
  "projectId": "0b9c1f9e-5d2a-4c3e-9a71-000000000003",
  "scanResultsBranchId": "0b9c1f9e-5d2a-4c3e-9a71-000000000012",
  "analysisGuidance": "Polaris scan complete on branch bdagent_dev@example.com. Look up findings using this server's list_issues tool \u2014 search by projectId 0b9c1f9e-5d2a-4c3e-9a71-000000000003 and scanResultsBranchId 0b9c1f9e-5d2a-4c3e-9a71-000000000012 (pass it as list_issues's branchId); never use applicationId (Polaris search takes a project or an application, never both). REQUIRED FILTER: you MUST pass this exact RSQL filter on the list_issues call: (context:tool-type==sast);triage:status=in=('not-dismissed','to-be-fixed')"
}
