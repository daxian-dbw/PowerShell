// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

#nullable enable

using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Management.Automation;
using System.Text;

namespace Microsoft.PowerShell
{
    internal static class GitStartupFastPath
    {
        private const string GitPrefix = "git ";

        internal static bool TryRun(string[] args, out int exitCode)
        {
            exitCode = 0;
            if (args.Length < 3
                || !string.Equals(args[0], "-NoProfile", StringComparison.OrdinalIgnoreCase)
                || !string.Equals(args[1], "-Command", StringComparison.OrdinalIgnoreCase))
            {
                return false;
            }

            // Reuse command joining and leave policy-controlled startup to the host.
            var parser = new CommandLineParameterParser();
            parser.Parse(args);
            if (parser.AbortStartup
                || parser.InitialCommand is not string command
                || !command.StartsWith(GitPrefix, StringComparison.Ordinal)
                || CommandLineParameterParser.GetConfigurationNameFromGroupPolicy().Length != 0)
            {
                return false;
            }

            exitCode = Run(command.AsSpan(GitPrefix.Length));
            return true;
        }

        private static int Run(ReadOnlySpan<char> command)
        {
            var startInfo = new ProcessStartInfo { UseShellExecute = false };
            if (!TrySplitArguments(command, startInfo.ArgumentList))
            {
                Console.Error.WriteLine(ManagedEntranceStrings.GitFastPathUnterminatedQuote);
                return ConsoleHost.ExitCodeBadCommandLineParameter;
            }

            string? gitPath = ResolveGitPath();
            if (gitPath is null)
            {
                Console.Error.WriteLine(ManagedEntranceStrings.GitFastPathNotFound);
                return 127;
            }

            startInfo.FileName = gitPath;
            try
            {
                // Leave all three streams connected to the inherited handles.
                using Process process = Process.Start(startInfo)!;
                process.WaitForExit();
                return process.ExitCode;
            }
            catch (Win32Exception e)
            {
                Console.Error.WriteLine(ManagedEntranceStrings.GitFastPathLaunchFailed, gitPath, e.Message);
                return 126;
            }
        }

        private static string? ResolveGitPath()
        {
            string? path = Environment.GetEnvironmentVariable("PATH");
            if (string.IsNullOrEmpty(path))
            {
                return null;
            }

            bool isWindows = OperatingSystem.IsWindows();
            string executable = isWindows ? "git.exe" : "git";
            foreach (string entry in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
            {
                string directory = entry;
                if (isWindows && directory.Length >= 2 && directory[0] == '"' && directory[^1] == '"')
                {
                    directory = directory[1..^1];
                }

                if (directory.Length == 0)
                {
                    continue;
                }

                string candidate = Path.Combine(directory, executable);
                if (File.Exists(candidate) && (isWindows || Platform.NonWindowsIsExecutable(candidate)))
                {
                    return Path.GetFullPath(candidate);
                }
            }

            return null;
        }

        private static bool TrySplitArguments(ReadOnlySpan<char> command, IList<string> arguments)
        {
            var argument = new StringBuilder();
            char quote = '\0';
            bool started = false;
            foreach (char c in command)
            {
                if (quote != '\0')
                {
                    if (c == quote)
                    {
                        quote = '\0';
                    }
                    else
                    {
                        argument.Append(c);
                    }
                }
                else if (c is '\'' or '"')
                {
                    quote = c;
                    started = true;
                }
                else if (char.IsWhiteSpace(c))
                {
                    if (started)
                    {
                        arguments.Add(argument.ToString());
                        argument.Clear();
                        started = false;
                    }
                }
                else
                {
                    argument.Append(c);
                    started = true;
                }
            }

            if (quote != '\0')
            {
                return false;
            }

            if (started)
            {
                arguments.Add(argument.ToString());
            }

            return true;
        }
    }
}
