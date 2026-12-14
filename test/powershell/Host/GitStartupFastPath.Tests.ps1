# Copyright (c) Microsoft Corporation.
# Licensed under the MIT License.

using namespace System.Diagnostics
using namespace System.IO

Describe 'Git startup fast path' -Tag CI {
    BeforeAll {
        $pwshPath = Join-Path $PSHOME ($IsWindows ? 'pwsh.exe' : 'pwsh')
        $gitName = $IsWindows ? 'git.exe' : 'git'
        $gitCommand = Get-Command $gitName -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        $emptyPath = (New-Item -ItemType Directory -Path (Join-Path $TestDrive 'empty')).FullName
        $workingPath = (New-Item -ItemType Directory -Path (Join-Path $TestDrive 'working')).FullName

        function Invoke-GitStartup([string[]]$Argument, [string]$InputText, [string]$SearchPath = $env:PATH) {
            $startInfo = [ProcessStartInfo]@{
                FileName = $pwshPath
                WorkingDirectory = $workingPath
                UseShellExecute = $false
                RedirectStandardInput = $true
                RedirectStandardOutput = $true
                RedirectStandardError = $true
            }
            $startInfo.Environment['PATH'] = $SearchPath
            $startInfo.Environment['LC_ALL'] = 'C'
            foreach ($value in $Argument) {
                $startInfo.ArgumentList.Add($value)
            }

            $process = [Process]::Start($startInfo)
            try {
                $stdout = $process.StandardOutput.ReadToEndAsync()
                $stderr = $process.StandardError.ReadToEndAsync()
                $process.StandardInput.Write($InputText)
                $process.StandardInput.Close()
                if (-not $process.WaitForExit(20000)) {
                    $process.Kill($true)
                    throw 'pwsh did not exit within 20 seconds.'
                }

                @{
                    ExitCode = $process.ExitCode
                    StdOut = $stdout.GetAwaiter().GetResult().TrimEnd()
                    StdErr = $stderr.GetAwaiter().GetResult().TrimEnd()
                }
            }
            finally {
                $process.Dispose()
            }
        }
    }

    It 'handles quotes and empty arguments without evaluating PowerShell syntax' {
        if (-not $gitCommand) {
            Set-ItResult -Skipped -Because 'Git is not installed on PATH.'
            return
        }

        $gitArguments = 'git rev-parse --sq-quote ''two words'' "more words" "" $literal | >'
        $result = Invoke-GitStartup -Argument '-nOPROFILE', '-COMMAND', $gitArguments
        $result.ExitCode | Should -Be 0
        $result.StdOut | Should -BeExactly " 'two words' 'more words' '' '`$literal' '|' '>'"
        $result.StdErr | Should -BeNullOrEmpty
    }

    It 'joins command pieces and lets Git read redirected stdin' {
        if (-not $gitCommand) {
            Set-ItResult -Skipped -Because 'Git is not installed on PATH.'
            return
        }

        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git', 'hash-object --stdin' -InputText 'hello'
        $result.ExitCode | Should -Be 0
        $result.StdOut | Should -BeExactly 'b6fc4c620b67d95f953a5c1c1230aaab5db5a1b0'
        $result.StdErr | Should -BeNullOrEmpty
    }

    It 'preserves Git stderr and a nonzero exit code' {
        if (-not $gitCommand) {
            Set-ItResult -Skipped -Because 'Git is not installed on PATH.'
            return
        }

        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git --fast-path-invalid-option'
        $result.ExitCode | Should -Be 129
        $result.StdOut | Should -BeNullOrEmpty
        $result.StdErr | Should -Match 'fast-path-invalid-option'
    }

    It 'reports an unterminated quote before looking up Git' {
        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git "unclosed' -SearchPath $emptyPath
        $result.ExitCode | Should -Be 64
        $result.StdOut | Should -BeNullOrEmpty
        $result.StdErr | Should -Match 'unterminated quote'
    }

    It 'does not implicitly search the current directory or empty PATH entries' {
        $candidate = Join-Path $workingPath $gitName
        Set-Content -LiteralPath $candidate -Value 'not an executable image'
        if (-not $IsWindows) {
            [File]::SetUnixFileMode($candidate, [UnixFileMode]'UserRead, UserExecute')
        }

        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git --version' -SearchPath "$emptyPath$([Path]::PathSeparator)"
        $result.ExitCode | Should -Be 127
        $result.StdErr | Should -Match 'not found on PATH'
    }

    It 'reports a launch failure for an invalid executable image' {
        $candidate = Join-Path $TestDrive $gitName
        Set-Content -LiteralPath $candidate -Value 'not an executable image'
        if (-not $IsWindows) {
            [File]::SetUnixFileMode($candidate, [UnixFileMode]'UserRead, UserExecute')
        }

        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git --version' -SearchPath $TestDrive
        $result.ExitCode | Should -Be 126
        $result.StdErr | Should -Match 'Could not start Git'
    }

    It 'skips a Git candidate that is not executable on Unix' -Skip:$IsWindows {
        $directory = (New-Item -ItemType Directory -Path (Join-Path $TestDrive 'not-executable')).FullName
        $candidate = Join-Path $directory $gitName
        Set-Content -LiteralPath $candidate -Value 'not executable'
        [File]::SetUnixFileMode($candidate, [UnixFileMode]::UserRead)

        $result = Invoke-GitStartup -Argument '-NoProfile', '-Command', 'git --version' -SearchPath $directory
        $result.ExitCode | Should -Be 127
        $result.StdErr | Should -Match 'not found on PATH'
    }

    It 'leaves <Scenario> on the normal startup path' -TestCases @(
        @{ Scenario = 'a command without the literal prefix'; Argument = '-NoProfile', '-Command', 'Write-Output engine' }
        @{ Scenario = 'a command with leading whitespace'; Argument = '-NoProfile', '-Command', ' git ()'; SyntaxError = $true }
        @{ Scenario = 'a differently cased command'; Argument = '-NoProfile', '-Command', 'Git ()'; SyntaxError = $true }
        @{ Scenario = 'a tab after git'; Argument = '-NoProfile', '-Command', "git`t()"; SyntaxError = $true }
        @{ Scenario = 'an abbreviated switch'; Argument = '-NoProfile', '-c', 'git ()'; SyntaxError = $true }
        @{ Scenario = 'an option before the startup switches'; Argument = '-NoLogo', '-NoProfile', '-Command', 'git ()'; SyntaxError = $true }
    ) {
        param([string]$Scenario, [string[]]$Argument, [bool]$SyntaxError)

        $result = Invoke-GitStartup -Argument $Argument -SearchPath $emptyPath
        if ($SyntaxError) {
            $result.ExitCode | Should -Be 1
            $result.StdErr | Should -Match 'ParserError'
        }
        else {
            $result.ExitCode | Should -Be 0
            $result.StdOut | Should -BeExactly 'engine'
        }
    }
}
