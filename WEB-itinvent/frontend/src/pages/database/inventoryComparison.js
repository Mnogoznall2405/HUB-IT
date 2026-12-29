// The server supplies the cutover set for the selected inventory catalog.
export function summaryForBranch(summary, branchNo) {
  if (!summary?.bsbf_branches) return summary || null;
  if (!Number(branchNo)) return summary.by_source ? null : summary;
  const source = summary.bsbf_branches.includes(Number(branchNo)) ? 'bsbf' : 'buh20';
  const selected = summary.by_source?.[source] ?? summary;
  if (selected.source_base !== source) return null;
  const project = selected.by_branch ? selected.by_branch[branchNo] : selected;
  if (!project || (project.branch_no && Number(project.branch_no) !== Number(branchNo))) return null;
  return { ...project, as_of: project.as_of || summary.as_of };
}
