using System;
using System.Globalization;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

// Also compiled with the .NET Framework compiler for the read-only endpoint tool.
namespace Hub.Agent.Core.Diagnostics
{
    internal sealed class MsiFailure
    {
        private const string Actions = "StopForUpgrade|CheckCleanSlate|VerifyUpdate|StartUpdated|CheckMigration|CheckRemoval|VerifyPilotFiles|ResumeAgent";
        private const string Standard = "LaunchConditions|InstallValidate|InstallInitialize|RemoveExistingProducts|InstallFiles|InstallFinalize|WriteRegistryValues|StartServices|StopServices|InstallServices";
        private static readonly Regex Custom = new Regex(
            @"\A(?:MSI \([sc]\) \([0-9a-fA-F]{2,4}:[0-9a-fA-F]{2,4}\) \[[0-9:]{12}\]: )?CustomAction (" +
            Actions + @") returned actual error code ([1-9][0-9]{0,4})(?: \(.*\))?\z");
        private static readonly Regex Ended = new Regex(
            @"\A(?:Action ended|Действие закончено) [0-9:]{7,8}: (" + Actions + "|" + Standard +
            @")\. (?:Return value|Возвращ[её]нное значение) 3\.\z");

        public readonly string Action;
        public readonly int? CustomCode;

        private MsiFailure(string action, int? code)
        {
            Action = action;
            CustomCode = code;
        }

#if NET8_0_OR_GREATER
        public static MsiFailure? Restore(string action, int? code)
        {
            if (code is < 1 or > 99999) return null;
            if (Array.IndexOf(Actions.Split('|'), action) < 0
                && (code.HasValue || Array.IndexOf(Standard.Split('|'), action) < 0)) return null;
            return new MsiFailure(action, code);
        }

        public static MsiFailure? Read(Stream stream)
#else
        public static MsiFailure Read(Stream stream)
#endif
        {
            if (stream.Length > 64L * 1024 * 1024) return null;
            try
            {
                return Scan(stream, new UTF8Encoding(false, true));
            }
            catch (DecoderFallbackException)
            {
                stream.Position = 0;
#if NET8_0_OR_GREATER
                Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
#endif
                return Scan(stream, Encoding.GetEncoding(1251));
            }
        }

#if NET8_0_OR_GREATER
        private static MsiFailure? Scan(Stream stream, Encoding encoding)
#else
        private static MsiFailure Scan(Stream stream, Encoding encoding)
#endif
        {
            using (var reader = new StreamReader(stream, encoding, true, 4096, true))
            {
                var line = new StringBuilder();
                while (true)
                {
                    int ch = reader.Read();
                    if (ch >= 0 && ch != '\r' && ch != '\n')
                    {
                        if (line.Length <= 4096) line.Append((char)ch);
                        continue;
                    }
                    if (line.Length > 0 && line.Length <= 4096)
                    {
                        string text = line.ToString();
                        var custom = Custom.Match(text);
                        if (custom.Success)
                            return new MsiFailure(custom.Groups[1].Value, int.Parse(custom.Groups[2].Value, CultureInfo.InvariantCulture));
                        var ended = Ended.Match(text);
                        if (ended.Success) return new MsiFailure(ended.Groups[1].Value, null);
                    }
                    if (ch < 0) return null;
                    line.Clear();
                }
            }
        }
    }
}
