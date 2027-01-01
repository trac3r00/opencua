import { spawn } from "node:child_process";
import type { HudPlacement } from "../platform/hud-settings.js";
import type { ScreenPoint } from "./cursor-follow.js";

function psSingleQuote(value: string): string {
	return `'${value.replace(/'/g, "''")}'`;
}

export function windowsCursorPositionScript(): string {
	return [
		'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public struct WinPt { public int X; public int Y; } public static class WinCur { [DllImport(\\"user32.dll\\")] public static extern bool GetCursorPos(out WinPt p); }"',
		"$p = New-Object WinPt; [WinCur]::GetCursorPos([ref]$p) | Out-Null; Write-Output ($p.X.ToString() + ',' + $p.Y.ToString())",
	].join("; ");
}

export function parseWindowsCursorOutput(stdout: string): ScreenPoint | null {
	const match = /^\s*(-?\d+)\s*,\s*(-?\d+)\s*$/.exec(stdout.trim());
	if (match === null) return null;
	const x = Number.parseInt(match[1] ?? "", 10);
	const y = Number.parseInt(match[2] ?? "", 10);
	return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

export function windowsHotkeyStateScript(vkCodes: readonly number[]): string {
	const list = vkCodes.filter((code) => Number.isInteger(code) && code > 0 && code <= 255).join(",");
	return [
		'Add-Type -TypeDefinition "using System; using System.Runtime.InteropServices; public static class WinKey { [DllImport(\\"user32.dll\\")] public static extern short GetAsyncKeyState(int vKey); }"',
		`$all = $true; foreach ($k in @(${list})) { if (([WinKey]::GetAsyncKeyState($k) -band 0x8000) -eq 0) { $all = $false } }; if ($all) { Write-Output 'DOWN' } else { Write-Output 'UP' }`,
	].join("; ");
}

export function windowsSpeakScript(text: string, culture?: string): string {
	const select =
		culture === undefined
			? ""
			: `$v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq ${psSingleQuote(culture)} } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }; `;
	return `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${select}$s.Speak(${psSingleQuote(text)})`;
}

export function windowsListenScript(timeoutSec: number, locale: string): string {
	const secs = Math.max(1, Math.min(120, Math.round(timeoutSec)));
	return [
		"Add-Type -AssemblyName System.Speech",
		`$r = New-Object System.Speech.Recognition.SpeechRecognitionEngine([System.Globalization.CultureInfo]::GetCultureInfo(${psSingleQuote(locale)}))`,
		"$r.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))",
		"$r.SetInputToDefaultAudioDevice()",
		`$res = $r.Recognize([TimeSpan]::FromSeconds(${secs}))`,
		"if ($res -ne $null) { Write-Output $res.Text }",
	].join("; ");
}

export interface WindowsHudLaunchOptions {
	readonly feedDir: string;
	readonly placement: HudPlacement;
	readonly state?: string;
	readonly text?: string;
}

export function windowsHudScript(options: WindowsHudLaunchOptions): string {
	const topAnchor = options.placement === "notch" ? "8" : "[System.Windows.SystemParameters]::WorkArea.Height - 68";
	const title = psSingleQuote(options.text ?? "OpenCUA Buddy");
	const feedDir = psSingleQuote(options.feedDir);
	return [
		"Add-Type -AssemblyName PresentationFramework",
		"$w = New-Object System.Windows.Window",
		"$w.WindowStyle = 'None'; $w.AllowsTransparency = $true; $w.Topmost = $true; $w.ShowActivated = $false; $w.ShowInTaskbar = $false",
		"$w.Width = 420; $w.Height = 48; $w.Background = [System.Windows.Media.Brushes]::Transparent",
		`$w.Left = ([System.Windows.SystemParameters]::PrimaryScreenWidth - $w.Width) / 2; $w.Top = ${topAnchor}`,
		`$b = New-Object System.Windows.Controls.Border; $b.CornerRadius = 20; $b.Background = '#E61C1C1E'; $b.Padding = '12,6'`,
		`$t = New-Object System.Windows.Controls.TextBlock; $t.Text = ${title}; $t.Foreground = 'White'; $t.VerticalAlignment = 'Center'`,
		`$b.Child = $t; $w.Content = $b; $w.Tag = ${feedDir}; $w.ShowDialog() | Out-Null`,
	].join("; ");
}

export function launchWindowsBuddyHud(options: WindowsHudLaunchOptions): { readonly pid: number | undefined } {
	const child = spawn(
		"powershell.exe",
		["-NoProfile", "-STA", "-WindowStyle", "Hidden", "-Command", windowsHudScript(options)],
		{
			detached: true,
			stdio: "ignore",
		},
	);
	child.unref();
	return { pid: child.pid };
}

export interface BuddyPlatformCapabilities {
	readonly platform: NodeJS.Platform;
	readonly notchStyle: "hardware-notch" | "top-center-bar";
	readonly ttsBackend: "macos-say" | "windows-system-speech" | "none";
	readonly sttBackend: "macos-sfspeech" | "windows-system-speech" | "cloud-api";
	readonly cursorFollowBackend: "macos-cgevent-overlay" | "windows-user32-wpf" | "unsupported";
	readonly drawingBackend: "macos-cocoa-overlay" | "windows-wpf-overlay" | "svg-only";
}

export function buddyPlatformCapabilities(platform: NodeJS.Platform = process.platform): BuddyPlatformCapabilities {
	if (platform === "darwin") {
		return {
			platform,
			notchStyle: "hardware-notch",
			ttsBackend: "macos-say",
			sttBackend: "macos-sfspeech",
			cursorFollowBackend: "macos-cgevent-overlay",
			drawingBackend: "macos-cocoa-overlay",
		};
	}
	if (platform === "win32") {
		return {
			platform,
			notchStyle: "top-center-bar",
			ttsBackend: "windows-system-speech",
			sttBackend: "windows-system-speech",
			cursorFollowBackend: "windows-user32-wpf",
			drawingBackend: "windows-wpf-overlay",
		};
	}
	return {
		platform,
		notchStyle: "top-center-bar",
		ttsBackend: "none",
		sttBackend: "cloud-api",
		cursorFollowBackend: "unsupported",
		drawingBackend: "svg-only",
	};
}
