import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { platform as osPlatform } from "node:os";
import { isAbsolute } from "node:path";

const exec = promisify(execFile);
const windowsScript = [
  "Add-Type -AssemblyName System.Windows.Forms",
  "$dlg = New-Object System.Windows.Forms.OpenFileDialog",
  '$dlg.Title = "GPTFree - 导入账号文件"',
  '$dlg.Filter = "账号文件 (*.txt;*.json)|*.txt;*.json"',
  "$dlg.CheckFileExists = $true", "$dlg.Multiselect = $false",
  "if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {",
  "[Console]::OutputEncoding = [Text.Encoding]::UTF8; [Console]::WriteLine($dlg.FileName)", "}",
].join("; ");

export const nativePickerCommands = Object.freeze({
  win32: { bin: "powershell.exe", args: ["-NoProfile", "-STA", "-NonInteractive", "-Command", windowsScript] },
  darwin: { bin: "osascript", args: ["-e", 'POSIX path of (choose file with prompt "GPTFree - 导入账号文件" of type {"public.plain-text", "public.json"})'] },
  linux: { bin: "zenity", args: ["--file-selection", "--title=GPTFree - 导入账号文件", "--file-filter=Account files | *.txt *.json"] },
});

export function validAccountPath(path) {
  return typeof path === "string" && isAbsolute(path) && path.length <= 4096 &&
    !/[\0\r\n]/.test(path) && /\.(txt|json)$/i.test(path);
}

export async function pickAccountFile({ platform = osPlatform(), runner = exec, signal } = {}) {
  signal?.throwIfAborted();
  const command = nativePickerCommands[platform];
  if (!command) throw new Error("picker_unavailable");
  let output;
  try {
    output = await runner(command.bin, command.args, {
      windowsHide: true, timeout: 600000, maxBuffer: 8192, signal, shell: false,
    });
  } catch (error) {
    if (signal?.aborted || error.code === 1) return "";
    if (platform === "darwin" && String(error.stderr).includes("(-128)")) return "";
    throw new Error("picker_unavailable");
  }
  const path = String(output?.stdout ?? "").replace(/\r?\n$/, "");
  if (path && !validAccountPath(path)) throw new Error("invalid_file");
  return path;
}
