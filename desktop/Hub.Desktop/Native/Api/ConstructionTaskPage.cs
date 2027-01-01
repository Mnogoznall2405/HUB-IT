using System.Text.Json.Serialization;

namespace Hub.Desktop.Native.Api;

// Hub tasks have UUIDs. Keep the opaque identifier when navigating to their shared detail.
public sealed record ConstructionTaskRow(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("project_id")] string ProjectId,
    [property: JsonPropertyName("title")] string Title,
    [property: JsonPropertyName("assignee_full_name")] string? Assignee,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("is_overdue")] bool Overdue);

public sealed record ConstructionTaskPage(
    [property: JsonPropertyName("items")] ConstructionTaskRow[] Items,
    [property: JsonPropertyName("total")] int Total,
    [property: JsonPropertyName("truncated")] bool Truncated);
