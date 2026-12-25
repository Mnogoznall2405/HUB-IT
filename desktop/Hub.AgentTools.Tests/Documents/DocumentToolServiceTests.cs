using Xunit;
using System.IO.Compression;
using System.Text;
using ClosedXML.Excel;
using DocumentFormat.OpenXml;
using DocumentFormat.OpenXml.Packaging;
using DocumentFormat.OpenXml.Wordprocessing;
using Hub.AgentTools.Documents;
using Hub.AgentTools.Workspace;

namespace Hub.AgentTools.Tests.Documents;

public sealed class DocumentToolServiceTests
{
    [Theory]
    [InlineData("txt")]
    [InlineData("md")]
    [InlineData("markdown")]
    [InlineData("csv")]
    [InlineData("tsv")]
    [InlineData("log")]
    [InlineData("json")]
    [InlineData("xml")]
    [InlineData("yaml")]
    [InlineData("yml")]
    public async Task ReadDocument_ReadsBoundedUnicodeAsLiteralText(string extension)
    {
        using var fixture = new TestWorkspace();
        var path = $"input/test.{extension}";
        var contents = "\u041f\u0440\u0438\u0432\u0435\u0442 " + new string('x', 92) + "\U0001f642 suffix";
        fixture.WriteFile(path, [.. Encoding.Unicode.GetPreamble(), .. Encoding.Unicode.GetBytes(contents)]);
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync(path, maxChars: 100);

        Assert.Equal(extension, result.Format);
        Assert.True(result.Truncated);
        Assert.Equal(contents[..99], result.Text);
        Assert.Equal(64, result.Sha256.Length);
    }

    [Fact]
    public async Task TextValidation_RejectsInvalidEncodingAndBinaryControls()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/binary.txt", [0x61, 0, 0x62]);
        fixture.WriteFile("input/bad.md", [0xC3, 0x28]);
        var service = CreateService(fixture);

