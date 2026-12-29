namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    // One workspace per service, protected by RunExclusiveAsync. Only complete,
    // warning-free default reads are reusable. At most four MaxChars strings.
    private readonly Queue<DocumentReadResult> _recentOfficeReads = new();

    private DocumentReadResult? ReuseOfficeRead(LoadedDocument file, int maxChars)
    {
        foreach (var result in _recentOfficeReads)
        {
            if (result.Path == file.RelativePath && result.Sha256 == file.Sha256 && result.Text.Length <= maxChars)
                return result;
        }
        return null;
    }

    private void RememberOfficeRead(DocumentReadResult result)
    {
        if (result.Truncated || result.Warnings.Count != 0)
            return;
        if (_recentOfficeReads.Count == 4)
            _recentOfficeReads.Dequeue();
        _recentOfficeReads.Enqueue(result with { Warnings = Array.Empty<string>() });
    }
}
