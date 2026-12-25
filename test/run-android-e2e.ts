import { execFileSync, spawn, type ChildProcess, type ExecFileSyncOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const androidTests = fileURLToPath(new URL("./android-local.ts", import.meta.url));
const sdk = [
  process.env.ANDROID_HOME,
  process.env.ANDROID_SDK_ROOT,
  join(homedir(), "Library/Android/sdk")
].find(path => path && existsSync(join(path, "emulator/emulator")));
if (!sdk) throw new Error("Set ANDROID_HOME to an Android SDK with the Emulator installed.");

const adbTool = join(sdk, "platform-tools/adb");
const avdManager = join(sdk, "cmdline-tools/latest/bin/avdmanager");
const emulatorTool = join(sdk, "emulator/emulator");
const image = process.env.ANDROID_E2E_IMAGE ??
  `system-images;android-35;google_apis;${process.arch === "arm64" ? "arm64-v8a" : "x86_64"}`;
if (!existsSync(join(sdk, ...image.split(";"), "source.properties"))) {
  throw new Error(`Install the emulator system image with sdkmanager '${image}'.`);
}
for (const tool of [adbTool, avdManager]) {
  if (!existsSync(tool)) throw new Error(`Missing Android SDK tool: ${tool}`);
}

const env: NodeJS.ProcessEnv = { ...process.env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk, ADB: adbTool };
if (!env.JAVA_HOME && process.platform === "darwin") {
  env.JAVA_HOME = execFileSync("/usr/libexec/java_home", ["-v", "17"], { encoding: "utf8" }).trim();
}

function gradleExecutable() {
  if (process.env.GRADLE) return process.env.GRADLE;
  if ((process.env.PATH ?? "").split(":").some(path => existsSync(join(path, "gradle")))) return "gradle";
  const cached = join(homedir(), ".gradle/wrapper/dists/gradle-8.14.3-bin");
  for (const dir of existsSync(cached) ? readdirSync(cached) : []) {
    const candidate = join(cached, dir, "gradle-8.14.3/bin/gradle");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Install Gradle 8.14.3 or set GRADLE to its executable.");
}

const gradle = gradleExecutable();
const work = mkdtempSync(join(tmpdir(), "mrpc-e2e-"));
const avdHome = join(work, "avd");
env.ANDROID_AVD_HOME = avdHome;
env.MRPC_E2E_DIR = work;

function run(file: string, args: string[], options: ExecFileSyncOptions = {}) {
  return execFileSync(file, args, { cwd: root, env, ...options });
}

function prepareTls() {
  mkdirSync(join(work, "res/raw"), { recursive: true });
  mkdirSync(join(work, "res/xml"), { recursive: true });
  writeFileSync(join(work, "AndroidManifest.xml"), `<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:networkSecurityConfig="@xml/e2e_network_security">
      <receiver android:name=".MockWakeReceiver" android:exported="true" android:permission="android.permission.DUMP"/>
    </application>
  </manifest>`);
  writeFileSync(join(work, "res/xml/e2e_network_security.xml"), `<network-security-config>
    <domain-config cleartextTrafficPermitted="false">
      <domain includeSubdomains="false">127.0.0.1</domain>
      <trust-anchors><certificates src="@raw/e2e_ca"/></trust-anchors>
    </domain-config>
  </network-security-config>`);
  writeFileSync(join(work, "server.ext"), "subjectAltName=IP:127.0.0.1\nextendedKeyUsage=serverAuth\n");
  const openssl = (...args: string[]) => run("openssl", args, { cwd: work, stdio: "pipe" });
  openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
    "/CN=mRPC E2E CA", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key",
    "-out", "res/raw/e2e_ca.pem");
  openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=127.0.0.1",
    "-keyout", "server.key", "-out", "server.csr");
  openssl("x509", "-req", "-days", "1", "-in", "server.csr", "-CA", "res/raw/e2e_ca.pem",
    "-CAkey", "ca.key", "-set_serial", "0x" + randomBytes(16).toString("hex"), "-extfile", "server.ext", "-out", "server.pem");
}

function available(port: number) {
  return new Promise<boolean>(resolve => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolve(true)));
  });
}

async function emulatorPort() {
  for (let port = 5554; port <= 5584; port += 2) {
    if (await available(port) && await available(port + 1)) return port;
  }
  throw new Error("No Android emulator port pair is available.");
}

async function waitForBoot(emulator: ChildProcess, serial: string) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (emulator.exitCode !== null || emulator.signalCode !== null) {
      throw new Error("Android emulator exited before boot completed.");
    }
    try {
      const boot = run(adbTool, ["-s", serial, "shell", "getprop", "sys.boot_completed"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2_000 });
      if (boot.toString().trim() === "1") return;
    } catch {
      // ADB is unavailable while the emulator boots.
    }
    await delay(1_000);
  }
  throw new Error("Android emulator did not complete boot within 180 seconds.");
}

