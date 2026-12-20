// Adapted from NK Design's Neon runtime for Neonika.
// Copyright (c) NK Design; used with owner permission. See THIRD_PARTY_NOTICES.md.

// Service-audit fixtures. The launchd blocks keep the structure of real
// `launchctl` output from a macOS host; labels, programs, arguments and paths
// are replaced with neutral ones and home paths sit under /Users/operator/. Every
// environment block is refilled with a canary value, so a test can prove the
// parser never surfaces it. The systemd fixtures are real `systemctl --user`
// output from a systemd 252 user manager running throwaway units (Debian 12,
// in a container), captured 2026-12-20. Blocks marked SYNTHETIC are
// constructed to cover states the captures did not show.

export const SERVICE_AUDIT_CANARY = ["fixture", "canary", "value", "7f3a"].join("-");

const environmentBlock = (name: string): string =>
  [
    `\t${name} = {`,
    `\t\tPATH => /usr/bin:/bin`,
    `\t\tNEONIKA_FIXTURE_TOKEN => ${SERVICE_AUDIT_CANARY}`,
    "\t}",
    ""
  ].join("\n");

const coalitionBlocks = (label: string): string =>
  [
    "\tresource coalition = {",
    "\t\tID = 21382",
    "\t\ttype = resource",
    "\t\tstate = active",
    "\t\tactive count = 1",
    `\t\tname = ${label}`,
    "\t}",
    "",
    "\tjetsam coalition = {",
    "\t\tID = 21383",
    "\t\ttype = jetsam",
    "\t\tstate = active",
    "\t\tactive count = 1",
    `\t\tname = ${label}`,
    "\t}",
    ""
  ].join("\n");

const jetsamFields = [
  "\tspawn type = daemon (3)",
  "\tjetsam priority = 40",
  "\tjetsam memory limit (active) = (unlimited)",
  "\tjetsam memory limit (inactive) = (unlimited)",
  "\tjetsamproperties category = daemon",
  "\tjetsam thread limit = 32",
  "\tcpumon = default"
].join("\n");

/** Every launchd label the fixtures describe; the audit only looks at the labels it is given. */
export const LAUNCHD_FIXTURE_LABELS = [
  "com.neonika.fixture-idle",
  "com.neonika.fixture-legacy",
  "com.neonika.fixture-loop",
  "com.neonika.fixture-maintenance",
  "com.neonika.fixture-parked",
  "com.neonika.fixture-periodic",
  "com.neonika.fixture-resident",
  "com.neonika.fixture-retired",
  "com.neonika.fixture-tunnel",
  "com.neonika.fixture-worker",
  "com.neonika.runtime"
] as const;

/** `launchctl list`, subset; labels outside the audited set must be ignored. */
export const LAUNCHCTL_LIST = [
  "PID\tStatus\tLabel",
  "-\t0\tcom.neonika.fixture-periodic",
  "-\t126\tcom.neonika.fixture-maintenance",
  "53968\t1\tcom.neonika.runtime",
  "73492\t255\tcom.neonika.fixture-tunnel",
  "65790\t1\tcom.neonika.fixture-worker",
  "-\t0\tcom.neonika.fixture-idle",
  "-\t1\tcom.neonika.fixture-loop",
  "-\t0\tcom.neonika.fixture-unaudited",
  "612\t0\tcom.apple.Finder",
  ""
].join("\n");

export const LAUNCHCTL_PRINT_DISABLED = [
  "",
  "\tdisabled services = {",
  '\t\t"com.neonika.fixture-parked" => disabled',
  '\t\t"com.example.other" => enabled',
  '\t\t"com.neonika.fixture-retired" => disabled',
  "\t}",
  "",
  "\tlogin item associations = {",
  '\t\t"com.example.helper" => ["com.example.app"]',
  "\t}",
  ""
].join("\n");

