using System.Text;
using System.Text.RegularExpressions;
using Hub.AgentTools.Workspace;
using Hub.Shared.DocumentValidation;
using MimeKit;

namespace Hub.AgentTools.Documents;

public sealed partial class DocumentToolService
{
    private const int MaxEmailBodyCharacters = 100_000;
    private const int MaxEmailRecipients = 100;
    private const int MaxEmailAttachments = 10;
    private const long MaxEmailAttachmentBytesTotal = 16L * 1024 * 1024;
    private static readonly Regex PlaceholderNamePattern = new("^[A-Za-zА-Яа-яЁё0-9_. -]{1,80}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex UnresolvedPlaceholderPattern = new(@"\{\{[A-Za-zА-Яа-яЁё0-9_. -]{1,80}\}\}", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex StyledEmailTag = new(
        """<(?<tag>p|div|span|table|thead|tbody|tfoot|tr|th|td|ul|ol|li|h[1-6])\s+style\s*=\s*(?:"(?<css>[a-z0-9#%.,:; \t-]+)"|'(?<css>[a-z0-9#%.,:; \t-]+)')\s*>""",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.NonBacktracking);
    private static readonly HashSet<string> PresentationProperties = new(StringComparer.OrdinalIgnoreCase)
    {
        "font", "font-family", "font-size", "font-weight", "font-style", "color", "background-color",
        "text-align", "vertical-align", "line-height", "width", "height", "padding", "margin",
        "border", "border-collapse", "border-spacing", "border-color", "border-width", "border-style",
    };
    private static readonly IReadOnlySet<string> EmlOutputExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { ".eml" };
    private static readonly IReadOnlySet<string> AllowedEmailAttachmentExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        ".docx", ".xlsx", ".pptx", ".pdf", ".txt", ".csv", ".tsv",
    };

    public Task<EmailReadResult> ReadEmailAsync(string path, CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => ReadEmailCoreAsync(path, cancellationToken), cancellationToken);
    }

    private async Task<EmailReadResult> ReadEmailCoreAsync(string path, CancellationToken cancellationToken)
    {
        using var payload = await LoadDocumentAsync(path, cancellationToken);
        if (!payload.Extension.Equals(".eml", StringComparison.OrdinalIgnoreCase))
        {
            throw new DocumentToolException("read_eml expects an .eml input.");
        }

        try
        {
            using var stream = payload.OpenBytes();
            using var message = LoadValidatedEmail(stream, cancellationToken);
            var warnings = new List<string>();
            var truncated = false;
            var text = LimitEmailText(message.TextBody ?? string.Empty, ref truncated);
            var html = LimitEmailText(message.HtmlBody ?? string.Empty, ref truncated);
            if (truncated)
            {
                warnings.Add($"email body truncated to {MaxEmailBodyCharacters} characters per representation.");
            }

            var attachments = message.Attachments.OfType<MimePart>().Take(MaxEmailAttachments).Select(part => new EmailAttachmentInfo(
                SanitizeEmailHeaderText(part.FileName ?? "attachment", 200),
                part.ContentType?.MimeType ?? "application/octet-stream",
                GetAttachmentSize(part))).ToArray();
            if (message.Attachments.Count() > MaxEmailAttachments)
            {
                warnings.Add($"attachment metadata truncated to {MaxEmailAttachments} entries; attachments are never extracted by read_eml.");
            }

            return new EmailReadResult(
                payload.RelativePath,
                SanitizeEmailHeaderText(message.Subject ?? string.Empty, 500),
                message.From.Mailboxes.FirstOrDefault()?.Address ?? string.Empty,
                message.To.Mailboxes.Select(mailbox => mailbox.Address).Take(MaxEmailRecipients).ToArray(),
                message.Cc.Mailboxes.Select(mailbox => mailbox.Address).Take(MaxEmailRecipients).ToArray(),
                message.Date.UtcDateTime == default ? null : message.Date.UtcDateTime.ToString("O"),
                text,
                html,
                attachments,
                truncated,
                payload.SizeBytes,
                payload.Sha256,
                warnings);
        }
        catch (Exception exception) when (exception is not DocumentToolException and not WorkspaceAccessException and not OperationCanceledException)
        {
            throw new DocumentToolException("EML could not be parsed as a bounded MIME message.", exception);
        }
    }

    public Task<CreateArtifactResult> CreateEmailAsync(
        string path,
        string subject,
        string from,
        IReadOnlyList<string> to,
        string? textBody = null,
        string? htmlBody = null,
        IReadOnlyList<string>? cc = null,
        IReadOnlyList<string>? attachmentPaths = null,
        string? templatePath = null,
        IReadOnlyList<EmailTemplateValueInput>? placeholders = null,
        CancellationToken cancellationToken = default)
    {
        return RunExclusiveAsync(() => CreateEmailCoreAsync(path, subject, from, to, textBody, htmlBody, cc, attachmentPaths, templatePath, placeholders, cancellationToken), cancellationToken);
    }

    private async Task<CreateArtifactResult> CreateEmailCoreAsync(
        string path,
        string subject,
        string from,
        IReadOnlyList<string> to,
        string? textBody,
        string? htmlBody,
        IReadOnlyList<string>? cc,
        IReadOnlyList<string>? attachmentPaths,
        string? templatePath,
        IReadOnlyList<EmailTemplateValueInput>? placeholders,
        CancellationToken cancellationToken)
    {
        ValidateGeneratedText(subject, 500, nameof(subject), allowEmpty: false);
        if (to.Count is 0 or > MaxEmailRecipients || (cc?.Count ?? 0) > MaxEmailRecipients)
        {
            throw new DocumentToolException($"Recipient lists are limited to 1..{MaxEmailRecipients} addresses.");
        }

        if (!string.IsNullOrWhiteSpace(templatePath))
        {
            var template = await ReadEmailCoreAsync(templatePath, cancellationToken);
            subject = string.IsNullOrWhiteSpace(subject) ? template.Subject : subject;
            textBody ??= template.TextBody;
            htmlBody ??= template.HtmlBody;
        }

        textBody ??= string.Empty;
        ValidateGeneratedText(textBody, MaxEmailBodyCharacters, nameof(textBody), allowEmpty: true);
        if (htmlBody is not null)
        {
            ValidateGeneratedText(htmlBody, MaxEmailBodyCharacters, nameof(htmlBody), allowEmpty: true);
        }

        var values = ValidatePlaceholders(placeholders);
        if (htmlBody is not null)
        {
            ValidateEmailPlaceholderValuesForHtml(htmlBody, values);
        }

        subject = ApplyEmailPlaceholders(subject, values);
        textBody = ApplyEmailPlaceholders(textBody, values);
        htmlBody = htmlBody is null ? null : ApplyEmailPlaceholders(htmlBody, values);
        if (!string.IsNullOrWhiteSpace(templatePath))
        {
            ValidateNoUnresolvedEmailPlaceholders(subject, textBody, htmlBody);
        }

        var simplified = false;
        if (htmlBody is not null)
        {
            // Only simplify generated presentation. Never rewrite an imported template
            // or treat the simplifier as the validator of the resulting MIME part.
            if (string.IsNullOrWhiteSpace(templatePath))
            {
                var normalized = StyledEmailTag.Replace(htmlBody, SimplifyEmailTag)
                    .Replace("&nbsp;", "\u00a0", StringComparison.Ordinal);
                simplified = normalized != htmlBody;
                htmlBody = normalized;
            }
            ValidatePassiveEmailHtml(htmlBody);
        }

        var message = new MimeMessage();
        message.From.Add(ParseMailbox(from, nameof(from)));
        foreach (var address in to)
        {
            message.To.Add(ParseMailbox(address, nameof(to)));
        }

        foreach (var address in cc ?? [])
        {
            message.Cc.Add(ParseMailbox(address, nameof(cc)));
        }

        message.Subject = subject;
        message.Date = DateTimeOffset.UtcNow;
        var body = new BodyBuilder
        {
            TextBody = textBody,
            HtmlBody = htmlBody,
        };

        var totalAttachmentBytes = 0L;
        foreach (var attachmentPath in attachmentPaths ?? [])
        {
            cancellationToken.ThrowIfCancellationRequested();
            if ((attachmentPaths?.Count ?? 0) > MaxEmailAttachments)
            {
                throw new DocumentToolException($"EML attachments are limited to {MaxEmailAttachments} files.");
            }

            using var attachment = await LoadDocumentAsync(attachmentPath, cancellationToken);
            if (!AllowedEmailAttachmentExtensions.Contains(attachment.Extension))
            {
                throw new DocumentToolException($"Attachment type '{attachment.Extension}' is not allowed in locally generated EML files.");
            }

            totalAttachmentBytes += attachment.SizeBytes;
            if (totalAttachmentBytes > MaxEmailAttachmentBytesTotal)
            {
                throw new DocumentToolException("EML attachments are limited to 16 MiB total.");
            }

            var validation = await ValidateArtifactCoreAsync(attachmentPath, deep: true, cancellationToken);
            if (!validation.Valid)
            {
                throw new DocumentToolException($"Attachment '{attachmentPath}' is not a validated document artifact.");
            }

            body.Attachments.Add(Path.GetFileName(attachmentPath), attachment.ReadAllBytes(), ContentTypeForEmailAttachment(attachment.Extension));
        }

        message.Body = body.ToMessageBody();
        using var stream = new MemoryStream();
        message.WriteTo(stream);
        var output = await _workspace.WriteNewFileAsync(path, EmlOutputExtensions, stream.ToArray(), cancellationToken);
        var result = await ValidateCreatedArtifactAsync(output.RelativePath, cancellationToken);
        return simplified
            ? result with { Warnings = result.Warnings.Append("EML formatting simplified to passive HTML.").ToArray() }
            : result;
    }

    private static string SimplifyEmailTag(Match match)
    {
        foreach (var declaration in match.Groups["css"].Value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var colon = declaration.IndexOf(':');
            if (colon <= 0 || colon != declaration.LastIndexOf(':') || !PresentationProperties.Contains(declaration[..colon].Trim()))
                return match.Value;
        }

        return $"<{match.Groups["tag"].Value}>";
    }

    private static void ValidatePassiveEmailHtml(string html)
    {
        if (!OpenCodePassiveArtifactValidation.IsPassiveEmailHtml(html))
        {
            throw new DocumentToolException("EML HTML must use passive formatting only. For a new local EML, use the complete plain text in textBody and omit htmlBody. Do not use CSS, HTML entities, scripts, event handlers, forms, embedded or remote resources.");
        }
    }

    private static MimeMessage LoadValidatedEmail(Stream stream, CancellationToken cancellationToken)
    {
        MimeMessage message;
        try
        {
            message = MimeMessage.Load(stream, cancellationToken);
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            throw new DocumentToolException("EML could not be parsed as a bounded MIME message.", exception);
        }

        try
        {
            if (message.Headers.Count > 200 || message.Body is null)
            {
                throw new DocumentToolException("EML exceeds the passive MIME structure limits.");
            }

            var state = new EmailValidationState();
            ValidateEmailEntity(message.Body, state, depth: 0, cancellationToken);
            if (state.Entities is 0 or > 128 || state.DecodedBytes > 32L * 1024 * 1024)
            {
                throw new DocumentToolException("EML exceeds the passive MIME size or entity limits.");
            }

            return message;
        }
        catch
        {
            message.Dispose();
            throw;
        }
    }

    private static void ValidateEmail(Stream stream, CancellationToken cancellationToken)
    {
        using var message = LoadValidatedEmail(stream, cancellationToken);
    }

    private sealed class EmailValidationState
    {
        internal int Entities;
        internal long DecodedBytes;
    }

    private static void ValidateEmailEntity(MimeEntity entity, EmailValidationState state, int depth, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (++state.Entities > 128 || depth > 8)
        {
            throw new DocumentToolException("EML exceeds the passive MIME nesting or entity limits.");
        }

        switch (entity)
        {
            case Multipart multipart:
                foreach (var child in multipart)
                {
                    ValidateEmailEntity(child, state, depth + 1, cancellationToken);
                }
                return;
            case MessagePart:
                throw new DocumentToolException("Nested message/rfc822 entities are not passive EML content.");
            case TextPart textPart when !IsEmailAttachment(textPart):
                if (textPart.ContentType.MimeType is not ("text/plain" or "text/html"))
                {
                    throw new DocumentToolException("EML text parts are limited to text/plain and passive text/html.");
                }

                var text = textPart.Text ?? string.Empty;
                state.DecodedBytes += Encoding.UTF8.GetByteCount(text);
                if (state.DecodedBytes > 32L * 1024 * 1024 || text.Length > MaxEmailBodyCharacters)
                {
                    throw new DocumentToolException("EML text exceeds the passive decoded-size limit.");
                }

                if (textPart.ContentType.MimeType == "text/html")
                {
                    ValidatePassiveEmailHtml(text);
                }
                return;
            case MimePart part when IsEmailAttachment(part):
                ValidateEmailAttachment(part, state, cancellationToken);
                return;
            default:
                throw new DocumentToolException("EML contains a non-passive or inline MIME entity.");
        }
    }

    private static bool IsEmailAttachment(MimePart part) =>
        part.IsAttachment || string.Equals(part.ContentDisposition?.Disposition, ContentDisposition.Attachment, StringComparison.OrdinalIgnoreCase);

    private static void ValidateEmailAttachment(MimePart part, EmailValidationState state, CancellationToken cancellationToken)
    {
        var extension = Path.GetExtension(part.FileName ?? string.Empty).ToLowerInvariant();
        if (!AllowedEmailAttachmentExtensions.Contains(extension))
        {
            throw new DocumentToolException("EML contains an attachment type outside the passive document allowlist.");
        }

        if (part.Content is null)
        {
            throw new DocumentToolException("EML attachment has no decodable content.");
        }

        using var memory = new MemoryStream();
        part.Content.DecodeTo(memory);
        state.DecodedBytes += memory.Length;
        if (memory.Length is 0 or > 8L * 1024 * 1024 || state.DecodedBytes > 32L * 1024 * 1024)
        {
            throw new DocumentToolException("EML attachment exceeds the passive decoded-size limit.");
        }

        memory.Position = 0;
        switch (extension)
        {
            case ".pdf":
                ValidatePdf(memory, [], cancellationToken);
                break;
            case ".docx":
                ValidateEmailOfficeAttachment(memory, extension, cancellationToken);
                break;
            case ".xlsx":
                ValidateEmailOfficeAttachment(memory, extension, cancellationToken);
                break;
            case ".pptx":
                ValidateEmailOfficeAttachment(memory, extension, cancellationToken);
                break;
            default:
                ValidatePassiveTextAttachment(memory, extension);
                break;
        }
    }

    private static void ValidateEmailOfficeAttachment(MemoryStream memory, string extension, CancellationToken cancellationToken)
    {
        var errors = new List<ArtifactValidationError>();
        switch (extension)
        {
            case ".docx":
                ValidateWordprocessing(memory, errors, cancellationToken);
                break;
            case ".xlsx":
                ValidateSpreadsheet(memory, errors, cancellationToken);
                break;
            case ".pptx":
                ValidatePresentation(memory, errors, cancellationToken);
                break;
        }

        if (errors.Count != 0)
        {
            throw new DocumentToolException("EML Office attachment failed structural validation.");
        }

        memory.Position = 0;
        if (!OpenCodePassiveArtifactValidation.IsPassiveArtifact(memory, extension))
        {
            throw new DocumentToolException("EML Office attachment contains active or external content outside the passive safe subset.");
        }
    }

    private static void ValidatePassiveTextAttachment(MemoryStream memory, string extension)
    {
        string text;
        try
        {
            text = new UTF8Encoding(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: true).GetString(memory.ToArray());
        }
        catch (DecoderFallbackException exception)
        {
            throw new DocumentToolException("EML text attachment is not valid UTF-8.", exception);
        }

        if (text.Length > MaxEmailBodyCharacters || text.Any(ch => char.IsControl(ch) && ch is not ('\r' or '\n' or '\t')))
        {
            throw new DocumentToolException("EML text attachment contains unsupported control characters or exceeds the size limit.");
        }

        if (extension is ".csv" or ".tsv" && OpenCodePassiveArtifactValidation.HasCsvFormulaInjection(text, extension == ".csv" ? ',' : '\t'))
        {
            throw new DocumentToolException("EML tabular text attachment starts a cell with a spreadsheet formula trigger.");
        }
    }

    private static MailboxAddress ParseMailbox(string value, string field)
    {
        ValidateGeneratedText(value, 320, field, allowEmpty: false);
        if (!MailboxAddress.TryParse(value, out var address))
        {
            throw new DocumentToolException($"{field} contains an invalid email address.");
        }

        return address;
    }

    private static IReadOnlyDictionary<string, string> ValidatePlaceholders(IReadOnlyList<EmailTemplateValueInput>? placeholders)
    {
        var result = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var placeholder in placeholders ?? [])
        {
            if (!PlaceholderNamePattern.IsMatch(placeholder.Name))
            {
                throw new DocumentToolException("Email placeholder names may contain letters, digits, space, underscore, dot and dash only.");
            }

            ValidateGeneratedText(placeholder.Value, 10_000, "email placeholder value", allowEmpty: true);
            result[placeholder.Name] = placeholder.Value;
        }

        return result;
    }

    private static void ValidateEmailPlaceholderValuesForHtml(string htmlBody, IReadOnlyDictionary<string, string> values)
    {
        foreach (var (name, value) in values)
        {
            if (!htmlBody.Contains("{{" + name + "}}", StringComparison.Ordinal))
            {
                continue;
            }

            if (value.IndexOfAny(['<', '>', '&', '\"', '\'']) >= 0)
            {
                throw new DocumentToolException("Email placeholder values used in the HTML representation cannot contain HTML-active characters because the passive EML subset cannot encode entities safely.");
            }
        }
    }

    private static string ApplyEmailPlaceholders(string text, IReadOnlyDictionary<string, string> values)
    {
        foreach (var (name, value) in values)
        {
            text = text.Replace("{{" + name + "}}", value, StringComparison.Ordinal);
        }

        return text;
    }

    private static void ValidateNoUnresolvedEmailPlaceholders(string subject, string textBody, string? htmlBody)
    {
        if (UnresolvedPlaceholderPattern.IsMatch(subject)
            || UnresolvedPlaceholderPattern.IsMatch(textBody)
            || htmlBody is not null && UnresolvedPlaceholderPattern.IsMatch(htmlBody))
        {
            throw new DocumentToolException("EML template output still contains unresolved {{placeholder}} fields.");
        }
    }

    private static string SanitizeEmailHeaderText(string value, int maximum)
    {
        var filtered = new string(value.Where(character => !char.IsControl(character)).Take(maximum).ToArray());
        return filtered.Trim();
    }

    private static string LimitEmailText(string value, ref bool truncated)
    {
        if (value.Length <= MaxEmailBodyCharacters)
        {
            return value;
        }

        truncated = true;
        return value[..MaxEmailBodyCharacters];
    }

    private static long GetAttachmentSize(MimePart part)
    {
        try
        {
            var stream = part.Content?.Stream;
            if (stream is null || !stream.CanSeek)
            {
                return 0;
            }

            return stream.Length;
        }
        catch (IOException)
        {
            return 0;
        }
    }

    private static ContentType ContentTypeForEmailAttachment(string extension)
    {
        var mime = extension.ToLowerInvariant() switch
        {
            ".docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            ".xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            ".pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            ".pdf" => "application/pdf",
            ".csv" => "text/csv",
            ".tsv" => "text/tab-separated-values",
            _ => "text/plain",
        };
        return ContentType.Parse(mime);
    }
}