async function runAndroidTests(serial: string, adb: (...args: string[]) => void) {
  const testTimeoutSeconds = 10 * 60;
  const test = () => run(process.execPath, [androidTests], { stdio: "inherit", timeout: testTimeoutSeconds * 1_000 });
  if (!env.ANDROID_VIDEO) return test();

  const output = resolve(root, env.ANDROID_VIDEO);
  mkdirSync(dirname(output), { recursive: true });
  const deviceVideo = "/data/local/tmp/mrpc-e2e.mp4";
  const devicePid = "/data/local/tmp/mrpc-screenrecord.pid";
  const recorder = spawn(adbTool, ["-s", serial, "shell",
    `echo $$ > ${devicePid} && exec screenrecord --bit-rate 1500000 --time-limit ${testTimeoutSeconds} ${deviceVideo}`], {
    cwd: root, env, stdio: ["ignore", "ignore", "inherit"]
  });
  const closed = once(recorder, "close");
  closed.catch(() => {});
  await once(recorder, "spawn");
  let testError;
  try {
    test();
  } catch (error) {
    testError = error;
  }
  try {
    // Let Android finish writing the MP4 before pulling it and stopping the emulator.
    adb("shell", `if [ -r ${devicePid} ]; then kill -INT "$(cat ${devicePid})" 2>/dev/null || true; fi`);
    const finished = await Promise.race([closed.then(() => true), delay(15_000, false, { ref: false })]);
    if (!finished) throw new Error("Emulator screen recording did not finish within 15 seconds.");
    adb("pull", deviceVideo, output);
    console.log(`Android E2E recording saved to ${output}`);
  } catch (error) {
    if (!testError) throw error;
    console.error(`Could not save the Android E2E recording: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (testError) throw testError;
}

let emulator: ChildProcess | undefined;
let emulatorExited: Promise<void> | undefined;
try {
  console.log("Building the isolated Android test APK.");
  prepareTls();
  run(gradle, ["-p", "android", "--project-cache-dir", join(work, "gradle-cache"), ":app:assembleE2e",
    `-PmrpcE2eDir=${work}`], { stdio: "inherit" });

  console.log(`Creating a fresh Android emulator with ${image}.`);
  mkdirSync(avdHome);
  const avdName = "mrpc-e2e";
  run(avdManager, ["create", "avd", "--name", avdName, "--package", image], { input: "no\n" });
  const onGitHub = env.GITHUB_ACTIONS === "true";
  if (onGitHub) {
    const config = join(avdHome, `${avdName}.avd/config.ini`);
    const avdSettings = readFileSync(config, "utf8").replace(/^hw\.keyboard=.*$/m, "").trimEnd();
    writeFileSync(config, `${avdSettings}\nhw.keyboard=yes\n`);
  }
  const port = await emulatorPort();
  const serial = `emulator-${port}`;
  env.ANDROID_SERIAL = serial;
  const logFile = openSync(join(work, "emulator.log"), "w");
  try {
    const child = spawn(emulatorTool, ["-avd", avdName, "-port", String(port), "-no-window", "-no-audio",
      "-no-snapshot", "-no-boot-anim", "-gpu", "swiftshader_indirect"], {
      cwd: root, env, stdio: ["ignore", logFile, logFile]
    });
    emulator = child;
    emulatorExited = new Promise<void>((resolve, reject) => {
      child.once("exit", () => resolve());
      child.once("error", reject);
    });
    emulatorExited.catch(() => {});
  } finally {
    closeSync(logFile);
  }
  await Promise.race([
    waitForBoot(emulator, serial),
    emulatorExited.then(() => { throw new Error("Android emulator exited before it was ready."); })
  ]);
  const adb = (...args: string[]) => run(adbTool, ["-s", serial, ...args], { stdio: "inherit", timeout: 60_000 });
  // Avoid competing with test input and screen recording on the hosted software renderer.
  if (onGitHub) {
    // The inbox belongs to TelephonyProvider. Keep the separate Messages UI from preempting the test.
    adb("shell", "am", "force-stop", "com.google.android.apps.messaging");
    adb("shell", "settings", "put", "secure", "show_ime_with_hard_keyboard", "0");
    for (const setting of ["window_animation_scale", "transition_animation_scale", "animator_duration_scale"]) {
      adb("shell", "settings", "put", "global", setting, "0");
    }
  }
  adb("shell", "input", "keyevent", "KEYCODE_WAKEUP");
  adb("shell", "wm", "dismiss-keyguard");
  adb("shell", "svc", "power", "stayon", "true");
  // Keep the form and its controls visible even if the emulator opens a software keyboard.
  adb("shell", "wm", "size", "480x800");
  adb("shell", "wm", "density", "160");
  adb("install", join(work, "build/outputs/apk/e2e/app-e2e.apk"));
  await runAndroidTests(serial, adb);
} catch (error) {
  const log = join(work, "emulator.log");
  if (existsSync(log)) {
    const diagnostics = readFileSync(log, "utf8").split("\n")
      .filter(line => /^(WARNING|ERROR|FATAL)\b/.test(line)).slice(-20);
    if (diagnostics.length) console.error(diagnostics.join("\n"));
  }
  throw error;
} finally {
  if (emulatorExited && emulator?.pid && emulator.exitCode === null && emulator.signalCode === null) {
    emulator.kill();
    const stopped = await Promise.race([emulatorExited.then(() => true), delay(5_000, false, { ref: false })]);
    if (!stopped) {
      emulator.kill("SIGKILL");
      await emulatorExited;
    }
  }
  rmSync(work, { recursive: true, force: true });
}