/** KeepAlive tunnel that launchd respawned 1323 times; ssh exits 255 on every drop. */
export const LAUNCHCTL_PRINT_TUNNEL = [
  "gui/501/com.neonika.fixture-tunnel = {",
  "\tactive count = 1",
  "\tpath = /Users/operator/Library/LaunchAgents/com.neonika.fixture-tunnel.plist",
  "\ttype = LaunchAgent",
  "\tstate = running",
  "",
  "\tprogram = /Users/operator/bin/startup-gate",
  "\targuments = {",
  "\t\t/Users/operator/bin/startup-gate",
  "\t\t600",
  "\t\t--",
  "\t\t/usr/bin/ssh",
  "\t\t-N",
  "\t\t-T",
  "\t\t-o",
  "\t\tBatchMode=yes",
  "\t\t-o",
  "\t\tServerAliveInterval=30",
  "\t\t-L",
  "\t\t8797:127.0.0.1:8788",
  "\t\trelay.example.net",
  "\t}",
  "",
  "\tstdout path = /Users/operator/Library/Logs/Neonika/fixture-tunnel.log",
  "\tstderr path = /Users/operator/Library/Logs/Neonika/fixture-tunnel.error.log",
  environmentBlock("inherited environment"),
  environmentBlock("default environment"),
  environmentBlock("environment"),
  "\tdomain = gui/501 [100018]",
  "\tasid = 100018",
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 1323",
  "\tpid = 73492",
  "\timmediate reason = inefficient",
  "\tforks = 2",
  "\texecs = 2",
  "\tinitialized = 1",
  "\ttrampolined = 1",
  "\tstarted suspended = 0",
  "\tproxy started suspended = 0",
  "\tchecked allocations = 0 (queried = 1)",
  "\tchecked allocations reason = no host",
  "\tchecked allocations flags = 0x0",
  "\tlast exit code = 255",
  "",
  coalitionBlocks("com.neonika.fixture-tunnel"),
  jetsamFields,
  "\tjob state = running",
  "\tsanitizer flags = 0x0",
  "",
  "\tproperties = keepalive | runatload | inferred program",
  "}",
  ""
].join("\n");

/**
 * Calendar job whose plist pins a Homebrew Cellar node that was removed:
 * `exec` fails and bash exits 126. The second argument line is SYNTHETIC: a
 * multi-line script with a spoofed root field and the canary, which must stay
 * inside the skipped `arguments` block.
 */
export const LAUNCHCTL_PRINT_MAINTENANCE = [
  "gui/501/com.neonika.fixture-maintenance = {",
  "\tactive count = 0",
  "\tpath = /Users/operator/Library/LaunchAgents/com.neonika.fixture-maintenance.plist",
  "\ttype = LaunchAgent",
  "\tstate = not running",
  "",
  "\tprogram = /bin/bash",
  "\targuments = {",
  "\t\t/bin/bash",
  "\t\t-lc",
  `\t\tcd '/Users/operator/src/neonika' && export NEONIKA_FIXTURE_TOKEN='${SERVICE_AUDIT_CANARY}'`,
  "\truns = 0",
  "exec '/opt/homebrew/Cellar/node/26.0.0/bin/node' dist/src/cli.js memory-maintain",
  "\t}",
  "",
  "\tstdout path = /Users/operator/src/neonika/state/fixture-maintenance.log",
  "\tstderr path = /Users/operator/src/neonika/state/fixture-maintenance.log",
  environmentBlock("inherited environment"),
  environmentBlock("default environment"),
  environmentBlock("environment"),
  "\tLWCR = {",
  '\t\t"reqs" => {',
  '\t\t\t"signing-identifier" => "com.apple.bash"',
  '\t\t\t"validation-category" => 1',
  "\t\t}",
  '\t\t"vers" => 1',
  "\t}",
  "",
  "\tdomain = gui/501 [100018]",
  "\tasid = 100018",
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 39",
  "\tlast exit code = 126",
  "",
  "\tevent triggers = {",
  "\t\tcom.neonika.fixture-maintenance.268435485 => {",
  "\t\t\tkeepalive = 0",
  "\t\t\tservice = com.neonika.fixture-maintenance",
  "\t\t\tstream = com.apple.launchd.calendarinterval",
  "\t\t\tdescriptor = {",
  '\t\t\t\t"Minute" => 15',
  '\t\t\t\t"Hour" => 3',
  "\t\t\t}",
  "\t\t}",
  "\t}",
  "",
  coalitionBlocks("com.neonika.fixture-maintenance"),
  jetsamFields,
  "\tjob state = exited",
  "\tsanitizer flags = 0x0",
  "",
  "\tproperties = inferred program | managed LWCR | has LWCR",
  "}",
  ""
].join("\n");

