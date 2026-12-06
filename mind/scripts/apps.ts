// Laptop-only: reads which apps a phone on USB has and writes them to the root .env as MIND_APPS,
// so the Mind knows what is installed until Hands sends the list itself (PROTOCOL-V2.md,
// "Installed apps"). Read-only on the phone: two package-manager queries, nothing is opened.
//
//   npm run apps                       # the only attached device, or ANDROID_SERIAL
//   npm run apps -- --serial R3CR704ZX1K
//   npm run apps -- --print            # print the line, write nothing
//   npm run apps -- --env ../.env      # which file to write (default: the repo's root .env)
//
// Then send the root .env to the phone as usual (app/tools/push-config.mjs).
//
// adb gives packages, not the names on the icons. Names come from the table below, else from the
// package id; the router is shown both, and a package id usually says what the app is.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { ROOT_DIR } from "./env";

const args = process.argv.slice(2);
const opt = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const printOnly = args.includes("--print");

function findAdb(): string {
  const home = process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || path.join(os.homedir(), "Library/Android/sdk");
  const local = path.join(home, "platform-tools", "adb");
  return fs.existsSync(local) ? local : "adb";
}

const ADB = findAdb();
let serial = opt("--serial") || process.env.ANDROID_SERIAL || "";
const adb = (...a: string[]) => execFileSync(ADB, [...(serial ? ["-s", serial] : []), ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

if (!serial) {
  const devices = execFileSync(ADB, ["devices"], { encoding: "utf8" }).split("\n").slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p[1] === "device").map((p) => p[0]);
  if (devices.length !== 1) {
    console.error(devices.length ? `apps: ${devices.length} devices attached (${devices.join(", ")}). Pick one with --serial.` : "apps: no phone attached over USB.");
    process.exit(1);
  }
  serial = devices[0];
}

/** Names on the icons, for packages whose id doesn't give the name away. */
const LABELS: Record<string, string> = {
  "com.android.chrome": "Chrome",
  "com.android.settings": "Settings",
  "com.android.vending": "Play Store",
  "com.google.android.gm": "Gmail",
  "com.google.android.apps.maps": "Maps",
  "com.google.android.apps.messaging": "Messages",
  "com.google.android.apps.photos": "Photos",
  "com.google.android.apps.docs": "Drive",
  "com.google.android.apps.docs.editors.docs": "Docs",
  "com.google.android.apps.docs.editors.sheets": "Sheets",
  "com.google.android.apps.docs.editors.slides": "Slides",
  "com.google.android.apps.tachyon": "Meet",
  "com.google.android.apps.walletnfcrel": "Wallet",
  "com.google.android.apps.adm": "Find Hub",
  "com.google.android.apps.authenticator2": "Authenticator",
  "com.google.android.apps.bard": "Gemini",
  "com.google.android.apps.chromecast.app": "Google Home",
  "com.google.android.apps.youtube.music": "YouTube Music",
  "com.google.android.apps.translate": "Translate",
  "com.google.android.apps.weather": "Weather",
  "com.google.android.apps.recorder": "Recorder",
  "com.google.android.apps.nbu.files": "Files",
  "com.google.android.calendar": "Calendar",
  "com.google.android.contacts": "Contacts",
  "com.google.android.dialer": "Phone",
  "com.google.android.deskclock": "Clock",
  "com.google.android.calculator": "Calculator",
  "com.google.android.keep": "Keep Notes",
  "com.google.android.googlequicksearchbox": "Google",
  "com.google.android.youtube": "YouTube",
  "com.google.android.GoogleCamera": "Camera",
  "com.samsung.android.app.contacts": "Contacts",
  "com.samsung.android.app.notes": "Samsung Notes",
  "com.samsung.android.app.routineplus": "Routines+",
  "com.samsung.android.app.spage": "Samsung News",
  "com.samsung.android.dialer": "Phone",
  "com.samsung.android.goodlock": "Good Lock",
  "com.samsung.android.messaging": "Samsung Messages",
  "com.samsung.android.oneconnect": "SmartThings",
  "com.samsung.android.samsungpass": "Samsung Pass",
  "com.samsung.android.soundassistant": "Sound Assistant",
  "com.samsung.android.voc": "Samsung Members",
  "com.samsung.android.calendar": "Samsung Calendar",
  "com.samsung.android.email.provider": "Samsung Email",
  "com.samsung.android.spay": "Samsung Wallet",
  "com.samsung.android.app.reminder": "Reminder",
  "com.sec.android.app.camera": "Camera",
  "com.sec.android.app.clockpackage": "Clock",
  "com.sec.android.app.myfiles": "My Files",
  "com.sec.android.app.samsungapps": "Galaxy Store",
  "com.sec.android.app.sbrowser": "Samsung Internet",
  "com.sec.android.app.voicenote": "Voice Recorder",
  "com.sec.android.app.popupcalculator": "Calculator",
  "com.sec.android.app.shealth": "Samsung Health",
  "com.sec.android.easyMover": "Smart Switch",
  "com.sec.android.gallery3d": "Gallery",
  "com.sec.android.daemonapp": "Weather",
  "com.whatsapp": "WhatsApp",
  "com.spotify.music": "Spotify",
  "com.ubercab": "Uber",
  "com.ubercab.eats": "Uber Eats",
  "com.dd.doordash": "DoorDash",
  "com.ncconsulting.skipthedishes_android": "SkipTheDishes",
  "me.lyft.android": "Lyft",
  "com.instagram.android": "Instagram",
  "com.facebook.katana": "Facebook",
  "com.facebook.orca": "Messenger",
  "com.twitter.android": "X",
  "com.linkedin.android": "LinkedIn",
  "com.discord": "Discord",
  "com.Slack": "Slack",
  "org.telegram.messenger": "Telegram",
  "org.thoughtcrime.securesms": "Signal",
  "com.snapchat.android": "Snapchat",
  "com.zhiliaoapp.musically": "TikTok",
  "com.reddit.frontpage": "Reddit",
  "com.netflix.mediaclient": "Netflix",
  "com.amazon.mShop.android.shopping": "Amazon",
  "com.microsoft.office.outlook": "Outlook",
  "com.microsoft.teams": "Teams",
  "com.azure.authenticator": "Microsoft Authenticator",
  "us.zoom.videomeetings": "Zoom",
  "com.waze": "Waze",
  "notion.id": "Notion",
  "com.cron.calendar": "Notion Calendar",
  "com.openai.chatgpt": "ChatGPT",
  "com.anthropic.claude": "Claude",
  "com.onepassword.android": "1Password",
  "com.tailscale.ipn": "Tailscale",
  "com.alibaba.aliexpresshd": "AliExpress",
  "com.fitbit.FitbitMobile": "Fitbit",
  "com.duolingo": "Duolingo",
};

/**
 * Apps that are installed with no icon in the app drawer, and the link that opens them. They are
 * in no launcher query, so they are looked for by package. Each link is checked on the phone
 * (it must resolve to that package) before it is written.
 */
const NO_ICON: { pkg: string; uri: string }[] = [{ pkg: "com.sec.android.daemonapp", uri: "samsungweather://" }];

const SKIP = /^(?:dev\.tibby\.|org\.chromium\.webapk\.)/;
const FILLER = new Set(["com", "org", "net", "io", "app", "apps", "android", "mobile", "google", "samsung", "sec", "www", "id", "intl", "consumerapp", "main", "client", "prod"]);

function guessLabel(pkg: string): string {
  const parts = pkg.split(".").filter((p) => !FILLER.has(p.toLowerCase()));
  const word = (parts.length ? parts[parts.length - 1] : pkg.split(".").pop()!).replace(/[_-]+/g, " ");
  return word.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/\b\w/g, (c) => c.toUpperCase());
}

