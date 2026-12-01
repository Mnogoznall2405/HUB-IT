using Hub.Assistant.Preflight.Core;
using Hub.Assistant.Preflight.Isolation;

namespace Hub.Assistant.Preflight.Checks;

public sealed class AppContainerProfileCheck : IPreflightCheck
{
    public string Id => "appcontainer.profile-probe";

    public string Name => "AppContainer profile create/SID/folder/delete probe";

    public Task<CheckOutcome> RunAsync(PreflightRunContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();
        var evidence = new Dictionary<string, object?>();
        PreflightAppContainerSession? session = null;
        AppContainerCleanupResult? cleanup = null;
        try
        {
            session = PreflightAppContainerSession.Create();
            evidence["profileName"] = session.ProfileName;
            evidence["packageSid"] = session.PackageSid;
            evidence["derivedPackageSid"] = session.DerivedPackageSid;
            evidence["derivedSidMatchesCreatedSid"] = string.Equals(session.PackageSid, session.DerivedPackageSid, StringComparison.OrdinalIgnoreCase);
            evidence["profilePath"] = session.ProfilePath;
            evidence["packageRootPath"] = session.PackageRootPath;
            evidence["profileFolderExistsBeforeDelete"] = Directory.Exists(session.ProfilePath);
            evidence["workspaceFolderExistsBeforeDelete"] = Directory.Exists(session.WorkspacePath);

            if (!string.Equals(session.PackageSid, session.DerivedPackageSid, StringComparison.OrdinalIgnoreCase))
            {
                return Task.FromResult(CheckOutcome.Failed("The derived AppContainer SID did not match the created profile SID.", evidence, "APPCONTAINER:SID_MISMATCH"));
            }

            if (!Directory.Exists(session.ProfilePath))
            {
                return Task.FromResult(CheckOutcome.Failed("The AppContainer profile folder was not present after profile creation.", evidence, "APPCONTAINER:PROFILE_FOLDER_MISSING"));
            }

            cleanup = session.Cleanup();
            evidence["profileDeleteSucceeded"] = cleanup.ProfileDeleteSucceeded;
            evidence["profileFolderRemoved"] = cleanup.FolderRemoved;
            evidence["noResidue"] = cleanup.NoResidue;
            if (cleanup.LastDeleteHResult.HasValue)
            {
                evidence["deleteHResult"] = HResultException.FormatHResult(cleanup.LastDeleteHResult.Value);
            }

            if (!string.IsNullOrWhiteSpace(cleanup.Error))
            {
                evidence["cleanupError"] = cleanup.Error;
            }

            if (!cleanup.ProfileDeleteSucceeded)
            {
                var code = cleanup.LastDeleteHResult.HasValue ? "HRESULT:" + HResultException.FormatHResult(cleanup.LastDeleteHResult.Value) : "APPCONTAINER:DELETE_FAILED";
                return Task.FromResult(CheckOutcome.Failed("DeleteAppContainerProfile failed for the probe profile.", evidence, code));
            }

            if (!cleanup.NoResidue)
            {
                return Task.FromResult(CheckOutcome.Failed("The AppContainer profile folder remained after deletion.", evidence, "APPCONTAINER:RESIDUE"));
            }

            return Task.FromResult(CheckOutcome.Passed("AppContainer profile creation, SID derivation, profile-folder verification, deletion and residue verification succeeded.", evidence));
        }
        catch (HResultException exception)
        {
            evidence["hresult"] = HResultException.FormatHResult(exception.HResultValue);
            evidence["operation"] = exception.Operation;
            evidence["exceptionMessage"] = exception.Message;
            return Task.FromResult(CheckOutcome.BlockedByPolicy(
                "Windows returned an exact HRESULT for the AppContainer profile probe.",
                evidence,
                exception.ErrorCode));
        }
        catch (UnauthorizedAccessException exception)
        {
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            return Task.FromResult(CheckOutcome.BlockedByPolicy("Access control denied the AppContainer profile probe.", evidence, "APPCONTAINER:ACCESS_DENIED"));
        }
        catch (Exception exception) when (exception is not OperationCanceledException)
        {
            evidence["exceptionType"] = exception.GetType().FullName;
            evidence["exceptionMessage"] = exception.Message;
            return Task.FromResult(CheckOutcome.Failed("The AppContainer profile probe failed.", evidence, "APPCONTAINER:" + exception.GetType().Name));
        }
        finally
        {
            if (session is not null && cleanup is null)
            {
                var finalCleanup = session.Cleanup();
                evidence["finalCleanupProfileDeleteSucceeded"] = finalCleanup.ProfileDeleteSucceeded;
                evidence["finalCleanupNoResidue"] = finalCleanup.NoResidue;
                if (!string.IsNullOrWhiteSpace(finalCleanup.Error))
                {
                    evidence["finalCleanupError"] = finalCleanup.Error;
                }
            }
        }
    }
}