/** KeepAlive worker with 13 runs and exit 1: below the fail threshold, above warn. */
export const LAUNCHCTL_PRINT_WORKER = [
  "gui/501/com.neonika.fixture-worker = {",
  "\tpath = /Users/operator/Library/LaunchAgents/com.neonika.fixture-worker.plist",
  "\ttype = LaunchAgent",
  "\tstate = running",
  "",
  "\tprogram = /Users/operator/bin/startup-gate",
  "\targuments = {",
  "\t\t/Users/operator/bin/startup-gate",
  "\t\t300",
  "\t\t--",
  "\t\t/Users/operator/.nvm/versions/node/v24.16.0/bin/node",
  "\t\tdist/src/cli.js",
  "\t\twhatsapp-runtime-run",
  "\t}",
  "",
  "\tworking directory = /Users/operator/src/neonika",
  environmentBlock("environment"),
  "\tdomain = gui/501 [100018]",
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 13",
  "\tpid = 65790",
  "\timmediate reason = inefficient",
  "\tlast exit code = 1",
  "",
  coalitionBlocks("com.neonika.fixture-worker"),
  jetsamFields,
  "\tjob state = running",
  "\tsanitizer flags = 0x0",
  "",
  "\tproperties = keepalive | runatload | inferred program | managed LWCR",
  "}",
  ""
].join("\n");

/**
 * KeepAlive={SuccessfulExit=false}, the shape of the runtime LaunchAgent
 * Neonika installs: launchd shows it as a `semaphores` block only.
 */
export const LAUNCHCTL_PRINT_RUNTIME = [
  "gui/501/com.neonika.runtime = {",
  "\tactive count = 1",
  "\ttype = LaunchAgent",
  "\tstate = running",
  "",
  "\tprogram = /bin/bash",
  environmentBlock("environment"),
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 4",
  "\tpid = 53968",
  "\timmediate reason = semaphore",
  "\tlast exit code = 1",
  "",
  "\tsemaphores = {",
  "\t\tsuccessful exit => 0",
  "\t}",
  "",
  coalitionBlocks("com.neonika.runtime"),
  "\tjob state = running",
  "\tproperties = runatload | inferred program",
  "}",
  ""
].join("\n");

export const LAUNCHCTL_PRINT_PERIODIC = [
  "gui/501/com.neonika.fixture-periodic = {",
  "\tactive count = 0",
  "\tpath = /Users/operator/Library/LaunchAgents/com.neonika.fixture-periodic.plist",
  "\ttype = LaunchAgent",
  "\tstate = not running",
  "",
  "\tprogram = /Users/operator/bin/fixture-periodic",
  "\targuments = {",
  "\t\t/Users/operator/bin/fixture-periodic",
  "\t\t--days",
  "\t\t7",
  "\t}",
  "",
  environmentBlock("environment"),
  "\tdomain = gui/501 [100018]",
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 398",
  "\tlast exit code = 0",
  "",
  coalitionBlocks("com.neonika.fixture-periodic"),
  jetsamFields,
  "\trun interval = 7200 seconds",
  "\tjob state = exited",
  "\tsanitizer flags = 0x0",
  "",
  "\tproperties = inferred program | managed LWCR",
  "}",
  ""
].join("\n");

/** SYNTHETIC: a KeepAlive job caught between two throttled respawns of a real loop. */
export const LAUNCHCTL_PRINT_LOOP = [
  "gui/501/com.neonika.fixture-loop = {",
  "\tactive count = 0",
  "\ttype = LaunchAgent",
  "\tstate = not running",
  environmentBlock("environment"),
  "\tminimum runtime = 10",
  "\texit timeout = 5",
  "\truns = 214",
  "\tlast exit code = 1",
  "\tjob state = exited",
  "\tproperties = keepalive | runatload | inferred program",
  "}",
  ""
].join("\n");

