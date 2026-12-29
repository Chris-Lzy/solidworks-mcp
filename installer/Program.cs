using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Cache;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("SOLIDWORKS 2026 MCP 一键安装器")]
[assembly: AssemblyDescription("SOLIDWORKS 2026 MCP (63 工具) 与实时 Web 控制台一键安装、跨机迁移及客户端自动注册工具")]
[assembly: AssemblyCompany("Loncoo")]
[assembly: AssemblyProduct("SolidWorks MCP")]
[assembly: AssemblyCopyright("Copyright (c) 2026 Loncoo. All Rights Reserved.")]
[assembly: AssemblyVersion("1.1.0.0")]
[assembly: AssemblyFileVersion("1.1.0.0")]

namespace SolidWorksMcp.Setup
{
    static class Program
    {
        public const string AppVersion = "1.1.0";
        public const string ManifestUrl = "https://loncoo.com/solidworks-mcp/version.json";
        public const string RepoUrl = "https://github.com/Chris-Lzy/solidworks-mcp";
        public const string RegKeyPath = @"Software\Loncoo\SolidWorksMCP";
        public const string ResourceName = "SolidWorksMcp.payload.zip";
        public const string McpServerKey = "solidworks-2026";

        [DllImport("kernel32.dll")]
        private static extern bool AttachConsole(int dwProcessId);