const launcher = [...new Set(
  adb("shell", "cmd", "package", "query-activities", "--brief", "-a", "android.intent.action.MAIN", "-c", "android.intent.category.LAUNCHER")
    .split("\n").map((l) => l.trim()).filter((l) => /^[\w.]+\/\S+$/.test(l)).map((l) => l.split("/")[0]),
)].filter((p) => !SKIP.test(p));
if (!launcher.length) {
  console.error("apps: the phone listed no apps. Is it unlocked and is USB debugging allowed?");
  process.exit(1);
}
const all = new Set(adb("shell", "pm", "list", "packages").split("\n").map((l) => l.trim().replace(/^package:/, "")).filter(Boolean));

type Row = { label: string; pkg: string; uri?: string; guessed: boolean };
const rows: Row[] = launcher.map((pkg) => ({ pkg, label: LABELS[pkg] ?? guessLabel(pkg), guessed: !LABELS[pkg] }));
for (const n of NO_ICON) {
  if (!all.has(n.pkg) || launcher.includes(n.pkg)) continue;
  const resolved = adb("shell", "cmd", "package", "resolve-activity", "--brief", "-a", "android.intent.action.VIEW", "-c", "android.intent.category.DEFAULT", "-d", n.uri);
  if (resolved.includes(`${n.pkg}/`)) rows.push({ pkg: n.pkg, label: LABELS[n.pkg] ?? guessLabel(n.pkg), uri: n.uri, guessed: false });
}
rows.sort((a, b) => a.label.localeCompare(b.label));
const clean = (s: string) => s.replace(/[,=|\n]/g, " ").trim();
const value = rows.map((r) => `${clean(r.label)}=${r.pkg}${r.uri ? `|${r.uri}` : ""}`).join(",");

if (printOnly) {
  console.log(value);
  process.exit(0);
}

const envPath = path.resolve(opt("--env") || path.join(ROOT_DIR, ".env"));
const before = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
const line = `MIND_APPS=${value}`;
const after = /^MIND_APPS=.*$/m.test(before) ? before.replace(/^MIND_APPS=.*$/m, line) : `${before.replace(/\n?$/, before ? "\n" : "")}${line}\n`;
fs.writeFileSync(envPath, after);
const guessed = rows.filter((r) => r.guessed);
console.log(`apps: ${rows.length} apps from ${serial} written to ${envPath} as MIND_APPS (${Buffer.byteLength(line)} bytes).`);
if (rows.some((r) => r.uri)) console.log(`apps: opened by a link, having no icon: ${rows.filter((r) => r.uri).map((r) => r.label).join(", ")}.`);
if (guessed.length) console.log(`apps: ${guessed.length} names were guessed from the package id: ${guessed.map((r) => `${r.label} (${r.pkg})`).join(", ")}. Edit the line if one is wrong.`);
console.log("apps: now send the .env to the phone: node app/tools/push-config.mjs");