/** `ps -o pid=,etime= -p …` for the running fixture PIDs. */
export const PS_ELAPSED = ["73492    02:12:00", "53968 02-20:44:01", "65790 09-18:33:56", ""].join("\n");

/** Host uptime for the launchd fixtures (os.uptime() == now - kern.boottime). */
export const MAC_UPTIME_SECONDS = 3_359_101;

export const LAUNCHCTL_PRINT_IDLE = [
  "gui/501/com.neonika.fixture-idle = {",
  "\tactive count = 0",
  "\ttype = LaunchAgent",
  "\tstate = not running",
  "\truns = 0",
  "\tlast exit code = (never exited)",
  "\tjob state = uninitialized",
  "\tproperties = inferred program | needs LWCR update | managed LWCR",
  "}",
  ""
].join("\n");

const plist = (body: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    body,
    "</dict>",
    "</plist>",
    ""
  ].join("\n");

const plistEnvironment = [
  "  <key>EnvironmentVariables</key>",
  "  <dict>",
  "    <key>NEONIKA_FIXTURE_TOKEN</key>",
  `    <string>${SERVICE_AUDIT_CANARY}</string>`,
  "  </dict>"
].join("\n");

/** Parked on purpose: RunAtLoad/KeepAlive false and disabled in launchd. */
export const PLIST_PARKED = plist(
  [
    "  <key>Label</key>",
    "  <string>com.neonika.fixture-parked</string>",
    plistEnvironment,
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "  <key>KeepAlive</key>",
    "  <false/>"
  ].join("\n")
);

export const PLIST_RETIRED = plist(
  [
    "  <key>Label</key>",
    "  <string>com.neonika.fixture-retired</string>",
    "  <key>RunAtLoad</key>",
    "  <false/>",
    "  <key>KeepAlive</key>",
    "  <false/>"
  ].join("\n")
);

/** SYNTHETIC: file name and Label differ; the job is the loaded tunnel. */
export const PLIST_RENAMED_TUNNEL = plist(
  [
    "  <key>Label</key>",
    "  <string>com.neonika.fixture-tunnel</string>",
    "  <key>KeepAlive</key>",
    "  <true/>",
    "  <key>RunAtLoad</key>",
    "  <true/>"
  ].join("\n")
);

/** SYNTHETIC: an audited label behind a legacy file name, not loaded, on demand only. */
export const PLIST_LEGACY_FILE_NAME = plist(
  ["  <key>Label</key>", "  <string>com.neonika.fixture-legacy</string>"].join("\n")
);

/** SYNTHETIC: a com.neonika.* file name whose Label belongs to someone else. */
export const PLIST_FOREIGN_LABEL = plist(
  ["  <key>Label</key>", "  <string>com.example.helper</string>", "  <key>RunAtLoad</key>", "  <true/>"].join("\n")
);

/** SYNTHETIC: a resident job someone booted out without disabling it. */
export const PLIST_BOOTED_OUT_RESIDENT = plist(
  [
    "  <key>Label</key>",
    "  <string>com.neonika.fixture-resident</string>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>RunAtLoad</key>",
    "  <true/>"
  ].join("\n")
);

/** The user units of the systemd capture, in the order the audit asks for them. */
export const SYSTEMD_FIXTURE_UNITS = [
  "fixture-exec.service",
  "fixture-gaveup.service",
  "fixture-healthy.service",
  "neonika.service"
] as const;

/** Real `systemctl --user list-units --type=service --all --no-legend --plain --no-pager <units>`. */
export const SYSTEMCTL_USER_LIST_UNITS = [
  "fixture-exec.service    loaded failed failed  Fixture exec",
  "fixture-gaveup.service  loaded failed failed  Fixture gave up",
  "fixture-healthy.service loaded active running Fixture healthy",
  "neonika.service         loaded active running Fixture runtime",
  ""
].join("\n");

/** Real `systemctl --user list-unit-files --type=service --no-legend --no-pager <units>`, plus a SYNTHETIC template. */
export const SYSTEMCTL_USER_LIST_UNIT_FILES = [
  "fixture-exec.service    enabled enabled",
  "fixture-gaveup.service  enabled enabled",
  "fixture-healthy.service enabled enabled",
  "neonika.service         enabled enabled",
  "neonika-slot@.service   static  -",
  ""
].join("\n");

