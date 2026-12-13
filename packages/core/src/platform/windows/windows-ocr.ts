import type { OcrTextEntry } from "../../accessibility/types.js";
import type { WindowTextRead } from "../../computer/interface.js";

type Word = Pick<OcrTextEntry, "text" | "frame">;
export type WindowsTextRead =
	| Exclude<WindowTextRead, { entries: unknown }>
	| { readonly entries: readonly (OcrTextEntry & { readonly words?: readonly Word[] })[] };

// Windows PowerShell 5.1's WinRT projection. No files, shell OCR programs or network service.
export const WINDOWS_OCR = String.raw`
function Wait-WinRTResult($operation, [Type]$resultType) {
  $task = $script:asTask.MakeGenericMethod($resultType).Invoke($null, @($operation))
  if (!$task.Wait(5000)) { throw 'Windows OCR timed out' }
  return $task.Result
}
function Read-WindowText($bitmap, $bounds, $region) {
  if (!$script:asTask) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
      $_.Name -eq 'AsTask' -and $_.IsGenericMethod -and $_.GetGenericArguments().Length -eq 1 -and
      $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name.StartsWith('IAsyncOperation')
    } | Select-Object -First 1
  }
  $ocrType = [Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
  $decoderType = [Windows.Graphics.Imaging.BitmapDecoder,Windows.Foundation,ContentType=WindowsRuntime]
  $engine = $ocrType::TryCreateFromUserProfileLanguages()
  if ($null -eq $engine) { throw 'No installed Windows OCR language for the user profile' }
  $crop = [Drawing.Rectangle]::new([int]$region.x - $bounds.Left, [int]$region.y - $bounds.Top,
                                   [int]$region.width, [int]$region.height)
  if ($crop.Left -lt 0 -or $crop.Top -lt 0 -or $crop.Width -le 0 -or $crop.Height -le 0 -or
      $crop.Right -gt $bitmap.Width -or $crop.Bottom -gt $bitmap.Height -or
      $crop.Width -gt $ocrType::MaxImageDimension -or $crop.Height -gt $ocrType::MaxImageDimension) {
    throw 'Invalid window OCR region'
  }
  $buffer = [IO.MemoryStream]::new()
  $part = $null; $stream = $null; $software = $null
  try {
    $part = $bitmap.Clone($crop, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $part.Save($buffer, [Drawing.Imaging.ImageFormat]::Png)
    $buffer.Position = 0
    $stream = [IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($buffer)
    $decoder = Wait-WinRTResult ($decoderType::CreateAsync($stream)) $decoderType
    $software = Wait-WinRTResult ($decoder.GetSoftwareBitmapAsync(
      [Windows.Graphics.Imaging.BitmapPixelFormat,Windows.Foundation,ContentType=WindowsRuntime]::Bgra8,
      [Windows.Graphics.Imaging.BitmapAlphaMode,Windows.Foundation,ContentType=WindowsRuntime]::Ignore
    )) ([Windows.Graphics.Imaging.SoftwareBitmap,Windows.Foundation,ContentType=WindowsRuntime])
    $result = Wait-WinRTResult ($engine.RecognizeAsync($software)) ([Windows.Media.Ocr.OcrResult,Windows.Foundation,ContentType=WindowsRuntime])
    $lines = foreach ($line in $result.Lines) {
      if (!$line.Words.Count) { continue }
      $x0 = $crop.Width; $y0 = $crop.Height; $x1 = 0; $y1 = 0
      $words = foreach ($word in $line.Words) {
        $box = $word.BoundingRect
        $x0 = [Math]::Min([double]$x0, $box.X); $y0 = [Math]::Min([double]$y0, $box.Y)
        $x1 = [Math]::Max([double]$x1, $box.X + $box.Width); $y1 = [Math]::Max([double]$y1, $box.Y + $box.Height)
        @{ text = $word.Text; frame = @{
          x = $region.x + $box.X; y = $region.y + $box.Y; width = $box.Width; height = $box.Height
        } }
      }
      # WinRT gives no confidence score. Zero means unknown, not a measured probability.
      @{ text = $line.Text; confidence = 0; words = @($words); frame = @{
        x = $region.x + $x0; y = $region.y + $y0; width = $x1 - $x0; height = $y1 - $y0
      } }
    }
    return @{ entries = @($lines) }
  } finally {
    if ($software) { $software.Dispose() }
    if ($stream) { $stream.Dispose() }
    if ($part) { $part.Dispose() }
    $buffer.Dispose()
  }
}`;
