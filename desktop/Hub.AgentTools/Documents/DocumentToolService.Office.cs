using System.Text.Json;
using System.Text.RegularExpressions;
using DocumentFormat.OpenXml.Packaging;
using Hub.AgentTools.Workspace;
using A = DocumentFormat.OpenXml.Drawing;
using P = DocumentFormat.OpenXml.Presentation;
using S = DocumentFormat.OpenXml.Spreadsheet;
using Microsoft.Extensions.DependencyInjection;
using OfficeAgent.Abstractions;
using OfficeAgent.AgentFramework;
using OfficeAgent.Core;
using OfficeAgent.Core.DocumentProviders;
using OfficeAgent.Excel;
using OfficeAgent.PowerPoint;
using OfficeAgent.Word;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private const int MaxOfficePlanCharacters = 256_000;
    private static readonly Regex DangerousSpreadsheetFormulaPattern = new(
        "(?i)(\\b(WEBSERVICE|HYPERLINK|RTD|DDE|INDIRECT|INFO)\\s*\\(|\\bCELL\\s*\\(\\s*\"filename\"|https?://|file://|\\\\\\\\[^/\\\\]+\\\\[^/\\\\]+!|\\[[^\\]]+\\])",
        RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static readonly Lazy<SharedOfficeAgentRuntime> SharedOfficeAgentTools = new(CreateOfficeAgentRuntime);

    public Task<OfficeInspectResult> InspectDocumentAsync(
        string path,
        string fidelity = "content",
        int maximumCells = 1_000,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => InspectDocumentCoreAsync(path, fidelity, maximumCells, cancellationToken), cancellationToken);
    }

    private async Task<OfficeInspectResult> InspectDocumentCoreAsync(
        string path,
        string fidelity,
        int maximumCells,
        CancellationToken cancellationToken)
    {
        if (maximumCells is < 1 or > 10_000)
        {
            throw new DocumentToolException("maximumCells must be between 1 and 10000.");
        }

        using var payload = await LoadOfficeDocumentAsync(path, cancellationToken);
        var response = await SharedOfficeAgentTools.Value.Tools.InspectDocumentContent(
            Convert.ToBase64String(payload.ReadAllBytes()),
            fidelity,
            paragraphOffset: 0,
            paragraphLimit: 200,
            sheetId: 0,
            range: string.Empty,
            maximumCells: maximumCells,
            cancellationToken);
        using var json = JsonDocument.Parse(response);
        return new OfficeInspectResult(
            payload.RelativePath,
            payload.Extension.TrimStart('.'),
            payload.SizeBytes,
            payload.Sha256,
            json.RootElement.Clone());
    }

    public Task<OfficeEditResult> EditOfficeDocumentAsync(
        string path,
        string outputPath,
        string planJson,
        string requiredExtension,
        bool preview = false,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => EditOfficeDocumentCoreAsync(path, outputPath, planJson, requiredExtension, preview, cancellationToken), cancellationToken);
    }

    private async Task<OfficeEditResult> EditOfficeDocumentCoreAsync(
        string path,
        string outputPath,
        string planJson,
        string requiredExtension,
        bool preview,
        CancellationToken cancellationToken)
    {
        var fill = ValidateOfficePlan(planJson, requiredExtension);
        if (!requiredExtension.Equals(Path.GetExtension(outputPath), StringComparison.OrdinalIgnoreCase))
            throw new DocumentToolException($"Output path must end with {requiredExtension}.");

        using var payload = await LoadOfficeDocumentAsync(path, cancellationToken);
        if (!payload.Extension.Equals(requiredExtension, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException($"This tool requires a {requiredExtension} input document.");
        }

        if (fill is not null)
            return await fill.ApplyAsync(this, payload.ReadAllBytes(), requiredExtension, outputPath, preview, cancellationToken);

        if (payload.Extension == ".xlsx")
        {
            using var input = payload.OpenBytes();
            CheckFormulaRangeTargets(input, planJson, cancellationToken);
        }
        var response = await SharedOfficeAgentTools.Value.Tools.EditDocumentContent(
            Convert.ToBase64String(payload.ReadAllBytes()), planJson, preview, cancellationToken);
        return await MaterializeOfficeEditAsync(response, outputPath, preview, cancellationToken);
    }

    public Task<OfficeEditResult> CreateOfficeDocumentAsync(
        string outputPath,
        string planJson,
        string requiredExtension,
        string? templatePath = null,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => CreateOfficeDocumentCoreAsync(outputPath, planJson, requiredExtension, templatePath, cancellationToken), cancellationToken);
    }

    public Task<CreateArtifactResult> CreateTypedOfficeArtifactAsync(
        string outputPath,
        string planJson,
        string requiredExtension,
        string? templatePath = null,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(async () =>
        {
            var result = await CreateOfficeDocumentCoreAsync(outputPath, planJson, requiredExtension, templatePath, cancellationToken);
            if (result.Artifact is not null && result.Valid)
            {
                return result.Artifact;
            }

            var report = result.Report.GetRawText();
            if (report.Length > 1_000)
            {
                report = report[..1_000];
            }

            throw new DocumentToolException($"Typed {requiredExtension} creation plan was rejected or produced no valid artifact: {report}");
        }, cancellationToken);
    }

    private async Task<OfficeEditResult> CreateOfficeDocumentCoreAsync(
        string outputPath,
        string planJson,
        string requiredExtension,
        string? templatePath,
        CancellationToken cancellationToken)
    {
        if (ValidateOfficePlan(planJson, requiredExtension) is not null)
            throw new DocumentToolException("Use fillByKey only with edit_xlsx or edit_docx.");
        var outputName = Path.GetFileName(outputPath.Replace('\\', '/'));
        if (!outputName.EndsWith(requiredExtension, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException($"Output path must end with {requiredExtension}.");
        }

        string response;
        if (string.IsNullOrWhiteSpace(templatePath))
        {
            response = await SharedOfficeAgentTools.Value.Tools.CreateDocumentContent(outputName, planJson, cancellationToken);
        }
        else
        {
            using var template = await LoadOfficeDocumentAsync(templatePath, cancellationToken);
            if (!template.Extension.Equals(requiredExtension, StringComparison.OrdinalIgnoreCase))
            {
                throw new DocumentToolException("Template format must match the requested output format.");
            }

            if (template.Extension == ".xlsx")
            {
                using var input = template.OpenBytes();
                CheckFormulaRangeTargets(input, planJson, cancellationToken);
            }
            response = await SharedOfficeAgentTools.Value.Tools.EditDocumentContent(
                Convert.ToBase64String(template.ReadAllBytes()), planJson, preview: false, cancellationToken);
        }

        Func<byte[], byte[]>? transformOutput = null;
        if (string.IsNullOrWhiteSpace(templatePath) && requiredExtension.Equals(".pptx", StringComparison.OrdinalIgnoreCase))
            transformOutput = bytes => RemoveUnusedInitialPowerPointSlide(bytes, planJson);
        return await MaterializeOfficeEditAsync(response, outputPath, preview: false, cancellationToken, transformOutput);
    }

    public Task<TemplateInspectResult> InspectTemplateAsync(string path, CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => InspectTemplateCoreAsync(path, cancellationToken), cancellationToken);
    }

    private async Task<TemplateInspectResult> InspectTemplateCoreAsync(string path, CancellationToken cancellationToken)
    {
        using var payload = await LoadOfficeDocumentAsync(path, cancellationToken);
        if (payload.Extension.Equals(".xlsx", StringComparison.OrdinalIgnoreCase))
        {
            return await InspectXlsxTemplateCoreAsync(payload, cancellationToken);
        }

        var runtime = SharedOfficeAgentTools.Value;
        var inputName = "inspect-template-" + Guid.NewGuid().ToString("N") + payload.Extension;
        var reference = runtime.Memory.Add(inputName, payload.ReadAllBytes());
        try
        {
            var discovery = await runtime.Client.DiscoverTemplateAsync(reference, cancellationToken);
            var details = JsonSerializer.SerializeToElement(discovery);
            if (payload.Extension.Equals(".docx", StringComparison.OrdinalIgnoreCase)
                && ListTextBookmarks(payload.ReadAllBytes()) is { Length: > 0 } names)
            {
                var fields = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(details)!;
                fields["TextBookmarks"] = JsonSerializer.SerializeToElement(names);
                details = JsonSerializer.SerializeToElement(fields);
            }
            if (payload.Extension.Equals(".docx", StringComparison.OrdinalIgnoreCase)
                && ListContractFields(payload.ReadAllBytes()) is { Length: > 0 } markers)
            {
                var fields = JsonSerializer.Deserialize<Dictionary<string, JsonElement>>(details)!;
                fields["ContractFields"] = JsonSerializer.SerializeToElement(markers);
                details = JsonSerializer.SerializeToElement(fields);
            }
            return new TemplateInspectResult(
                payload.RelativePath,
                payload.Extension.TrimStart('.'),
                payload.SizeBytes,
                payload.Sha256,
                details);
        }
        finally
        {
            await RemoveOfficeMemoryDocumentAsync(runtime, reference);
        }
    }

    public Task<OfficeEditResult> FillTemplateAsync(
        string path,
        string outputPath,
        IReadOnlyList<TemplateScalarValueInput>? scalarValues,
        IReadOnlyList<TemplateRepeatingTableInput>? repeatingTables,
        string missingValueBehavior = "Fail",
        bool rejectUnknownValues = true,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => FillTemplateCoreAsync(path, outputPath, scalarValues, repeatingTables, missingValueBehavior, rejectUnknownValues, cancellationToken), cancellationToken);
    }

    private async Task<OfficeEditResult> FillTemplateCoreAsync(
        string path,
        string outputPath,
        IReadOnlyList<TemplateScalarValueInput>? scalarValues,
        IReadOnlyList<TemplateRepeatingTableInput>? repeatingTables,
        string missingValueBehavior,
        bool rejectUnknownValues,
        CancellationToken cancellationToken)
    {
        using var payload = await LoadOfficeDocumentAsync(path, cancellationToken);
        var outputExtension = Path.GetExtension(outputPath);
        if (!payload.Extension.Equals(outputExtension, StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException("fill_template output must use the same OOXML extension as the template.");
        }

        var scalarMap = ValidateTemplateScalarValues(scalarValues);
        var repeating = ValidateTemplateRepeatingTables(repeatingTables);
        if (!Enum.TryParse<MissingTemplateValueBehavior>(missingValueBehavior, ignoreCase: true, out var missingBehavior))
        {
            throw new DocumentToolException("missingValueBehavior must be Fail, Ignore, or Empty.");
        }

        if (payload.Extension.Equals(".xlsx", StringComparison.OrdinalIgnoreCase))
        {
            return await FillXlsxTemplateCoreAsync(payload, outputPath, scalarMap, repeating, missingBehavior, rejectUnknownValues, cancellationToken);
        }

        var template = payload.ReadAllBytes();
        var binding = new TemplateBinding
        {
            Values = scalarMap,
            RepeatingTables = repeating.Select(table => new RepeatingTableBinding
            {
                TablePath = table.TablePath,
                TemplateRowIndex = table.TemplateRowIndex,
                Records = table.Records.Select(record => (IReadOnlyDictionary<string, string?>)record.Fields.ToDictionary(field => field.Name, field => field.Value, StringComparer.Ordinal)).ToArray(),
            }).ToArray(),
            MissingValueBehavior = missingBehavior,
            RejectUnknownValues = rejectUnknownValues,
            Mode = ChangeMode.Direct,
        };

        async Task<OfficeEditResult> WriteWordAsync(byte[] bytes, JsonElement report, WordBinding kind)
        {
            var verified = VerifyWordTemplate(template, bytes, kind, binding, cancellationToken);
            var expectedHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(bytes));
            var result = await WriteTemplateOutputAsync(bytes, outputPath, report, cancellationToken);
            var artifact = result.Artifact!;
            if (!expectedHash.Equals(artifact.Sha256, StringComparison.OrdinalIgnoreCase))
                throw new DocumentToolException("Saved Word template differs from the verified output.");
            return result with { Artifact = artifact with { ContentVerified = verified ? artifact.Valid && artifact.ReopenedOk : null } };
        }

        if (payload.Extension.Equals(".docx", StringComparison.OrdinalIgnoreCase) && repeating.Count == 0
            && BindTextBookmarks(template, scalarMap, missingBehavior, rejectUnknownValues, out var names) is { } filled)
        {
            var report = JsonSerializer.SerializeToElement(new { FilledBookmarks = names });
            return await WriteWordAsync(filled, report, WordBinding.Bookmarks);
        }

        if (payload.Extension.Equals(".docx", StringComparison.OrdinalIgnoreCase) && repeating.Count == 0
            && BindContract(template, scalarMap, missingBehavior, rejectUnknownValues, cancellationToken, out var replaced) is { } contract)
        {
            var report = JsonSerializer.SerializeToElement(new { filled = replaced, verified = replaced });
            return await WriteWordAsync(contract, report, WordBinding.Contract);
        }

        var runtime = SharedOfficeAgentTools.Value;
        var inputName = "fill-template-" + Guid.NewGuid().ToString("N") + payload.Extension;
        var reference = runtime.Memory.Add(inputName, template);
        var generated = new List<DocumentReference>();
        try
        {
            var request = new TemplateBatchRequest
            {
                Items = [new TemplateBatchItem
                {
                    OutputName = "filled-" + Guid.NewGuid().ToString("N") + payload.Extension,
                    Binding = binding,
                }],
                ContinueOnError = false,
                MaximumDocuments = 1,
            };
            var result = await runtime.Client.PopulateTemplateBatchAsync(reference, request, cancellationToken);
            var item = result.Items.FirstOrDefault();
            if (item?.Document is not null)
            {
                generated.Add(item.Document);
            }

            var report = JsonSerializer.SerializeToElement(result);
            if (item?.Committed != true || item.Document is null)
            {
                var details = report.GetRawText();
                if (details.Length > 1_000)
                {
                    details = details[..1_000];
                }

                throw new DocumentToolException("Template population was rejected: " + details);
            }

            var bytes = runtime.Memory.Read(item.Document.ItemId);
            return payload.Extension.Equals(".docx", StringComparison.OrdinalIgnoreCase)
                ? await WriteWordAsync(bytes, report, WordBinding.Controls)
                : await WriteTemplateOutputAsync(bytes, outputPath, report, cancellationToken);
        }
        finally
        {
            foreach (var document in generated)
            {
                await RemoveOfficeMemoryDocumentAsync(runtime, document);
            }

            await RemoveOfficeMemoryDocumentAsync(runtime, reference);
        }
    }

    private static async Task RemoveOfficeMemoryDocumentAsync(SharedOfficeAgentRuntime runtime, DocumentReference reference)
    {
        try
        {
            await runtime.Memory.RemoveAsync(reference, CancellationToken.None);
        }
        catch
        {
            // Memory cleanup is best-effort; the per-worker process and provider byte budget bound residue.
        }
    }

    private async Task<OfficeEditResult> WriteTemplateOutputAsync(byte[] bytes, string outputPath, JsonElement report, CancellationToken cancellationToken)
    {
        EnsureOfficeOutputWithinTransferEnvelope(bytes);
        var allowed = OfficeOutputExtensionsFor(outputPath);
        var output = await _workspace.WriteNewFileAsync(outputPath, allowed, bytes, cancellationToken);
        var validation = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        return new OfficeEditResult(validation.Valid, true, validation, report);
    }

    private static IReadOnlyDictionary<string, string?> ValidateTemplateScalarValues(IReadOnlyList<TemplateScalarValueInput>? values)
    {
        if ((values?.Count ?? 0) > 200)
        {
            throw new DocumentToolException("fill_template accepts at most 200 scalar values.");
        }

        var result = new Dictionary<string, string?>(StringComparer.Ordinal);
        foreach (var value in values ?? [])
        {
            ValidateGeneratedText(value.Name, 120, "template field name", allowEmpty: false);
            ValidateGeneratedText(value.Value, 10_000, "template field value", allowEmpty: true);
            if (!result.TryAdd(value.Name, value.Value))
            {
                throw new DocumentToolException($"Duplicate template value '{value.Name}'.");
            }
        }

        return result;
    }

    private static IReadOnlyList<TemplateRepeatingTableInput> ValidateTemplateRepeatingTables(IReadOnlyList<TemplateRepeatingTableInput>? tables)
    {
        if ((tables?.Count ?? 0) > 20)
        {
            throw new DocumentToolException("fill_template accepts at most 20 repeating tables.");
        }

        foreach (var table in tables ?? [])
        {
            ValidateGeneratedText(table.TablePath, 120, "template table path", allowEmpty: false);
            if (table.TemplateRowIndex is < 0 or > 10_000 || table.Records.Count > 1_000)
            {
                throw new DocumentToolException("Repeating table row index and record count are outside bounded limits.");
            }

            foreach (var record in table.Records)
            {
                _ = ValidateTemplateScalarValues(record.Fields);
            }
        }

        return tables ?? [];
    }

    private async Task<OfficeEditResult> MaterializeOfficeEditAsync(
        string response,
        string outputPath,
        bool preview,
        CancellationToken cancellationToken,
        Func<byte[], byte[]>? transformOutput = null)
    {
        using var json = JsonDocument.Parse(response);
        var committed = json.RootElement.TryGetProperty("committed", out var committedElement) && committedElement.GetBoolean();
        var valid = !json.RootElement.TryGetProperty("isValid", out var validElement) || validElement.GetBoolean();
        string? contentBase64 = null;
        if (json.RootElement.TryGetProperty("contentBase64", out var contentElement) && contentElement.ValueKind == JsonValueKind.String)
        {
            contentBase64 = contentElement.GetString();
        }

        var sanitizedReport = SanitizeOfficeAgentReport(json.RootElement);
        if (preview || !committed || contentBase64 is null)
        {
            return new OfficeEditResult(valid, committed, null, sanitizedReport);
        }

        var bytes = Convert.FromBase64String(contentBase64);
        if (transformOutput is not null)
        {
            bytes = transformOutput(bytes);
        }
        List<string> warnings = [];
        XlsxCalculationSummary? calculation = null;
        if (outputPath.EndsWith(".xlsx", StringComparison.OrdinalIgnoreCase))
            bytes = PrepareEditedWorkbook(bytes, warnings, cancellationToken, out calculation);

        EnsureOfficeOutputWithinTransferEnvelope(bytes);
        var allowed = OfficeOutputExtensionsFor(outputPath);
        var output = await _workspace.WriteNewFileAsync(outputPath, allowed, bytes, cancellationToken);
        var validation = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        if (calculation is not null && valid && validation.Valid && validation.ReopenedOk)
            validation = validation with { Calculation = calculation, Warnings = [.. validation.Warnings, .. warnings] };
        if (!valid) validation = validation with { Valid = false, Download = null };
        return new OfficeEditResult(validation.Valid, committed, validation, sanitizedReport);
    }

    // Some workbook writers emit font fields in an order rejected by the Office validator.
    // Reorder only unambiguous font properties on the output copy. Leave duplicate/unknown
    // elements for the normal validator and keep all other parts, including relationships.
    private static byte[] NormalizeWorkbookFonts(byte[] bytes, CancellationToken cancellationToken)
    {
        EnsureOfficeOutputWithinTransferEnvelope(bytes);
        using var memory = new MemoryStream();
        memory.Write(bytes);
        ValidateOpenXmlBudget(memory);
        memory.Position = 0;
        using (var document = SpreadsheetDocument.Open(memory, isEditable: true, openSettings: CreateOpenXmlOpenSettings()))
        {
            var styles = document.WorkbookPart?.WorkbookStylesPart?.Stylesheet;
            if (styles?.Fonts is null) return bytes;
            var changed = false;
            foreach (var font in styles.Fonts.Elements<S.Font>())
            {
                cancellationToken.ThrowIfCancellationRequested();
                var fields = font.ChildElements.ToArray();
                if (fields.Length < 2 || fields.Select(field => field.GetType()).Distinct().Count() != fields.Length)
                    continue;
                var ordered = new S.Font();
                if (!fields.All(field => ordered.AddChild(field.CloneNode(true), throwOnError: false)) ||
                    ordered.ChildElements.Count != fields.Length ||
                    fields.Select(field => field.GetType()).SequenceEqual(ordered.ChildElements.Select(field => field.GetType())))
                    continue;

                font.RemoveAllChildren();
                font.Append(ordered.ChildElements.Select(field => field.CloneNode(true)));
                changed = true;
            }
            if (!changed) return bytes;
            styles.Save();
        }
        return memory.ToArray();
    }

    private static byte[] RemoveUnusedInitialPowerPointSlide(byte[] bytes, string planJson)
    {
        if (!PlanContainsInsertSlide(planJson)) return bytes;

        using var memory = new MemoryStream();
        memory.Write(bytes, 0, bytes.Length);
        memory.Position = 0;
        using (var document = PresentationDocument.Open(memory, isEditable: true, openSettings: CreateOpenXmlOpenSettings()))
        {
            var presentationPart = document.PresentationPart;
            var slideIds = presentationPart?.Presentation?.SlideIdList?.Elements<P.SlideId>().ToArray();
            if (presentationPart is null || slideIds is null || slideIds.Length < 2) return bytes;

            var first = slideIds[0];
            var relationshipId = first.RelationshipId?.Value;
            if (string.IsNullOrEmpty(relationshipId) || presentationPart.GetPartById(relationshipId) is not SlidePart slidePart) return bytes;
            if (!IsUnusedInitialPowerPointSlide(slidePart)) return bytes;

            presentationPart.DeletePart(slidePart);
            first.Remove();
            presentationPart.Presentation?.Save();
        }

        return memory.ToArray();
    }

    private static bool PlanContainsInsertSlide(string planJson)
    {
        using var json = JsonDocument.Parse(planJson);
        var root = json.RootElement;
        var operations = root.ValueKind == JsonValueKind.Array
            ? root
            : root.ValueKind == JsonValueKind.Object && root.TryGetProperty("operations", out var nested) ? nested : default;
        if (operations.ValueKind != JsonValueKind.Array) return false;
        foreach (var operation in operations.EnumerateArray())
        {
            if (operation.ValueKind == JsonValueKind.Object
                && operation.TryGetProperty("op", out var op)
                && string.Equals(op.GetString(), "insertSlide", StringComparison.OrdinalIgnoreCase)) return true;
        }

        return false;
    }

    private static bool IsUnusedInitialPowerPointSlide(SlidePart slidePart)
    {
        var slide = slidePart.Slide;
        if (slide is null) return false;
        if (slide.Descendants<A.Text>().Any(text => !string.IsNullOrWhiteSpace(text.Text))) return false;
        if (slide.Descendants<P.Picture>().Any()
            || slide.Descendants<P.GraphicFrame>().Any()
            || slide.Descendants<P.ConnectionShape>().Any()
            || slide.Descendants<P.GroupShape>().Any()) return false;
        return slide.Descendants<P.Shape>().All(shape => shape.NonVisualShapeProperties?.ApplicationNonVisualDrawingProperties?.GetFirstChild<P.PlaceholderShape>() is not null);
    }

    private static JsonElement SanitizeOfficeAgentReport(JsonElement root)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            WriteSanitizedOfficeJson(root, writer, depth: 0);
        }

        using var document = JsonDocument.Parse(stream.ToArray());
        return document.RootElement.Clone();
    }

    private static void WriteSanitizedOfficeJson(JsonElement element, Utf8JsonWriter writer, int depth)
    {
        if (depth > 32)
        {
            writer.WriteStringValue("[truncated]");
            return;
        }

        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                writer.WriteStartObject();
                var properties = 0;
                foreach (var property in element.EnumerateObject())
                {
                    if (++properties > 500)
                    {
                        writer.WriteString("truncated", "object property limit reached");
                        break;
                    }

                    if (property.Name.EndsWith("Base64", StringComparison.OrdinalIgnoreCase))
                    {
                        continue;
                    }

                    writer.WritePropertyName(property.Name);
                    WriteSanitizedOfficeJson(property.Value, writer, depth + 1);
                }
                writer.WriteEndObject();
                return;
            case JsonValueKind.Array:
                writer.WriteStartArray();
                var items = 0;
                foreach (var item in element.EnumerateArray())
                {
                    if (++items > 1000)
                    {
                        writer.WriteStringValue("[truncated]");
                        break;
                    }
                    WriteSanitizedOfficeJson(item, writer, depth + 1);
                }
                writer.WriteEndArray();
                return;
            case JsonValueKind.String:
                var value = element.GetString() ?? string.Empty;
                writer.WriteStringValue(value.Length <= 4096 ? value : value[..4096] + "…");
                return;
            default:
                element.WriteTo(writer);
                return;
        }
    }

    private static IReadOnlySet<string> OfficeOutputExtensionsFor(string outputPath)
    {
        var extension = Path.GetExtension(outputPath).ToLowerInvariant();
        if (extension is not (".docx" or ".xlsx" or ".pptx"))
        {
            throw new DocumentToolException("Office output must use .docx, .xlsx, or .pptx extension.");
        }

        return new HashSet<string>(StringComparer.OrdinalIgnoreCase) { extension };
    }

    private async Task<LoadedDocument> LoadOfficeDocumentAsync(string path, CancellationToken cancellationToken)
    {
        var payload = await LoadDocumentAsync(path, cancellationToken);
        try
        {
            if (payload.Extension is not (".docx" or ".xlsx" or ".pptx"))
            {
                throw new DocumentToolException("Expected a DOCX, XLSX, or PPTX document.");
            }

            if (payload.SizeBytes > MaxExportArtifactBytes)
            {
                throw new DocumentToolException($"Typed Office operations are limited to {MaxExportArtifactBytes} compressed bytes, matching the bounded artifact transfer envelope.");
            }

            using var signatureStream = payload.OpenBytes();
            ValidateSignature(signatureStream, payload.Extension);
            return payload;
        }
        catch
        {
            payload.Dispose();
            throw;
        }
    }

    private static KeyFill? ValidateOfficePlan(string planJson, string extension)
    {
        if (string.IsNullOrWhiteSpace(planJson))
        {
            throw new DocumentToolException("planJson is required. Use the typed OfficeAgent document-plan JSON operations, not code.");
        }

        if (planJson.Length > MaxOfficePlanCharacters)
        {
            throw new DocumentToolException($"planJson is limited to {MaxOfficePlanCharacters} characters.");
        }

        if (planJson.Any(character => char.IsControl(character) && character is not '\t' and not '\r' and not '\n'))
        {
            throw new DocumentToolException("planJson contains unsupported control characters.");
        }

        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(planJson);
        }
        catch (JsonException exception)
        {
            throw new DocumentToolException("planJson must be valid JSON.", exception);
        }

        using (document)
        {
            if (extension.Equals(".xlsx", StringComparison.OrdinalIgnoreCase))
            {
                ValidateSpreadsheetPlanFormulas(document.RootElement);
            }

            var root = document.RootElement;
            if (extension is ".xlsx" or ".docx" && root.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in root.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object || !item.TryGetProperty("op", out var op)
                        || op.ValueKind != JsonValueKind.String || op.GetString() != "fillByKey") continue;
                    if (root.GetArrayLength() != 1)
                        throw new DocumentToolException("Use fillByKey as a standalone operation.");
                    return new KeyFill(item, extension == ".xlsx");
                }
            }
            return null;
        }
    }

    private static void ValidateSpreadsheetPlanFormulas(JsonElement root)
    {
        var elementCount = 0;
        ValidateSpreadsheetPlanElement(root, depth: 0, propertyName: null, ref elementCount);
    }

    private static void ValidateSpreadsheetPlanElement(JsonElement element, int depth, string? propertyName, ref int elementCount)
    {
        if (depth > 32 || ++elementCount > 20_000)
        {
            throw new DocumentToolException("Spreadsheet plan JSON exceeds the structural complexity limit.");
        }

        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                foreach (var property in element.EnumerateObject())
                {
                    ValidateSpreadsheetPlanElement(property.Value, depth + 1, property.Name, ref elementCount);
                }
                return;
            case JsonValueKind.Array:
                foreach (var item in element.EnumerateArray())
                {
                    ValidateSpreadsheetPlanElement(item, depth + 1, propertyName, ref elementCount);
                }
                return;
            case JsonValueKind.String:
                var value = element.GetString() ?? string.Empty;
                var isFormula = propertyName is not null && propertyName.Equals("formula", StringComparison.OrdinalIgnoreCase);
                if ((isFormula || value.StartsWith("=", StringComparison.Ordinal)) && DangerousSpreadsheetFormulaPattern.IsMatch(value))
                {
                    throw new DocumentToolException("Spreadsheet formulas cannot use external references, external workbooks, DDE/RTD, network functions, or workbook-location probes.");
                }
                return;
        }
    }

    private static void EnsureOfficeOutputWithinTransferEnvelope(byte[] bytes)
    {
        if (bytes.LongLength > MaxExportArtifactBytes)
        {
            throw new DocumentToolException($"Typed Office output is limited to {MaxExportArtifactBytes} compressed bytes, matching the bounded artifact transfer envelope.");
        }
    }

    private static SharedOfficeAgentRuntime CreateOfficeAgentRuntime()
    {
        var limits = new OpenXmlIngestionLimits
        {
            MaximumCompressedBytes = AgentWorkspace.DefaultMaxFileBytes,
            MaximumExpandedBytes = 256L * 1024 * 1024,
            MaximumPartBytes = 64L * 1024 * 1024,
            MaximumParts = 2_000,
            MaximumXmlDepth = 64,
            MaximumXmlCharacters = 20L * 1024 * 1024,
            MaximumExpansionRatio = 100,
        };
        limits.Validate();

        var services = new ServiceCollection()
            .AddSingleton(limits)
            .AddWordFormat()
            .AddPowerPointFormat()
            .AddExcelFormat()
            .AddMemoryDocumentProvider("hub-template", options =>
            {
                options.MaximumBytes = AgentWorkspace.DefaultMaxFileBytes;
                options.MaximumTotalBytes = 128L * 1024 * 1024;
                options.AllowedExtensions = [".docx", ".xlsx", ".pptx"];
                options.DefaultChangeMode = ChangeMode.Direct;
            })
            .AddOfficeAgent()
            .BuildServiceProvider();
        var client = services.GetRequiredService<OfficeAgentClient>();
        var memory = services.GetRequiredService<MemoryDocumentProvider>();
        return new SharedOfficeAgentRuntime(new OfficeAgentTools(client), client, memory, services);
    }

    private sealed record SharedOfficeAgentRuntime(
        OfficeAgentTools Tools,
        OfficeAgentClient Client,
        MemoryDocumentProvider Memory,
        ServiceProvider Services);
}