        foreach (var path in new[] { "input/binary.txt", "input/bad.md" })
        {
            var result = await service.ValidateArtifactAsync(path);
            Assert.False(result.Valid);
            Assert.Contains(result.Errors, error => error.Code == "document_rejected");
        }
    }

    [Fact]
    public async Task ExtractTables_TsvKeepsEmptyCellsAndEnforcesRowLimit()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/table.tsv", "A\tB\tC\nx\t\t\nz\t1\t2"u8.ToArray());
        var service = CreateService(fixture);

        var result = await service.ExtractTablesAsync("input/table.tsv", maxRows: 2);
        var table = Assert.Single(result.Tables);
        Assert.True(table.Truncated);
        Assert.Equal(new[] { "x", "", "" }, table.Rows[1]);
    }

    [Fact]
    public async Task ReadDocument_Extracts_xlsx_cells_with_provenance()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/report.xlsx", []));
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync("input/report.xlsx");

        Assert.Equal("xlsx", result.Format);
        Assert.Contains("Name", result.Text);
        Assert.Contains("Alpha", result.Text);
        Assert.Contains("42", result.Text);
        Assert.Equal(1, result.PagesOrSheets);
        Assert.Equal(1, result.TablesCount);
        Assert.Equal(64, result.Sha256.Length);
        Assert.False(result.Truncated);
    }



    [Theory]
    [InlineData("/ASCII85Decode")]
    [InlineData("/ASCIIHexDecode")]
    public async Task ReadDocument_DecodesBoundedPdfAsciiTransportFiltersEndToEnd(string filterName)
    {
        using var fixture = new TestWorkspace();
        var content = Encoding.ASCII.GetBytes("BT /F1 12 Tf 72 720 Td (ASCII transport inventory) Tj ET");
        var encodedContent = filterName == "/ASCII85Decode" ? EncodeAscii85(content) : EncodeAsciiHex(content);
        fixture.WriteFile("input/ascii-filter.pdf", CreatePdfWithNamedContentFilter(filterName, encodedContent));
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync("input/ascii-filter.pdf");

        Assert.Contains("ASCII transport inventory", result.Text);
    }

    [Theory]
    [InlineData("/ASCII85Decode", "!")]
    [InlineData("/ASCIIHexDecode", "0x>")]
    public async Task ReadDocument_RejectsMalformedPdfAsciiTransportFilters(string filterName, string encodedContent)
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/ascii-filter.pdf", CreatePdfWithNamedContentFilter(filterName, Encoding.ASCII.GetBytes(encodedContent)));
        var service = CreateService(fixture);

        await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadDocumentAsync("input/ascii-filter.pdf"));
    }

    [Fact]
    public async Task ReadDocument_RejectsRepeatedPdfContentStreamReferences()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/repeated-content.pdf", CreateRepeatedContentPdf(repeatCount: 129, streamBytes: 1024 * 1024));
        var service = CreateService(fixture);

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadDocumentAsync("input/repeated-content.pdf"));

        Assert.Contains("content", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReadDocument_RejectsDeepPdfPageTree()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/deep-pages.pdf", CreateNestedPageTreePdf(levels: 70));
        var service = CreateService(fixture);

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadDocumentAsync("input/deep-pages.pdf"));

        Assert.Contains("page tree", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task ReadDocument_ExtractsUppercasePdfExtensionThroughSameBoundedPath()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/SCANLESS.PDF", CreatePdf("Uppercase extension"));
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync("input/SCANLESS.PDF");

        Assert.Equal("pdf", result.Format);
        Assert.Contains("Uppercase extension", result.Text);
    }

    [Fact]
    public async Task ReadDocument_Extracts_docx_paragraphs_and_tables()
    {
        using var fixture = new TestWorkspace();
        CreateDocx(fixture.WriteFile("input/act.docx", []));
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync("input/act.docx");

        Assert.Equal("docx", result.Format);
        Assert.Contains("Synthetic act", result.Text);
        Assert.Contains("Equipment", result.Text);
        Assert.Equal(1, result.TablesCount);
    }

    [Fact]
    public async Task ReadDocument_AndReadPagesExtractTextLayerPdf()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scanless.pdf", CreatePdf("Inventory act 42"));
        var service = CreateService(fixture);

        var document = await service.ReadDocumentAsync("input/scanless.pdf");
        var pages = await service.ReadPagesAsync("input/scanless.pdf", "1");

        Assert.Equal("pdf", document.Format);
        Assert.Contains("Inventory act 42", document.Text);
        Assert.Equal(1, pages.TotalPages);
        Assert.Contains("Inventory act 42", pages.Pages[0].Text);
    }

    [Fact]
    public async Task ReadDocument_TextlessPdfReportsNeedsOcrWithoutInvokingOcr()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/scanned.pdf", CreatePdfWithContentStream([], filtered: false));
        var service = CreateService(fixture);

        var result = await service.ReadDocumentAsync("input/scanned.pdf");

        Assert.Equal(string.Empty, result.Text);
        Assert.Contains(result.Warnings, warning => warning.StartsWith("needs_ocr:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ExtractTables_ReturnsBoundedXlsxRowsAndMissingSheetWarning()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/report.xlsx", []));
        var service = CreateService(fixture);

        var tables = await service.ExtractTablesAsync("input/report.xlsx", maxRows: 1);
        var missing = await service.ExtractTablesAsync("input/report.xlsx", sheet: "missing");

        Assert.Single(tables.Tables);
        Assert.Single(tables.Tables[0].Rows);
        Assert.True(tables.Tables[0].Truncated);
        Assert.Contains(missing.Warnings, warning => warning.Contains("sheet_not_found", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ExtractTables_Returns_docx_table_rows()
    {
        using var fixture = new TestWorkspace();
        CreateDocx(fixture.WriteFile("input/act.docx", []));
        var service = CreateService(fixture);

        var result = await service.ExtractTablesAsync("input/act.docx");

        Assert.Single(result.Tables);
        Assert.Equal("Equipment", result.Tables[0].Rows[0][0]);
        Assert.Equal("Laptop", result.Tables[0].Rows[1][0]);
    }

    [Fact]
    public async Task CreateDocx_Creates_valid_roundtrippable_artifact_below_output()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);

        var created = await service.CreateDocxAsync(
            "output/act.docx",
            "Synthetic act",
            paragraphs: ["Created from structured agent input."],
            tables:
            [
                new DocumentTableInput(
                [
                    new[] { "Equipment", "Count" },
                    new[] { "Laptop", "2" },
                ]),
            ]);

        Assert.True(created.Valid, string.Join(" | ", created.Errors.Select(error => error.Description)));
        Assert.True(created.ReopenedOk);
        Assert.Equal(64, created.Sha256.Length);
        // The structure echo is measured on the reopened artifact: it is the evidence the agent
        // uses to confirm its batched input landed without any inspect/read-back pass.
        Assert.NotNull(created.Structure);
        var structure = created.Structure!;
        Assert.Equal(1, structure.Tables);
        Assert.Equal(2, structure.TableRows);
        Assert.True(structure.Paragraphs >= 2, $"expected title + body paragraphs, got {structure.Paragraphs}");
        var readBack = await service.ReadDocumentAsync("output/act.docx");
        Assert.Contains("Synthetic act", readBack.Text);
        Assert.Contains("Laptop", readBack.Text);
        Assert.Equal(1, readBack.TablesCount);

        var docxPath = Path.Combine(fixture.RootPath, "output", "act.docx");
        using (var reopened = WordprocessingDocument.Open(docxPath, false))
        {
            var borders = reopened.MainDocumentPart!.Document!.Body!.Descendants<TableBorders>().FirstOrDefault();
            Assert.NotNull(borders);
            foreach (var edge in new OpenXmlElement?[]
            {
                borders!.TopBorder, borders.LeftBorder, borders.BottomBorder,
                borders.RightBorder, borders.InsideHorizontalBorder, borders.InsideVerticalBorder,
            })
            {
                Assert.NotNull(edge);
                Assert.Equal("899FB5", ((BorderType)edge!).Color?.Value);
            }

            Assert.NotNull(reopened.MainDocumentPart.Document.Body.Descendants<TableHeader>().FirstOrDefault());
        }
    }

    [Fact]
    public async Task CreateDocx_Unknown_table_keys_surface_as_warnings()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);

        var table = new DocumentTableInput(
        [
            new[] { "Equipment", "Count" },
            new[] { "Laptop", "2" },
        ])
        {
            AdditionalProperties = new Dictionary<string, System.Text.Json.JsonElement>
            {
                ["rows2"] = System.Text.Json.JsonDocument.Parse("[]").RootElement.Clone(),
            },
        };

        var created = await service.CreateDocxAsync(
            "output/act.docx",
            "Synthetic act",
            paragraphs: ["Body."],
            tables: [table]);

        Assert.True(created.Valid, string.Join(" | ", created.Errors.Select(error => error.Description)));
        var warning = Assert.Single(created.Warnings, text => text.Contains("rows2", StringComparison.Ordinal));
        Assert.Contains("ignored", warning, StringComparison.Ordinal);
    }

    [Fact]
    public void DocumentTableInput_Deserialization_captures_unknown_keys()
    {
        // Production anomaly observed live: the model emitted {"rows":[...],"rows2":[...]} and the
        // extra key was silently dropped, which then forced a verification inspect. The capture
        // channel must survive the exact System.Text.Json deserialization the MCP layer performs.
        // The MCP layer talks camelCase on the wire (observed in production tool results).
        var options = new System.Text.Json.JsonSerializerOptions
        {
            PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase,
        };
        var input = System.Text.Json.JsonSerializer.Deserialize<DocumentTableInput>(
            """{"rows":[["a"]],"rows2":[["b"]]}""", options);

        Assert.NotNull(input?.Rows);

        Assert.NotNull(input?.AdditionalProperties);
        var extra = input!.AdditionalProperties!;
        Assert.True(extra.ContainsKey("rows2"));
        Assert.False(extra.ContainsKey("rows"));
    }

    [Fact]
    public async Task CreateXlsx_Creates_valid_roundtrippable_numbers_without_formulas()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);

        var created = await service.CreateXlsxAsync(
            "output/report.xlsx",
            "Data",
            rows:
            [
                new[] { "Name", "Amount", "Note" },
                new[] { "Alpha", "42.5", "=not-a-formula" },
            ],
            numericColumns: [2]);

        Assert.True(created.Valid, string.Join(" | ", created.Errors.Select(error => error.Description)));
        Assert.True(created.ReopenedOk);
        Assert.NotNull(created.Structure);
        var structure = created.Structure!;
        Assert.Equal(1, structure.Sheets);
        Assert.Equal(2, structure.Rows);
        var tables = await service.ExtractTablesAsync("output/report.xlsx");
        Assert.Equal("=not-a-formula", tables.Tables[0].Rows[1][2]);

        var fullPath = Path.Combine(fixture.RootPath, "output", "report.xlsx");
        using var workbook = new XLWorkbook(fullPath);
        var worksheet = workbook.Worksheet("Data");
        Assert.Equal(42.5m, worksheet.Cell(2, 2).GetValue<decimal>());
        var noteCell = worksheet.Cell(2, 3);
        Assert.False(noteCell.HasFormula);
        Assert.Equal(XLDataType.Text, noteCell.DataType);
        // The visible table grid is part of the artifact contract: outer and inside
        // lines are verified on the reopened file, not on the build input.
        foreach (var cell in new[] { worksheet.Cell(1, 1), worksheet.Cell(2, 2) })
        {
            Assert.Equal(XLBorderStyleValues.Thin, cell.Style.Border.TopBorder);
            Assert.Equal(XLBorderStyleValues.Thin, cell.Style.Border.BottomBorder);
            Assert.Equal(XLBorderStyleValues.Thin, cell.Style.Border.LeftBorder);
            Assert.Equal(XLBorderStyleValues.Thin, cell.Style.Border.RightBorder);
            Assert.Equal(XLColor.FromHtml("#899FB5"), cell.Style.Border.TopBorderColor);
        }
    }

    [Fact]
    public async Task CreateXlsx_Rejects_invalid_sheet_numeric_value_and_overwrite()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);
        var rows = new IReadOnlyList<string>[]
        {
            new[] { "Name", "Amount" },
            new[] { "Alpha", "42" },
        };

        await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateXlsxAsync("output/bad.xlsx", "bad/name", rows));
        await Assert.ThrowsAsync<DocumentToolException>(() => service.CreateXlsxAsync(
            "output/strict.xlsx",
            "Data",
            rows: [new[] { "Name", "Amount" }, new[] { "Alpha", "1,2" }],
            numericColumns: [2]));
        await Assert.ThrowsAsync<WorkspaceAccessException>(() => service.CreateXlsxAsync("input/report.xlsx", "Data", rows));
        var created = await service.CreateXlsxAsync("output/report.xlsx", "Data", rows, numericColumns: [2]);
        Assert.True(created.Valid, string.Join(" | ", created.Errors.Select(error => error.Description)));
        await Assert.ThrowsAsync<WorkspaceAccessException>(() => service.CreateXlsxAsync("output/report.xlsx", "Data", rows));
    }

    [Fact]
    public async Task ValidateArtifact_Accepts_valid_file_and_rejects_corrupt_file()
    {
        using var fixture = new TestWorkspace();
        CreateXlsx(fixture.WriteFile("input/valid.xlsx", []));
        fixture.WriteFile("input/corrupt.xlsx", [1, 2, 3, 4]);
        var service = CreateService(fixture);

        var valid = await service.ValidateArtifactAsync("input/valid.xlsx");
        var corrupt = await service.ValidateArtifactAsync("input/corrupt.xlsx");

        Assert.True(valid.Valid);
        Assert.True(valid.ReopenedOk);
        Assert.False(corrupt.Valid);
        Assert.NotEmpty(corrupt.Errors);
    }

    [Fact]
    public async Task ValidateArtifact_RejectsStructurallyValidOpenXmlAboveComplexityBudget()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/complex.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            string sheetXml;
            using (var reader = new StreamReader(entry.Open()))
            {
                sheetXml = await reader.ReadToEndAsync();
            }

            var rows = new StringBuilder();
            for (var row = 3; row < 130_003; row++)
            {
                rows.Append("<x:row r=\"").Append(row).Append("\"><x:c r=\"A").Append(row).Append("\"/></x:row>");
            }

            sheetXml = sheetXml.Replace("</x:sheetData>", rows + "</x:sheetData>", StringComparison.Ordinal);
            entry.Delete();
            var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml");
            await using var writer = new StreamWriter(replacement.Open());
            await writer.WriteAsync(sheetXml);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/complex.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsOversizedOpenXmlAttributeBeforeValidationOutput()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/long-attribute.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            string sheetXml;
            using (var reader = new StreamReader(entry.Open()))
            {
                sheetXml = await reader.ReadToEndAsync();
            }

            var longValue = new string('1', 1_100_000);
            sheetXml = sheetXml.Replace("summaryBelow=\"1\"", $"summaryBelow=\"{longValue}\"", StringComparison.Ordinal);
            entry.Delete();
            var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml");
            await using var writer = new StreamWriter(replacement.Open());
            await writer.WriteAsync(sheetXml);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/long-attribute.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsComplexOpenXmlPartWithoutXmlSuffix()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/complex-bin.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var sheetEntry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            string sheetXml;
            using (var reader = new StreamReader(sheetEntry.Open()))
            {
                sheetXml = await reader.ReadToEndAsync();
            }

            var rows = new StringBuilder();
            for (var row = 3; row < 130_003; row++)
            {
                rows.Append("<x:row r=\"").Append(row).Append("\"><x:c r=\"A").Append(row).Append("\"/></x:row>");
            }

            sheetXml = sheetXml.Replace("</x:sheetData>", rows + "</x:sheetData>", StringComparison.Ordinal);
            sheetEntry.Delete();
            var renamedSheet = archive.CreateEntry("xl/worksheets/sheet1.bin");
            await using (var writer = new StreamWriter(renamedSheet.Open()))
            {
                await writer.WriteAsync(sheetXml);
            }

            await ReplaceZipEntryTextAsync(
                archive,
                "[Content_Types].xml",
                "/xl/worksheets/sheet1.xml",
                "/xl/worksheets/sheet1.bin");
            await ReplaceZipEntryTextAsync(
                archive,
                "xl/_rels/workbook.xml.rels",
                "worksheets/sheet1.xml",
                "worksheets/sheet1.bin");
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/complex-bin.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsCompressedOpenXmlCommentExpansionByActualBytes()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/comment-bomb.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            await ReplaceSheetXmlWithLargeCommentAsync(archive, 64 * 1024 * 1024 + 1);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/comment-bomb.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("uncompressed", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_CountsOpenXmlCommentsTowardComplexityBudget()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/comment-complexity.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            await ReplaceSheetXmlWithLargeCommentAsync(archive, 1_100_000);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/comment-complexity.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_CountsOpenXmlAttributeNamesTowardComplexityBudget()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/long-attribute-name.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            string sheetXml;
            using (var reader = new StreamReader(entry.Open()))
            {
                sheetXml = await reader.ReadToEndAsync();
            }

            var longName = "a" + new string('b', 1_100_000);
            sheetXml = sheetXml.Replace("summaryBelow=\"1\"", $"{longName}=\"1\"", StringComparison.Ordinal);
            entry.Delete();
            var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml");
            await using var writer = new StreamWriter(replacement.Open());
            await writer.WriteAsync(sheetXml);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/long-attribute-name.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_ComplexityAccountingDoesNotOverflowOnRepeatedExpandedNamespaces()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/namespace-overflow.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            var longNamespace = "urn:" + new string('n', 300_000);
            var xml = new StringBuilder("<x:worksheet xmlns:x=\"http://schemas.openxmlformats.org/spreadsheetml/2006/main\" xmlns:p=\"");
            xml.Append(longNamespace).Append('"');
            for (var attributeIndex = 0; attributeIndex < 10_000; attributeIndex++)
            {
                xml.Append(" p:a").Append(attributeIndex).Append("=\"1\"");
            }

            xml.Append("><x:sheetData/></x:worksheet>");
            entry.Delete();
            var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml");
            await using var writer = new StreamWriter(replacement.Open());
            await writer.WriteAsync(xml.ToString());
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/namespace-overflow.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_FailsClosedForNegativeZip64EntryMetadata()
    {
        using var fixture = new TestWorkspace();
        var zipBytes = CreateSingleEntryZip64(ulong.MaxValue);
        fixture.WriteFile("input/zip64-negative.xlsx", zipBytes);
        long? observedEntryLength = null;
        try
        {
            using var probe = new ZipArchive(new MemoryStream(zipBytes, writable: false), ZipArchiveMode.Read);
            observedEntryLength = probe.Entries.Single().Length;
        }
        catch (InvalidDataException)
        {
            // Patched runtimes may reject the malformed ZIP before the worker can inspect metadata.
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/zip64-negative.xlsx");

        Assert.False(validation.Valid);
        if (observedEntryLength < 0)
        {
            Assert.Contains(validation.Errors, error => error.Code == "document_rejected"
                && (error.Description.Contains("negative ZIP metadata", StringComparison.OrdinalIgnoreCase)
                    || error.Description.Contains("ZIP central directory bounds", StringComparison.OrdinalIgnoreCase)
                    || error.Description.Contains("ZIP64", StringComparison.OrdinalIgnoreCase)));
        }
    }

    [Fact]
    public async Task ValidateArtifact_RejectsCompressedOpenXmlEmptyCommentCardinality()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/comment-cardinality.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
            string sheetXml;
            using (var reader = new StreamReader(entry.Open()))
            {
                sheetXml = await reader.ReadToEndAsync();
            }

            const string closingTag = "</x:worksheet>";
            var closingIndex = sheetXml.IndexOf(closingTag, StringComparison.Ordinal);
            Assert.True(closingIndex >= 0);
            entry.Delete();
            var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml", CompressionLevel.Fastest);
            await using var writer = new StreamWriter(replacement.Open());
            await writer.WriteAsync(sheetXml[..closingIndex]);
            var repeated = string.Concat(Enumerable.Repeat("<!---->", 10_000));
            for (var batch = 0; batch < 110; batch++)
            {
                await writer.WriteAsync(repeated);
            }

            await writer.WriteAsync(sheetXml[closingIndex..]);
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/comment-cardinality.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("complexity", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ValidateArtifact_RejectsExcessZipCentralDirectoryEntriesBeforeOpenXmlParsing()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/many-entries.xlsx", []);
        CreateXlsx(path);
        using (var fileStream = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
        using (var archive = new ZipArchive(fileStream, ZipArchiveMode.Update))
        {
            for (var index = 0; index < 2_100; index++)
            {
                archive.CreateEntry($"padding/{index % 10}.bin");
            }
        }

        var service = CreateService(fixture);
        var validation = await service.ValidateArtifactAsync("input/many-entries.xlsx");

        Assert.False(validation.Valid);
        Assert.Contains(validation.Errors, error => error.Code == "document_rejected" && error.Description.Contains("entry limit", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task ExtractTables_UsesRawXlsxValuesInsteadOfMaterializingCustomFormats()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/custom-format.xlsx", []);
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Data");
            var cell = sheet.Cell(1, 1);
            cell.Value = 123;
            cell.Style.NumberFormat.Format = string.Join(string.Empty, Enumerable.Repeat("\"x\"", 3_000));
            workbook.SaveAs(path);
        }

        var service = CreateService(fixture);
        var result = await service.ExtractTablesAsync("input/custom-format.xlsx", maxRows: 10);

        Assert.Equal("123", result.Tables[0].Rows[0][0]);
    }

    [Fact]
    public async Task ExtractTables_DoesNotMaterializeSparseWorksheetRectangle()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/sparse.xlsx", []);
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Data");
            sheet.Cell(1, 1).Value = "first";
            sheet.Cell(1_048_576, 16_384).Value = "last";
            workbook.SaveAs(path);
        }

        var service = CreateService(fixture);
        var result = await service.ExtractTablesAsync("input/sparse.xlsx", maxRows: 5_000);

        Assert.Single(result.Tables);
        Assert.Equal(2, result.Tables[0].Rows.Count);
        Assert.Equal("first", result.Tables[0].Rows[0][0]);
        Assert.Empty(result.Tables[0].Rows[1]);
        Assert.True(result.Tables[0].Truncated);
        Assert.DoesNotContain(result.Tables[0].Rows.SelectMany(row => row), value => value.Contains("last", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ExtractTables_EnforcesGlobalCharacterBudget()
    {
        using var fixture = new TestWorkspace();
        var path = fixture.WriteFile("input/large.xlsx", []);
        using (var workbook = new XLWorkbook())
        {
            var sheet = workbook.AddWorksheet("Data");
            var largeValue = new string('x', 2_000);
            for (var row = 1; row <= 130; row++)
            {
                sheet.Cell(row, 1).Value = largeValue;
            }

            workbook.SaveAs(path);
        }

        var service = CreateService(fixture);
        var result = await service.ExtractTablesAsync("input/large.xlsx", maxRows: 5_000);
        var characters = result.Tables.Sum(table => table.Rows.Sum(row => row.Sum(cell => cell.Length)));

        Assert.True(characters <= 250_000, $"characters={characters}");
        Assert.True(result.Tables[0].Truncated);
        Assert.Contains(result.Warnings, warning => warning.Contains("table_output_truncated", StringComparison.Ordinal));
    }

    [Fact]
    public async Task ReadDocument_Rejects_workspace_escape_even_when_extension_is_allowed()
    {
        using var fixture = new TestWorkspace();
        var service = CreateService(fixture);

        await Assert.ThrowsAsync<WorkspaceAccessException>(() => service.ReadDocumentAsync("../outside.pdf"));
    }

    [Fact]
    public async Task ReadPages_Parses_pdf_and_still_bounds_range_input()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/doc.pdf", CreatePdf("one"));
        var service = CreateService(fixture);

        await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadPagesAsync("input/doc.pdf", "2"));
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadPagesAsync("input/doc.pdf", "1-1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1,1"));
    }

    [Fact]
    public async Task ReadDocument_RejectsBoundedFlatePdf_and_stream_expansion_bomb_before_parsing()
    {
        using var fixture = new TestWorkspace();
        fixture.WriteFile("input/normal.pdf", CreateFlatePdf("Compressed inventory"));
        var bombContent = new byte[33 * 1024 * 1024];
        Array.Fill(bombContent, (byte)' ');
        fixture.WriteFile("input/bomb.pdf", CreatePdfWithContentStream(bombContent, filtered: true));
        var service = CreateService(fixture);

        var normal = await service.ReadDocumentAsync("input/normal.pdf");
        Assert.Contains("Compressed inventory", normal.Text);
        await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadDocumentAsync("input/bomb.pdf"));
    }

    [Fact]
    public async Task ReadDocument_RejectsPdfOperatorTokenAmplification()
    {
        using var fixture = new TestWorkspace();
        var operations = Encoding.ASCII.GetBytes(string.Concat(Enumerable.Repeat("q\n", 50_001)));
        fixture.WriteFile("input/operators.pdf", CreatePdfWithContentStream(operations, filtered: false));
        var service = CreateService(fixture);

        var exception = await Assert.ThrowsAsync<DocumentToolException>(() => service.ReadDocumentAsync("input/operators.pdf"));
        Assert.Contains("operator-token", exception.Message, StringComparison.OrdinalIgnoreCase);
    }

    private static DocumentToolService CreateService(TestWorkspace fixture)
    {
        return new DocumentToolService(new AgentWorkspace(fixture.RootPath));
    }

    private static void CreateXlsx(string path)
    {
        using var workbook = new XLWorkbook();
        var sheet = workbook.AddWorksheet("Data");
        sheet.Cell(1, 1).Value = "Name";
        sheet.Cell(1, 2).Value = "Amount";
        sheet.Cell(2, 1).Value = "Alpha";
        sheet.Cell(2, 2).Value = 42;
        workbook.SaveAs(path);
    }

    private static void CreateDocx(string path)
    {
        using var document = WordprocessingDocument.Create(path, WordprocessingDocumentType.Document);
        var mainPart = document.AddMainDocumentPart();
        mainPart.Document = new Document(new Body());
        var body = mainPart.Document.Body!;
        body.Append(new Paragraph(new Run(new Text("Synthetic act"))));
        var table = new Table();
        table.Append(new TableRow(new TableCell(new Paragraph(new Run(new Text("Equipment"))))));
        table.Append(new TableRow(new TableCell(new Paragraph(new Run(new Text("Laptop"))))));
        body.Append(table);
        mainPart.Document.Save();
    }

    private static async Task ReplaceSheetXmlWithLargeCommentAsync(ZipArchive archive, int commentBytes)
    {
        var entry = archive.GetEntry("xl/worksheets/sheet1.xml") ?? throw new InvalidOperationException("sheet XML missing");
        string sheetXml;
        using (var reader = new StreamReader(entry.Open()))
        {
            sheetXml = await reader.ReadToEndAsync();
        }

        const string closingTag = "</x:worksheet>";
        var closingIndex = sheetXml.IndexOf(closingTag, StringComparison.Ordinal);
        if (closingIndex < 0)
        {
            throw new InvalidOperationException("worksheet closing tag missing");
        }

        entry.Delete();
        var replacement = archive.CreateEntry("xl/worksheets/sheet1.xml");
        await using var writer = new StreamWriter(replacement.Open());
        await writer.WriteAsync(sheetXml[..closingIndex]);
        await writer.WriteAsync("<!--");
        var remaining = commentBytes;
        var chunk = new string(' ', Math.Min(1024 * 1024, remaining));
        while (remaining > 0)
        {
            var count = Math.Min(chunk.Length, remaining);
            if (count != chunk.Length)
            {
                chunk = new string(' ', count);
            }

            await writer.WriteAsync(chunk);
            remaining -= count;
        }

        await writer.WriteAsync("-->");
        await writer.WriteAsync(sheetXml[closingIndex..]);
    }

    private static byte[] CreateSingleEntryZip64(ulong zip64UncompressedLength)
    {
        var name = Encoding.ASCII.GetBytes("x.xml");
        var compressed = new byte[] { 0xb3, 0xa9, 0xd0, 0xb7, 0x03, 0x00 };
        const uint crc32 = 0x1226842b;
        var localExtra = CreateZip64Extra(4, (ulong)compressed.Length);
        var centralExtra = CreateZip64Extra(zip64UncompressedLength, (ulong)compressed.Length);

        using var output = new MemoryStream();
        using (var writer = new BinaryWriter(output, Encoding.UTF8, leaveOpen: true))
        {
            writer.Write(0x04034b50u);
            writer.Write((ushort)45);
            writer.Write((ushort)0);
            writer.Write((ushort)8);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write(crc32);
            writer.Write(0xffffffffu);
            writer.Write(0xffffffffu);
            writer.Write((ushort)name.Length);
            writer.Write((ushort)localExtra.Length);
            writer.Write(name);
            writer.Write(localExtra);
            writer.Write(compressed);

            var centralOffset = (ulong)output.Position;
            writer.Write(0x02014b50u);
            writer.Write((ushort)45);
            writer.Write((ushort)45);
            writer.Write((ushort)0);
            writer.Write((ushort)8);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write(crc32);
            writer.Write(0xffffffffu);
            writer.Write(0xffffffffu);
            writer.Write((ushort)name.Length);
            writer.Write((ushort)centralExtra.Length);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write(0u);
            writer.Write(0u);
            writer.Write(name);
            writer.Write(centralExtra);

            var centralSize = (ulong)output.Position - centralOffset;
            var zip64EndOffset = (ulong)output.Position;
            writer.Write(0x06064b50u);
            writer.Write(44UL);
            writer.Write((ushort)45);
            writer.Write((ushort)45);
            writer.Write(0u);
            writer.Write(0u);
            writer.Write(1UL);
            writer.Write(1UL);
            writer.Write(centralSize);
            writer.Write(centralOffset);

            writer.Write(0x07064b50u);
            writer.Write(0u);
            writer.Write(zip64EndOffset);
            writer.Write(1u);

            writer.Write(0x06054b50u);
            writer.Write((ushort)0);
            writer.Write((ushort)0);
            writer.Write((ushort)1);
            writer.Write((ushort)1);
            writer.Write((uint)centralSize);
            writer.Write((uint)centralOffset);
            writer.Write((ushort)0);
            writer.Flush();
        }

        return output.ToArray();

        static byte[] CreateZip64Extra(ulong uncompressedLength, ulong compressedLength)
        {
            using var extra = new MemoryStream();
            using var writer = new BinaryWriter(extra, Encoding.UTF8, leaveOpen: true);
            writer.Write((ushort)1);
            writer.Write((ushort)16);
            writer.Write(uncompressedLength);
            writer.Write(compressedLength);
            writer.Flush();
            return extra.ToArray();
        }
    }

    private static async Task ReplaceZipEntryTextAsync(ZipArchive archive, string entryName, string oldValue, string newValue)
    {
        var entry = archive.GetEntry(entryName) ?? throw new InvalidOperationException($"{entryName} missing");
        string content;
        using (var reader = new StreamReader(entry.Open()))
        {
            content = await reader.ReadToEndAsync();
        }

        content = content.Replace(oldValue, newValue, StringComparison.Ordinal);
        entry.Delete();
        var replacement = archive.CreateEntry(entryName);
        await using var writer = new StreamWriter(replacement.Open());
        await writer.WriteAsync(content);
    }

    private static byte[] EncodeAsciiHex(byte[] bytes)
    {
        return Encoding.ASCII.GetBytes(Convert.ToHexString(bytes) + ">");
    }

    private static byte[] EncodeAscii85(byte[] bytes)
    {
        var output = new StringBuilder(bytes.Length + (bytes.Length / 4) + 2);
        for (var offset = 0; offset < bytes.Length; offset += 4)
        {
            var length = Math.Min(4, bytes.Length - offset);
            uint value = 0;
            for (var index = 0; index < 4; index++)
            {
                value = (value << 8) | (index < length ? bytes[offset + index] : (byte)0);
            }

            if (length == 4 && value == 0)
            {
                output.Append('z');
                continue;
            }

            var encoded = new char[5];
            for (var index = 4; index >= 0; index--)
            {
                encoded[index] = (char)(value % 85 + 33);
                value /= 85;
            }

            output.Append(encoded, 0, length == 4 ? 5 : length + 1);
        }

        output.Append("~>");
        return Encoding.ASCII.GetBytes(output.ToString());
    }

    private static byte[] CreatePdf(string text)
    {
        static string EscapePdf(string value) => value.Replace("\\", "\\\\", StringComparison.Ordinal).Replace("(", "\\(", StringComparison.Ordinal).Replace(")", "\\)", StringComparison.Ordinal);
        var streamText = $"BT /F1 12 Tf 72 720 Td ({EscapePdf(text)}) Tj ET";
        return CreatePdfWithContentStream(Encoding.ASCII.GetBytes(streamText), filtered: false);
    }

    private static byte[] CreateFlatePdf(string text)
    {
        var streamText = $"BT /F1 12 Tf 72 720 Td ({text}) Tj ET";
        return CreatePdfWithContentStream(Encoding.ASCII.GetBytes(streamText), filtered: true);
    }

    private static byte[] CreatePdfWithContentStream(byte[] content, bool filtered)
    {
        var streamBytes = content;
        if (filtered)
        {
            using var compressed = new MemoryStream();
            using (var zlib = new ZLibStream(compressed, CompressionLevel.Fastest, leaveOpen: true))
            {
                zlib.Write(content, 0, content.Length);
            }

            streamBytes = compressed.ToArray();
        }

        return CreatePdfWithNamedContentFilter(filtered ? "/FlateDecode" : null, streamBytes);
    }

    private static byte[] CreatePdfWithNamedContentFilter(string? filterName, byte[] streamBytes)
    {
        var objects = new byte[5][];
        objects[0] = Encoding.ASCII.GetBytes("<< /Type /Catalog /Pages 2 0 R >>");
        objects[1] = Encoding.ASCII.GetBytes("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
        objects[2] = Encoding.ASCII.GetBytes("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>");
        using (var streamObject = new MemoryStream())
        {
            WriteAscii(streamObject, $"<< /Length {streamBytes.Length}{(filterName is null ? string.Empty : $" /Filter {filterName}")} >>\nstream\n");
            streamObject.Write(streamBytes, 0, streamBytes.Length);
            WriteAscii(streamObject, "\nendstream");
            objects[3] = streamObject.ToArray();
        }

        objects[4] = Encoding.ASCII.GetBytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
        return BuildPdf(objects);
    }

    private static byte[] CreateRepeatedContentPdf(int repeatCount, int streamBytes)
    {
        var streamBytesData = new byte[streamBytes];
        var references = string.Join(" ", Enumerable.Repeat("4 0 R", repeatCount));
        var objects = new byte[5][];
        objects[0] = Encoding.ASCII.GetBytes("<< /Type /Catalog /Pages 2 0 R >>");
        objects[1] = Encoding.ASCII.GetBytes("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
        objects[2] = Encoding.ASCII.GetBytes($"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents [{references}] >>");
        using (var streamObject = new MemoryStream())
        {
            WriteAscii(streamObject, $"<< /Length {streamBytesData.Length} >>\nstream\n");
            streamObject.Write(streamBytesData, 0, streamBytesData.Length);
            WriteAscii(streamObject, "\nendstream");
            objects[3] = streamObject.ToArray();
        }

        objects[4] = Encoding.ASCII.GetBytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
        return BuildPdf(objects);
    }

    private static byte[] CreateNestedPageTreePdf(int levels)
    {
        var objects = new List<byte[]> { Encoding.ASCII.GetBytes("<< /Type /Catalog /Pages 2 0 R >>") };
        for (var index = 0; index < levels; index++)
        {
            var parent = index > 0 ? $" /Parent {index + 1} 0 R" : string.Empty;
            objects.Add(Encoding.ASCII.GetBytes($"<< /Type /Pages /Kids [{index + 3} 0 R] /Count 1{parent} >>"));
        }

        var pageObjectNumber = levels + 2;
        objects.Add(Encoding.ASCII.GetBytes($"<< /Type /Page /Parent {pageObjectNumber - 1} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {pageObjectNumber + 2} 0 R >> >> /Contents {pageObjectNumber + 1} 0 R >>"));
        const string streamText = "BT /F1 12 Tf 72 720 Td (nested) Tj ET";
        using (var streamObject = new MemoryStream())
        {
            WriteAscii(streamObject, $"<< /Length {streamText.Length} >>\nstream\n{streamText}\nendstream");
            objects.Add(streamObject.ToArray());
        }

        objects.Add(Encoding.ASCII.GetBytes("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"));
        return BuildPdf(objects);
    }

    private static byte[] BuildPdf(IReadOnlyList<byte[]> objects)
    {
        using var output = new MemoryStream();
        WriteAscii(output, "%PDF-1.4\n");
        var offsets = new List<long> { 0 };
        for (var index = 0; index < objects.Count; index++)
        {
            offsets.Add(output.Position);
            WriteAscii(output, $"{index + 1} 0 obj\n");
            output.Write(objects[index], 0, objects[index].Length);
            WriteAscii(output, "\nendobj\n");
        }

        var xref = output.Position;
        WriteAscii(output, $"xref\n0 {objects.Count + 1}\n0000000000 65535 f \n");
        foreach (var offset in offsets.Skip(1))
        {
            WriteAscii(output, $"{offset:0000000000} 00000 n \n");
        }

        WriteAscii(output, $"trailer\n<< /Size {objects.Count + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n");
        return output.ToArray();
    }

    private static void WriteAscii(Stream stream, string value)
    {
        var bytes = Encoding.ASCII.GetBytes(value);
        stream.Write(bytes, 0, bytes.Length);
    }
}