        [STAThread]
        static int Main(string[] args)
        {
            ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12;

            bool silent = false;
            bool noRegister = false;
            bool noShortcut = false;
            bool noLaunch = false;
            bool noPip = false;
            bool checkUpdate = false;
            bool showVersion = false;
            string customDir = "";
            string customNode = "";
            string customPython = "";

            if (args != null)
            {
                for (int i = 0; i < args.Length; i++)
                {
                    string a = args[i] ?? "";
                    if (a.Equals("/silent", StringComparison.OrdinalIgnoreCase) || a.Equals("--silent", StringComparison.OrdinalIgnoreCase))
                        silent = true;
                    else if (a.Equals("--no-register", StringComparison.OrdinalIgnoreCase))
                        noRegister = true;
                    else if (a.Equals("--no-shortcut", StringComparison.OrdinalIgnoreCase))
                        noShortcut = true;
                    else if (a.Equals("--no-launch", StringComparison.OrdinalIgnoreCase))
                        noLaunch = true;
                    else if (a.Equals("--no-pip", StringComparison.OrdinalIgnoreCase))
                        noPip = true;
                    else if (a.Equals("--check-update", StringComparison.OrdinalIgnoreCase))
                        checkUpdate = true;
                    else if (a.Equals("--version", StringComparison.OrdinalIgnoreCase) || a.Equals("-V", StringComparison.OrdinalIgnoreCase))
                        showVersion = true;
                    else if (a.Equals("--dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                        customDir = args[++i];
                    else if (a.Equals("--node", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                        customNode = args[++i];
                    else if (a.Equals("--python", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                        customPython = args[++i];
                }
            }

            if (showVersion)
            {
                AttachConsole(-1);
                Console.WriteLine("SolidWorks MCP Setup v" + AppVersion);
                return 0;
            }

            if (checkUpdate)
            {
                AttachConsole(-1);
                string msg;
                bool ok = UpdateChecker.Check(out msg);
                Console.WriteLine(msg);
                return ok ? 0 : 1;
            }

            if (silent)
            {
                AttachConsole(-1);
                try
                {
                    string installDir = string.IsNullOrWhiteSpace(customDir) ? InstallEngine.GetDefaultInstallDir() : customDir;
                    string nodePath = string.IsNullOrWhiteSpace(customNode) ? EnvLocator.FindNode() : customNode;
                    bool hasPyWin32 = false;
                    string pyPath = string.IsNullOrWhiteSpace(customPython)
                        ? EnvLocator.FindPython(installDir, out hasPyWin32)
                        : customPython;
                    if (!string.IsNullOrWhiteSpace(customPython))
                        hasPyWin32 = EnvLocator.HasPyWin32(customPython);

                    InstallOptions opt = new InstallOptions();
                    opt.InstallDir = installDir;
                    opt.NodeExePath = nodePath;
                    opt.PythonExePath = pyPath;
                    opt.InstallPyWin32IfMissing = !noPip && !hasPyWin32;
                    opt.RegisterAntigravity = !noRegister;
                    opt.RegisterGeminiCli = !noRegister;
                    opt.CreateShortcuts = !noShortcut;
                    opt.LaunchAfterInstall = !noLaunch;
                    InstallEngine.Install(opt, delegate(string line) { Console.WriteLine(line); });
                    return 0;
                }
                catch (Exception ex)
                {
                    Console.Error.WriteLine("[ERROR] " + ex.Message);
                    return 1;
                }
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new SetupForm());
            return 0;
        }
    }

    sealed class InstallOptions
    {
        public string InstallDir;
        public string NodeExePath;
        public string PythonExePath;
        public bool InstallPyWin32IfMissing;
        public bool RegisterAntigravity;
        public bool RegisterGeminiCli;
        public bool CreateShortcuts;
        public bool LaunchAfterInstall;
    }

    static class EnvLocator
    {
        public static string FindSolidWorks()
        {
            List<string> candidates = new List<string>();
            ScanUninstallForExe(Registry.LocalMachine, @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall", "SOLIDWORKS", "SLDWORKS.exe", candidates);
            ScanUninstallForExe(Registry.LocalMachine, @"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall", "SOLIDWORKS", "SLDWORKS.exe", candidates);

            string[] drives = new string[] { @"C:\", @"D:\", @"E:\" };
            string[] relPaths = new string[] {
                @"Program Files\SOLIDWORKS Corp\SOLIDWORKS\SLDWORKS.exe",
                @"SW2026\SOLIDWORKS\SLDWORKS.exe",
                @"SW2025\SOLIDWORKS\SLDWORKS.exe",
                @"SW2024\SOLIDWORKS\SLDWORKS.exe",
                @"SOLIDWORKS Corp\SOLIDWORKS\SLDWORKS.exe"
            };
            for (int d = 0; d < drives.Length; d++)
            {
                for (int r = 0; r < relPaths.Length; r++)
                    candidates.Add(Path.Combine(drives[d], relPaths[r]));
            }

            for (int i = 0; i < candidates.Count; i++)
            {
                string c = candidates[i];
                if (!string.IsNullOrWhiteSpace(c) && File.Exists(c))
                    return Path.GetFullPath(c);
            }
            return "";
        }

        public static string FindNode()
        {
            List<string> candidates = new List<string>();
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim();
                if (d.Length > 0) candidates.Add(Path.Combine(d, "node.exe"));
            }
            candidates.Add(@"C:\Program Files\nodejs\node.exe");
            candidates.Add(@"C:\Program Files (x86)\nodejs\node.exe");
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(localApp))
                candidates.Add(Path.Combine(localApp, @"Programs\nodejs\node.exe"));

            for (int i = 0; i < candidates.Count; i++)
            {
                string c = candidates[i];
                if (!string.IsNullOrWhiteSpace(c) && File.Exists(c))
                    return Path.GetFullPath(c);
            }
            return "";
        }

        public static string ProbeNodeVersion(string nodePath)
        {
            return RunShortProbe(nodePath, "-v");
        }

        public static string FindPython(string installDir, out bool hasPyWin32)
        {
            hasPyWin32 = false;
            List<string> candidates = new List<string>();
            string envPy = Environment.GetEnvironmentVariable("SW_MCP_PYTHON");
            if (!string.IsNullOrWhiteSpace(envPy)) candidates.Add(envPy.Trim().Trim('"'));

            if (!string.IsNullOrWhiteSpace(installDir))
            {
                string saved = Path.Combine(installDir, @"runtime\python.path");
                if (File.Exists(saved))
                {
                    try
                    {
                        string p = File.ReadAllText(saved, Encoding.UTF8).Trim().Trim('"');
                        if (!string.IsNullOrWhiteSpace(p)) candidates.Add(p);
                    }
                    catch { }
                }
                candidates.Add(Path.Combine(installDir, @".venv\Scripts\python.exe"));
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(';');
            for (int i = 0; i < dirs.Length; i++)
            {
                string d = dirs[i].Trim();
                if (d.Length > 0 && d.IndexOf("WindowsApps", StringComparison.OrdinalIgnoreCase) < 0)
                    candidates.Add(Path.Combine(d, "python.exe"));
            }

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(localApp))
            {
                string pyRoot = Path.Combine(localApp, @"Programs\Python");
                if (Directory.Exists(pyRoot))
                {
                    try
                    {
                        string[] sub = Directory.GetDirectories(pyRoot, "Python3*");
                        Array.Sort(sub, StringComparer.OrdinalIgnoreCase);
                        Array.Reverse(sub);
                        for (int i = 0; i < sub.Length; i++)
                            candidates.Add(Path.Combine(sub[i], "python.exe"));
                    }
                    catch { }
                }
            }
            string[] rootPy = new string[] { @"C:\Python313\python.exe", @"C:\Python312\python.exe", @"C:\Python311\python.exe", @"C:\Python310\python.exe" };
            for (int i = 0; i < rootPy.Length; i++) candidates.Add(rootPy[i]);

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string firstValidPy = "";
            for (int i = 0; i < candidates.Count; i++)
            {
                string c = candidates[i];
                if (string.IsNullOrWhiteSpace(c) || !File.Exists(c)) continue;
                string full = Path.GetFullPath(c);
                if (!seen.Add(full)) continue;
                if (HasPyWin32(full))
                {
                    hasPyWin32 = true;
                    return full;
                }
                if (string.IsNullOrEmpty(firstValidPy) && !string.IsNullOrWhiteSpace(ProbePythonVersion(full)))
                {
                    firstValidPy = full;
                }
            }
            return firstValidPy;
        }

        public static string ProbePythonVersion(string pyPath)
        {
            return RunShortProbe(pyPath, "--version");
        }

        public static bool HasPyWin32(string pyPath)
        {
            if (string.IsNullOrWhiteSpace(pyPath) || !File.Exists(pyPath)) return false;
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(pyPath, "-c \"import pythoncom, win32com.client\"");
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    if (!p.WaitForExit(5000)) { try { p.Kill(); } catch { } return false; }
                    return p.ExitCode == 0;
                }
            }
            catch
            {
                return false;
            }
        }

        private static string RunShortProbe(string exePath, string args)
        {
            if (string.IsNullOrWhiteSpace(exePath) || !File.Exists(exePath)) return "";
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(exePath, args);
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    string outText = p.StandardOutput.ReadToEnd();
                    string errText = p.StandardError.ReadToEnd();
                    p.WaitForExit(3500);
                    string combined = string.IsNullOrWhiteSpace(outText) ? errText : outText;
                    string[] lines = (combined ?? "").Split(new char[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                    return lines.Length > 0 ? lines[0].Trim() : "";
                }
            }
            catch
            {
                return "";
            }
        }

        private static void ScanUninstallForExe(RegistryKey root, string subKeyPath, string nameFilter, string exeName, List<string> candidates)
        {
            try
            {
                using (RegistryKey key = root.OpenSubKey(subKeyPath))
                {
                    if (key == null) return;
                    string[] names = key.GetSubKeyNames();
                    for (int i = 0; i < names.Length; i++)
                    {
                        try
                        {
                            using (RegistryKey sub = key.OpenSubKey(names[i]))
                            {
                                if (sub == null) continue;
                                string dn = Convert.ToString(sub.GetValue("DisplayName") ?? "");
                                if (dn.IndexOf(nameFilter, StringComparison.OrdinalIgnoreCase) < 0) continue;
                                string loc = Convert.ToString(sub.GetValue("InstallLocation") ?? "").Trim().Trim('"');
                                if (!string.IsNullOrWhiteSpace(loc))
                                {
                                    candidates.Add(Path.Combine(loc, exeName));
                                    candidates.Add(Path.Combine(loc, @"SOLIDWORKS\" + exeName));
                                }
                                string icon = Convert.ToString(sub.GetValue("DisplayIcon") ?? "").Trim();
                                if (!string.IsNullOrWhiteSpace(icon))
                                {
                                    string iconPath = icon.Split(',')[0].Trim().Trim('"');
                                    string iconDir = Path.GetDirectoryName(iconPath);
                                    if (!string.IsNullOrWhiteSpace(iconDir))
                                        candidates.Add(Path.Combine(iconDir, exeName));
                                }
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
        }
    }

    static class PrettyJson
    {
        public static string Serialize(object obj)
        {
            StringBuilder sb = new StringBuilder();
            WriteValue(obj, sb, 0);
            sb.Append("\r\n");
            return sb.ToString();
        }

        private static void WriteValue(object val, StringBuilder sb, int indent)
        {
            if (val == null) { sb.Append("null"); return; }
            if (val is bool) { sb.Append(((bool)val) ? "true" : "false"); return; }
            if (val is string) { WriteString((string)val, sb); return; }
            if (val is int || val is long || val is double || val is float || val is decimal)
            {
                sb.Append(Convert.ToString(val, CultureInfo.InvariantCulture));
                return;
            }
            IDictionary dict = val as IDictionary;
            if (dict != null)
            {
                if (dict.Count == 0) { sb.Append("{}"); return; }
                sb.Append("{\r\n");
                int idx = 0;
                foreach (DictionaryEntry entry in dict)
                {
                    if (idx > 0) sb.Append(",\r\n");
                    AppendIndent(sb, indent + 2);
                    WriteString(Convert.ToString(entry.Key), sb);
                    sb.Append(": ");
                    WriteValue(entry.Value, sb, indent + 2);
                    idx++;
                }
                sb.Append("\r\n");
                AppendIndent(sb, indent);
                sb.Append("}");
                return;
            }
            IEnumerable list = val as IEnumerable;
            if (list != null)
            {
                List<object> items = new List<object>();
                foreach (object item in list) items.Add(item);
                if (items.Count == 0) { sb.Append("[]"); return; }
                sb.Append("[\r\n");
                for (int i = 0; i < items.Count; i++)
                {
                    if (i > 0) sb.Append(",\r\n");
                    AppendIndent(sb, indent + 2);
                    WriteValue(items[i], sb, indent + 2);
                }
                sb.Append("\r\n");
                AppendIndent(sb, indent);
                sb.Append("]");
                return;
            }
            WriteString(Convert.ToString(val, CultureInfo.InvariantCulture), sb);
        }

        private static void AppendIndent(StringBuilder sb, int count)
        {
            for (int i = 0; i < count; i++) sb.Append(' ');
        }

        private static void WriteString(string s, StringBuilder sb)
        {
            sb.Append('"');
            for (int i = 0; i < s.Length; i++)
            {
                char c = s[i];
                switch (c)
                {
                    case '"': sb.Append("\\\""); break;
                    case '\\': sb.Append("\\\\"); break;
                    case '\b': sb.Append("\\b"); break;
                    case '\f': sb.Append("\\f"); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                            sb.Append("\\u" + ((int)c).ToString("x4", CultureInfo.InvariantCulture));
                        else
                            sb.Append(c);
                        break;
                }
            }
            sb.Append('"');
        }
    }

    sealed class UpdateInfo
    {
        public string LatestVersion;
        public string DownloadUrl;
        public string Sha256;
        public string SizeMB;
        public long SizeBytes;
        public string Changelog;
        public bool Force;
        public bool HasUpdate;
        public string Summary;
    }

    static class UpdateChecker
    {
        public static bool FetchInfo(out UpdateInfo info, out string error)
        {
            info = null;
            error = "";
            try
            {
                long ts = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalSeconds;
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(Program.ManifestUrl + "?ts=" + ts);
                req.Timeout = 10000;
                req.ReadWriteTimeout = 10000;
                req.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string raw = sr.ReadToEnd();
                    JavaScriptSerializer js = new JavaScriptSerializer();
                    Dictionary<string, object> obj = js.Deserialize<Dictionary<string, object>>(raw);
                    string latest = obj != null && obj.ContainsKey("version") ? Convert.ToString(obj["version"]) : "";
                    string dlUrl = obj != null && obj.ContainsKey("downloadUrl") ? Convert.ToString(obj["downloadUrl"]) : "";
                    string sha = obj != null && obj.ContainsKey("sha256") ? Convert.ToString(obj["sha256"]) : "";
                    string sizeMb = obj != null && obj.ContainsKey("sizeMB") ? Convert.ToString(obj["sizeMB"]) : "";
                    string changelog = obj != null && obj.ContainsKey("changelog") ? Convert.ToString(obj["changelog"]) : "";
                    long sizeBytes = 0;
                    if (obj != null && obj.ContainsKey("sizeBytes") && obj["sizeBytes"] != null)
                        long.TryParse(Convert.ToString(obj["sizeBytes"]), out sizeBytes);
                    bool force = obj != null && obj.ContainsKey("force") && obj["force"] is bool && (bool)obj["force"];

                    if (string.IsNullOrWhiteSpace(latest))
                    {
                        error = "未读取到远程版本号。";
                        return false;
                    }
                    Version cur = new Version(Program.AppVersion);
                    Version rem = new Version(latest);
                    bool hasUpdate = (rem > cur) || (force && rem != cur);

                    info = new UpdateInfo();
                    info.LatestVersion = latest;
                    info.DownloadUrl = dlUrl;
                    info.Sha256 = (sha ?? "").Trim().ToLowerInvariant();
                    info.SizeMB = sizeMb;
                    info.SizeBytes = sizeBytes;
                    info.Changelog = changelog;
                    info.Force = force;
                    info.HasUpdate = hasUpdate;
                    info.Summary = hasUpdate
                        ? ("发现官网新版本 v" + latest + "（当前 v" + Program.AppVersion + "，" + sizeMb + "）\n下载地址：" + dlUrl)
                        : ("当前已是最新版本 v" + Program.AppVersion + "（线上 v" + latest + "）");
                    return true;
                }
            }
            catch (Exception ex)
            {
                error = "检查更新失败：" + ex.Message;
                return false;
            }
        }

        public static bool Check(out string message)
        {
            UpdateInfo info;
            string err;
            if (!FetchInfo(out info, out err))
            {
                message = err;
                return false;
            }
            message = info.Summary;
            return true;
        }

        public static string DownloadAndVerify(UpdateInfo info, Action<string> log)
        {
            if (info == null || string.IsNullOrWhiteSpace(info.DownloadUrl))
                throw new Exception("更新清单缺少 downloadUrl。");
            Uri dlUri = new Uri(info.DownloadUrl);
            if (!string.Equals(dlUri.Scheme, "https", StringComparison.OrdinalIgnoreCase))
                throw new Exception("仅允许通过 HTTPS 下载官方更新包：" + info.DownloadUrl);

            string fileName = Path.GetFileName(dlUri.LocalPath);
            if (string.IsNullOrWhiteSpace(fileName) || !fileName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
                fileName = "SolidWorks_MCP_Setup_v" + info.LatestVersion + ".exe";

            string updateDir = Path.Combine(Path.GetTempPath(), "SolidWorksMCP_Updates");
            Directory.CreateDirectory(updateDir);
            string destPath = Path.Combine(updateDir, fileName);
            string tmpPath = destPath + ".downloading";

            if (log != null) log("[更新] 正在从官网自动下载：" + info.DownloadUrl);
            HttpWebRequest req = (HttpWebRequest)WebRequest.Create(info.DownloadUrl);
            req.Timeout = 30000;
            req.ReadWriteTimeout = 60000;
            req.CachePolicy = new RequestCachePolicy(RequestCacheLevel.NoCacheNoStore);

            try
            {
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (Stream netStream = resp.GetResponseStream())
                using (FileStream fs = new FileStream(tmpPath, FileMode.Create, FileAccess.Write, FileShare.None))
                {
                    long total = resp.ContentLength > 0 ? resp.ContentLength : info.SizeBytes;
                    byte[] buf = new byte[65536];
                    long downloaded = 0;
                    int lastPct = -10;
                    int read;
                    while ((read = netStream.Read(buf, 0, buf.Length)) > 0)
                    {
                        fs.Write(buf, 0, read);
                        downloaded += read;
                        if (total > 0)
                        {
                            int pct = (int)((downloaded * 100L) / total);
                            if (pct >= lastPct + 15 || pct == 100)
                            {
                                lastPct = pct;
                                if (log != null)
                                    log(string.Format(CultureInfo.InvariantCulture, "[更新] 下载进度：{0}% ({1:F1} / {2:F1} MB)", pct, downloaded / 1048576.0, total / 1048576.0));
                            }
                        }
                    }
                }

                if (!string.IsNullOrWhiteSpace(info.Sha256))
                {
                    if (log != null) log("[更新] 正在校验 SHA-256 完整性…");
                    string actualSha = ComputeSha256(tmpPath);
                    if (!string.Equals(actualSha, info.Sha256, StringComparison.OrdinalIgnoreCase))
                    {
                        try { File.Delete(tmpPath); } catch { }
                        throw new Exception("SHA-256 校验不匹配！期望=" + info.Sha256 + "，实际=" + actualSha);
                    }
                    if (log != null) log("[更新] ✓ SHA-256 校验通过：" + actualSha);
                }

                if (File.Exists(destPath)) File.Delete(destPath);
                File.Move(tmpPath, destPath);
                return destPath;
            }
            catch
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                throw;
            }
        }

        private static string ComputeSha256(string filePath)
        {
            using (SHA256 sha = SHA256.Create())
            using (FileStream fs = File.OpenRead(filePath))
            {
                byte[] hash = sha.ComputeHash(fs);
                StringBuilder sb = new StringBuilder(hash.Length * 2);
                for (int i = 0; i < hash.Length; i++)
                    sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }
    }

    static class InstallEngine
    {
        public static string GetDefaultInstallDir()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Program.RegKeyPath))
                {
                    if (key != null)
                    {
                        string saved = Convert.ToString(key.GetValue("InstallDir") ?? "").Trim();
                        if (!string.IsNullOrWhiteSpace(saved)) return saved;
                    }
                }
            }
            catch { }

            if (Directory.Exists(@"D:\"))
                return @"D:\SolidWorks_MCP";
            return @"C:\MCP\SolidWorks_MCP";
        }

        public static void Install(InstallOptions opt, Action<string> log)
        {
            if (opt == null) throw new ArgumentNullException("opt");
            if (string.IsNullOrWhiteSpace(opt.InstallDir))
                throw new Exception("请指定有效的安装目录。");

            string installDir = Path.GetFullPath(opt.InstallDir.Trim());
            string modelsDir = Path.Combine(installDir, "models");
            string logsDir = Path.Combine(installDir, "logs");
            string runtimeDir = Path.Combine(installDir, "runtime");
            string inboxDir = Path.Combine(installDir, @"tasks\inbox");
            string procDir = Path.Combine(installDir, @"tasks\processing");
            string outboxDir = Path.Combine(installDir, @"tasks\outbox");
            string parentDir = Path.GetDirectoryName(installDir) ?? installDir;

            if (log != null) log("[1/6] 准备安装目录：" + installDir);
            Directory.CreateDirectory(installDir);
            Directory.CreateDirectory(modelsDir);
            Directory.CreateDirectory(logsDir);
            Directory.CreateDirectory(runtimeDir);
            Directory.CreateDirectory(inboxDir);
            Directory.CreateDirectory(procDir);
            Directory.CreateDirectory(outboxDir);

            if (log != null) log("[2/6] 释放 SOLIDWORKS 2026 MCP (63 工具)、内置便携 Node.js 与独立 pywin32 COM 引擎…");
            string swWorkerDir = Path.Combine(runtimeDir, "sw-worker");
            if (Directory.Exists(swWorkerDir))
            {
                try { Directory.Delete(swWorkerDir, true); } catch { }
            }
            ExtractEmbeddedPayload(installDir, log);

            string bundledNode = Path.Combine(runtimeDir, @"node\node.exe");
            string bundledWorker = Path.Combine(runtimeDir, @"sw-worker\sw-com-worker.exe");

            string nodeExe = (opt.NodeExePath ?? "").Trim().Trim('"');
            if (!string.IsNullOrWhiteSpace(nodeExe) && File.Exists(nodeExe))
                nodeExe = Path.GetFullPath(nodeExe);
            else if (File.Exists(bundledNode))
                nodeExe = Path.GetFullPath(bundledNode);

            string pyExe = (opt.PythonExePath ?? "").Trim().Trim('"');
            if (!string.IsNullOrWhiteSpace(pyExe) && File.Exists(pyExe))
                pyExe = Path.GetFullPath(pyExe);

            if (File.Exists(bundledNode))
            {
                if (log != null) log("[3/6] ✓ 内置便携 Node.js 已就绪：" + bundledNode);
            }
            if (File.Exists(bundledWorker))
            {
                if (log != null) log("      ✓ 内置独立 pywin32 COM 引擎已就绪（无需目标电脑安装 Python）：" + bundledWorker);
            }
            else if (!string.IsNullOrWhiteSpace(pyExe) && File.Exists(pyExe))
            {
                bool hasWin32 = EnvLocator.HasPyWin32(pyExe);
                if (!hasWin32 && opt.InstallPyWin32IfMissing)
                {
                    if (log != null) log("[3/6] 检测到 Python 缺少 pywin32，正在执行 pip install pywin32…");
                    bool pipOk = TryInstallPyWin32(pyExe, log);
                    hasWin32 = pipOk && EnvLocator.HasPyWin32(pyExe);
                }
                if (hasWin32)
                {
                    File.WriteAllText(Path.Combine(runtimeDir, "python.path"), pyExe, new UTF8Encoding(false));
                    if (log != null) log("[3/6] ✓ 已绑定 Python + pywin32 COM 引擎：" + pyExe);
                }
            }

            // Register Antigravity & Gemini CLI
            string mcpServerJs = Path.Combine(installDir, @"solidworks-mcp\server.mjs");
            if (opt.RegisterAntigravity || opt.RegisterGeminiCli)
            {
                string nodeCmd = File.Exists(bundledNode)
                    ? bundledNode
                    : ((!string.IsNullOrWhiteSpace(nodeExe) && File.Exists(nodeExe)) ? nodeExe : "node");
                if (log != null) log("[4/6] 正在注册 MCP 客户端配置（服务名：" + Program.McpServerKey + "）…");

                string userHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                string geminiDir = Path.Combine(userHome, ".gemini");
                string agyConfigDir = Path.Combine(geminiDir, "config");
                Directory.CreateDirectory(geminiDir);
                Directory.CreateDirectory(agyConfigDir);

                Dictionary<string, object> serverEntry = new Dictionary<string, object>();
                serverEntry["command"] = nodeCmd;
                serverEntry["args"] = new List<object> { mcpServerJs };
                if (File.Exists(bundledWorker))
                {
                    Dictionary<string, object> envDict = new Dictionary<string, object>();
                    envDict["SW_MCP_WORKER_EXE"] = bundledWorker;
                    serverEntry["env"] = envDict;
                }
                else if (!string.IsNullOrWhiteSpace(pyExe) && File.Exists(pyExe) && EnvLocator.HasPyWin32(pyExe))
                {
                    Dictionary<string, object> envDict = new Dictionary<string, object>();
                    envDict["SW_MCP_PYTHON"] = pyExe;
                    serverEntry["env"] = envDict;
                }

                if (opt.RegisterAntigravity)
                {
                    string agyMcpPath = Path.Combine(agyConfigDir, "mcp_config.json");
                    UpdateMcpConfigJson(agyMcpPath, Program.McpServerKey, serverEntry);
                    if (log != null) log("      ✓ 已注册到 Antigravity：" + agyMcpPath);
                }
                if (opt.RegisterGeminiCli)
                {
                    string settingsPath = Path.Combine(geminiDir, "settings.json");
                    UpdateMcpConfigJson(settingsPath, Program.McpServerKey, serverEntry);
                    if (log != null) log("      ✓ 已注册到 Gemini CLI：" + settingsPath);

                    string trustPath = Path.Combine(geminiDir, "trustedFolders.json");
                    UpdateTrustedFoldersJson(trustPath, new string[] { installDir, parentDir });
                    if (log != null) log("      ✓ 已信任目录（Gemini CLI）：" + trustPath);
                }
            }
            else
            {
                if (log != null) log("[4/6] 已按勾选跳过客户端自动注册。");
            }

            // Create Desktop & Start Menu shortcuts
            if (opt.CreateShortcuts)
            {
                if (log != null) log("[5/6] 创建桌面与开始菜单快捷方式…");
                CreateAllShortcuts(installDir, log);
            }
            else
            {
                if (log != null) log("[5/6] 已跳过创建快捷方式。");
            }

            // Record install location in registry
            try
            {
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(Program.RegKeyPath))
                {
                    if (key != null)
                    {
                        key.SetValue("InstallDir", installDir);
                        key.SetValue("Version", Program.AppVersion);
                        if (!string.IsNullOrWhiteSpace(nodeExe)) key.SetValue("NodePath", nodeExe);
                        if (!string.IsNullOrWhiteSpace(pyExe)) key.SetValue("PythonPath", pyExe);
                    }
                }
            }
            catch { }

            if (log != null)
            {
                log("[6/6] 完成收尾校验。");
                log("------------------------------------------------------------");
                log("安装完成！SOLIDWORKS 2026 MCP v" + Program.AppVersion);
                log("安装目录：" + installDir);
                log("控制台启动：" + Path.Combine(installDir, "start.bat"));
                log("全量测试：" + Path.Combine(installDir, "test.bat"));
            }

            if (opt.LaunchAfterInstall)
            {
                string startBat = Path.Combine(installDir, "start.bat");
                if (File.Exists(startBat))
                {
                    ProcessStartInfo psi = new ProcessStartInfo(startBat);
                    psi.WorkingDirectory = installDir;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                    if (log != null) log("已自动启动 SOLIDWORKS MCP 控制台。");
                }
            }
        }

        private static bool TryInstallPyWin32(string pyExe, Action<string> log)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(pyExe, "-m pip install --upgrade pywin32");
                psi.UseShellExecute = false;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.CreateNoWindow = true;
                using (Process p = Process.Start(psi))
                {
                    string stdout = p.StandardOutput.ReadToEnd();
                    string stderr = p.StandardError.ReadToEnd();
                    p.WaitForExit(120000);
                    if (p.ExitCode == 0)
                    {
                        if (log != null) log("      ✓ pywin32 安装成功。");
                        return true;
                    }
                    if (log != null) log("      ⚠ pip 安装失败（exit=" + p.ExitCode + "）：" + (string.IsNullOrWhiteSpace(stderr) ? stdout : stderr).Trim());
                    return false;
                }
            }
            catch (Exception ex)
            {
                if (log != null) log("      ⚠ pip 执行异常：" + ex.Message);
                return false;
            }
        }

        private static void ExtractEmbeddedPayload(string installDir, Action<string> log)
        {
            Assembly asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(Program.ResourceName))
            {
                if (stream == null)
                    throw new Exception("安装器内置资源损坏，缺少 " + Program.ResourceName);

                string fullInstallDir = Path.GetFullPath(installDir);
                if (!fullInstallDir.EndsWith(Path.DirectorySeparatorChar.ToString()))
                    fullInstallDir += Path.DirectorySeparatorChar;

                int count = 0;
                using (ZipArchive zip = new ZipArchive(stream, ZipArchiveMode.Read, false, Encoding.UTF8))
                {
                    for (int i = 0; i < zip.Entries.Count; i++)
                    {
                        ZipArchiveEntry entry = zip.Entries[i];
                        string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                        if (string.IsNullOrWhiteSpace(rel)) continue;
                        string destPath = Path.GetFullPath(Path.Combine(fullInstallDir, rel));
                        if (!destPath.StartsWith(fullInstallDir, StringComparison.OrdinalIgnoreCase))
                            throw new Exception("检测到非法压缩路径：" + entry.FullName);

                        if (entry.FullName.EndsWith("/") || entry.FullName.EndsWith("\\"))
                        {
                            Directory.CreateDirectory(destPath);
                            continue;
                        }
                        string dir = Path.GetDirectoryName(destPath);
                        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                        using (Stream es = entry.Open())
                        using (FileStream fs = new FileStream(destPath, FileMode.Create, FileAccess.Write, FileShare.Read))
                        {
                            es.CopyTo(fs);
                        }
                        count++;
                    }
                }
                if (log != null) log("      已释放 " + count + " 个核心文件。");
            }
        }

        private static void UpdateMcpConfigJson(string filePath, string serverName, Dictionary<string, object> serverEntry)
        {
            JavaScriptSerializer js = new JavaScriptSerializer();
            js.MaxJsonLength = 16 * 1024 * 1024;
            Dictionary<string, object> root = new Dictionary<string, object>();

            if (File.Exists(filePath))
            {
                try { File.Copy(filePath, filePath + ".bak", true); } catch { }
                string raw = File.ReadAllText(filePath, Encoding.UTF8);
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    Dictionary<string, object> parsed = js.Deserialize<Dictionary<string, object>>(raw);
                    if (parsed != null) root = parsed;
                }
            }

            Dictionary<string, object> servers = null;
            if (root.ContainsKey("mcpServers") && root["mcpServers"] is Dictionary<string, object>)
            {
                servers = (Dictionary<string, object>)root["mcpServers"];
            }
            else
            {
                servers = new Dictionary<string, object>();
                root["mcpServers"] = servers;
            }
            servers[serverName] = serverEntry;
            File.WriteAllText(filePath, PrettyJson.Serialize(root), new UTF8Encoding(false));
        }

        private static void UpdateTrustedFoldersJson(string filePath, string[] folders)
        {
            JavaScriptSerializer js = new JavaScriptSerializer();
            Dictionary<string, object> root = new Dictionary<string, object>();
            if (File.Exists(filePath))
            {
                try
                {
                    string raw = File.ReadAllText(filePath, Encoding.UTF8);
                    if (!string.IsNullOrWhiteSpace(raw))
                    {
                        Dictionary<string, object> parsed = js.Deserialize<Dictionary<string, object>>(raw);
                        if (parsed != null) root = parsed;
                    }
                }
                catch { }
            }
            for (int i = 0; i < folders.Length; i++)
            {
                if (!string.IsNullOrWhiteSpace(folders[i]))
                    root[folders[i]] = "TRUST_FOLDER";
            }
            File.WriteAllText(filePath, PrettyJson.Serialize(root), new UTF8Encoding(false));
        }

        private static void CreateAllShortcuts(string installDir, Action<string> log)
        {
            string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            string startMenu = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "SolidWorks MCP");
            Directory.CreateDirectory(startMenu);

            string iconLocation = Assembly.GetExecutingAssembly().Location + ",0";
            string startBat = Path.Combine(installDir, "start.bat");
            string tunnelBat = Path.Combine(installDir, "tunnel.bat");
            string testBat = Path.Combine(installDir, "test.bat");

            CreateShortcut(Path.Combine(desktop, "SolidWorks MCP 控制台.lnk"), startBat, installDir, "启动 SOLIDWORKS 2026 MCP 本地桥接服务与实时 Web 控制台", iconLocation);
            CreateShortcut(Path.Combine(desktop, "SolidWorks 云端MCP隧道(Gemini).lnk"), tunnelBat, installDir, "启动 OAuth 2.1 + HTTPS 隧道以接入 Gemini 桌面端自定义连接器", iconLocation);
            CreateShortcut(Path.Combine(startMenu, "SolidWorks MCP 控制台.lnk"), startBat, installDir, "启动 SOLIDWORKS 2026 MCP 本地桥接服务与实时 Web 控制台", iconLocation);
            CreateShortcut(Path.Combine(startMenu, "SolidWorks 云端MCP隧道(Gemini).lnk"), tunnelBat, installDir, "启动 OAuth 2.1 + HTTPS 隧道以接入 Gemini 桌面端自定义连接器", iconLocation);
            CreateShortcut(Path.Combine(startMenu, "SolidWorks MCP 全量测试.lnk"), testBat, installDir, "运行 SOLIDWORKS 2026 MCP 协议、安全与实机建模全量测试", iconLocation);
            CreateShortcut(Path.Combine(startMenu, "打开 SolidWorks MCP 目录.lnk"), installDir, installDir, "打开 SOLIDWORKS 2026 MCP 安装目录", iconLocation);

            if (log != null) log("      ✓ 已创建桌面与开始菜单快捷方式。");
        }

        private static void CreateShortcut(string lnkPath, string targetPath, string workDir, string description, string iconLocation)
        {
            try
            {
                Type shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                object shell = Activator.CreateInstance(shellType);
                object shortcut = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnkPath });
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workDir });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description });
                if (!string.IsNullOrWhiteSpace(iconLocation))
                    scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconLocation });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
                Marshal.FinalReleaseComObject(shortcut);
                Marshal.FinalReleaseComObject(shell);
            }
            catch { }
        }

        public static void Uninstall(string installDir, bool keepModels, Action<string> log)
        {
            string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "SolidWorks MCP 控制台.lnk");
            if (File.Exists(desktopLnk)) { try { File.Delete(desktopLnk); } catch { } }
            string desktopTunnelLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "SolidWorks 云端MCP隧道(Gemini).lnk");
            if (File.Exists(desktopTunnelLnk)) { try { File.Delete(desktopTunnelLnk); } catch { } }

            string startMenuDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "SolidWorks MCP");
            if (Directory.Exists(startMenuDir)) { try { Directory.Delete(startMenuDir, true); } catch { } }

            if (!string.IsNullOrWhiteSpace(installDir) && Directory.Exists(installDir))
            {
                string[] subDirs = Directory.GetDirectories(installDir);
                for (int i = 0; i < subDirs.Length; i++)
                {
                    string name = Path.GetFileName(subDirs[i]);
                    if (keepModels && string.Equals(name, "models", StringComparison.OrdinalIgnoreCase)) continue;
                    try { Directory.Delete(subDirs[i], true); } catch { }
                }
                string[] files = Directory.GetFiles(installDir);
                for (int i = 0; i < files.Length; i++)
                {
                    try { File.Delete(files[i]); } catch { }
                }
                if (!keepModels)
                {
                    try { Directory.Delete(installDir, true); } catch { }
                }
            }
            try { Registry.CurrentUser.DeleteSubKeyTree(Program.RegKeyPath, false); } catch { }
            if (log != null) log("已清理快捷方式与安装文件" + (keepModels ? "（已保留 models 模型目录）。" : "。"));
        }
    }

    sealed class SetupForm : Form
    {
        private TextBox _txtInstallDir;
        private TextBox _txtNodePath;
        private TextBox _txtPythonPath;
        private Label _lblEnvStatus;
        private CheckBox _chkPipWin32;
        private CheckBox _chkAgy;
        private CheckBox _chkGeminiCli;
        private CheckBox _chkShortcuts;
        private CheckBox _chkLaunch;
        private TextBox _txtLog;
        private Button _btnInstall;
        private Button _btnOpenDir;
        private Button _btnUninstall;
        private Button _btnCheckUpdate;

        public SetupForm()
        {
            AutoScaleDimensions = new SizeF(96F, 96F);
            AutoScaleMode = AutoScaleMode.Dpi;
            InitializeUi();
            DetectEnvironment();
            Shown += delegate(object s, EventArgs e) { StartAutoUpdateCheck(true); };
        }

        private void InitializeUi()
        {
            Text = "SOLIDWORKS 2026 MCP 一键安装与迁移工具 v" + Program.AppVersion;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(700, 620);
            MinimumSize = SizeFromClientSize(new Size(660, 580));
            MaximizeBox = false;
            BackColor = Color.FromArgb(245, 247, 250);
            Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Regular);
            try
            {
                Icon exeIcon = Icon.ExtractAssociatedIcon(Assembly.GetExecutingAssembly().Location);
                if (exeIcon != null) Icon = exeIcon;
            }
            catch { }

            // Header panel
            Panel header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 76;
            header.BackColor = Color.FromArgb(22, 33, 52);
            header.Padding = new Padding(20, 14, 20, 12);

            Label lblTitle = new Label();
            lblTitle.Text = "SOLIDWORKS 2026 MCP  v" + Program.AppVersion;
            lblTitle.ForeColor = Color.White;
            lblTitle.Font = new Font("Microsoft YaHei UI", 14F, FontStyle.Bold);
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(20, 12);
            header.Controls.Add(lblTitle);

            Label lblSub = new Label();
            lblSub.Text = "内置便携 Node.js + 独立 pywin32 COM 引擎 · 63 项工具 · 新电脑零环境依赖一键迁移";
            lblSub.ForeColor = Color.FromArgb(176, 196, 222);
            lblSub.Font = new Font("Microsoft YaHei UI", 8.8F, FontStyle.Regular);
            lblSub.AutoSize = true;
            lblSub.Location = new Point(21, 44);
            header.Controls.Add(lblSub);

            _btnCheckUpdate = new Button();
            _btnCheckUpdate.Text = "检查更新";
            _btnCheckUpdate.Size = new Size(88, 30);
            _btnCheckUpdate.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnCheckUpdate.Location = new Point(header.Width - 108, 22);
            _btnCheckUpdate.FlatStyle = FlatStyle.Flat;
            _btnCheckUpdate.FlatAppearance.BorderColor = Color.FromArgb(72, 108, 160);
            _btnCheckUpdate.BackColor = Color.FromArgb(32, 52, 82);
            _btnCheckUpdate.ForeColor = Color.White;
            _btnCheckUpdate.Cursor = Cursors.Hand;
            _btnCheckUpdate.Click += OnCheckUpdateClick;
            header.Controls.Add(_btnCheckUpdate);

            // Body container
            Panel body = new Panel();
            body.Dock = DockStyle.Fill;
            body.Padding = new Padding(18, 12, 18, 12);

            int y = 8;

            // Install dir
            Label lblDir = new Label();
            lblDir.Text = "1. SOLIDWORKS MCP 安装目录（可迁移至任意电脑任意路径）：";
            lblDir.AutoSize = true;
            lblDir.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
            lblDir.Location = new Point(18, y);
            body.Controls.Add(lblDir);
            y += 22;

            _txtInstallDir = new TextBox();
            _txtInstallDir.Text = InstallEngine.GetDefaultInstallDir();
            _txtInstallDir.Location = new Point(18, y);
            _txtInstallDir.Size = new Size(570, 26);
            _txtInstallDir.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtInstallDir);

            Button btnBrowseDir = new Button();
            btnBrowseDir.Text = "浏览…";
            btnBrowseDir.Location = new Point(596, y - 1);
            btnBrowseDir.Size = new Size(84, 27);
            btnBrowseDir.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowseDir.Click += OnBrowseInstallDir;
            body.Controls.Add(btnBrowseDir);
            y += 34;

            // Node.js path
            Label lblNode = new Label();
            lblNode.Text = "2. Node.js 路径（已内置便携版 runtime\\node\\node.exe，留空即用内置版）：";
            lblNode.AutoSize = true;
            lblNode.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
            lblNode.Location = new Point(18, y);
            body.Controls.Add(lblNode);
            y += 22;

            _txtNodePath = new TextBox();
            _txtNodePath.Location = new Point(18, y);
            _txtNodePath.Size = new Size(570, 26);
            _txtNodePath.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtNodePath);

            Button btnBrowseNode = new Button();
            btnBrowseNode.Text = "浏览…";
            btnBrowseNode.Location = new Point(596, y - 1);
            btnBrowseNode.Size = new Size(84, 27);
            btnBrowseNode.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowseNode.Click += OnBrowseNode;
            body.Controls.Add(btnBrowseNode);
            y += 34;

            // Python path
            Label lblPy = new Label();
            lblPy.Text = "3. 可选外部 Python 路径（已内置独立 sw-com-worker.exe，新电脑无需装 Python）：";
            lblPy.AutoSize = true;
            lblPy.Font = new Font("Microsoft YaHei UI", 9F, FontStyle.Bold);
            lblPy.Location = new Point(18, y);
            body.Controls.Add(lblPy);
            y += 22;

            _txtPythonPath = new TextBox();
            _txtPythonPath.Location = new Point(18, y);
            _txtPythonPath.Size = new Size(570, 26);
            _txtPythonPath.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtPythonPath);

            Button btnBrowsePy = new Button();
            btnBrowsePy.Text = "浏览…";
            btnBrowsePy.Location = new Point(596, y - 1);
            btnBrowsePy.Size = new Size(84, 27);
            btnBrowsePy.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            btnBrowsePy.Click += OnBrowsePython;
            body.Controls.Add(btnBrowsePy);
            y += 28;

            _lblEnvStatus = new Label();
            _lblEnvStatus.AutoSize = true;
            _lblEnvStatus.Location = new Point(18, y);
            body.Controls.Add(_lblEnvStatus);
            y += 24;

            // Options group
            GroupBox grp = new GroupBox();
            grp.Text = "4. 自动配置选项";
            grp.Location = new Point(18, y);
            grp.Size = new Size(662, 140);
            grp.Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right;

            _chkPipWin32 = new CheckBox();
            _chkPipWin32.Text = "若检测到 Python 缺少 pywin32，安装时自动执行 pip install pywin32";
            _chkPipWin32.Checked = true;
            _chkPipWin32.AutoSize = true;
            _chkPipWin32.Location = new Point(14, 22);
            grp.Controls.Add(_chkPipWin32);

            _chkAgy = new CheckBox();
            _chkAgy.Text = "自动注册到 Antigravity（~/.gemini/config/mcp_config.json，键名 solidworks-2026）";
            _chkAgy.Checked = true;
            _chkAgy.AutoSize = true;
            _chkAgy.Location = new Point(14, 44);
            grp.Controls.Add(_chkAgy);

            _chkGeminiCli = new CheckBox();
            _chkGeminiCli.Text = "自动注册到 Gemini CLI（~/.gemini/settings.json + 自动信任安装目录）";
            _chkGeminiCli.Checked = true;
            _chkGeminiCli.AutoSize = true;
            _chkGeminiCli.Location = new Point(14, 66);
            grp.Controls.Add(_chkGeminiCli);

            _chkShortcuts = new CheckBox();
            _chkShortcuts.Text = "创建桌面与开始菜单快捷方式（Web 控制台 / Gemini 云端 MCP 隧道 / 全量测试）";
            _chkShortcuts.Checked = true;
            _chkShortcuts.AutoSize = true;
            _chkShortcuts.Location = new Point(14, 88);
            grp.Controls.Add(_chkShortcuts);

            _chkLaunch = new CheckBox();
            _chkLaunch.Text = "安装完成后立即启动「SolidWorks MCP 实时控制台」";
            _chkLaunch.Checked = false;
            _chkLaunch.AutoSize = true;
            _chkLaunch.Location = new Point(14, 110);
            grp.Controls.Add(_chkLaunch);

            body.Controls.Add(grp);
            y += 148;

            // Log box
            Label lblLog = new Label();
            lblLog.Text = "安装日志：";
            lblLog.AutoSize = true;
            lblLog.Location = new Point(18, y);
            body.Controls.Add(lblLog);
            y += 20;

            _txtLog = new TextBox();
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.BackColor = Color.FromArgb(18, 22, 28);
            _txtLog.ForeColor = Color.FromArgb(224, 234, 246);
            _txtLog.Font = new Font("Consolas", 9F, FontStyle.Regular);
            _txtLog.Location = new Point(18, y);
            _txtLog.Size = new Size(662, 115);
            _txtLog.Anchor = AnchorStyles.Top | AnchorStyles.Bottom | AnchorStyles.Left | AnchorStyles.Right;
            body.Controls.Add(_txtLog);

            // Footer panel
            Panel footer = new Panel();
            footer.Dock = DockStyle.Bottom;
            footer.Height = 56;
            footer.BackColor = Color.White;
            footer.Padding = new Padding(18, 10, 18, 10);

            _btnUninstall = new Button();
            _btnUninstall.Text = "卸载清理";
            _btnUninstall.Size = new Size(92, 34);
            _btnUninstall.Location = new Point(18, 11);
            _btnUninstall.Click += OnUninstallClick;
            footer.Controls.Add(_btnUninstall);

            _btnOpenDir = new Button();
            _btnOpenDir.Text = "打开安装目录";
            _btnOpenDir.Size = new Size(112, 34);
            _btnOpenDir.Location = new Point(118, 11);
            _btnOpenDir.Click += OnOpenDirClick;
            footer.Controls.Add(_btnOpenDir);

            _btnInstall = new Button();
            _btnInstall.Text = "一键安装 / 更新";
            _btnInstall.Size = new Size(156, 36);
            _btnInstall.Anchor = AnchorStyles.Top | AnchorStyles.Right;
            _btnInstall.Location = new Point(footer.Width - 174, 10);
            _btnInstall.BackColor = Color.FromArgb(37, 99, 235);
            _btnInstall.ForeColor = Color.White;
            _btnInstall.FlatStyle = FlatStyle.Flat;
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.Font = new Font("Microsoft YaHei UI", 9.5F, FontStyle.Bold);
            _btnInstall.Cursor = Cursors.Hand;
            _btnInstall.Click += OnInstallClick;
            footer.Controls.Add(_btnInstall);

            Controls.Add(body);
            Controls.Add(footer);
            Controls.Add(header);
        }

        private void AppendLog(string line)
        {
            if (InvokeRequired)
            {
                BeginInvoke(new Action<string>(AppendLog), line);
                return;
            }
            if (_txtLog.TextLength > 0) _txtLog.AppendText("\r\n");
            _txtLog.AppendText(line);
        }

        private void DetectEnvironment()
        {
            string swExe = EnvLocator.FindSolidWorks();
            string nodeExe = EnvLocator.FindNode();
            bool hasWin32;
            string pyExe = EnvLocator.FindPython(_txtInstallDir.Text.Trim(), out hasWin32);

            if (!string.IsNullOrWhiteSpace(nodeExe)) _txtNodePath.Text = nodeExe;
            if (!string.IsNullOrWhiteSpace(pyExe)) _txtPythonPath.Text = pyExe;

            List<string> parts = new List<string>();
            if (!string.IsNullOrWhiteSpace(swExe)) parts.Add("SW: ✓");
            else parts.Add("SW: 未探测到");

            if (!string.IsNullOrWhiteSpace(nodeExe))
            {
                string nv = EnvLocator.ProbeNodeVersion(nodeExe);
                parts.Add("Node: ✓ 内置便携版 + 本机 " + nv);
            }
            else
            {
                parts.Add("Node: ✓ 将使用安装包内置便携版");
            }

            if (!string.IsNullOrWhiteSpace(pyExe))
            {
                string pv = EnvLocator.ProbePythonVersion(pyExe);
                parts.Add("COM: ✓ 内置独立引擎 + 本机 " + pv);
            }
            else
            {
                parts.Add("COM: ✓ 将使用安装包内置独立 pywin32 引擎");
            }

            bool allGood = !string.IsNullOrWhiteSpace(swExe);
            _lblEnvStatus.ForeColor = allGood ? Color.FromArgb(16, 130, 62) : Color.FromArgb(194, 96, 12);
            _lblEnvStatus.Text = string.Join("  |  ", parts.ToArray());
        }

        private void OnBrowseInstallDir(object sender, EventArgs e)
        {
            using (FolderBrowserDialog dlg = new FolderBrowserDialog())
            {
                dlg.Description = "选择 SOLIDWORKS 2026 MCP 安装目录";
                if (Directory.Exists(_txtInstallDir.Text.Trim()))
                    dlg.SelectedPath = _txtInstallDir.Text.Trim();
                if (dlg.ShowDialog(this) == DialogResult.OK)
                    _txtInstallDir.Text = dlg.SelectedPath;
            }
        }

        private void OnBrowseNode(object sender, EventArgs e)
        {
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "选择 node.exe";
                dlg.Filter = "Node.js (node.exe)|node.exe|可执行文件 (*.exe)|*.exe";
                if (dlg.ShowDialog(this) == DialogResult.OK)
                    _txtNodePath.Text = dlg.FileName;
            }
        }

        private void OnBrowsePython(object sender, EventArgs e)
        {
            using (OpenFileDialog dlg = new OpenFileDialog())
            {
                dlg.Title = "选择 python.exe";
                dlg.Filter = "Python (python.exe)|python.exe|可执行文件 (*.exe)|*.exe";
                if (dlg.ShowDialog(this) == DialogResult.OK)
                    _txtPythonPath.Text = dlg.FileName;
            }
        }

        private void OnInstallClick(object sender, EventArgs e)
        {
            _txtLog.Clear();
            _btnInstall.Enabled = false;
            _btnUninstall.Enabled = false;
            _btnInstall.Text = "正在释放并配置…";

            InstallOptions opt = new InstallOptions();
            opt.InstallDir = _txtInstallDir.Text.Trim();
            opt.NodeExePath = _txtNodePath.Text.Trim();
            opt.PythonExePath = _txtPythonPath.Text.Trim();
            opt.InstallPyWin32IfMissing = _chkPipWin32.Checked;
            opt.RegisterAntigravity = _chkAgy.Checked;
            opt.RegisterGeminiCli = _chkGeminiCli.Checked;
            opt.CreateShortcuts = _chkShortcuts.Checked;
            opt.LaunchAfterInstall = _chkLaunch.Checked;

            System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    InstallEngine.Install(opt, AppendLog);
                    BeginInvoke(new Action(delegate()
                    {
                        _btnInstall.Enabled = true;
                        _btnUninstall.Enabled = true;
                        _btnInstall.Text = "一键安装 / 更新";
                        MessageBox.Show(this,
                            "SOLIDWORKS 2026 MCP v" + Program.AppVersion + " 安装与配置完成！\n\n" +
                            "• 已自动释放内置便携 Node.js 与独立 pywin32 COM 引擎，无需额外安装任何运行环境。\n" +
                            "• Gemini 桌面端原生连接器：双击桌面「SolidWorks 云端MCP隧道(Gemini)」，复制 HTTPS 地址与 6 位 PIN 码接入。\n" +
                            "• Gemini 桌面端零弹窗模式：运行「SolidWorks MCP 控制台」，在对话中挂载安装目录并按 GEMINI_SOLIDWORKS_SKILL.md 作业。\n" +
                            "• Antigravity / Gemini CLI：已自动注册 solidworks-2026（重启客户端生效）。",
                            "安装完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }));
                }
                catch (Exception ex)
                {
                    AppendLog("[ERROR] " + ex.Message);
                    BeginInvoke(new Action(delegate()
                    {
                        _btnInstall.Enabled = true;
                        _btnUninstall.Enabled = true;
                        _btnInstall.Text = "一键安装 / 更新";
                        MessageBox.Show(this, "安装失败：\n" + ex.Message, "错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }

        private void OnOpenDirClick(object sender, EventArgs e)
        {
            string d = _txtInstallDir.Text.Trim();
            if (Directory.Exists(d))
                Process.Start("explorer.exe", d);
            else
                MessageBox.Show(this, "目录尚未创建：" + d, "提示", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnUninstallClick(object sender, EventArgs e)
        {
            string d = _txtInstallDir.Text.Trim();
            DialogResult dr = MessageBox.Show(this,
                "确定卸载清理 SOLIDWORKS 2026 MCP 的程序文件与快捷方式吗？\n（您的 models\\ 模型目录将会保留）\n\n目录：" + d,
                "确认卸载", MessageBoxButtons.YesNo, MessageBoxIcon.Question);
            if (dr != DialogResult.Yes) return;
            _txtLog.Clear();
            InstallEngine.Uninstall(d, true, AppendLog);
            MessageBox.Show(this, "卸载清理完成（已保留 models 目录）。", "完成", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }

        private void OnCheckUpdateClick(object sender, EventArgs e)
        {
            StartAutoUpdateCheck(false);
        }

        private void StartAutoUpdateCheck(bool silentIfUpToDate)
        {
            _btnCheckUpdate.Enabled = false;
            _btnCheckUpdate.Text = "检查中…";
            System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                UpdateInfo info;
                string err;
                bool ok = UpdateChecker.FetchInfo(out info, out err);
                if (IsDisposed) return;
                try
                {
                    BeginInvoke(new Action(delegate()
                    {
                        if (IsDisposed) return;
                        _btnCheckUpdate.Enabled = true;
                        _btnCheckUpdate.Text = (ok && info != null && info.HasUpdate) ? ("升级 v" + info.LatestVersion) : "检查更新";
                        if (ok && info != null && info.HasUpdate)
                        {
                            _btnCheckUpdate.BackColor = Color.FromArgb(220, 38, 38);
                            _btnCheckUpdate.FlatAppearance.BorderColor = Color.FromArgb(248, 113, 113);
                            AppendLog("[官网更新] 发现新版本 v" + info.LatestVersion + "（当前 v" + Program.AppVersion + "，大小 " + info.SizeMB + "）");
                            string prompt = "发现官网新版本 v" + info.LatestVersion + "（当前 v" + Program.AppVersion + "，大小 " + info.SizeMB + "）\n\n";
                            if (!string.IsNullOrWhiteSpace(info.Changelog))
                                prompt += "更新内容：\n" + info.Changelog + "\n\n";
                            prompt += "是否立即从 loncoo.com 自动下载、校验 SHA-256 并启动新版本安装器？";
                            DialogResult dr = MessageBox.Show(this, prompt, "发现官网新版本", MessageBoxButtons.YesNo, MessageBoxIcon.Information);
                            if (dr == DialogResult.Yes)
                            {
                                StartDownloadAndLaunchUpdate(info);
                            }
                        }
                        else if (!silentIfUpToDate)
                        {
                            string msg = ok && info != null ? info.Summary : err;
                            AppendLog("[官网更新] " + msg.Replace("\n", " | "));
                            MessageBox.Show(this, msg, "检查更新", MessageBoxButtons.OK, ok ? MessageBoxIcon.Information : MessageBoxIcon.Warning);
                        }
                        else if (ok && info != null)
                        {
                            AppendLog("[官网更新] 已联网校验 loncoo.com：当前已是最新版本 v" + Program.AppVersion + "。");
                        }
                    }));
                }
                catch { }
            });
        }

        private void StartDownloadAndLaunchUpdate(UpdateInfo info)
        {
            _btnCheckUpdate.Enabled = false;
            _btnInstall.Enabled = false;
            _btnCheckUpdate.Text = "下载中…";
            System.Threading.ThreadPool.QueueUserWorkItem(delegate(object state)
            {
                try
                {
                    string downloadedExe = UpdateChecker.DownloadAndVerify(info, AppendLog);
                    if (IsDisposed) return;
                    BeginInvoke(new Action(delegate()
                    {
                        if (IsDisposed) return;
                        AppendLog("[更新] 正在启动新版本安装器：" + downloadedExe);
                        ProcessStartInfo psi = new ProcessStartInfo(downloadedExe);
                        psi.UseShellExecute = true;
                        Process.Start(psi);
                        Close();
                    }));
                }
                catch (Exception ex)
                {
                    if (IsDisposed) return;
                    BeginInvoke(new Action(delegate()
                    {
                        if (IsDisposed) return;
                        _btnCheckUpdate.Enabled = true;
                        _btnInstall.Enabled = true;
                        _btnCheckUpdate.Text = "升级 v" + info.LatestVersion;
                        AppendLog("[更新失败] " + ex.Message);
                        MessageBox.Show(this, "自动下载更新失败：\n" + ex.Message + "\n\n您也可手动访问：" + info.DownloadUrl, "更新失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    }));
                }
            });
        }
    }
}