/** Container clock at capture: `date +%s` and /proc/uptime. */
export const USER_MANAGER_NOW_MS = 1_797_772_832_000;
export const USER_MANAGER_UPTIME_SECONDS = 939_453;

/**
 * Real `systemctl --user show --timestamp=unix` blocks, in argument order.
 * `fixture-exec` points at a missing binary (203). `fixture-gaveup` exits 1
 * with Restart=always and hit the default start limit after five restarts: the
 * journal said "Start request repeated too quickly", yet `Result` stayed
 * `exit-code`. `neonika` exits 1 after 0.2 s with Restart=on-failure and was
 * caught running, one second into its 40th process.
 */
export const SYSTEMCTL_USER_SHOW = [
  "Type=simple",
  "Restart=no",
  "MainPID=0",
  "Result=exit-code",
  "NRestarts=0",
  "ExecMainStartTimestamp=@1797772812",
  "ExecMainCode=1",
  "ExecMainStatus=203",
  "Id=fixture-exec.service",
  "LoadState=loaded",
  "ActiveState=failed",
  "SubState=failed",
  "UnitFileState=enabled",
  "",
  "Type=simple",
  "Restart=always",
  "MainPID=0",
  "Result=exit-code",
  "NRestarts=5",
  "ExecMainStartTimestamp=@1797772813",
  "ExecMainCode=1",
  "ExecMainStatus=1",
  "Id=fixture-gaveup.service",
  "LoadState=loaded",
  "ActiveState=failed",
  "SubState=failed",
  "UnitFileState=enabled",
  "",
  "Type=simple",
  "Restart=on-failure",
  "MainPID=108",
  "Result=success",
  "NRestarts=0",
  "ExecMainStartTimestamp=@1797772812",
  "ExecMainCode=0",
  "ExecMainStatus=0",
  "Id=fixture-healthy.service",
  "LoadState=loaded",
  "ActiveState=active",
  "SubState=running",
  "UnitFileState=enabled",
  "",
  "Type=simple",
  "Restart=on-failure",
  "MainPID=228",
  "Result=success",
  "NRestarts=39",
  "ExecMainStartTimestamp=@1797772831",
  "ExecMainCode=0",
  "ExecMainStatus=0",
  "Id=neonika.service",
  "LoadState=loaded",
  "ActiveState=active",
  "SubState=running",
  "UnitFileState=enabled",
  ""
].join("\n");

/** Real: the same crash-looping unit 27 s later, between two restarts. */
export const SYSTEMD_UNIT_RUNTIME_AUTO_RESTART = {
  Type: "simple",
  Restart: "on-failure",
  MainPID: "0",
  Result: "exit-code",
  NRestarts: "94",
  ExecMainStartTimestamp: "@1797772859",
  ExecMainCode: "1",
  ExecMainStatus: "1",
  Id: "neonika.service",
  LoadState: "loaded",
  ActiveState: "activating",
  SubState: "auto-restart",
  UnitFileState: "enabled"
} as const;

/** SYNTHETIC failure states in systemd's own vocabulary. */
export const SYSTEMD_UNIT_START_LIMIT = {
  Id: "fixture-limit.service",
  LoadState: "loaded",
  ActiveState: "failed",
  SubState: "failed",
  UnitFileState: "enabled",
  Type: "simple",
  Restart: "always",
  Result: "start-limit-hit",
  NRestarts: "5",
  ExecMainCode: "2",
  ExecMainStatus: "6",
  MainPID: "0"
} as const;

export const SYSTEMD_UNIT_DISABLED_STOPPED = {
  Id: "fixture-parked.service",
  LoadState: "loaded",
  ActiveState: "inactive",
  SubState: "dead",
  UnitFileState: "disabled",
  Type: "simple",
  Restart: "on-failure",
  Result: "success",
  NRestarts: "0",
  ExecMainCode: "0",
  ExecMainStatus: "0",
  MainPID: "0"
} as const;
